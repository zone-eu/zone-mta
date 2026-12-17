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

test('GridFS chunk size accepts whole numbers from 64 KiB to 4 MiB', () => {
    const { chunkSizeBytes, DEFAULT_CHUNK_SIZE } = openMessageUploadStream;
    assert.equal(DEFAULT_CHUNK_SIZE, 255 * 1024);
    assert.equal(chunkSizeBytes(undefined), DEFAULT_CHUNK_SIZE);
    assert.equal(chunkSizeBytes(''), DEFAULT_CHUNK_SIZE);
    assert.equal(chunkSizeBytes(64 * 1024), 64 * 1024);
    assert.equal(chunkSizeBytes(4 * 1024 * 1024), 4 * 1024 * 1024);
    // environment variables arrive as text
    assert.equal(chunkSizeBytes(' 1048576 '), 1048576);

    for (const value of [64 * 1024 - 1, 4 * 1024 * 1024 + 1, 100000.5, -262144, 0, 'big', '1e400', true, {}, NaN]) {
        assert.equal(chunkSizeBytes(value), DEFAULT_CHUNK_SIZE, String(value));
    }
});
