'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const log = require('npmlog');
const { toInteger, toIntegerList, integerSetting, toBoolean, toText } = require('../lib/config-values');

test('toInteger keeps valid whole numbers and numeric strings', () => {
    assert.equal(toInteger(5000, 1), 5000);
    assert.equal(toInteger('5000', 1), 5000);
    assert.equal(toInteger(' 42 ', 1), 42);
});

test('toInteger falls back to the default for unusable values', () => {
    for (let value of [undefined, null, '', 'abc', '5s', 1000.5, -1, 0, NaN, Infinity, {}, [], true]) {
        assert.equal(toInteger(value, 7), 7, `value ${JSON.stringify(value)}`);
    }
});

test('toInteger honours min and max', () => {
    assert.equal(toInteger(0, 7, { min: 0 }), 0);
    assert.equal(toInteger(10, 7, { max: 9 }), 7);
    assert.equal(toInteger(9, 7, { max: 9 }), 9);
    assert.equal(toInteger(3, 7, { min: 4 }), 7);
});

test('toIntegerList reads arrays and comma separated text', () => {
    assert.deepEqual(toIntegerList([60000, '120000'], false), [60000, 120000]);
    assert.deepEqual(toIntegerList('60000, 120000', false), [60000, 120000]);
    assert.deepEqual(toIntegerList('5', false), [5]);
});

test('toIntegerList falls back to the default when any entry is unusable', () => {
    for (let value of [undefined, null, '', [], 'abc', '60000,', '60000,abc', [60000, 0], [60000, -1], [1.5], 60000, {}]) {
        assert.equal(toIntegerList(value, false), false, `value ${JSON.stringify(value)}`);
    }
});

test('integerSetting warns about a value that is set but unusable', t => {
    const warnings = [];
    t.mock.method(log, 'warn', (...args) => warnings.push(args));

    assert.equal(integerSetting('queue.example', '5000', 7), 5000);
    assert.equal(integerSetting('queue.example', 0, 7, { min: 0 }), 0);
    assert.equal(integerSetting('queue.example', undefined, 7), 7);
    assert.equal(integerSetting('queue.example', '', 7), 7);
    assert.equal(warnings.length, 0);

    for (let value of ['5s', -1, 0, 1.5, 'abc']) {
        assert.equal(integerSetting('queue.example', value, 7), 7, `value ${JSON.stringify(value)}`);
    }
    assert.equal(warnings.length, 5);
    assert.match(warnings[0][1], /Invalid value/);
    assert.deepEqual(warnings[0].slice(2), ['"5s"', 'queue.example', 7]);
});

test('toBoolean reads booleans and their text forms', () => {
    assert.equal(toBoolean(true, false), true);
    assert.equal(toBoolean('true', false), true);
    assert.equal(toBoolean(' Yes ', false), true);
    assert.equal(toBoolean('false', true), false);
    assert.equal(toBoolean('0', true), false);
    assert.equal(toBoolean('maybe', true), true);
    assert.equal(toBoolean(undefined, false), false);
});

test('toText keeps strings and numbers, drops anything else', () => {
    assert.equal(toText('secret'), 'secret');
    assert.equal(toText(12345), '12345');
    assert.equal(toText(undefined), '');
    assert.equal(toText({ toString: () => 'x' }), '');
});
