'use strict';

const js = require('@eslint/js');
const globals = require('globals');
const nodemailer = require('eslint-config-nodemailer');
const prettier = require('eslint-config-prettier/flat');

module.exports = [
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2020,
            sourceType: 'commonjs',
            globals: {
                ...globals.node,
                ...nodemailer.globals
            }
        },
        rules: nodemailer.rules
    },
    prettier,
    {
        rules: {
            'no-await-in-loop': 'off',
            'require-atomic-updates': 'off',
            'no-prototype-builtins': 'off',
            'no-unused-vars': ['error', { caughtErrors: 'none' }]
        }
    }
];
