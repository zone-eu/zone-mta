'use strict';

const Transform = require('stream').Transform;

class SizeLimiter extends Transform {
    constructor(options) {
        super();
        this.options = options || {};
        this.maxSize = Number(this.options.maxSize);
        this.byteSize = 0;
    }

    _transform(chunk, encoding, callback) {
        if (!chunk || !chunk.length) {
            return callback();
        }

        if (typeof chunk === 'string') {
            chunk = new Buffer(chunk, encoding);
        }

        this.byteSize += chunk.length;

        if (this.byteSize > this.maxSize) {
            // fail at the limit, so whatever reads the message stops now instead of at the end of DATA
            let err = new Error('Error: message exceeds fixed maximum message size ' + this.maxSize + ' B');
            err.name = 'SMTPResponse';
            err.code = 'EMAXSIZE';
            err.responseCode = 552;
            return callback(err);
        }

        this.push(chunk);

        return callback();
    }
}

module.exports = SizeLimiter;
