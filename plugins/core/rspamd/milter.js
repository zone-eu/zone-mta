'use strict';

// Applies the changes an Rspamd reply asks for, as Rspamd's own milter does
// (src/libserver/milter.c, rspamd_milter_process_milter_block and the reply after it).

// 1 is the first instance, 0 every one, a negative counts back from the last; an instance that is
// not there removes nothing
function removeHeader(headers, name, position) {
    if (position === 0) {
        return headers.remove(name);
    }

    let key = name.toLowerCase().trim();
    let lines = headers.getList();
    let found = [];
    lines.forEach((line, index) => {
        if (line.key === key) {
            found.push(index);
        }
    });

    let nth = position > 0 ? position - 1 : found.length + position;
    if (nth < 0 || nth >= found.length) {
        return;
    }
    lines.splice(found[nth], 1);
    headers.changed = true;
}

// `order` 0 is the top, a positive number that offset, -1 the end, a lower negative counts back
// from the end and stops at the top; without an order it appends
function insertHeader(headers, name, value, order) {
    let index = Infinity;
    if (order !== undefined) {
        order = Math.trunc(order);
        index = order >= 0 ? order : Math.max(headers.getList().length + order + 1, 0);
    }
    // the value comes folded from Rspamd; kept as it is, a DKIM signature depends on it
    headers.addFormatted(name, name + ': ' + value, index);
}

// a string, or {value, order} where Rspamd's milter also takes `index` for `order`
const entryValue = entry => (typeof entry === 'string' ? entry : entry.value);
const entryOrder = entry => (typeof entry === 'string' ? undefined : entry.order !== undefined ? entry.order : entry.index);

/**
 * @param {Object} envelope with `headers` (mailsplit Headers), `from` and `to`
 * @param {Object} reply the Rspamd reply, its fields checked for type
 * @param {Object} [options]
 * @param {Set<String>} [options.routeOnlyHeaders] lower case names that are collected instead of added
 * @return {Array<{key: String, value: String}>} the collected route-only headers
 */
function applyReply(envelope, reply, options) {
    let routeOnly = (options && options.routeOnlyHeaders) || new Set();
    let routed = [];
    let headers = envelope.headers;
    let milter = reply.milter || {};

    // removals first, so a header that is replaced does not survive next to the new one
    for (let [name, positions] of Object.entries(milter.remove_headers || {})) {
        for (let position of [].concat(positions)) {
            removeHeader(headers, name, position);
        }
    }

    for (let [name, spec] of Object.entries(milter.add_headers || {})) {
        let route = routeOnly.has(name.toLowerCase().trim());
        for (let entry of [].concat(spec)) {
            if (route) {
                routed.push({ key: name, value: entryValue(entry) });
            } else {
                insertHeader(headers, name, entryValue(entry), entryOrder(entry));
            }
        }
    }

    if (milter.change_from !== undefined) {
        envelope.from = milter.change_from;
    }

    if (milter.add_rcpt) {
        let to = [].concat(envelope.to || []);
        for (let rcpt of milter.add_rcpt) {
            if (!to.includes(rcpt)) {
                to.push(rcpt);
            }
        }
        envelope.to = to;
    }

    if (milter.del_rcpt) {
        envelope.to = [].concat(envelope.to || []).filter(rcpt => !milter.del_rcpt.includes(rcpt));
    }

    // inserted after the first header line, which is the Received line of this server
    [].concat(reply['dkim-signature'] || []).forEach((signature, i) => insertHeader(headers, 'DKIM-Signature', signature, i + 1));

    if (reply.action === 'rewrite subject' && reply.subject !== undefined) {
        headers.update('Subject', reply.subject);
    }

    return routed;
}

module.exports = { applyReply };
