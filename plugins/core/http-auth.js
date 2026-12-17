'use strict';

const fetch = require('nodemailer/lib/fetch');
const urllib = require('url');

// 4xx replies that say "try again later" rather than "wrong credentials"
const TEMPORARY_CLIENT_ERRORS = new Set([408, 425, 429]);

module.exports.title = 'HTTP Basic Authorization';
module.exports.init = function (app, done) {
    // Listen for AUTH command
    // Make a Authorization:Basic call against an HTTP URL to authenticate an user
    app.addHook('smtp:auth', (auth, session, next) => {
        let urlparts = urllib.parse(app.config.url, true, true);

        urlparts.search = false;
        urlparts.query.transport = 'SMTP';
        // url.format() encodes the credentials itself
        urlparts.auth = (auth.username || '') + ':' + (auth.password || '');

        let returned = false;
        let req = fetch(urllib.format(urlparts), { timeout: app.config.timeout });

        req.on('data', () => false); // ignore response data
        req.once('error', err => {
            if (returned) {
                return;
            }
            returned = true;
            // do not provide any details about the failure
            if (req.statusCode >= 400 && req.statusCode < 500 && !TEMPORARY_CLIENT_ERRORS.has(req.statusCode)) {
                err.message = 'Authentication failed';
                err.responseCode = 535;
            } else {
                // no answer, a server error or throttling: the credentials were not checked (RFC 4954)
                err.message = 'Temporary authentication failure';
                err.responseCode = 454;
            }
            return next(err);
        });
        req.on('end', () => {
            if (returned) {
                return;
            }
            returned = true;
            // consider the authentication as succeeded as we did not get an error
            next();
        });
    });

    done();
};
