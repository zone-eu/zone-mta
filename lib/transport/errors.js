'use strict';

const FIELDS = ['name', 'code', 'responseCode'];

// An error crosses the process boundary as plain data: the fields a caller acts on travel next to
// the message, so a coded refusal is not taken for an internal failure on the other side.
function errorReply(req, err) {
    let reply = { req, error: (err && err.message) || err };
    if (err && typeof err === 'object') {
        let fields = {};
        for (let key of FIELDS) {
            let value = err[key];
            if ((typeof value === 'string' || typeof value === 'number') && !(key === 'name' && value === 'Error')) {
                fields[key] = value;
            }
        }
        if (Object.keys(fields).length) {
            reply.errorFields = fields;
        }
    }
    return reply;
}

function replyError(data) {
    if (!data.error) {
        return null;
    }
    let err = new Error(data.error);
    let fields = data.errorFields;
    if (fields && typeof fields === 'object') {
        for (let key of FIELDS) {
            if (fields[key] !== undefined) {
                err[key] = fields[key];
            }
        }
    }
    return err;
}

module.exports = { errorReply, replyError };
