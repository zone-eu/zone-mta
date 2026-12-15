'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const promClient = require('prom-client');

const plugin = require('../plugins/core/mongo-latency-guard');

function setup(t, config, options) {
    options = options || {};
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000000 });

    let client = new EventEmitter();
    client.monitorCommands = options.monitorCommands !== false;

    let state = { probeError: null, probes: [], created: [], sent: [], warnings: [], hooks: {}, requestId: 0 };
    let senderDb = {
        client,
        async createCollection(name, collectionOptions) {
            state.created.push({ name, options: collectionOptions });
        },
        listCollections: () => ({ toArray: async () => [] }),
        collection: name => ({
            async insertOne(doc) {
                state.probes.push({ name, doc });
                if (state.probeError) {
                    throw state.probeError;
                }
            }
        })
    };

    let app = {
        manager: { context: options.context || 'receiver' },
        config: Object.assign({ enabled: true }, config),
        logger: { info: () => false, warn: (...args) => state.warnings.push(args), error: () => false },
        db: { mongoclient: client, gridfs: senderDb, users: senderDb, senderDb },
        // A forked SMTP process relays its metrics through the queue's sendCommand, the master has none
        getQueue: () =>
            app.manager.context === 'main'
                ? {}
                : {
                      sendCommand: (cmd, callback) => {
                          state.sent.push(cmd);
                          callback();
                      }
                  },
        addHook: (name, handler) => {
            state.hooks[name] = handler;
        }
    };
    plugin.init(app, () => false);

    // One tick() fires an interval at most once, so time moves in evaluation-sized steps
    state.tick = ms => {
        for (; ms > 0; ms -= 500) {
            t.mock.timers.tick(Math.min(ms, 500));
        }
    };
    state.start = commandName => {
        let requestId = ++state.requestId;
        client.emit('commandStarted', { requestId, commandName: commandName || 'insert' });
        return requestId;
    };
    state.finish = (requestId, commandName) => client.emit('commandSucceeded', { requestId, commandName: commandName || 'insert' });
    state.writes = (count, ms, commandName) => {
        for (let i = 0; i < count; i++) {
            let requestId = state.start(commandName);
            state.tick(ms);
            state.finish(requestId, commandName);
        }
    };
    state.topology = type => client.emit('topologyDescriptionChanged', { newDescription: { servers: new Map([['db:27017', { type }]]) } });
    state.connect = session =>
        new Promise(resolve => state.hooks['smtp:connect'](Object.assign({ id: 'test', interface: 'feeder', remoteAddress: '192.0.2.1' }, session), resolve));
    state.apiMail = () => new Promise(resolve => state.hooks['api:mail']({ id: 'test' }, {}, resolve));
    state.metric = name => state.sent.filter(cmd => cmd.cmd === 'COUNTMETRICS' && cmd.metric === name);
    state.settle = () => new Promise(resolve => setImmediate(resolve));
    return state;
}

test('Accepts while writes are fast', async t => {
    let guard = setup(t);
    guard.writes(10, 20);
    guard.tick(2000);
    assert.strictEqual(await guard.connect(), undefined);
});

test('In the receiver context it guards SMTP only, and relays its metrics', async t => {
    let guard = setup(t);
    assert.deepStrictEqual(Object.keys(guard.hooks), ['smtp:connect']);
    guard.writes(5, 1500);
    guard.tick(5000);

    let err = await guard.connect();
    assert.strictEqual(err.responseCode, 421);
    assert.strictEqual(err.message, '4.3.2 Service busy, try again later');

    assert.deepStrictEqual(
        guard.metric('zonemta_intake_gate_shed_total').map(cmd => cmd.labels),
        [{ surface: 'smtp', enforce: '1' }]
    );
});

test('In the main context it guards the API only, and updates its metrics in place', async t => {
    let shed = async () => {
        let { values } = await promClient.register.getSingleMetric('zonemta_intake_gate_shed_total').get();
        let value = values.find(entry => entry.labels.surface === 'api' && entry.labels.enforce === '1');
        return value ? value.value : 0;
    };
    let before = await shed();

    let guard = setup(t, {}, { context: 'main' });
    assert.deepStrictEqual(Object.keys(guard.hooks), ['api:mail']);
    guard.writes(10, 20);
    assert.strictEqual(await guard.apiMail(), undefined);

    guard.writes(5, 1500);
    guard.tick(5000);
    let err = await guard.apiMail();
    assert.strictEqual(err.responseCode, 503);
    assert.strictEqual(err.retryAfter, 30);
    assert.strictEqual(err.message, 'Service busy, try again later');

    assert.strictEqual(await shed(), before + 1);
    assert.strictEqual(guard.sent.length, 0);
});

test('Does not trip on a slow write shorter than tripForMs', async t => {
    let guard = setup(t);
    guard.writes(1, 4000);
    guard.writes(10, 20);
    assert.strictEqual(await guard.connect(), undefined);
});

test('Reads are not counted', async t => {
    let guard = setup(t);
    guard.writes(5, 1500, 'find');
    guard.tick(5000);
    assert.strictEqual(await guard.connect(), undefined);
});

test('Trips on a write that does not return', async t => {
    let guard = setup(t);
    guard.start();
    guard.tick(6000);
    assert.strictEqual((await guard.connect()).responseCode, 421);
});

test('Trips with no writable server and releases when one is back', async t => {
    let guard = setup(t);
    guard.topology('Unknown');
    guard.tick(5500);
    assert.strictEqual((await guard.connect()).responseCode, 421);

    guard.topology('RSPrimary');
    for (let i = 0; i < 12; i++) {
        guard.tick(500);
        await guard.settle();
    }
    assert.strictEqual(await guard.connect(), undefined);
});

test('Resumes once writes are fast again, not on the first fast reading', async t => {
    let guard = setup(t);
    guard.writes(5, 1500);
    guard.tick(5000);
    assert.strictEqual((await guard.connect()).responseCode, 421);

    guard.writes(10, 20);
    assert.strictEqual((await guard.connect()).responseCode, 421);

    for (let i = 0; i < 24; i++) {
        guard.tick(500);
        await guard.settle();
    }
    assert.strictEqual(await guard.connect(), undefined);
    assert.deepStrictEqual(
        guard.metric('zonemta_intake_gate_shedding').map(cmd => cmd.value),
        [0, 1, 0]
    );
});

test('Probes a capped collection only while refusing, and a failed probe keeps refusing', async t => {
    let guard = setup(t);
    guard.writes(10, 20);
    guard.tick(3000);
    await guard.settle();
    assert.strictEqual(guard.probes.length, 0);

    guard.writes(5, 1500);
    guard.tick(5000);
    assert.strictEqual((await guard.connect()).responseCode, 421);
    guard.probeError = new Error('not primary');
    guard.tick(1000);
    await guard.settle();

    assert.ok(guard.probes.length > 0);
    assert.deepStrictEqual(guard.created[0], { name: 'intake-probe', options: { capped: true, size: 65536, max: 256 } });

    for (let i = 0; i < 24; i++) {
        guard.tick(500);
        await guard.settle();
    }
    assert.strictEqual((await guard.connect()).responseCode, 421);
});

test('With enforce false it counts but lets everything through', async t => {
    let guard = setup(t, { enforce: false });
    guard.writes(5, 1500);
    guard.tick(5000);
    assert.strictEqual(await guard.connect(), undefined);
    assert.deepStrictEqual(guard.metric('zonemta_intake_gate_shedding').pop().labels.enforce, '0');
    assert.strictEqual(guard.metric('zonemta_intake_gate_shed_total').length, 1);
});

test('Leaves an interface it does not guard alone', async t => {
    let guard = setup(t);
    guard.writes(5, 1500);
    guard.tick(5000);
    assert.strictEqual(await guard.connect({ interface: 'bounce' }), undefined);
});

test('Does nothing in a context that takes no intake', t => {
    let guard = setup(t, {}, { context: 'sender' });
    assert.deepStrictEqual(Object.keys(guard.hooks), []);
    assert.strictEqual(guard.sent.length, 0);
});

test('Warns when command monitoring is off', t => {
    let guard = setup(t, {}, { monitorCommands: false });
    assert.ok(guard.warnings.some(args => /monitorCommands/.test(args[1])));
});
