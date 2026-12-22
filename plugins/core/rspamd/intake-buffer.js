'use strict';

// Holds a whole message while it is scanned, so refused mail never reaches the store. The
// accounting is per process and shared by everything that requires this module.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable, Writable } = require('stream');
const { toInteger, toBoolean } = require('../../../lib/config-values');

const FREE_SPACE_TTL = 1000;

const usage = { memory: 0, tmp: 0 };
let settings = null;
let freeSpace = { ok: true, checked: 0, pending: false };
let roomListeners = new Set();
let lastRoom = true;

const size = (value, defaultValue) => toInteger(value, defaultValue, { min: 0 });

function normalize(options) {
    options = options || {};
    let memory = options.memory || {};
    let memoryLimits = memory.limits || {};
    let tmpDir = options.tmpDir || {};
    let tmpLimits = tmpDir.limits || {};

    return {
        enabled: toBoolean(options.enabled, true),
        memory: {
            messageSize: size(memory.messageSize, 4 * 1024 * 1024),
            limits: {
                enabled: toBoolean(memoryLimits.enabled, true),
                total: size(memoryLimits.total, 256 * 1024 * 1024)
            }
        },
        tmpDir: {
            enabled: toBoolean(tmpDir.enabled, true),
            path: tmpDir.path || os.tmpdir(),
            filePrefix: tmpDir.filePrefix || 'zonemta-rspamd-',
            autoCleanUp: toBoolean(tmpDir.autoCleanUp, true),
            limits: {
                enabled: toBoolean(tmpLimits.enabled, true),
                total: size(tmpLimits.total, 5 * 1024 * 1024 * 1024),
                minFreeBytes: size(tmpLimits.minFreeBytes, 256 * 1024 * 1024),
                minFreePercent: toInteger(tmpLimits.minFreePercent, 20, { min: 0, max: 100 })
            }
        }
    };
}

function configure(options) {
    settings = normalize(options);
    return settings;
}

function refreshFreeSpace() {
    if (!settings || !settings.tmpDir.enabled || !settings.tmpDir.limits.enabled || freeSpace.pending) {
        return;
    }
    if (Date.now() - freeSpace.checked < FREE_SPACE_TTL) {
        return;
    }
    freeSpace.pending = true;
    fs.statfs(settings.tmpDir.path, (err, stats) => {
        freeSpace.pending = false;
        freeSpace.checked = Date.now();
        if (err) {
            freeSpace.ok = false;
            return notifyRoom();
        }
        let free = stats.bavail * stats.bsize;
        let total = stats.blocks * stats.bsize;
        let limits = settings.tmpDir.limits;
        freeSpace.ok = free >= limits.minFreeBytes && (!total || (free / total) * 100 >= limits.minFreePercent);
        notifyRoom();
    });
}

function memoryRoom(bytes) {
    let limits = settings.memory.limits;
    return !limits.enabled || usage.memory + bytes <= limits.total;
}

function tmpRoom(bytes) {
    let tmpDir = settings.tmpDir;
    if (!tmpDir.enabled) {
        return false;
    }
    if (!tmpDir.limits.enabled) {
        return true;
    }
    refreshFreeSpace();
    return freeSpace.ok && usage.tmp + bytes <= tmpDir.limits.total;
}

// whether this process can take one more message
function hasRoom() {
    if (!settings || !settings.enabled) {
        return true;
    }
    return memoryRoom(1) || tmpRoom(1);
}

function notifyRoom() {
    let room = hasRoom();
    if (room === lastRoom) {
        return;
    }
    lastRoom = room;
    for (let listener of roomListeners) {
        listener(room);
    }
}

function onRoomChange(listener) {
    roomListeners.add(listener);
}

function roomError(code, status, message) {
    let err = new Error(message);
    err.name = 'SMTPResponse';
    err.responseCode = code;
    err.status = status;
    return err;
}

/**
 * Collects one message. Keeps it in memory up to `memory.messageSize` and the process total, moves
 * it to an unlinked temp file past that. Fails with a 452 when there is no room left, with a 451
 * when the temp file cannot be written.
 */
// Reads `length` bytes of `fd` from the start. Unlike fs.ReadStream it never closes `fd`, which the
// buffer owns and other readers share, and it is closed only once a pending read has returned.
function readFile(fd, length) {
    let position = 0;
    let reading = false;
    let afterRead = null;
    return new Readable({
        highWaterMark: 64 * 1024,
        read(size) {
            if (position >= length) {
                return this.push(null);
            }
            let buffer = Buffer.allocUnsafe(Math.min(size, length - position));
            reading = true;
            fs.read(fd, buffer, 0, buffer.length, position, (err, bytes) => {
                reading = false;
                if (afterRead) {
                    return afterRead();
                }
                if (!err && !bytes) {
                    err = new Error('Unexpected end of the intake temp file');
                }
                if (err) {
                    return this.destroy(err);
                }
                position += bytes;
                this.push(bytes < buffer.length ? buffer.subarray(0, bytes) : buffer);
            });
        },
        destroy(err, callback) {
            if (!reading) {
                return callback(err);
            }
            afterRead = () => callback(err);
        }
    });
}

class IntakeBuffer extends Writable {
    constructor() {
        super();
        this.chunks = [];
        this.memoryBytes = 0;
        this.fileBytes = 0;
        this.fd = null;
        this.writing = false;
        this.released = false;
    }

    get size() {
        return this.memoryBytes + this.fileBytes;
    }

    _write(chunk, encoding, callback) {
        if (this.released) {
            return callback();
        }

        if (this.fd === null && this.memoryBytes + chunk.length <= settings.memory.messageSize && memoryRoom(chunk.length)) {
            this.chunks.push(chunk);
            this.memoryBytes += chunk.length;
            usage.memory += chunk.length;
            notifyRoom();
            return callback();
        }

        if (!settings.tmpDir.enabled && memoryRoom(chunk.length)) {
            // no temp files, so the whole message stays in memory
            this.chunks.push(chunk);
            this.memoryBytes += chunk.length;
            usage.memory += chunk.length;
            notifyRoom();
            return callback();
        }

        let pending = this.fd === null ? this.memoryBytes + chunk.length : chunk.length;
        if (!tmpRoom(pending)) {
            return callback(roomError(452, '4.3.1', 'Insufficient system storage'));
        }

        this._spill(chunk, err => {
            if (err) {
                return callback(roomError(451, '4.3.0', 'Temporary failure while receiving the message, please try again later'));
            }
            callback();
        });
    }

    _spill(chunk, callback) {
        let write = () => {
            let fd = this.fd;
            let buffers = this.chunks.concat(chunk);
            let length = this.memoryBytes + chunk.length;
            this.writing = true;
            fs.writev(fd, buffers, this.fileBytes, (err, written) => {
                this.writing = false;
                if (this.released) {
                    // release() left the descriptor open for this write
                    return fs.close(fd, () => callback());
                }
                if (!err && written !== length) {
                    err = new Error('Short write to the intake temp file');
                }
                if (err) {
                    return callback(err);
                }
                usage.memory -= this.memoryBytes;
                usage.tmp += length;
                this.fileBytes += length;
                this.chunks = [];
                this.memoryBytes = 0;
                notifyRoom();
                callback();
            });
        };

        if (this.fd !== null) {
            return write();
        }

        let tmpDir = settings.tmpDir;
        let filename = path.join(tmpDir.path, tmpDir.filePrefix + crypto.randomBytes(12).toString('hex'));
        fs.open(filename, 'wx+', 0o600, (err, fd) => {
            if (err) {
                return callback(err);
            }
            fs.unlink(filename, err => {
                if (err) {
                    return fs.close(fd, () => callback(err));
                }
                if (this.released) {
                    return fs.close(fd, () => callback());
                }
                this.fd = fd;
                write();
            });
        });
    }

    // a stream of the collected message from the start; can be called more than once
    createReadStream() {
        if (this.fd === null) {
            return Readable.from(this.chunks, { objectMode: false });
        }
        return readFile(this.fd, this.fileBytes);
    }

    release() {
        if (this.released) {
            return;
        }
        this.released = true;
        usage.memory -= this.memoryBytes;
        usage.tmp -= this.fileBytes;
        this.chunks = [];
        this.memoryBytes = 0;
        this.fileBytes = 0;
        if (this.fd !== null && !this.writing) {
            // a descriptor closed under a pending write can be reused by another file or socket
            fs.close(this.fd, () => false);
        }
        this.fd = null;
        notifyRoom();
    }
}

// writes, reads back and removes a file in tmpDir; throws if any step fails
function checkTmpDir() {
    let tmpDir = settings.tmpDir;
    let filename = path.join(tmpDir.path, tmpDir.filePrefix + 'check-' + crypto.randomBytes(6).toString('hex'));
    let probe = crypto.randomBytes(64);
    try {
        fs.writeFileSync(filename, probe, { flag: 'wx', mode: 0o600 });
        if (!fs.readFileSync(filename).equals(probe)) {
            throw new Error('read back differs from what was written');
        }
    } finally {
        try {
            fs.unlinkSync(filename);
        } catch (E) {
            // nothing written, nothing to remove
        }
    }
}

// files a crash left behind before their unlink; live files have no name
// removes files with filePrefix not modified for maxAge ms, so files still in use are kept
function cleanUpTmpDir(maxAge) {
    let tmpDir = settings.tmpDir;
    let removed = 0;
    let before = Date.now() - maxAge;
    for (let name of fs.readdirSync(tmpDir.path)) {
        if (!name.startsWith(tmpDir.filePrefix)) {
            continue;
        }
        let filename = path.join(tmpDir.path, name);
        try {
            if (fs.statSync(filename).mtimeMs > before) {
                continue;
            }
            fs.unlinkSync(filename);
            removed++;
        } catch (err) {
            if (err.code !== 'ENOENT') {
                throw err;
            }
        }
    }
    return removed;
}

module.exports = {
    configure,
    hasRoom,
    onRoomChange,
    checkTmpDir,
    cleanUpTmpDir,
    IntakeBuffer,
    usage
};
