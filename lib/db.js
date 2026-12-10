'use strict';

const config = require('@zone-eu/wild-config');
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');
const log = require('npmlog');
const { gelfCode, emitGelf } = require('./log-gelf');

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
        await redis.connect();
    } catch (err) {
        redis.disconnect();
        throw err;
    }
    log.info('Redis/' + process.pid, 'Redis ready to take connections');
    return redis;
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

    const client = await MongoClient.connect(target, config.dbs.mongoOptions);
    return main ? client.db() : client;
}

module.exports.getDBConnection = (target, callback) => {
    getDBConnection(module.exports.mongoclient, target).then(database => callback(null, database), callback);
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
        return database;
    } catch (err) {
        redis.disconnect();
        await Promise.allSettled(Array.from(clients, client => client.close()));
        throw err;
    }
}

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
