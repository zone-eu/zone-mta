'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const plugins = require('./plugins');
const queueDefaults = require('../config/default').queue;
const fs = require('fs');
const path = require('path');
const { gelfCode, emitGelf } = require('./log-gelf');
const { exitAfterFlush } = require('./process-exit');
const { toInteger } = require('./config-values');
const DEFAULT_BOUNCES_FILE = path.join(__dirname, '..', 'config', 'bounces.txt');

function reloadBounces() {
    let body;
    let bouncesFile = config.bouncesFile || DEFAULT_BOUNCES_FILE;

    try {
        body = fs.readFileSync(bouncesFile, 'utf-8');
    } catch (E) {
        log.error('Bounces/' + process.pid, 'Could not load bounce rules. %s', E.message);
        emitGelf({
            short_message: `${gelfCode('BOUNCE_RULES_LOAD_FAILED')} Could not load bounce rules`,
            full_message: E && E.stack ? E.stack : undefined,
            _logger: 'Bounces/' + process.pid,
            _file: bouncesFile,
            _error: E.message
        });
        if (module.exports.rules && module.exports.rules.length) {
            return;
        }
        return exitAfterFlush(1);
    }

    // Parse defined rules into an array of bounce rules
    module.exports.rules = body
        .split(/\r?\n/)
        .map((line, nr) => {
            line = line.trim();

            if (!line || line.charAt(0) === '#') {
                return false;
            }

            let parts = line.split(',');
            let re;

            try {
                re = new RegExp(parts[0], 'im');
            } catch (E) {
                log.error('Bounces/' + process.pid, 'Invalid bounce rule regex /%s/ on line %s', parts[0], nr + 1);
                emitGelf({
                    short_message: `${gelfCode('BOUNCE_RULE_REGEX_INVALID')} Invalid bounce rule regex`,
                    _stack: E && E.stack ? E.stack : undefined,
                    _logger: 'Bounces/' + process.pid,
                    _pattern: parts[0],
                    _line: nr + 1,
                    _failure_msg: E.message
                });
            }

            return {
                re,
                action: parts[1],
                category: parts[2],
                message: parts.slice(3).join(','),
                line: nr + 1
            };
        })
        .filter(rule => rule && rule.re);
    log.verbose('Bounces/' + process.pid, 'Loaded %s bounce rules', module.exports.rules.length);
}

module.exports.reloadBounces = reloadBounces;

module.exports.formatSMTPResponse = formatSMTPResponse;

module.exports.check = (input, category) => {
    let str = formatSMTPResponse(input);
    if (!str) {
        return {
            action: 'reject',
            message: 'Unknown',
            category: category || 'other',
            code: 0,
            status: false
        };
    }

    let parts = str.substr(0, 100).split(/[-\s]+/);
    let code = Number(parts[0]) || 0;
    let status = /^(\d+\.)+\d+$/.test(parts[1]) ? parts[1] : false;

    switch (category) {
        case 'dns':
            if (code && code > 500) {
                break;
            }
            return {
                action: 'defer',
                message: str.replace(/^[\d.\s]+/, ''),
                category,
                code,
                status
            };
    }

    for (let i = 0, len = module.exports.rules.length; i < len; i++) {
        if (module.exports.rules[i].re.test(str)) {
            return {
                action: module.exports.rules[i].action,
                message: module.exports.rules[i].message,
                category: module.exports.rules[i].category,
                code,
                status,
                line: module.exports.rules[i].line
            };
        }
    }

    // no idea, just reject
    return {
        action: 'reject',
        message: 'Unknown',
        code,
        status
    };
};

// how long the bounce of a failed delivery is retried before the delivery is dropped without one
module.exports.getBounceRetryTime = value => toInteger(value, queueDefaults.bounceRetryTime);

// true once a delivery marked as failed at marker.time has run out of bounceRetryTime
module.exports.bounceRetryExpired = (marker, bounceRetryTime) =>
    !!(marker && marker.time) && Date.now() - marker.time >= module.exports.getBounceRetryTime(bounceRetryTime);

// Logs a delivery that is removed because its bounce could not be queued within bounceRetryTime
module.exports.logBounceDropped = (logName, delivery, marker, err) => {
    log.info(
        logName,
        '%s.%s DROPPED Bounce could not be queued since %s, removing the delivery without one%s',
        delivery.id,
        delivery.seq,
        new Date(marker.time).toISOString(),
        err ? '. ' + err.message : ''
    );
    plugins.handler.remotelog(delivery.id, delivery.seq, 'DELETED', { reason: 'Bounce could not be queued within bounceRetryTime' });
};

// Headers of a message that asks for no non-delivery report: an automatic message (RFC 3834,
// any Auto-Submitted value but "no"), Microsoft's X-Auto-Response-Suppress with All or NDR, and an
// auto-reply's Precedence. Bulk and list mail still gets bounces.
const NO_BOUNCE_HEADERS = [
    ['X-Auto-Response-Suppress', value => /\b(all|ndr)\b/i.test(value)],
    ['Auto-Submitted', value => !/^\s*no\s*(;|$)/i.test(value)],
    ['Precedence', value => /^\s*auto[-_]?reply\s*$/i.test(value)]
];

module.exports.canSendBounce = (delivery, options) => {
    options = options || {};
    let logName = options.logName || 'Bounce';

    if (delivery.skipBounce) {
        log.info(
            logName,
            'id=%s %s.%s SKIPBOUNCE Skip bounce to %s as defined by routing',
            delivery.sessionId,
            delivery.id,
            delivery.seq,
            delivery.from || '<>'
        );
        return false;
    }

    if (/^mailer-daemon@/i.test(delivery.from) || !delivery.from) {
        log.info(
            logName,
            'id=%s %s.%s SKIPBOUNCE Skip bounce to %s due to envelope (MAIL FROM=%s)',
            delivery.sessionId,
            delivery.id,
            delivery.seq,
            delivery.from || '<>',
            JSON.stringify(delivery.from || '')
                .replace(/"/g, '')
                .trim() || '<>'
        );
        return false;
    }

    for (let [name, suppresses] of NO_BOUNCE_HEADERS) {
        let value = delivery.headers.getFirst(name);
        if (value && suppresses(value)) {
            log.info(
                logName,
                'id=%s %s.%s SKIPBOUNCE Skip bounce to %s due to header (%s=%s)',
                delivery.sessionId,
                delivery.id,
                delivery.seq,
                delivery.from || '<>',
                name,
                JSON.stringify(value).replace(/"/g, '').trim()
            );
            return false;
        }
    }

    let contentType = delivery.headers.getFirst('Content-Type');
    if (/^multipart\/report\b/i.test(contentType)) {
        log.info(
            logName,
            'id=%s %s.%s SKIPBOUNCE Skip bounce to %s due to header (%s=%s)',
            delivery.sessionId,
            delivery.id,
            delivery.seq,
            delivery.from || '<>',
            'Content-Type',
            'multipart/report'
        );
        return false;
    }

    if (delivery.parsedEnvelope && /^mailer-daemon@/i.test(delivery.parsedEnvelope.from)) {
        log.info(
            logName,
            'id=%s %s.%s SKIPBOUNCE Skip bounce to %s due to header (%s=%s)',
            delivery.sessionId,
            delivery.id,
            delivery.seq,
            delivery.from || '<>',
            'From',
            JSON.stringify(delivery.parsedEnvelope.from || '<>')
                .replace(/"/g, '')
                .trim() || '<>'
        );
        return false;
    }

    return true;
};

function formatSMTPResponse(str) {
    str = (str || '').toString().trim();
    let code = str.match(/^\d{3}[\s-]+([\d.]+\s*)?/);
    return ((code ? code[0] : '') + (code ? str.substr(code[0].length) : str).replace(/^\d{3}[\s-]+([\d.]+\s*)?/gm, ' ')).replace(/\s+/g, ' ').trim();
}

reloadBounces();
