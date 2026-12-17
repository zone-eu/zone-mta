'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const PassThrough = require('stream').PassThrough;

const log = require('npmlog');
const config = require('@zone-eu/wild-config');
const PluginHandler = require('@zone-eu/wild-plugins');
const plugins = require('../lib/plugins');
const MailDrop = require('../lib/mail-drop');
const MailQueue = require('../lib/mail-queue');

// sendingZone.init() is never called here, as in a receiver process
config.zones = Object.assign({}, config.zones, {
    early: { routingHeaders: { 'X-Route-Early': 'yes' } },
    late: { routingHeaders: { 'X-Route-Late': 'yes' } }
});

function drop(pluginNames, headerLines, done) {
    let originalHandler = plugins.handler;
    let originalLevel = log.level;
    log.level = 'silent';

    let pluginConfig = {};
    pluginNames.forEach(name => {
        pluginConfig[name] = name === 'core/default-headers' ? config.plugins['core/default-headers'] : true;
    });
    let handler = new PluginHandler({
        pluginsPath: path.join(__dirname, 'plugins'),
        corePluginsPath: path.join(__dirname, '..', 'plugins'),
        plugins: pluginConfig,
        db: {},
        log: {}
    });

    handler.load(() => {
        plugins.handler = handler;

        let pushed = false;
        let deliveries = [];
        // the real push picks the zone of each delivery, only the insert is stubbed. Outside
        // tests it runs in the master, where zones are initialised; here it can only fall back
        // to the default zone, so the routed cases are checked on the envelope instead
        let mailQueue = new MailQueue({ collection: 'zone-queue' });
        mailQueue.mongodb = {
            collection: () => ({
                insertMany: documents => {
                    deliveries = documents;
                    return Promise.resolve();
                }
            })
        };
        let queue = {
            store(id, stream, callback) {
                stream.on('data', () => false);
                stream.once('end', () => callback(null, id));
            },
            removeMessage(id, callback) {
                setImmediate(callback);
            },
            setMeta(id, envelope, callback) {
                setImmediate(callback);
            },
            push(id, envelope, callback) {
                pushed = envelope;
                mailQueue.push(id, envelope, callback);
            }
        };

        let stream = new PassThrough();
        new MailDrop(queue).add({ id: 'test', from: 'sender@example.com', to: ['recipient@example.com'] }, stream, err => {
            plugins.handler = originalHandler;
            log.level = originalLevel;
            done(err, pushed, deliveries);
        });

        stream.end(Buffer.from(['From: sender@example.com', 'To: recipient@example.com', 'Subject: test'].concat(headerLines, ['', 'body', '']).join('\r\n')));
    });
}

test('#routingHeaders route a client header on message:headers', (_t, finish) => {
    drop(['core/default-headers'], ['X-Route-Early: yes'], (err, envelope) => {
        assert.ifError(err);
        assert.strictEqual(envelope.sendingZone, 'early');
        finish();
    });
});

test('#routingHeaders route a header added on message:queue', (_t, finish) => {
    drop(['core/default-headers', 'route-on-queue'], [], (err, envelope) => {
        assert.ifError(err);
        assert.strictEqual(envelope.sendingZone, 'late');
        finish();
    });
});

test('#routingHeaders leave a message without a routing header to the default zone', (_t, finish) => {
    drop(['core/default-headers'], [], (err, envelope, deliveries) => {
        assert.ifError(err);
        assert.ok(!envelope.sendingZone);
        assert.strictEqual(deliveries.length, 1);
        assert.strictEqual(deliveries[0].sendingZone, 'default');
        finish();
    });
});
