'use strict';

const { integerSetting } = require('./config-values');

const contentType = 'message/rfc822';

const DEFAULT_CHUNK_SIZE = 255 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 4 * 1024 * 1024;

// queue.gfsChunkSizeBytes as a whole number of bytes from 64 KiB to 4 MiB, otherwise the default
function chunkSizeBytes(value) {
    return integerSetting('queue.gfsChunkSizeBytes', value, DEFAULT_CHUNK_SIZE, { min: MIN_CHUNK_SIZE, max: MAX_CHUNK_SIZE });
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
