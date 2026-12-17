'use strict';

const log = require('npmlog');

// Config values can arrive as strings: wild-config passes APPCONF_* environment variables and
// command line options through as text, and TOML files can hold quoted numbers. These helpers
// turn such values into numbers and fall back to a default for anything unusable, so a bad
// setting can neither remove a limit nor make it reject everything.

// A whole number within [min, max], or the default
function toInteger(value, defaultValue, options) {
    options = options || {};
    let min = typeof options.min === 'number' ? options.min : 1;
    let max = typeof options.max === 'number' ? options.max : Number.MAX_SAFE_INTEGER;

    let number = typeof value === 'string' && value.trim() ? Number(value.trim()) : value;
    if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
        return defaultValue;
    }
    return number;
}

// A non-empty list of whole numbers within [min, max], from an array or comma separated text,
// or the default when any entry is unusable
function toIntegerList(value, defaultValue, options) {
    let list = typeof value === 'string' ? value.split(',') : value;
    if (!Array.isArray(list) || !list.length) {
        return defaultValue;
    }
    let numbers = list.map(entry => toInteger(entry, false, options));
    return numbers.includes(false) ? defaultValue : numbers;
}

// toInteger for a named setting: a value that is set but unusable is logged before the default is used
function integerSetting(name, value, defaultValue, options) {
    let number = toInteger(value, null, options);
    if (number !== null) {
        return number;
    }
    if (value !== undefined && value !== null && value !== '') {
        log.warn('Config', 'Invalid value %s for %s, using %s', JSON.stringify(value), name, defaultValue);
    }
    return defaultValue;
}

// true or false from a boolean or its text form, otherwise the default
function toBoolean(value, defaultValue) {
    if (typeof value === 'boolean') {
        return value;
    }
    let text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (['true', 'yes', '1', 'on'].includes(text)) {
        return true;
    }
    if (['false', 'no', '0', 'off'].includes(text)) {
        return false;
    }
    return defaultValue;
}

// A string or number as text, anything else as an empty string
function toText(value) {
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

module.exports = { toInteger, toIntegerList, integerSetting, toBoolean, toText };
