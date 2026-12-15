'use strict';

const os = require('os');
const promClient = require('prom-client');
const LatencyTracker = require('./latency-tracker');

// Write commands an accepted message is made of. A slow read does not mean mail cannot be queued.
const WRITE_COMMANDS = new Set(['insert', 'update', 'delete', 'findAndModify']);
const WRITABLE_SERVER_TYPES = new Set(['Standalone', 'RSPrimary', 'Mongos', 'LoadBalancer']);

// Owned by the plugin: the master exports them from the default registry, a forked SMTP process
// relays its updates by metric name over COUNTMETRICS
const gateGauge = new promClient.Gauge({
    name: 'zonemta_intake_gate_shedding',
    help: '1 while this process refuses intake because MongoDB writes are too slow',
    // 0/1 per process, so processes must not share a series
    labelNames: ['surface', 'enforce', 'pid']
});

const shedCounter = new promClient.Counter({
    name: 'zonemta_intake_gate_shed_total',
    help: 'Intake refused by the MongoDB latency gate, by surface',
    labelNames: ['surface', 'enforce']
});

const METRICS = { [gateGauge.name]: gateGauge, [shedCounter.name]: shedCounter };

const DEFAULTS = {
    enforce: true,
    thresholdMs: 1000,
    releaseMs: 150,
    tripForMs: 5000,
    releaseForMs: 5000,
    minSamples: 5,
    // Also bounds how precisely tripForMs and releaseForMs are measured
    evaluateIntervalMs: 500,
    // The average is ignored once no write has completed for this long. While refusing only the
    // probe keeps it fresh, so this must stay well above probeIntervalMs
    windowMs: 10000,
    // Weight of the newest write in the average: higher follows changes faster and jumps on single slow writes
    alpha: 0.3,
    responseCode: 421,
    message: '4.3.2 Service busy, try again later',
    apiStatusCode: 503,
    apiMessage: 'Service busy, try again later',
    apiRetryAfterSeconds: 30,
    probeIntervalMs: 1000,
    probeCollection: 'intake-probe',
    interfaces: ['feeder']
};

module.exports.title = 'MongoDB Latency Intake Guard';
module.exports.init = function (app, done) {
    // Intake is SMTP in 'receiver' and the API in 'main', so enabled: true is safe
    const surface = { receiver: 'smtp', main: 'api' }[app.manager && app.manager.context];
    if (!surface) {
        return done();
    }

    const num = (key, min) => {
        let value = Number(app.config[key]);
        return Number.isFinite(value) && value >= (min === undefined ? 0 : min) ? value : DEFAULTS[key];
    };
    const str = key => (typeof app.config[key] === 'string' && app.config[key] ? app.config[key] : DEFAULTS[key]);

    const config = {
        enforce: app.config.enforce !== false,
        thresholdMs: num('thresholdMs', 1),
        releaseMs: num('releaseMs'),
        tripForMs: num('tripForMs'),
        releaseForMs: num('releaseForMs'),
        minSamples: num('minSamples'),
        evaluateIntervalMs: num('evaluateIntervalMs', 50),
        windowMs: num('windowMs', 1),
        alpha: num('alpha', 0.01),
        responseCode: num('responseCode', 400),
        message: str('message'),
        apiStatusCode: num('apiStatusCode', 400),
        apiMessage: str('apiMessage'),
        apiRetryAfterSeconds: num('apiRetryAfterSeconds', 1),
        probeIntervalMs: num('probeIntervalMs', 100),
        probeCollection: str('probeCollection'),
        interfaces: [].concat(app.config.interfaces || DEFAULTS.interfaces)
    };

    if (config.alpha > 1) {
        app.logger.warn('MongoLatencyGuard', 'alpha must be at most 1, using %s', DEFAULTS.alpha);
        config.alpha = DEFAULTS.alpha;
    }

    // Equal marks would release on the same reading that trips the gate
    if (config.releaseMs >= config.thresholdMs) {
        config.releaseMs = Math.floor(config.thresholdMs / 2);
        app.logger.warn('MongoLatencyGuard', 'releaseMs must be below thresholdMs, using %sms', config.releaseMs);
    }

    const tracker = new LatencyTracker({ windowMs: config.windowMs, alpha: config.alpha });

    // A forked SMTP process gets a RemoteQueue, whose sendCommand reaches the master
    const queue = typeof app.getQueue === 'function' ? app.getQueue() : null;
    const relay = queue && typeof queue.sendCommand === 'function' ? queue.sendCommand.bind(queue) : null;
    const enforceLabel = config.enforce ? '1' : '0';
    const pid = String(process.pid);

    function report(name, func, labels, value) {
        if (relay) {
            let payload = { cmd: 'COUNTMETRICS', metric: name, func, labels };
            if (typeof value === 'number') {
                payload.value = value;
            }
            return relay(payload, () => false);
        }
        if (typeof value === 'number') {
            return METRICS[name][func](labels, value);
        }
        return METRICS[name][func](labels);
    }

    function setShedding(shedding) {
        report(gateGauge.name, 'set', { surface, enforce: enforceLabel, pid }, shedding ? 1 : 0);
    }

    // requestId is per client, and a process can hold several when dbs.* point to other servers
    const unwritable = new Set();
    let clientSeq = 0;
    let unmonitored = 0;
    const clients = new Set([app.db.mongoclient, app.db.gridfs, app.db.users, app.db.senderDb].map(db => db && (db.client || db)).filter(Boolean));
    clients.forEach(client => {
        let tag = ++clientSeq;
        let key = event => tag + ':' + event.requestId;

        // The driver copies this flag into every connection it opens, so it has to be set at connect
        if (!client.monitorCommands) {
            unmonitored++;
        }

        client.on('commandStarted', event => {
            if (WRITE_COMMANDS.has(event.commandName)) {
                tracker.begin(key(event));
            }
        });
        let finish = event => {
            if (WRITE_COMMANDS.has(event.commandName)) {
                tracker.end(key(event));
            }
        };
        client.on('commandSucceeded', finish);
        client.on('commandFailed', finish);

        client.on('topologyDescriptionChanged', event => {
            let servers = (event && event.newDescription && event.newDescription.servers) || new Map();
            let writable = false;
            servers.forEach(description => {
                if (description && WRITABLE_SERVER_TYPES.has(description.type)) {
                    writable = true;
                }
            });
            if (writable) {
                unwritable.delete(tag);
            } else {
                unwritable.add(tag);
            }
            tracker.setWritable(!unwritable.size);
        });
    });

    if (unmonitored) {
        app.logger.warn('MongoLatencyGuard', 'monitorCommands is not enabled in dbs.contextMongoOptions for this process, write latency is not measured');
    }

    let shedding = false;
    let overSince = 0;
    let underSince = 0;
    let shedCount = 0;
    let probeInFlight = false;
    let probeFailed = false;
    let probeReady = false;
    let lastProbeAt = 0;
    const probeHost = os.hostname();

    // Capped, so the probe needs no cleanup and cannot grow
    async function ensureProbeCollection(db) {
        if (probeReady) {
            return;
        }
        try {
            await db.createCollection(config.probeCollection, { capped: true, size: 65536, max: 256 });
        } catch (err) {
            // NamespaceExists
            if (err.code !== 48) {
                throw err;
            }
            let [existing] = await db.listCollections({ name: config.probeCollection }).toArray();
            if (existing && !(existing.options && existing.options.capped)) {
                app.logger.error(
                    'MongoLatencyGuard',
                    'Probe collection %s is not capped and grows with every probe, drop it to recreate it',
                    config.probeCollection
                );
            }
        }
        probeReady = true;
    }

    // While shedding, intake writes nothing, so without a probe the signal goes stale and the gate
    // releases because it stopped looking. An insert, because that is what a message is made of.
    function probe(now) {
        let db = app.db.senderDb;
        if (!db || probeInFlight || now - lastProbeAt < config.probeIntervalMs) {
            return;
        }
        probeInFlight = true;
        lastProbeAt = now;
        ensureProbeCollection(db)
            .then(() => db.collection(config.probeCollection).insertOne({ at: new Date(), host: probeHost, pid: process.pid }))
            .then(
                () => {
                    probeFailed = false;
                },
                err => {
                    probeFailed = true;
                    app.logger.warn('MongoLatencyGuard', 'Probe write failed: %s', err.message);
                }
            )
            .finally(() => {
                probeInFlight = false;
            });
    }

    // Too little evidence never trips the gate: an idle process has nothing to protect
    function trippable(snapshot) {
        return !snapshot.writable || snapshot.samples >= config.minSamples || snapshot.inflightMs >= config.thresholdMs;
    }

    function evaluate() {
        let now = Date.now();
        let snapshot = tracker.snapshot(now);
        let slow = snapshot.signalMs >= config.thresholdMs || probeFailed || !snapshot.writable;

        if (!shedding) {
            if (!slow || !trippable(snapshot)) {
                overSince = 0;
                return snapshot;
            }
            overSince = overSince || now;
            if (now - overSince >= config.tripForMs) {
                shedding = true;
                underSince = 0;
                lastProbeAt = 0;
                // A dropped probe collection is recreated uncapped by the next insert
                probeReady = false;
                app.logger.warn(
                    'MongoLatencyGuard',
                    'SHEDDING enforce=%s signal=%sms ewma=%sms inflight=%sms unwritable=%sms samples=%s threshold=%sms',
                    config.enforce,
                    snapshot.signalMs,
                    snapshot.ewmaMs,
                    snapshot.inflightMs,
                    snapshot.unwritableMs,
                    snapshot.samples,
                    config.thresholdMs
                );
                setShedding(true);
            }
            return snapshot;
        }

        probe(now);

        if (slow || snapshot.signalMs >= config.releaseMs) {
            underSince = 0;
            return snapshot;
        }
        underSince = underSince || now;
        if (now - underSince >= config.releaseForMs) {
            shedding = false;
            overSince = 0;
            app.logger.info('MongoLatencyGuard', 'RESUMED enforce=%s signal=%sms shed=%s', config.enforce, snapshot.signalMs, shedCount);
            setShedding(false);
            shedCount = 0;
        }
        return snapshot;
    }

    // Advances with no traffic too: once shedding, refused connections produce no writes
    let timer = setInterval(evaluate, config.evaluateIntervalMs);
    timer.unref();

    setShedding(false);

    // Returns false to let the caller through, including when only observing
    function refuse(surface, describe) {
        let snapshot = evaluate();
        if (!shedding) {
            return false;
        }
        shedCount++;
        report(shedCounter.name, 'inc', { surface, enforce: enforceLabel });
        if (!config.enforce) {
            app.logger.info('MongoLatencyGuard', 'WOULDSHED surface=%s %s signal=%sms', surface, describe, snapshot.signalMs);
            return false;
        }
        app.logger.info('MongoLatencyGuard', 'SHED surface=%s %s signal=%sms', surface, describe, snapshot.signalMs);
        return true;
    }

    if (surface === 'smtp') {
        app.addHook('smtp:connect', (session, next) => {
            if (!config.interfaces.includes(session.interface) && !config.interfaces.includes('*')) {
                return next();
            }
            if (!refuse('smtp', 'session=' + session.id + ' src=' + session.remoteAddress)) {
                return next();
            }
            // Sent in place of the 220 greeting
            let err = new Error(config.message);
            err.responseCode = config.responseCode;
            return next(err);
        });
    } else {
        app.addHook('api:mail', (envelope, session, next) => {
            if (!refuse('api', 'id=' + envelope.id)) {
                return next();
            }
            let err = new Error(config.apiMessage);
            err.responseCode = config.apiStatusCode;
            err.retryAfter = config.apiRetryAfterSeconds;
            return next(err);
        });
    }

    app.logger.info(
        'MongoLatencyGuard',
        'enforce=%s threshold=%sms release=%sms tripFor=%sms releaseFor=%sms interfaces=%s',
        config.enforce,
        config.thresholdMs,
        config.releaseMs,
        config.tripForMs,
        config.releaseForMs,
        config.interfaces.join(',')
    );

    done();
};
