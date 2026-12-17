'use strict';

const log = require('npmlog');
const { toInteger } = require('./config-values');

const contentType = 'message/rfc822';

const DEFAULT_CHUNK_SIZE = 255 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 4 * 1024 * 1024;

// queue.gfsChunkSizeBytes as a whole number of bytes from 64 KiB to 4 MiB, otherwise the default
function chunkSizeBytes(value) {
    if (value === undefined || value === null || value === '') {
        return DEFAULT_CHUNK_SIZE;
    }
    let size = toInteger(value, false, { min: MIN_CHUNK_SIZE, max: MAX_CHUNK_SIZE });
    if (size === false) {
        log.warn(
            'Queue',
            'Ignoring queue.gfsChunkSizeBytes=%j, expected a whole number from %s to %s, using %s',
            value,
            MIN_CHUNK_SIZE,
            MAX_CHUNK_SIZE,
            DEFAULT_CHUNK_SIZE
        );
        return DEFAULT_CHUNK_SIZE;
    }
    return size;
}

module.exports = (bucket, id) => {
    const upload = bucket.openUploadStream('message ' + id, {
        metadata: {
            created: new Date(),
            contentType
        }
    });

    // Keep the top-level contentType for older ZoneMTA instances during the rolling upgrade.
    // Remove this per-upload insertOne override once all instances are upgraded.
    const files = upload.files;
    upload.files = Object.create(files);
    upload.files.insertOne = (document, options) => {
        document.contentType = contentType;
        return files.insertOne(document, options);
    };

    return upload;
};

module.exports.chunkSizeBytes = chunkSizeBytes;
module.exports.DEFAULT_CHUNK_SIZE = DEFAULT_CHUNK_SIZE;
