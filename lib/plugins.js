'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const path = require('path');
const PluginHandler = require('@zone-eu/wild-plugins');
const db = require('./db');
const { onExitFlush } = require('./process-exit');

module.exports.handler = false;

module.exports.init = context => {
    db.context = context;
    module.exports.handler = new PluginHandler({
        logger: log,
        pluginsPath: config.pluginsPath,
        corePluginsPath: config.corePluginsPath,
        plugins: config.plugins,
        context,
        log: config.log,
        db
    });
    // one flush per hook, unlike runHooks() which runs them one after another
    onExitFlush((code, done) => {
        const hooks = module.exports.handler.hooks.get('process:exit') || [];
        let remaining = hooks.length;
        if (!remaining) {
            return done();
        }
        const hookDone = hook => {
            let finished = false;
            return err => {
                if (finished) {
                    return;
                }
                finished = true;
                if (err) {
                    log.error('Plugins', '"%s" for "process:exit" failed with: %s', hook.title, err.message);
                }
                if (--remaining === 0) {
                    return done();
                }
            };
        };
        hooks.forEach(hook => {
            const next = hookDone(hook);
            try {
                const result = hook.action(code, next);
                if (result instanceof Promise) {
                    result.then(() => next(), next);
                }
            } catch (err) {
                next(err);
            }
        });
    });
};

// The plugin whose init has started but not finished, if any. Plugins load one after another.
const pendingPlugin = handler => {
    let started = (handler.plugins || []).filter(plugin => plugin && plugin.module);
    let last = started[started.length - 1];
    if (!last || typeof last.module.init !== 'function' || handler.loaded.includes(last)) {
        return null;
    }
    return last;
};

// Loads the plugins like handler.load(), but logs a warning naming the plugin that holds things
// up when loading takes longer than warnAfter ms. A receiver starts SMTP only once its plugins
// are loaded, so an init that never finishes would otherwise keep the port answering 421 with
// nothing in the log.
module.exports.load = (callback, options) => {
    let handler = module.exports.handler;
    let warnAfter = (options && options.warnAfter) || 30 * 1000;
    let started = Date.now();
    let timer = setInterval(() => {
        let pending = pendingPlugin(handler);
        log.warn(
            'Plugins',
            'Plugins still loading after %s ms%s',
            Date.now() - started,
            pending ? `, waiting for "${pending.title}" from <${path.relative(process.cwd(), pending.path)}>` : ''
        );
    }, warnAfter);
    timer.unref();

    handler.load((...args) => {
        clearInterval(timer);
        callback(...args);
    });
};
