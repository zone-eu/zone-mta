'use strict';

const log = require('npmlog');

const RELOAD_INTERVAL = 10 * 1000;

// Source addresses blocked for a recipient domain. Entries are stored in MongoDB, so they outlive a restart,
// and they are shared: an address blocked by one instance is blocked for every instance on the database.
// An entry is keyed by address and domain, instanceId only records which instance reported it.
// Every instance keeps the entries in memory to pick addresses.
class Blacklist {
    constructor(queue) {
        this.queue = queue;
        this.instanceId = queue.instanceId;
        this.entries = new Map(); // domain:address -> entry
        this.reloadTimer = null;
        this.stopped = true;
    }

    get collection() {
        return this.queue.mongodb.collection(this.queue.options.collection + '.blacklist');
    }

    static key(domain, address) {
        return domain + ':' + address;
    }

    has(domain, address) {
        let entry = this.entries.get(Blacklist.key(domain, address));
        return !!entry && entry.expires > new Date();
    }

    addresses(domain) {
        let now = new Date();
        let list = [];
        for (let entry of this.entries.values()) {
            if (entry.domain === domain && entry.expires > now) {
                list.push(entry.address);
            }
        }
        return list;
    }

    count() {
        let now = new Date();
        let count = 0;
        for (let entry of this.entries.values()) {
            if (entry.expires > now) {
                count++;
            }
        }
        return count;
    }

    add(data, ttl) {
        let now = new Date();
        let entry = {
            instanceId: this.instanceId,
            address: data.address,
            domain: data.domain,
            id: data.id,
            seq: data.seq,
            response: data.response,
            created: now,
            expires: new Date(now.getTime() + ttl)
        };
        // `stored` stays false until the write is confirmed: a reload keeps such an entry, so a failed
        // or slow write can not lift the block before it expires
        let cached = Object.assign({ stored: false }, entry);
        this.entries.set(Blacklist.key(entry.domain, entry.address), cached);

        this.collection.updateOne({ address: entry.address, domain: entry.domain }, { $set: entry }, { upsert: true }).then(
            () => {
                cached.stored = true;
            },
            err => log.error('Blacklist', 'Failed to store %s for %s. %s', entry.address, entry.domain, err.message)
        );
    }

    async reload() {
        let now = new Date();
        let list = await this.collection.find({ expires: { $gt: now } }).toArray();

        let entries = new Map(list.map(entry => [Blacklist.key(entry.domain, entry.address), Object.assign({ stored: true }, entry)]));
        for (let [key, entry] of this.entries) {
            if (!entry.stored && entry.expires > now && !entries.has(key)) {
                entries.set(key, entry);
            }
        }
        this.entries = entries;
    }

    static filter(params) {
        let query = {};
        for (let key of ['instanceId', 'address', 'domain']) {
            if (params[key]) {
                query[key] = params[key];
            }
        }
        return query;
    }

    async list(params) {
        let query = Object.assign(Blacklist.filter(params), { expires: { $gt: new Date() } });
        return await this.collection
            .find(query, { projection: { _id: 0 } })
            .sort({ expires: 1 })
            .toArray();
    }

    // Deletes the entries that match the filter. Without a filter nothing is deleted unless `all` is set,
    // so a typo in a filter name can not clear the whole list.
    async remove(params, options) {
        let query = Blacklist.filter(params);
        if (!Object.keys(query).length && !(options && options.all)) {
            let err = new Error('A filter or all=true is required');
            err.code = 'NoFilter';
            throw err;
        }

        let result = await this.collection.deleteMany(query);
        for (let [key, entry] of this.entries) {
            if (Object.keys(query).every(field => query[field] === entry[field])) {
                this.entries.delete(key);
            }
        }
        return result.deletedCount;
    }

    start() {
        this.stop();
        this.stopped = false;
        let next = () => {
            if (this.stopped) {
                return;
            }
            this.reloadTimer = setTimeout(() => {
                this.reload()
                    .catch(err => log.error('Blacklist', 'Failed to load the blacklist. %s', err.message))
                    .finally(next);
            }, RELOAD_INTERVAL);
            this.reloadTimer.unref();
        };
        next();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.reloadTimer);
        this.reloadTimer = null;
    }
}

module.exports = Blacklist;
