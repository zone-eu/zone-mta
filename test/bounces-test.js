'use strict';

const test = require('node:test');
const assert = require('node:assert');

const bounces = require('../lib/bounces');
const Headers = require('@zone-eu/mailsplit').Headers;

test('Defer and blacklist a rejection that names the sender IP', () => {
    let bounce = bounces.check('554 5.7.1 You are not allowed to connect.');
    assert.equal(bounce.action, 'defer');
    assert.equal(bounce.category, 'blacklist');
    assert.equal(bounce.code, 554);
});

test('Reject an unrecognized permanent response', () => {
    let bounce = bounces.check('599 zzqq totally unknown gibberish');
    assert.equal(bounce.action, 'reject');
    assert.equal(bounce.category, 'other');
    assert.equal(bounce.code, 599);
});

test('Defer an unrecognized transient response', () => {
    let bounce = bounces.check('499 zzqq totally unknown gibberish');
    assert.equal(bounce.action, 'defer');
    assert.equal(bounce.category, 'other');
    assert.equal(bounce.code, 499);
});

test('Keep the caller category when there is no response to classify', () => {
    let bounce = bounces.check('', 'network');
    assert.equal(bounce.action, 'reject');
    assert.equal(bounce.category, 'network');
});

test('Strip a leading CRLF or space ahead of the status code', () => {
    // handleResponseError's has-a-code guard relies on this: a permanent 5xx that arrives
    // with leading whitespace must still expose its code, or it defers forever.
    assert.equal(bounces.formatSMTPResponse('\r\n550 5.1.1 no such user'), '550 5.1.1 no such user');
    assert.equal(bounces.formatSMTPResponse('  550 5.1.1 no such user'), '550 5.1.1 no such user');
});

test('Classify a rejection that arrives with a leading newline', () => {
    let bounce = bounces.check('\r\n554 5.7.1 You are not allowed to connect.');
    assert.equal(bounce.action, 'defer');
    assert.equal(bounce.category, 'blacklist');
});

test('Classify spamcop listings without www as a blacklist', () => {
    for (let response of [
        '550 JunkMail rejected - mx [192.0.2.1]:24706 is in an RBL: Blocked - see http://spamcop.net/bl.shtml?192.0.2.1',
        '554 Rejected - see https://spamcop.net/bl.shtml?192.0.2.1',
        '550 Blocked - see https://www.spamcop.net/bl.shtml?192.0.2.1'
    ]) {
        let result = bounces.check(response);
        assert.equal(result.action, 'defer', response);
        assert.equal(result.category, 'blacklist', response);
    }
});

test('Classify the Outlook DMARC rejection as dmarc', () => {
    let result = bounces.check('550 5.7.509 Access denied, sending domain [EXAMPLE.ORG] does not pass DMARC verification and has a DMARC policy of reject.');
    assert.equal(result.action, 'reject');
    assert.equal(result.category, 'dmarc');
});

test('No bounce for messages that ask for no non-delivery report', () => {
    let canSend = headerLines =>
        bounces.canSendBounce({
            id: 'test',
            seq: '001',
            from: 'sender@example.com',
            headers: new Headers(headerLines.map(line => ({ key: line.split(':')[0].toLowerCase(), line })))
        });

    assert.equal(canSend([]), true);
    assert.equal(canSend(['Auto-Submitted: no']), true);
    // automated senders rely on bounces to drop dead recipients
    assert.equal(canSend(['Auto-Submitted: auto-generated']), true);
    assert.equal(canSend(['Auto-Submitted: auto-notified']), true);
    // an auto-reply gets none
    assert.equal(canSend(['Auto-Submitted: auto-replied']), false);
    assert.equal(canSend(['X-Auto-Response-Suppress: All']), false);
    assert.equal(canSend(['X-Auto-Response-Suppress: OOF, NDR']), false);
    // DR suppresses delivery receipts, not non-delivery reports
    assert.equal(canSend(['X-Auto-Response-Suppress: DR']), true);
    assert.equal(canSend(['Precedence: auto_reply']), false);
    // bulk and list mail still gets bounces
    assert.equal(canSend(['Precedence: bulk']), true);
    assert.equal(canSend(['Precedence: list']), true);
});
