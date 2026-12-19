'use strict';

// components that reported through app.setReady(), keyed by the reporting process and the name
const components = new Map();

module.exports.set = (source, name, ready, reason) => {
    let key = source + '\x00' + name;
    if (ready) {
        components.delete(key);
        return;
    }
    components.set(key, { source, name, reason: reason || null });
};

// forget the reports of a process that is gone
module.exports.drop = source => {
    for (let [key, entry] of components) {
        if (entry.source === source) {
            components.delete(key);
        }
    }
};

// whether the component has reported that it is not ready
module.exports.pending = (source, name) => components.has(source + '\x00' + name);

module.exports.notReady = () => Array.from(components.values()).map(entry => ({ name: entry.name, reason: entry.reason }));
