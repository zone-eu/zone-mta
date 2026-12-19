'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const restify = require('restify');
const ByteCounter = require('./byte-counter');
const Headers = require('@zone-eu/mailsplit').Headers;
const MailDrop = require('./mail-drop');
const plugins = require('./plugins');
const readiness = require('./readiness');
const db = require('./db');
const { toBoolean, toText } = require('./config-values');
const Blacklist = require('./blacklist');
const MailComposer = require('nodemailer/lib/mail-composer');
const LeWindows = require('nodemailer/lib/mime-node/le-windows');
const util = require('util');
const internalCounters = require('./counters');
const addressTools = require('./address-tools');
const promClient = require('prom-client');
const ObjectId = require('mongodb').ObjectId;
const { gelfCode, emitGelf } = require('./log-gelf');
const crypto = require('crypto');
const fs = require('fs');
const pathlib = require('path');
const yaml = require('js-yaml');
const packageData = require('../package.json');

const lastBounces = [];

const apiSpec = yaml.load(fs.readFileSync(pathlib.join(__dirname, '..', 'openapi.yaml'), 'utf8'));
apiSpec.info.version = packageData.version;
const apiSpecYaml = yaml.dump(apiSpec);
const apiSpecJson = JSON.stringify(apiSpec);

// RapiDoc, a browser ES module, reads the spec from /openapi.yaml
const DOCS_PAGE = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>ZoneMTA API</title>
<script type="module" src="/docs/rapidoc-min.js"></script>
</head>
<body>
<rapi-doc spec-url="/openapi.yaml" render-style="read" show-header="false" allow-authentication="true"></rapi-doc>
</body>
</html>
`;

// An api:mail hook that refuses a message on purpose carries its own status, the same way an SMTP
// reject carries responseCode - a plugin that sheds load needs to answer 429 or 503, and a plugin
// that validates needs a 4xx. Without a status the error is ours rather than a decision, so it
// stays a generic 500 and the message is not passed on to the caller.
function sendHookError(res, err) {
    let code = Number(err.responseCode);
    if (!Number.isInteger(code) || code < 400 || code > 599) {
        return res.json(500, {
            error: 'Failed to queue message'
        });
    }
    return res.json(code, {
        error: err.message
    });
}

// The blacklist filter and the `all` flag from the query or a JSON body
function blacklistParams(req) {
    let value = key => (req.query && req.query[key] !== undefined ? req.query[key] : req.params && req.params[key]);
    let params = {};
    for (let key of Blacklist.FILTER_FIELDS) {
        params[key] = value(key);
    }
    if (typeof params.domain === 'string' && params.domain.trim()) {
        params.domain = addressTools.normalizeDomain(params.domain.trim());
    }
    return { params, all: toBoolean(value('all'), false) };
}

// Answers a blacklist error: a bad filter is the caller's mistake, anything else a database error
function sendBlacklistError(res, err) {
    if (err.code === 'InvalidFilter' || err.code === 'NoFilter') {
        return res.json(400, { error: err.message });
    }
    res.json(500, { error: 'Database error: ' + err.message });
}

// The API credentials, separate from api.user/api.pass that only serve the /test-auth example.
// Read on every request, so a config reload applies at once.
function basicAuthConfig() {
    let settings = config.api.basicAuth;
    if (!settings || typeof settings !== 'object') {
        return { enabled: false };
    }
    return { enabled: toBoolean(settings.enabled, false), user: toText(settings.user), pass: toText(settings.pass) };
}

function sameSecret(given, expected) {
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(expected).digest());
}

// Probes and the API description are reached without credentials. They show no mail or configuration data.
const OPEN_ROUTES = new Set(['/health', '/ready', '/openapi.yaml', '/openapi.json', '/docs', '/docs/rapidoc-min.js']);

// HTTP Basic Auth for every route but the probes when api.basicAuth.enabled is set. Fails closed:
// with no credentials configured nothing gets in.
function checkBasicAuth(req, res, next) {
    let settings = basicAuthConfig();
    if (!settings.enabled || OPEN_ROUTES.has(req.path())) {
        return next();
    }
    let basic = req.authorization && req.authorization.basic;
    let authorized =
        !!basic &&
        !!settings.user &&
        !!settings.pass &&
        // both compared every time, so the answer takes as long whichever is wrong
        [sameSecret(String(basic.username || ''), settings.user), sameSecret(String(basic.password || ''), settings.pass)].every(Boolean);
    if (!authorized) {
        res.statusCode = 401;
        res.setHeader('WWW-Authenticate', 'Basic realm="ZoneMTA API"');
        res.json({ error: 'Authentication required' });
        return next(false);
    }
    next();
}

// A route handler that throws answers 500 instead of taking the whole MTA down. Wraps the handlers
// as routes are registered, plugin routes included. Restify's own handleUncaughtExceptions uses
// domains, which would slow down every async operation in the master process, the queue server
// included, once the first request arrives.
function guardRoutes(server) {
    let guard = handler => {
        if (typeof handler !== 'function' || handler.length !== 3) {
            return handler;
        }
        return (req, res, next) => {
            try {
                return handler(req, res, next);
            } catch (err) {
                log.error('API', 'Request %s %s failed. %s', req.method, req.url, err && err.stack ? err.stack : err);
                if (!res.headersSent) {
                    res.json(500, { error: 'Internal server error' });
                }
                return next(false);
            }
        };
    };
    for (let method of ['get', 'post', 'put', 'patch', 'del', 'head', 'opts']) {
        let register = server[method].bind(server);
        server[method] = (route, ...handlers) => register(route, ...handlers.map(guard));
    }
}

class APIServer {
    constructor() {
        this.queue = false;
        this.closing = false;
        this.maildrop = new MailDrop();
        this.createServer();
    }

    setQueue(queue) {
        this.queue = this.maildrop.queue = queue;
    }

    createServer() {
        this.server = restify.createServer();
        guardRoutes(this.server);

        this.server.use(restify.plugins.authorizationParser());
        // before the query and body parsers, so an unauthenticated request is never parsed or written to disk
        this.server.use(checkBasicAuth);
        this.server.use(restify.plugins.queryParser());
        this.server.use(restify.plugins.gzipResponse());
        this.server.use(
            restify.plugins.bodyParser({
                maxBodySize: config.api.maxBodySize,
                mapParams: true
            })
        );

        this.server.pre((request, response, next) => {
            log.verbose('HTTP', request.url);
            next();
        });

        this.setupRoutes();
    }

    start(callback) {
        // a setting this code does not understand must not leave the API open without a word
        let rawAuth = config.api.basicAuth;
        if (rawAuth && (typeof rawAuth !== 'object' || (toBoolean(rawAuth.enabled, null) === null && rawAuth.enabled !== undefined))) {
            return setImmediate(() => callback(new Error('api.basicAuth must be { enabled, user, pass }')));
        }
        let basicAuth = basicAuthConfig();
        if (basicAuth.enabled && (!basicAuth.user || !basicAuth.pass)) {
            return setImmediate(() => callback(new Error('api.basicAuth.enabled needs api.basicAuth.user and api.basicAuth.pass')));
        }

        let returned = false;
        this.server.once('error', err => {
            if (returned) {
                return log.error('API', err);
            }
            returned = true;
            return callback(err);
        });

        this.server.listen(config.api.port, config.api.host, () => {
            if (returned) {
                return this.server.close();
            }
            returned = true;
            callback(null, true);
        });
    }

    close(callback) {
        this.closing = true;
        this.server.close(callback);
    }

    setupRoutes() {
        this.server.get('/health', (req, res, next) => {
            res.json(200, { status: 'ok' });
            return next();
        });

        this.server.get('/ready', (req, res, next) => {
            if (!this.queue) {
                res.json(503, { status: 'starting' });
                return next();
            }
            // a lost database connection means mail can not be queued
            let components = db.connectionProblems().concat(readiness.notReady());
            if (components.length) {
                res.json(503, { status: 'not ready', components });
                return next();
            }
            res.json(200, { status: 'ok' });
            return next();
        });

        // Example handler for authentication. You should probably override it
        // with the config.plugins['core/http-auth'].url option
        this.server.get('/test-auth', (req, res, next) => {
            let time = new Date().toISOString();

            const basic = req.authorization && req.authorization.basic;
            if (!basic || req.username !== config.api.user || basic.password !== config.api.pass) {
                res.statusCode = 401;
                res.setHeader('WWW-Authenticate', 'Basic realm="Secure Area"');
                return res.json({
                    time,
                    error: 'Authentication required'
                });
            }

            // the actual response does not matter as long as it's 2xx range
            res.json({
                user: req.username,
                time
            });

            next();
        });

        // Example handler for bounce notifications. You should probably override it
        // with the config.plugins['core/http-bounce'].url option and send the bounce notification to somewhere else
        this.server.post('/report-bounce', (req, res, next) => {
            res.send(202, req.params.id);
            lastBounces.push({
                id: req.params.id,
                to: req.params.to,
                returnPath: req.params.returnPath,
                seq: req.params.seq,
                category: req.params.category,
                time: req.params.time,
                response: req.params.response,
                fbl: req.params.fbl
            });
            if (lastBounces.length > 150) {
                lastBounces.splice(100);
            }
            return next();
        });

        // Information about last bounces reported to the example handler
        this.server.get('/bounces', (req, res, next) => {
            res.json(200, {
                bounces: lastBounces
            });
            return next();
        });

        // POST message = Nodemailer mail structure
        this.server.post('/send', (req, res, next) => {
            if (!config.api.maildrop) {
                res.json(404, {
                    error: 'Requested service not found'
                });
                return next();
            }

            let data = req.body || {};

            data.disableFileAccess = true;
            data.disableUrlAccess = true;
            let mail = new MailComposer(data).compile();

            let envelope = mail.getEnvelope();
            envelope.id = this.queue.seqIndex.get();
            envelope.interface = 'api';
            envelope.origin = req.header('X-Originating-IP', false);
            envelope.transtype = 'HTTP';
            envelope.time = Date.now();
            envelope.user = req.header('X-Authenticated-User', false);

            let session = {
                remoteAddress: req.connection.remoteAddress,
                transmissionType: 'HTTP',
                user: envelope.user
            };

            plugins.handler.runHooks('api:mail', [envelope, session], err => {
                if (err) {
                    sendHookError(res, err);
                    return next();
                }

                let sourceStream = mail.createReadStream();
                let transform = new LeWindows();

                sourceStream.pipe(transform);
                sourceStream.once('error', err => transform.emit('error', err));

                this.maildrop.add(envelope, transform, (err, response) => {
                    if (err) {
                        if (err.name === 'SMTPResponse') {
                            return res.json(200, {
                                message: err.message
                            });
                        }
                        if (err.name === 'IntakeTimeout') {
                            res.json(503, {
                                error: err.message
                            });
                            return next();
                        }
                        res.json(500, {
                            error: 'Failed to queue message'
                        });
                    } else {
                        res.json(200, {
                            id: envelope.id,
                            from: envelope.from,
                            to: envelope.to,
                            response
                        });
                    }
                    next();
                });
            });
        });

        // POST message = Raw eml
        this.server.post('/send-raw', (req, res, next) => {
            if (!config.api.maildrop) {
                res.json(404, {
                    error: 'Requested service not found'
                });
                return next();
            }

            let payload = req.body ? req.body : req;
            let envelope = {
                id: this.queue.seqIndex.get(),
                interface: 'api',
                origin: req.header('X-Originating-IP', false),
                transtype: 'HTTP',
                time: Date.now(),
                user: req.header('X-Authenticated-User', false),
                envelopeFromHeader: true
            };

            let session = {
                remoteAddress: req.connection.remoteAddress,
                transmissionType: 'HTTP',
                user: envelope.user
            };

            plugins.handler.runHooks('api:mail', [envelope, session], err => {
                if (err) {
                    sendHookError(res, err);
                    return next();
                }
                this.maildrop.add(envelope, payload, (err, response) => {
                    if (err) {
                        if (err.name === 'SMTPResponse') {
                            return res.json(200, {
                                message: err.message
                            });
                        }
                        if (err.name === 'IntakeTimeout') {
                            res.json(503, {
                                error: err.message
                            });
                            return next();
                        }
                        res.json(500, {
                            error: 'Failed to queue message'
                        });
                    } else {
                        res.json(200, {
                            id: envelope.id,
                            from: envelope.from,
                            to: envelope.to,
                            response
                        });
                    }
                    next();
                });
            });
        });

        this.server.put('/store/:id', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Queue not yet initialized'
                });
                return next();
            }

            let id = req.params.id;
            if (!id) {
                res.json(500, {
                    error: 'Missing Queue ID'
                });
                return next();
            }

            this.queue.store(id, req, (err, storedId, filesId) => {
                if (err) {
                    res.json(err.name === 'IntakeTimeout' ? 503 : 500, {
                        error: err.message
                    });
                    return next();
                }

                // Nothing queues what this endpoint stores, so the marker ends with the upload.
                // A marker left behind has the GC remove the body, so say so rather than 200.
                this.queue.clearPending(filesId, pendingErr => {
                    if (pendingErr) {
                        log.error('API', '%s stored but its marker could not be cleared, so it will be collected. %s', id, pendingErr.message);
                        res.json(500, {
                            error: pendingErr.message
                        });
                        return next();
                    }
                    res.json(200, {
                        success: true
                    });
                    next();
                });
            });
        });

        // `/zones` – list enabled zones
        // `/zones?includeDisabled=true` – list all zones, including disabled zones
        this.server.get('/zones', (req, res, next) => {
            let includeDisabledZones = /^(true|yes|1)/i.test(req.query.includeDisabled);
            let zones = Object.keys(config.zones)
                .filter(zone => config.zones[zone] && (includeDisabledZones || !config.zones[zone].disabled))
                .map(zone => ({
                    name: zone
                }))
                .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
            res.json(200, zones);
            next();
        });

        // general information about some zone
        this.server.get('/counter/:type/:zone', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            let zone = req.params.zone
                ? req.params.zone
                : Object.keys(config.zones)
                      .filter(zone => config.zones[zone] && !config.zones[zone].disabled)
                      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

            this.queue.count(zone, 'active', (err, active) => {
                if (err) {
                    res.json(500, {
                        error: err.message
                    });
                    return next();
                }
                this.queue.count(zone, 'deferred', (err, deferred) => {
                    if (err) {
                        res.json(500, {
                            error: err.message
                        });
                        return next();
                    }
                    res.json({
                        [req.params.type]: req.params.key || 'all',
                        active,
                        deferred
                    });
                    next();
                });
            });
        });

        // list queued recipients for a zone
        this.server.get('/queued/:type/:zone', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            let type = (req.params.type || '').toString().toLowerCase().trim();
            type = ['deferred', 'queued'].includes(type) ? type : 'queued';

            let sort;
            let sortKey = (req.query.sort || '').toString().trim().toLowerCase();
            let sortOrder;

            let start = Number((req.query.start || '').toString().trim()) || 0;
            let pageSize = Number((req.query.pageSize || '').toString().trim()) || 1000;

            if (start < 0) {
                start = 0;
            }

            if (start > 1000000000) {
                start = 1000000000;
            }

            if (pageSize < 0) {
                pageSize = 0;
            }

            if (pageSize > 1000) {
                pageSize = 1000;
            }

            switch ((req.query.order || '').toString().trim().toLowerCase()) {
                case 'asc':
                    sortOrder = 1;
                    break;
                case 'desc':
                default:
                    sortOrder = -1;
                    break;
            }

            switch (sortKey) {
                case 'created':
                case 'queued':
                    sort = {};
                    sort[sortKey] = sortOrder;
                    break;
                case 'id':
                default:
                    sort = { _id: sortOrder };
                    break;
            }

            this.queue.listQueued(req.params.zone, type, sort, start, pageSize, (err, list) => {
                if (err) {
                    res.json(500, {
                        error: err.message
                    });
                    return next();
                }

                res.json({
                    zone: req.params.zone || 'all',
                    type,
                    list
                });

                next();
            });
        });

        // Streams message contents
        this.server.get('/fetch/:id', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }
            this.queue.getMeta(req.params.id, (err, meta) => {
                if (err) {
                    res.json(500, {
                        error: err.message
                    });
                    return next();
                }
                if (!meta) {
                    res.json(404, {
                        error: 'Selected message does not exist'
                    });
                    return next();
                }

                let byteCounter = new ByteCounter();
                let source = this.queue.retrieve(req.params.id);
                source.once('error', err => {
                    log.error('FETCH', '%s LOADFAIL error="%s"', err.message);
                    emitGelf({
                        short_message: `${gelfCode('FETCH_LOAD_FAILED')} Failed to load message`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: 'FETCH',
                        _message_id: req.params.id,
                        _failure_msg: err.message
                    });
                    res.emit('error', err);
                });
                byteCounter.once('end', () => {
                    let stats = byteCounter.stats();
                    log.info(
                        'FETCH',
                        '%s LOADINFO %s',
                        req.params.id,
                        Object.keys(stats || {})
                            .map(key => key + '=' + stats[key])
                            .join(' ')
                    );
                });
                byteCounter.pipe(res);

                if ((req.query.body || '').toString().trim().toLowerCase() === 'yes') {
                    // stream only body
                    res.writeHead(200, {
                        'Content-Type': 'message/rfc822'
                    });
                    return source.pipe(byteCounter);
                }

                let headers = new Headers(meta.headers);
                res.writeHead(200, {
                    'Content-Type': 'message/rfc822'
                });

                byteCounter.write(headers.build());
                return source.pipe(byteCounter);
            });
        });

        // Returns message info in queue
        this.server.get('/message/:id', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }
            this.queue.getInfo(req.params.id, (err, info) => {
                if (err) {
                    res.json(500, {
                        error: err.message
                    });
                    return next();
                }
                if (!info) {
                    res.json(404, {
                        error: 'Selected message does not exist'
                    });
                    return next();
                }

                res.json(200, info);
                return next();
            });
        });

        // Deletes a message from the queue
        this.server.del('/message/:id/:seq', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }
            this.queue.remove(req.params.id, req.params.seq, err => {
                if (err) {
                    res.json(500, {
                        error: err.message
                    });
                    return next();
                }

                res.json(200, {
                    success: true
                });
                return next();
            });
        });

        // Sends a deferred message
        this.server.put('/message/:id/:seq', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }
            this.queue.update(
                req.params.id,
                req.params.seq,
                {
                    $set: {
                        queued: new Date()
                    }
                },
                err => {
                    if (err) {
                        res.json(500, {
                            error: err.message
                        });
                        return next();
                    }

                    res.json(200, {
                        success: true
                    });
                    return next();
                }
            );
        });

        // Lists blacklist entries of every instance, filtered by instanceId, address and domain
        this.server.get('/blacklist', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            Promise.resolve()
                .then(() => this.queue.blacklist.list(blacklistParams(req).params))
                .then(
                    list => {
                        res.json({
                            list
                        });
                        next();
                    },
                    err => {
                        sendBlacklistError(res, err);
                        next();
                    }
                );
        });

        // Deletes the blacklist entries that match the filter, every entry only with all=true
        this.server.del('/blacklist', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            let { params, all } = blacklistParams(req);
            Promise.resolve()
                .then(() => this.queue.blacklist.remove(params, { all }))
                .then(
                    deleted => {
                        res.json({
                            deleted
                        });
                        next();
                    },
                    err => {
                        sendBlacklistError(res, err);
                        next();
                    }
                );
        });

        // Returns message info in queue
        this.server.get('/internals', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            res.setHeader('content-type', 'text/plain; charset=utf-8');

            res.send(
                util.inspect(
                    {
                        caches: this.queue.cache.data,
                        defaultTtl: (this.queue.locks.defaultTtl = 10 * 60 * 1000),
                        locks: this.queue.locks.locks,
                        zones: this.queue.locks.zones,
                        lockOwners: this.queue.locks.lockOwners,
                        nextTtlCheck: this.queue.locks.nextTtlCheck || false,
                        counters: internalCounters.list()
                    },
                    false,
                    22
                )
            );

            return next();
        });

        // Returns message info in queue
        this.server.get('/internals/clear-counters', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            res.setHeader('content-type', 'text/plain; charset=utf-8');

            internalCounters.clear();

            res.send(
                util.inspect(
                    {
                        counters: internalCounters.list()
                    },
                    false,
                    22
                )
            );

            return next();
        });

        // list skipped domains for a zone
        this.server.get('/skipdomains/:zone', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            let skipDomains = this.queue.locks.listSkipDomains(req.params.zone);

            res.json({
                skipDomains
            });
            next();
        });

        // list queued recipients for a zone
        this.server.get('/suppressionlist', (req, res, next) => {
            if (!this.queue) {
                res.json(500, {
                    error: 'Service not yet started'
                });
                return next();
            }

            this.queue.mongodb
                .collection('suppressionlist')
                .find({})
                .sort({
                    created: -1
                })
                .toArray()
                .then(
                    suppressed => {
                        res.json({
                            suppressed: suppressed.map(entry => {
                                let result = {
                                    id: entry._id.toString(),
                                    created: entry.created
                                };
                                if (entry.address) {
                                    result.address = entry.address;
                                }
                                if (entry.domain) {
                                    result.domain = entry.domain;
                                }
                                return result;
                            })
                        });
                        next();
                    },
                    err => {
                        res.json(500, {
                            error: 'Database error: ' + err.message
                        });
                        return next();
                    }
                );
        });

        this.server.post('/suppressionlist', (req, res, next) => {
            let address = (req.params.address || '').trim().toLowerCase();
            let domain = (req.params.domain || '').trim().toLowerCase();

            let entry = {
                created: new Date()
            };

            if (address) {
                entry.address = addressTools.normalizeAddress(address);
            }

            if (domain) {
                entry.domain = addressTools.normalizeDomain(domain);
            }

            if (!address && !domain) {
                res.json({
                    error: 'No address or domain defined'
                });
                return next();
            }

            this.queue.mongodb
                .collection('suppressionlist')
                .insertOne(entry)
                .then(
                    result => {
                        res.json({
                            suppressed: {
                                id: result.insertedId,
                                address: entry.address,
                                domain: entry.domain
                            }
                        });
                        next();
                    },
                    err => {
                        res.json({
                            error: 'Database error: ' + err.message
                        });
                        return next();
                    }
                );
        });

        this.server.del('/suppressionlist', (req, res, next) => {
            let id = req.query.id || req.params.id;
            if (Array.isArray(id)) {
                res.json({
                    error: 'Only one entry ID can be deleted per request'
                });
                return next();
            }
            id = typeof id === 'string' ? id.trim().toLowerCase() : '';
            if (!/^[a-f0-9]{24}$/.test(id)) {
                res.json({
                    error: 'Invalid entry ID'
                });
                return next();
            }

            this.queue.mongodb
                .collection('suppressionlist')
                .deleteOne({ _id: new ObjectId(id) })
                .then(
                    () => {
                        res.json({
                            deleted: id
                        });
                        next();
                    },
                    err => {
                        res.json({
                            error: 'Database error: ' + err.message
                        });
                        return next();
                    }
                );
        });

        this.server.get('/openapi.yaml', (req, res, next) => {
            res.writeHead(200, { 'Content-Type': 'application/yaml; charset=utf-8' });
            res.end(apiSpecYaml);
            return next();
        });

        this.server.get('/openapi.json', (req, res, next) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(apiSpecJson);
            return next();
        });

        if (toBoolean(config.api.docs && config.api.docs.enabled, false)) {
            this.setupDocs();
        }

        this.server.get('/metrics', async (req, res) => {
            res.setHeader('Content-Type', promClient.register.contentType);
            await promClient.register
                .metrics()
                .then(metrics => res.send(metrics))
                .catch(err => {
                    log.error('API', err);
                    try {
                        res.statusCode = 500;
                        res.end('error: ' + err.message);
                    } catch (e) {
                        // ignore
                    }
                });
        });
    }

    // The docs page, set up when the API is created. RapiDoc runs in the browser, the API only
    // serves its file
    setupDocs() {
        let script = require.resolve('rapidoc');

        this.server.get('/docs', (req, res, next) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(DOCS_PAGE);
            return next();
        });

        this.server.get('/docs/rapidoc-min.js', (req, res, next) => {
            let source = fs.createReadStream(script);
            source.once('error', err => {
                log.error('API', 'Failed to serve %s. %s', script, err.message);
                if (!res.headersSent) {
                    res.json(500, { error: 'Internal server error' });
                } else {
                    res.destroy();
                }
                next();
            });
            source.once('open', () => {
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                source.pipe(res);
                source.once('end', () => next());
            });
        });
    }
}

module.exports = APIServer;
