'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { GridFSBucket } = require('mongodb');
const openMessageUploadStream = require('../lib/gridfs');

test('GridFS scopes both contentType fields to message uploads', async () => {
    const documents = new Map();
    const files = {
        // Simulate an existing file so the driver skips index creation.
        async findOne() {
            return { _id: 'existing' };
        },
        async insertOne(file) {
            documents.set(file.filename, { ...file });
        }
    };
    const chunks = { async insertOne() {} };
    const bucket = new GridFSBucket({
        collection(name) {
            return name === 'fs.files' ? files : chunks;
        }
    });

    await Promise.all([
        pipeline(Readable.from([Buffer.from('message')]), openMessageUploadStream(bucket, 'example')),
        pipeline(Readable.from([Buffer.from('other file')]), bucket.openUploadStream('other'))
    ]);

    const message = documents.get('message example');
    assert.equal(message.contentType, 'message/rfc822');
    assert.equal(message.metadata.contentType, 'message/rfc822');
    assert.equal(documents.get('other').contentType, undefined);
});
