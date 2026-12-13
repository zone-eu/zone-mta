'use strict';

const test = require('node:test');
const assert = require('node:assert');

const log = require('npmlog');
const { SendingZone } = require('../lib/sending-zone');

test('#speedometer spaces sequential deliveries evenly', () => {
    let zone = new SendingZone('test', { throttling: '10 messages/second' }, false);
    let ref = {};
    let releases = [];
    let scheduled = [];
    let currentTime = 0;
    let originalDateNow = Date.now;
    let originalSetTimeout = global.setTimeout;

    Date.now = () => currentTime;
    global.setTimeout = (callback, delay) => {
        scheduled.push({ callback, time: currentTime + delay });
    };

    let sendNext = () => {
        if (releases.length >= 7) {
            return;
        }

        zone.speedometer(ref, () => {
            releases.push(Date.now());
            setTimeout(sendNext, 1);
        });
    };

    try {
        sendNext();

        while (scheduled.length && releases.length < 7) {
            scheduled.sort((a, b) => a.time - b.time);
            let entry = scheduled.shift();
            currentTime = entry.time;
            entry.callback();
        }
    } finally {
        Date.now = originalDateNow;
        global.setTimeout = originalSetTimeout;
    }

    let gaps = releases.slice(1).map((release, i) => release - releases[i]);
    assert.deepEqual(gaps, [101, 101, 101, 101, 101, 101]);
});

test('A zone warns when its maxQueueTime ends before its retry schedule does', () => {
    let warnings = [];
    let originalWarn = log.warn;
    log.warn = (...args) => warnings.push(args);
    try {
        let deferTimes = [5 * 60 * 1000];
        [
            ['short', { maxQueueTime: 60 * 1000, deferTimes }, {}],
            ['long', { maxQueueTime: 60 * 60 * 1000, deferTimes }, {}],
            ['disabled', { maxQueueTime: 0, deferTimes }, {}],
            // a child process has no queue and leaves the warning to the master
            ['child', { maxQueueTime: 60 * 1000, deferTimes }, false]
        ].forEach(([name, zone, queue]) => new SendingZone(name, zone, false, queue));
    } finally {
        log.warn = originalWarn;
    }

    assert.deepEqual(
        warnings.map(args => args[2]),
        ['short']
    );
});
