'use strict';

const contentType = 'message/rfc822';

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
