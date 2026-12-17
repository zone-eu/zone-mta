'use strict';

const os = require('os');
const MimeNode = require('nodemailer/lib/mime-node');

function formatRecipients(value) {
    return []
        .concat(value || [])
        .map(entry => ((entry && entry.address) || entry || '').toString().trim())
        .filter(entry => entry);
}

function getSingleRecipient(value) {
    return formatRecipients(value).find(entry => entry) || '';
}

function getFailedRecipient(bounce) {
    return getSingleRecipient(bounce.recipient || bounce.envelope?.to || bounce.to);
}

function getBounceSubject(bounce, isDelayed) {
    const failedRecipient = getFailedRecipient(bounce);
    const status = isDelayed ? 'Delay' : 'Failure';
    return failedRecipient ? `Delivery Status Notification (${status}: ${failedRecipient})` : `Delivery Status Notification (${status})`;
}

// The enhanced status code of the reply (RFC 3463), when its class matches the outcome
function getStatusCode(bounce, isDelayed) {
    if (!isDelayed && bounce.category === 'expired') {
        // the queue gave up on the delivery, whatever the last reply said
        return '5.4.7';
    }
    // RFC 3464 section 2.3.4: no leading zeros in the numeric fields, a malformed code falls back
    let match = (bounce.response || '').toString().match(/^[45]\d\d[ -]([45])\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})(?=[\s.,;]|$)/);
    let statusClass = isDelayed ? '4' : '5';
    return match && match[1] === statusClass ? match.slice(1).join('.') : statusClass + '.0.0';
}

module.exports.title = 'Email Bounce Notification';
module.exports.init = function (app, done) {
    // appName goes into the X-<appName>-Queue-ID and X-<appName>-Sender fields of the delivery
    // report, so it is held to letters, digits and hyphens
    const getAppName = (value, where) => {
        if (value === undefined) {
            return false;
        }
        if (typeof value === 'string' && /^[A-Za-z0-9-]+$/.test(value)) {
            return value;
        }
        app.logger.warn('Bounce', '%s %s is not a valid header field name, ignoring it', where, JSON.stringify(value));
        return false;
    };
    const appName = getAppName(app.config.appName, 'appName') || 'ZoneMTA';
    const zoneAppNames = new Map(
        Object.keys(app.config.zoneConfig || {}).map(zone => [zone, getAppName((app.config.zoneConfig[zone] || {}).appName, 'zoneConfig.' + zone + '.appName')])
    );

    // generate a multipart/report DSN failure response
    function generateBounceMessage(bounce, opts) {
        opts = opts || {};
        const { isDelayed } = opts;

        let headers = bounce.headers;
        let messageId = headers.getFirst('Message-ID');

        let cfg = app.config.zoneConfig[bounce.zone];
        if (!cfg || cfg.disabled) {
            cfg = {};
        }

        let from = cfg.mailerDaemon || app.config.mailerDaemon;
        let fieldName = (cfg.appName !== undefined && zoneAppNames.get(bounce.zone)) || appName;
        let to = bounce.from;
        let sendingZone = cfg.sendingZone || app.config.sendingZone;
        let failedRecipient = getFailedRecipient(bounce);
        let originalRecipients = formatRecipients(bounce.to);
        let originalRecipientsText =
            originalRecipients.length && !(originalRecipients.length === 1 && originalRecipients[0] === failedRecipient)
                ? `\nOriginal message recipients:\n    ${originalRecipients.join('\n    ')}\n`
                : '';

        let rootNode = new MimeNode('multipart/report; report-type=delivery-status');

        // format Mailer Daemon address
        let fromAddress = rootNode
            ._convertAddresses(rootNode._parseAddresses(from))
            .replace(/\[HOSTNAME\]/gi, bounce.returnPathDomain || bounce.name || os.hostname());

        rootNode.setHeader('From', fromAddress);
        rootNode.setHeader('To', to);
        rootNode.setHeader('X-Sending-Zone', sendingZone);
        if (originalRecipients.length) {
            rootNode.setHeader('X-Failed-Recipients', originalRecipients.join(', '));
        }
        rootNode.setHeader('Auto-Submitted', 'auto-replied');
        rootNode.setHeader('Subject', getBounceSubject(bounce, isDelayed));

        if (messageId) {
            rootNode.setHeader('In-Reply-To', messageId);
            rootNode.setHeader('References', messageId);
        }

        let bounceContent = `Delivery to the following recipient failed permanently:
    ${failedRecipient}${originalRecipientsText}

Technical details of permanent failure:

${bounce.response}

`;

        if (isDelayed) {
            bounceContent = `Delivery incomplete

There was a temporary problem delivering your message to:
    ${failedRecipient}${originalRecipientsText}

Delivery will be retried. You'll be notified if the delivery fails permanently.

Technical details of the failure:

${bounce.response}

`;
        }

        rootNode.createChild('text/plain').setHeader('Content-Description', 'Notification').setContent(bounceContent);

        // an expired delivery has no reply of its own, only the last one from a retry, if any
        let diagnosticCode = bounce.category === 'expired' && !isDelayed ? bounce.lastResponse : bounce.response;

        rootNode
            .createChild('message/delivery-status')
            .setHeader('Content-Description', 'Delivery report')
            .setContent(
                `Reporting-MTA: dns; ${bounce.name || os.hostname()}
X-${fieldName}-Queue-ID: ${bounce.id}
X-${fieldName}-Sender: rfc822; ${bounce.from}
Arrival-Date: ${new Date(bounce.arrivalDate).toUTCString().replace(/GMT/, '+0000')}

Final-Recipient: rfc822; ${failedRecipient}
Action: ${isDelayed ? 'delayed' : 'failed'}
Status: ${getStatusCode(bounce, isDelayed)}
` +
                    (bounce.mxHostname
                        ? `Remote-MTA: dns; ${bounce.mxHostname}
`
                        : '') +
                    (diagnosticCode
                        ? `Diagnostic-Code: smtp; ${diagnosticCode}
`
                        : '') +
                    `
`
            );

        rootNode.createChild('text/rfc822-headers').setHeader('Content-Description', 'Undelivered Message Headers').setContent(headers.build());

        return rootNode;
    }

    // Send bounce notification to the MAIL FROM email
    app.addHook('queue:bounce', (bounce, maildrop, next) => {
        if ((app.config.disableInterfaces || []).includes(bounce.interface)) {
            // bounces are disabled for messages from this interface (eg. forwarded messages)
            return next();
        }

        if (!bounce.from) {
            // nowhere to send the bounce to
            return next();
        }

        let headers = bounce.headers;

        if (headers.get('Received').length > 25) {
            // too many hops
            app.logger.info(
                'Bounce',
                'Too many hops (%s)! Delivery loop detected for %s.%s, dropping message',
                headers.get('Received').length,
                bounce.seq,
                bounce.id
            );
            return next();
        }

        let envelope = {
            interface: 'bounce',
            sessionId: bounce.sessionId,
            from: '',
            to: bounce.from,
            transtype: 'HTTP',
            time: Date.now()
        };

        let mail = generateBounceMessage(bounce);

        app.getQueue().generateId((err, id) => {
            if (err) {
                return next(err);
            }
            envelope.id = id;

            maildrop.add(envelope, mail.createReadStream(), err => {
                if (err && err.name !== 'SMTPResponse') {
                    app.logger.error('Bounce', err.message);
                    app.remotelog(bounce.id, bounce.seq, 'QUEUE_BOUNCE', {
                        queued: 'no',
                        bounceType: 'failure',
                        error: err.message
                    });
                    // the caller may keep the original delivery until its bounce is queued
                    return next(err);
                }

                app.remotelog(bounce.id, bounce.seq, 'QUEUE_BOUNCE', {
                    queued: 'yes',
                    bounceType: 'failure',
                    bounceId: envelope.id
                });

                // a later queue:bounce hook may fail and the bounce be retried, the delivery
                // records its DSN as queued so the retry does not send another one
                app.getQueue()
                    .markBounceQueued(bounce.id, bounce.seq, envelope.id)
                    .catch(err => app.logger.error('Bounce', '%s.%s Failed to record the queued DSN %s. %s', bounce.id, bounce.seq, envelope.id, err.message))
                    // out of the promise chain, so an error further down the hooks is not swallowed
                    .then(() => setImmediate(next));
            });
        });
    });

    app.addHook('queue:delayed', async (bounce, maildrop, options) => {
        if (!app.config.delayEmail || !app.config.delayEmail.enabled) {
            return;
        }

        if ((app.config.disableInterfaces || []).includes(bounce.interface)) {
            // bounces are disabled for messages from this interface (eg. forwarded messages)
            return;
        }

        if (!bounce.from) {
            // nowhere to send the bounce to
            return;
        }

        // check if past required time
        const prevDiff = options.prev - options.first;
        const curDiff = options.last - options.first;
        if (prevDiff > app.config.delayEmail.after || curDiff < app.config.delayEmail.after) {
            return;
        }

        const headers = bounce.headers;

        if (headers.get('Received').length > 25) {
            // too many hops
            app.logger.info(
                'Bounce',
                'Too many hops (%s)! Delivery loop detected for %s.%s, dropping message',
                headers.get('Received').length,
                bounce.seq,
                bounce.id
            );
            return;
        }

        const envelope = {
            interface: 'bounce',
            sessionId: bounce.sessionId,
            from: '',
            to: bounce.from,
            transtype: 'HTTP',
            time: Date.now()
        };

        const mail = generateBounceMessage(bounce, { isDelayed: true });

        let id = await new Promise((resolve, reject) => {
            app.getQueue().generateId((err, id) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(id);
                }
            });
        });

        envelope.id = id;

        await new Promise(resolve => {
            maildrop.add(envelope, mail.createReadStream(), err => {
                if (err && err.name !== 'SMTPResponse') {
                    app.logger.error('Bounce', err.message);
                    app.remotelog(bounce.id, bounce.seq, 'QUEUE_BOUNCE', {
                        queued: 'no',
                        bounceType: 'delayed',
                        error: err.message
                    });
                } else {
                    app.remotelog(bounce.id, bounce.seq, 'QUEUE_BOUNCE', {
                        queued: 'yes',
                        bounceType: 'delayed',
                        bounceId: envelope.id
                    });
                }

                resolve();
            });
        });
    });

    done();
};
