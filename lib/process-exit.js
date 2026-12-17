'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const { toInteger } = require('./config-values');

// The master force closes at shutdownTimeout. The children stop draining exitFlushTimeout
// before that, so their exit flush still fits. The flush may take at most a third of it.
const exitTimeouts = options => {
    const shutdownTimeout = toInteger(options.shutdownTimeout, 10 * 1000);
    let exitFlushTimeout = toInteger(options.exitFlushTimeout, 3 * 1000);
    if (exitFlushTimeout > shutdownTimeout / 3) {
        const limit = Math.floor(shutdownTimeout / 3);
        log.warn('Process', 'exitFlushTimeout %s ms is over a third of shutdownTimeout %s ms, using %s ms', exitFlushTimeout, shutdownTimeout, limit);
        exitFlushTimeout = limit;
    }
    return { shutdownTimeout, exitFlushTimeout, drainTimeout: shutdownTimeout - exitFlushTimeout };
};

const timeouts = exitTimeouts(config);
const flushes = [];
const lastFlushes = [];
let exiting = false;

// Registers fn(code, callback) to run before the process exits. The flushes run at the same
// time, so a slow destination does not hold back the others. With { last: true } fn runs once
// the others are done, for log transports that must also send what the flushes log.
const onExitFlush = (fn, options) => {
    (options && options.last ? lastFlushes : flushes).push(fn);
};

const runFlushes = (list, code, callback) => {
    let remaining = list.length;
    if (!remaining) {
        return callback();
    }
    list.forEach(fn => {
        let finished = false;
        const done = () => {
            if (finished) {
                return;
            }
            finished = true;
            if (--remaining === 0) {
                return callback();
            }
        };
        try {
            fn(code, done);
        } catch (err) {
            log.error('Process', 'Exit flush failed. %s', err.message);
            return done();
        }
    });
};

// process.exit() drops whatever is still being sent, such as buffered log events. Use this
// instead: it runs the exit flushes, then exits, after exitFlushTimeout at most.
// The first call wins.
const exitAfterFlush = code => {
    if (exiting) {
        return;
    }
    exiting = true;

    const exit = () => process.exit(code);
    setTimeout(exit, timeouts.exitFlushTimeout);
    runFlushes(flushes, code, () => runFlushes(lastFlushes, code, exit));
};

module.exports = { onExitFlush, exitAfterFlush, exitTimeouts, timeouts };
