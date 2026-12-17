'use strict';

const { once } = require('events');
const config = require('@zone-eu/wild-config');
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');
const log = require('npmlog');
const { gelfCode, emitGelf } = require('./log-gelf');

const legacyMongoOptions = new Set(['usenewurlparser', 'useunifiedtopology']);

// The context of this process ('main', 'receiver' or 'sender'), set by plugins.init()
module.exports.context = false;

module.exports.mongoclient = false;

module.exports.database = false;
module.exports.senderDb = false;
module.exports.gridfs = false;
module.exports.users = false;

module.exports.redisConfig = config.dbs.redis;
module.exports.redis = false;

async function getRedisConnection() {
    const redis = new Redis({ lazyConnect: true }, module.exports.redisConfig);
    redis.on('error', err => {
        log.error('Redis/' + process.pid, '%s', err.message);
        emitGelf({
            short_message: `${gelfCode('REDIS_CONNECTION_ERROR')} Redis connection error`,
            _stack: err && err.stack ? err.stack : undefined,
            _logger: 'Redis/' + process.pid,
            _pid: process.pid,
            _failure_msg: err.message
        });
    });

    try {
        // A failed SELECT emits an error without rejecting connect().
        await Promise.all([once(redis, 'ready'), redis.connect()]);
    } catch (err) {
        redis.disconnect();
        throw err;
    }
    log.info('Redis/' + process.pid, 'Redis ready to take connections');
    return redis;
}

function stripLegacyMongoOptions(url) {
    // Parse only the query to preserve replica set host lists.
    return url.replace(/^([^?#]*)\?([^#]*)/, (original, base, query) => {
        const options = new URLSearchParams(`?${query}`);
        const legacyKeys = [...options.keys()].filter(key => legacyMongoOptions.has(key.toLowerCase()));
        if (!legacyKeys.length) {
            return original;
        }

        for (const key of legacyKeys) {
            options.delete(key);
        }

        return options.size ? `${base}?${options}` : base;
    });
}

async function getDBConnection(main, target) {
    if (main) {
        if (!target) {
            return false;
        }
        if (!/[:/]/.test(target)) {
            return main.db(target);
        }
    }

    const contextOptions = (config.dbs.contextMongoOptions && config.dbs.contextMongoOptions[module.exports.context]) || {};
    const options = Object.fromEntries(
        Object.entries(Object.assign({}, config.dbs.mongoOptions, contextOptions)).filter(([key]) => !legacyMongoOptions.has(key.toLowerCase()))
    );
    const client = await MongoClient.connect(stripLegacyMongoOptions(target), options);
    return main ? client.db() : client;
}

module.exports.getDBConnection = (target, callback) => {
    getDBConnection(module.exports.mongoclient, target).then(database => callback(null, database), callback);
};

// MongoDB clients that currently see no server they could read or write
const unreachableClients = new Set();

const trackMongoClient = client => {
    client.on('topologyDescriptionChanged', event => {
        if (event.newDescription.hasDataBearingServers) {
            unreachableClients.delete(client);
        } else {
            unreachableClients.add(client);
        }
    });
};

async function connect() {
    const redis = await getRedisConnection();
    const clients = new Set();

    try {
        const mongoclient = await getDBConnection(false, config.dbs.mongo);
        clients.add(mongoclient);
        const database = mongoclient.db();
        const gridfs = (await getDBConnection(mongoclient, config.dbs.gridfs)) || database;
        clients.add(gridfs.client);
        const users = (await getDBConnection(mongoclient, config.dbs.users)) || database;
        clients.add(users.client);
        const senderDb = (await getDBConnection(mongoclient, config.dbs.sender)) || database;
        clients.add(senderDb.client);

        Object.assign(module.exports, { mongoclient, database, gridfs, users, senderDb, redis });
        clients.forEach(trackMongoClient);
        return database;
    } catch (err) {
        redis.disconnect();
        await Promise.allSettled(Array.from(clients, client => client.close()));
        throw err;
    }
}

module.exports.trackMongoClient = trackMongoClient;

// The database connections that can not serve requests right now, as { name, reason }
module.exports.connectionProblems = () => {
    let problems = [];
    if (unreachableClients.size) {
        problems.push({ name: 'mongodb', reason: 'no reachable server' });
    }
    if (module.exports.redis && module.exports.redis.status !== 'ready') {
        problems.push({ name: 'redis', reason: module.exports.redis.status });
    }
    return problems;
};

let connection;
module.exports.connect = callback => {
    if (!connection) {
        connection = connect().catch(err => {
            connection = undefined;
            throw err;
        });
    }
    connection.then(database => callback(null, database), callback);
};
