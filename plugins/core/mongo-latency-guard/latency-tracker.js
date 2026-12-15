'use strict';

// Per-process view of how slow MongoDB writes are. Two terms, because each one alone is blind:
// the EWMA of completed writes cannot see a write that never returns, the age of the oldest
// write still in flight can. Neither sees a MongoDB with no writable server, because a command
// that has nowhere to go never starts - that comes from the driver's topology instead.

const DEFAULTS = {
    // The average is ignored once no write has completed for this long, so an idle process does not keep an old verdict
    windowMs: 10000,
    alpha: 0.3,
    // An in-flight entry whose completion event was lost would otherwise age forever
    inflightMaxAgeMs: 120000,
    inflightMax: 10000
};

class LatencyTracker {
    constructor(options) {
        this.options = Object.assign({}, DEFAULTS);
        this.inflight = new Map();
        this.ewmaMs = 0;
        this.samples = 0;
        this.lastSampleAt = 0;
        this.droppedInflight = 0;
        // Writable until the driver says otherwise: no evidence must not refuse mail
        this.unwritableSince = 0;
        this.configure(options);
    }

    configure(options) {
        Object.keys(DEFAULTS).forEach(key => {
            let value = Number(options && options[key]);
            // Above 1 alpha gives the previous average a negative weight
            if (Number.isFinite(value) && value > 0 && (key !== 'alpha' || value <= 1)) {
                this.options[key] = value;
            }
        });
    }

    begin(key) {
        if (this.inflight.size >= this.options.inflightMax) {
            this.droppedInflight++;
            return;
        }
        this.inflight.set(key, Date.now());
    }

    end(key) {
        let startedAt = this.inflight.get(key);
        if (startedAt === undefined) {
            return;
        }
        this.inflight.delete(key);
        this.observe(Date.now() - startedAt);
    }

    setWritable(writable) {
        if (writable) {
            this.unwritableSince = 0;
            return;
        }
        this.unwritableSince = this.unwritableSince || Date.now();
    }

    observe(ms) {
        if (!Number.isFinite(ms) || ms < 0) {
            return;
        }
        let now = Date.now();
        // A stale average starts over, so samples counts only the current run of evidence
        if (this.lastSampleAt && now - this.lastSampleAt > this.options.windowMs) {
            this.samples = 0;
        }
        let alpha = this.options.alpha;
        this.ewmaMs = this.samples ? alpha * ms + (1 - alpha) * this.ewmaMs : ms;
        this.samples++;
        this.lastSampleAt = now;
    }

    inflightAgeMs(now) {
        let oldest = 0;
        for (let [key, startedAt] of this.inflight) {
            let age = now - startedAt;
            if (age > this.options.inflightMaxAgeMs) {
                this.inflight.delete(key);
                this.droppedInflight++;
                continue;
            }
            oldest = Math.max(oldest, age);
        }
        return oldest;
    }

    snapshot(now) {
        now = now || Date.now();
        let inflightMs = this.inflightAgeMs(now);
        let fresh = this.lastSampleAt && now - this.lastSampleAt <= this.options.windowMs;
        let ewmaMs = fresh ? this.ewmaMs : 0;
        return {
            ewmaMs: Math.round(ewmaMs),
            inflightMs,
            writable: !this.unwritableSince,
            unwritableMs: this.unwritableSince ? now - this.unwritableSince : 0,
            signalMs: Math.round(Math.max(ewmaMs, inflightMs)),
            samples: fresh ? this.samples : 0,
            inflight: this.inflight.size,
            droppedInflight: this.droppedInflight
        };
    }
}

module.exports = LatencyTracker;
