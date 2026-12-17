'use strict';

const test = require('node:test');
const assert = require('node:assert');

// RemoteQueue is the queue a forked SMTP child stores through, so these cover the store path
// every submission arriving over the wire takes: the upload marker around the window where
// chunks exist and the files document does not, and which stream errors count as a storage
// failure worth reporting.

const config = require('@zone-eu/wild-config');
config.dbs = config.dbs || {};
config.queue = config.queue || {};
config.queue.gfs = 'mail';

const { Writable, PassThrough } = require('stream');
const { ObjectId } = require('mongodb');
const log = require('npmlog');

const RemoteQueue = require('../lib/remote-queue');
const gridfsPending = require('../lib/gridfs-pending');

const GFS = 'mail';

// The driver ignores a callback argument, so code that passes one would wait forever.
function noCallback(args) {
    assert.ok(!args.some(arg => typeof arg === 'function'), 'the MongoDB driver takes no callbacks');
}

// Enough of a Mongo collection to drive the marker paths, over plain arrays. Writes go into the
// caller's call log, shared with the upload stream so the two can be ordered against each other.
function fakeDb(state, calls) {
    // marker updates are pipelines whose fields are set from the server clock
    let set = update =>
        Object.fromEntries(
            Object.entries([].concat(update)[0].$set).map(([field, value]) => [field, value && value.$add ? new Date(Date.now() + value.$add[1]) : value])
        );
    let collection = name => {
        let key = name.slice(GFS.length + 1);
        return {
            async updateOne(query, update, opts, ...rest) {
                noCallback([opts, ...rest]);
                calls.push({ op: 'updateOne', name });
                let found = state[key].find(doc => String(doc._id) === String(query._id) && (!query.collecting || doc.collecting === undefined));
                if (found) {
                    Object.assign(found, set(update));
                } else if (opts && opts.upsert) {
                    state[key].push(Object.assign({ _id: query._id }, set(update)));
                }
                return { matchedCount: found ? 1 : 0, upsertedCount: !found && opts && opts.upsert ? 1 : 0 };
            },
            async deleteOne(query, ...rest) {
                noCallback(rest);
                calls.push({ op: 'deleteOne', name });
                let index = state[key].findIndex(doc => String(doc._id) === String(query._id) && (!query.collecting || doc.collecting === undefined));
                if (index >= 0) {
                    state[key].splice(index, 1);
                }
                return { deletedCount: index >= 0 ? 1 : 0 };
            },
            async deleteMany(query, ...rest) {
                noCallback(rest);
                calls.push({ op: 'deleteMany', name });
                let rows = state[key] || [];
                state[key] = rows.filter(doc => String(doc.files_id) !== String(query.files_id));
                return { deletedCount: rows.length - state[key].length };
            }
        };
    };

    return { collection };
}

function fakeUpload(calls, options) {
    options = options || {};
    let store = new Writable({
        write(chunk, encoding, cb) {
            calls.push({ op: 'write', name: 'upload' });
            cb(options.writeError || null);
        }
    });
    store.id = options.id || 'files-1';
    // openMessageUploadStream wraps the files collection the upload writes through.
    store.files = { insertOne: async () => {} };
    store.chunks = { insertOne: async () => {} };
    let destroy = store.destroy.bind(store);
    store.destroy = (...args) => {
        calls.push({ op: 'destroy', name: 'upload' });
        return destroy(...args);
    };
    return store;
}

function makeQueue(state, upload, calls) {
    calls = calls || [];
    let queue = new RemoteQueue();
    queue.mongodb = fakeDb(state, calls);
    queue.gridstore = { openUploadStream: () => upload };
    // The child does not delete GridFS itself; REMOVE goes to the master over IPC.
    queue.removed = [];
    queue.sendCommand = (command, cb) => {
        queue.removed.push(command);
        return setImmediate(() => cb(null, true));
    };
    return { queue, calls };
}

// npmlog is looked up per call, so replacing a level records what the store path reported.
// emitGelf sits inside the same branch as log.error and needs no separate watch.
function captureLog() {
    let entries = [];
    let original = { error: log.error, info: log.info, verbose: log.verbose };
    ['error', 'info', 'verbose'].forEach(level => {
        log[level] = (...args) => entries.push({ level, args });
    });
    return {
        entries,
        restore: () => Object.assign(log, original)
    };
}

test('upload marks before the first chunk and hands the upload id back', (_t, finishTest) => {
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls);
    let { queue } = makeQueue(state, upload, calls);

    let source = new PassThrough();
    source.end('a message body');

    queue.store('msg-1', source, (err, id, filesId) => {
        assert.ifError(err);
        assert.equal(id, 'msg-1');

        let order = calls.map(entry => `${entry.op} ${entry.name}`);

        // The marker has to exist before anything is written, because a chunk that lands
        // without one is exactly the state nothing can find afterwards.
        assert.equal(order.indexOf('updateOne mail.pending'), 0);
        assert.ok(order.indexOf('write upload') > 0);

        // And it stays until the message is queued, which only the caller can tell it.
        assert.equal(order.indexOf('deleteOne mail.pending'), -1);
        assert.deepEqual(
            state.pending.map(row => row._id),
            ['files-1']
        );
        assert.equal(filesId, 'files-1');
        finishTest();
    });
});

test('upload records the marker as writing, against the upload id', (_t, finishTest) => {
    let state = { pending: [] };
    let seen = [];

    // Sampled from inside the write, which is the only moment the answer matters: this is what a
    // reader would have found had the process died on the first chunk.
    let upload = new Writable({
        write(chunk, encoding, cb) {
            seen.push(state.pending.map(row => [row._id, row.state]));
            cb();
        }
    });
    upload.id = 'files-42';
    upload.files = { insertOne: async () => {} };
    upload.chunks = { insertOne: async () => {} };
    let { queue } = makeQueue(state, upload);

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-2', source, () => {
        // The marker names the upload, not the message: files_id is the only thing the stranded
        // chunks carry.
        assert.deepEqual(seen[0], [['files-42', 'writing']]);
        finishTest();
    });
});

test('upload fails and releases the handle when the marker cannot be written', (_t, finishTest) => {
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls);
    let { queue } = makeQueue(state, upload, calls);
    queue.mongodb = {
        collection: () => ({
            updateOne: async () => {
                throw new Error('mongo down');
            }
        })
    };

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-3', source, err => {
        assert.equal(err.message, 'mongo down');

        // Nothing may be written without a marker, and the handle nobody will end now is
        // released rather than left open.
        let order = calls.map(entry => `${entry.op} ${entry.name}`);
        assert.equal(order.indexOf('write upload'), -1);
        assert.ok(order.indexOf('destroy upload') >= 0);
        finishTest();
    });
});

test('a failed SMTP chunk write is taken apart here', (_t, finishTest) => {
    let state = { pending: [] };
    let upload = fakeUpload([], { writeError: new Error('disk full') });
    let { queue } = makeQueue(state, upload);

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-err', source, err => {
        assert.equal(err.message, 'disk full');
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('a client that hangs up is an outcome, not a storage failure', (_t, finishTest) => {
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls);
    let { queue } = makeQueue(state, upload, calls);
    let logged = captureLog();

    let source = new PassThrough();
    queue.store('msg-4', source, err => {
        logged.restore();
        assert.equal(err.name, 'ClientDisconnect');

        // No error level, and so no failure code either: on a busy receiver this is routine, and
        // that is the channel real storage faults are alerted on.
        assert.equal(logged.entries.filter(entry => entry.level === 'error').length, 0);
        assert.ok(logged.entries.some(entry => entry.args.indexOf('%s ABORTED %s') >= 0));

        // It hung up before its marker was acknowledged, so nothing reached the upload and only
        // the marker is removed, here rather than through the master.
        assert.deepEqual(queue.removed, []);
        assert.ok(!calls.some(entry => entry.op === 'write' || entry.op === 'deleteMany'));
        assert.equal(state.pending.length, 0);
        finishTest();
    });

    source.write('partial body');
    let abort = new Error('Client disconnected before the message was complete');
    abort.name = 'ClientDisconnect';
    source.emit('error', abort);
});

test('a real stream failure still reports itself', (_t, finishTest) => {
    let state = { pending: [] };
    let upload = fakeUpload([]);
    let { queue } = makeQueue(state, upload);
    let logged = captureLog();

    let source = new PassThrough();
    queue.store('msg-5', source, err => {
        logged.restore();
        assert.equal(err.message, 'socket hang up');
        assert.ok(logged.entries.some(entry => entry.level === 'error' && entry.args.indexOf('%s STREAMERR %s') >= 0));
        finishTest();
    });

    source.write('partial body');
    source.emit('error', new Error('socket hang up'));
});

// The heartbeat runs on an interval, so the interval is what the test drives: replacing
// setInterval keeps it instant and needs no timer library.
function captureTimers() {
    let handles = [];
    let originals = { setInterval: global.setInterval, clearInterval: global.clearInterval };

    global.setInterval = fn => {
        let handle = { fn, cleared: false, unref: () => handle };
        handles.push(handle);
        return handle;
    };
    global.clearInterval = handle => {
        if (handle) {
            handle.cleared = true;
        }
    };

    return {
        tick: () => handles.filter(handle => !handle.cleared).forEach(handle => handle.fn()),
        restore: () => Object.assign(global, originals)
    };
}

test('a source that dies while the marker is being written leaves no heartbeat behind', (_t, finishTest) => {
    // The two race: the error handler stops a heartbeat that the marker write has not started yet,
    // and the write then starts one with nobody left to claim it. A timer nobody owns goes on
    // renewing a marker for an upload that ended, which is the one state the collector cannot see
    // past.
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls);
    let { queue } = makeQueue(state, upload, calls);
    let timers = captureTimers();

    let source = new PassThrough();
    let real = queue.mongodb.collection;
    queue.mongodb.collection = name => {
        let collection = real(name);
        return Object.assign({}, collection, {
            updateOne(query, update, opts, cb) {
                // The client goes away while Mongo is still acknowledging the marker.
                source.emit('error', Object.assign(new Error('gone'), { name: 'ClientDisconnect' }));
                return collection.updateOne(query, update, opts, cb);
            }
        });
    };

    source.write('partial body');

    queue.store('msg-race', source, () => {
        setImmediate(() => {
            let written = calls.filter(entry => entry.op === 'updateOne').length;

            timers.tick();
            timers.tick();
            timers.restore();

            setImmediate(() => {
                assert.equal(calls.filter(entry => entry.op === 'updateOne').length, written);
                assert.equal(gridfsPending.HEARTBEAT_INTERVAL > 0, true);
                finishTest();
            });
        });
    });
});

test('a claimed SMTP upload cannot report storage success', (_t, finishTest) => {
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls);
    let { queue } = makeQueue(state, upload, calls);
    let source = new PassThrough();
    queue.store('lost', source, err => {
        assert.ok(err);
        assert.equal(state.pending[0].collecting, 'collector');
        finishTest();
    });
    setImmediate(() => {
        state.pending[0].collecting = 'collector';
        source.end('body');
    });
});

test('source failure still returns when deleting the refused SMTP chunks fails', (_t, finishTest) => {
    let state = { pending: [] };
    let upload = fakeUpload([]);
    let { queue } = makeQueue(state, upload);
    let collection = queue.mongodb.collection;
    queue.mongodb.collection = name =>
        name === GFS + '.chunks'
            ? {
                  deleteMany: async () => {
                      throw new Error('storage failed');
                  }
              }
            : collection(name);
    let source = new PassThrough();
    let failure = Object.assign(new Error('client went away'), { name: 'ClientDisconnect' });
    let timeout = setTimeout(() => finishTest(new Error('store callback never returned')), 1000);
    queue.store('1', source, err => {
        clearTimeout(timeout);
        assert.equal(err, failure);
        assert.equal(state.pending.length, 1);
        assert.equal(state.pending[0].state, 'deleting');
        finishTest();
    });
    setImmediate(() => source.emit('error', failure));
});

test('queueing an SMTP upload removes its marker and ends its heartbeat', (_t, finishTest) => {
    let filesId = new ObjectId();
    let state = { pending: [] };
    let calls = [];
    let upload = fakeUpload(calls, { id: filesId });
    let { queue } = makeQueue(state, upload, calls);
    let timers = captureTimers();
    let source = new PassThrough();
    source.end('body');
    queue.store('queued', source, err => {
        assert.ifError(err);
        queue.clearPending(filesId, err => {
            assert.ifError(err);
            assert.equal(state.pending.length, 0);
            let updates = calls.filter(call => call.op === 'updateOne').length;
            timers.tick();
            assert.equal(calls.filter(call => call.op === 'updateOne').length, updates);
            timers.restore();
            finishTest();
        });
    });
});
