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
        this.pending = new Set(); // keys whose write is not confirmed yet
        // zone -> addresses the live instances deliver it from, null until loaded
        this.inventory = null;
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

    // Whether every one of the given addresses is blocked for the domain right now
    poolBlocked(domain, addresses) {
        let now = new Date();
        return addresses.every(address => {
            let entry = this.entries.get(Blacklist.key(domain, address));
            return !!entry && entry.expires > now;
        });
    }

    // Whether no address the live instances deliver the zone from is clean for the domain
    noCleanAddress(zone, domain) {
        let addresses = this.inventory && this.inventory.get(zone);
        if (!addresses || !addresses.size) {
            return false;
        }
        return this.poolBlocked(domain, [...addresses]);
    }

    // The domains for which every one of the given addresses is blocked right now
    blockedDomains(addresses) {
        if (!addresses.length) {
            return [];
        }
        let now = new Date();
        let wanted = new Set(addresses);
        let counts = new Map();
        for (let entry of this.entries.values()) {
            if (entry.expires > now && wanted.has(entry.address)) {
                counts.set(entry.domain, (counts.get(entry.domain) || 0) + 1);
            }
        }
        return [...counts].filter(([, count]) => count >= wanted.size).map(([domain]) => domain);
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
        // until the write is confirmed a reload keeps the entry, so a failed or slow write can not
        // lift the block before it expires
        let key = Blacklist.key(entry.domain, entry.address);
        this.entries.set(key, entry);
        this.pending.add(key);

        this.collection.updateOne({ address: entry.address, domain: entry.domain }, { $set: entry }, { upsert: true }).then(
            () => this.pending.delete(key),
            err => log.error('Blacklist', 'Failed to store %s for %s. %s', entry.address, entry.domain, err.message)
        );
    }

    async reload() {
        let now = new Date();
        let list = await this.collection.find({ expires: { $gt: now } }).toArray();

        let entries = new Map(list.map(entry => [Blacklist.key(entry.domain, entry.address), entry]));
        for (let key of this.pending) {
            let entry = this.entries.get(key);
            if (!entry || entry.expires <= now) {
                this.pending.delete(key);
            } else if (!entries.has(key)) {
                entries.set(key, entry);
            }
        }
        this.entries = entries;

        this.inventory = await this.loadInventory();
    }

    // The addresses per zone from the heartbeat documents of the live instances (MailQueue.heartbeat)
    async loadInventory() {
        let live = { $expr: { $gte: ['$seen', { $subtract: ['$$NOW', this.queue.reclaimGoneInstancesAfter] }] } };
        let instances = await this.queue.mongodb
            .collection(this.queue.options.collection + '.instances')
            .find(live, { projection: { zones: 1 } })
            .toArray();

        let inventory = new Map();
        for (let instance of instances) {
            for (let zone of instance.zones) {
                let addresses = inventory.get(zone.name) || new Set();
                for (let address of zone.addresses || []) {
                    addresses.add(address);
                }
                inventory.set(zone.name, addresses);
            }
        }
        return inventory;
    }

    // The MongoDB query for a filter of instanceId, address and domain. Only text values are
    // accepted, anything else could turn into a query operator.
    static filter(params) {
        let query = {};
        for (let key of Blacklist.FILTER_FIELDS) {
            let value = params[key];
            if (value === undefined || value === null) {
                continue;
            }
            if (typeof value !== 'string') {
                let err = new Error('Invalid ' + key);
                err.code = 'InvalidFilter';
                throw err;
            }
            if (value.trim()) {
                query[key] = value.trim();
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

Blacklist.FILTER_FIELDS = ['instanceId', 'address', 'domain'];

module.exports = Blacklist;
