'use strict';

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

module.exports = { toInteger, toBoolean, toText };
