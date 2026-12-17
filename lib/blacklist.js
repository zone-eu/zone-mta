'use strict';

const log = require('npmlog');

const RELOAD_INTERVAL = 10 * 1000;

// Source addresses blocked for a recipient domain. Entries are stored in MongoDB, so they outlive a restart
// and every instance can list and delete them; each instance keeps its own entries in memory to pick addresses.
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
        this.entries.set(Blacklist.key(entry.domain, entry.address), Object.assign({ added: now.getTime() }, entry));

        this.collection
            .updateOne({ instanceId: entry.instanceId, address: entry.address, domain: entry.domain }, { $set: entry }, { upsert: true })
            .catch(err => log.error('Blacklist', 'Failed to store %s for %s. %s', entry.address, entry.domain, err.message));
    }

    async reload() {
        let started = Date.now();
        let list = await this.collection.find({ instanceId: this.instanceId, expires: { $gt: new Date() } }).toArray();

        let entries = new Map(list.map(entry => [Blacklist.key(entry.domain, entry.address), entry]));
        // keep what was added while the query ran, its write may not have been visible to it
        for (let [key, entry] of this.entries) {
            if (entry.added >= started && !entries.has(key)) {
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
        return await this.collection.find(query, { projection: { _id: 0 } }).sort({ expires: 1 }).toArray();
    }

    async remove(params) {
        let query = Blacklist.filter(params);
        let result = await this.collection.deleteMany(query);

        if (!query.instanceId || query.instanceId === this.instanceId) {
            for (let [key, entry] of this.entries) {
                if ((!query.address || query.address === entry.address) && (!query.domain || query.domain === entry.domain)) {
                    this.entries.delete(key);
                }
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
