'use strict';

const sendingZone = require('../../lib/sending-zone');

module.exports.title = 'Route on queue';

// like an analyzer that adds a routing header after message:headers, then routes by it
module.exports.init = (app, done) => {
    app.addHook('message:queue', (envelope, messageInfo, next) => {
        envelope.headers.add('X-Route-Late', 'yes');
        let zone = sendingZone.findByHeaders(envelope.headers);
        if (zone) {
            envelope.sendingZone = zone;
        }
        return next();
    });

    done();
};
