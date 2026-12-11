// src/replay.js — the judge sample: record and play back signal samples (no video, no landmarks).
//
// File format (JSON): { version: 1, label, recordedAt, calibration, durationMs, samples: [...] }
// with samples encoded as short arrays (t in ms from the start of the recording):
//   ['g', t, raw, open, head]   ['c', t, v]   ['r', t, v, stable]   ['p', t, v, stable]
//   ['k', t, on]          ['v', t, ok, name, hint]

'use strict';

const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);

function encode(s, t0) {
    const t = r1(s.t - t0);
    switch (s.k) {
        case 'gaze': return Number.isFinite(s.head) ? ['g', t, r4(s.raw), r4(s.open), r4(s.head)] : ['g', t, r4(s.raw), r4(s.open)];
        case 'chest': return ['c', t, r4(s.v)];
        case 'rate': return ['r', t, r1(s.v), s.stable ? 1 : 0];
        case 'pulse': return ['p', t, r1(s.v), s.stable ? 1 : 0];
        case 'talk': return ['k', t, s.on ? 1 : 0];
        case 'valid': return ['v', t, s.ok ? 1 : 0, s.name || '', s.hint || ''];
        default: return null;
    }
}

function decode(a, offset) {
    const t = a[1] + offset;
    switch (a[0]) {
        case 'g': return { k: 'gaze', t, raw: a[2], open: a[3], head: Number.isFinite(a[4]) ? a[4] : null };
        case 'c': return { k: 'chest', t, v: a[2] };
        case 'r': return { k: 'rate', t, v: a[2], stable: Boolean(a[3]) };
        case 'p': return { k: 'pulse', t, v: a[2], stable: Boolean(a[3]) };
        case 'k': return { k: 'talk', t, on: Boolean(a[2]) };
        case 'v': return { k: 'valid', t, ok: Boolean(a[2]), name: a[3], hint: a[4] };
        default: return null;
    }
}

/** Checks a parsed sample file. Throws with a plain reason when it is not usable. */
function validateSample(json) {
    if (!json || json.version !== 1 || !Array.isArray(json.samples)) throw new Error('not a sample file (version 1)');
    if (!json.samples.length) throw new Error('the sample file has no samples');
    const duration = json.samples[json.samples.length - 1][1];
    if (!(duration > 10000)) throw new Error('the sample is shorter than 10 s');
    return { ...json, durationMs: json.durationMs || duration };
}

/**
 * Plays a sample file in real time. poll(now) returns the samples that are due, with t on the
 * page clock. With loop, the recording repeats (the voyage can be longer than the file).
 */
class ReplaySource {
    constructor(sample, { loop = true } = {}) {
        this.sample = validateSample(sample);
        this.loop = loop;
        this.calibration = sample.calibration || null;
        this.start = null;
        this.index = 0;
        this.offset = 0;
        this.ended = false;
    }

    begin(now) {
        this.start = now;
        this.offset = now;
        this.index = 0;
        this.ended = false;
    }

    /** Jump to `ms` of the recording at page time `now` (samples before it are skipped). */
    seek(now, ms) {
        this.offset = now - ms;
        this.index = 0;
        const list = this.sample.samples;
        while (this.index < list.length && list[this.index][1] < ms) this.index++;
        this.ended = false;
    }

    /** Position in the recording at page time `now` (ms). */
    position(now) {
        return now - this.offset;
    }

    poll(now) {
        if (this.start == null) this.begin(now);
        const out = [];
        const list = this.sample.samples;
        for (;;) {
            if (this.index >= list.length) {
                if (!this.loop) {
                    this.ended = true;
                    break;
                }
                // Next loop starts a little after the last sample; the gap resets the breath trace.
                this.offset += this.sample.durationMs + 1500;
                this.index = 0;
            }
            const a = list[this.index];
            if (a[1] + this.offset > now) break;
            const s = decode(a, this.offset);
            if (s) out.push(s);
            this.index++;
        }
        return out;
    }
}

/** Collects live samples (developer option). */
class Recorder {
    constructor() {
        this.samples = [];
        this.t0 = null;
    }

    add(s) {
        if (this.t0 == null) this.t0 = s.t;
        const a = encode(s, this.t0);
        if (a) this.samples.push(a);
    }

    toJSON({ label = 'Sample recording', calibration = null } = {}) {
        const last = this.samples[this.samples.length - 1];
        return {
            version: 1,
            label,
            recordedAt: new Date().toISOString(),
            calibration,
            durationMs: last ? last[1] : 0,
            samples: this.samples,
        };
    }
}

module.exports = { ReplaySource, Recorder, encode, decode, validateSample };
