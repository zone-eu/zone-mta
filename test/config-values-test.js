'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toInteger, toBoolean, toText } = require('../lib/config-values');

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
