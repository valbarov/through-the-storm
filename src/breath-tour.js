// src/breath-tour.js — the guided tour in breath mode: a made-up player (no camera, no real
// person) whose signals are made live, so they can answer the adaptive rock course.
//
// It is a sample source like ReplaySource (poll / begin / seek / position), and its samples go
// through the same processor, course and storm as the camera's. What the made-up player does:
//   check-in: normal breathing at 15/min, then follows the two ring breaths (0.7 s late);
//   voyage:   breathes so the ship reaches each gap (follows the course a little ahead, since the
//             chest smoothing and the ship lag ~0.35 s), deeper and slower as the gaps spread,
//             then lighter; once (after ~30 s) breathes too fast for one breath and misses a gap;
//             looks left / right to blow wreckage off the course;
//             pulse 74 bpm settling to 62 as the path reaches calm.
// Captions explain each cause; the game's own notes, lights and bars show the effect.

'use strict';

const { guideValue } = require('./calm');
const { AMP_M } = require('./course');

const CAL = { ok: true, left: 0.52, center: 0.5, right: 0.48 };
const DEPTH = 1;                 // raw chest units, peak to trough, of a normal breath
const START_RATE = 15;
const CUE_LAG_MS = 700;
const ANTICIPATE_S = 0.35;
const SAMPLE_MS = 1000 / 30;
const MISTAKE_AFTER_S = 30;
const MISTAKE_SPEED = 1.7;
const CAPTION_MIN_MS = 9000;
const CAPTION_MAX_MS = 14000;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const smooth = (x) => {
    const u = clamp(x, 0, 1);
    return u * u * (3 - 2 * u);
};

class BreathTourSource {
    /** ctx(): { proc, voyage, screen } from the game, read on each poll. */
    constructor(ctx) {
        this.ctx = ctx;
        this.calibration = CAL;
        this.depth = DEPTH;
        this.begin(0);
    }

    begin(now) {
        this.start = now;
        this.last = null;
        this.voyageAt = null;
        this.look = 0;
        this.noise = 0;
        this.seed = 20261211;
        this.mistake = null;     // { from, to, phase0 } in page ms
        this.mistakeDone = false;
        this.captions = [];      // queue of texts
        this.caption = null;     // { text, since }
        this.seen = {};
        this.lastSlow = 0;
    }

    /** The voyage starts now (the game calls this at the voyage start). */
    seek(now) {
        this.voyageAt = now;
    }

    position(now) {
        return now - this.start;
    }

    rand() {
        this.seed = (this.seed + 0x6d2b79f5) | 0;
        let x = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
        return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    }

    /**
     * Queue a caption once. when: 'queue' (after the others), 'now' (at once, the others wait),
     * 'only' (at once, the others are dropped: the end of the voyage).
     */
    say(key, text, when = 'queue') {
        if (this.seen[key]) return;
        this.seen[key] = true;
        if (when === 'queue') return void this.captions.push(text);
        if (when === 'only') this.captions = [];
        this.captions.unshift(text);
        this.caption = null;
    }

    /** Caption to show now (or null). Each stays at least 9 s, at most 14 s. */
    captionAt(now) {
        const c = this.caption;
        const due = !c || now - c.since >= CAPTION_MIN_MS;
        if (due && this.captions.length) this.caption = { text: this.captions.shift(), since: now };
        else if (c && now - c.since >= CAPTION_MAX_MS) this.caption = null;
        return this.caption ? this.caption.text : null;
    }

    /** Samples due since the last poll, made at 30 per second. */
    poll(now) {
        const out = [];
        if (this.last == null) {
            this.last = now - SAMPLE_MS;
            out.push({ k: 'talk', t: now, on: false });
        }
        for (let t = this.last + SAMPLE_MS; t <= now; t += SAMPLE_MS) {
            this.last = t;
            this.makeAt(t, out);
        }
        return out;
    }

    makeAt(t, out) {
        const { proc, voyage, screen } = this.ctx();
        const v = this.voyageAt != null && voyage && voyage.course ? voyage : null;
        if (Math.round(t / SAMPLE_MS) % 15 === 0) out.push({ k: 'valid', t, ok: true, name: 'kOk', hint: '' });
        this.noise += (this.rand() - 0.5) * 0.004;
        this.noise *= 0.98;

        // Chest.
        let chest;
        let rate = START_RATE;
        if (!v) {
            const cues = proc && proc.cues;
            if (cues) {
                chest = (guideValue(t - CUE_LAG_MS, cues.start, cues.periodMs, 0.5) - 0.5) * DEPTH;
                rate = 60000 / cues.periodMs;
                this.say('cues', 'The made-up player breathes with the ring twice. The game finds which way the chest signal goes on this camera and how late it comes.');
            } else {
                chest = (guideValue(t, this.start, 60000 / START_RATE, 0.4) - 0.5) * DEPTH;
                if (screen === 'checkin') this.say('checkin', 'Guided tour with a made-up player (no camera, no real person). In the harbour the game learns their normal breathing: 15 breaths a minute.');
            }
        } else {
            chest = this.voyageChest(t, v);
            rate = this.mistake && t < this.mistake.to ? (60 / v.course.P) * MISTAKE_SPEED : 60 / v.course.P;
            this.voyageCaptions(t, v);
        }
        out.push({ k: 'chest', t, v: chest + this.noise });

        // Rate and pulse once a second.
        if (Math.round(t / SAMPLE_MS) % 30 === 0) {
            out.push({ k: 'rate', t, v: rate, stable: true });
            const progress = v ? v.course.progress() : 0;
            out.push({ k: 'pulse', t, v: 74 - 12 * progress + (this.rand() - 0.5), stable: t - this.start > 5000 });
        }

        // Eyes: look to the side where wreckage on the course lies, to blow it further away.
        let want = 0;
        if (v) {
            const ahead = v.hazards.filter((h) => h.type === 'debris' && h.z > v.ship.z + 5 && h.z < v.ship.z + 75);
            const near = ahead.find((h) => Math.abs(h.x - v.course.xAt(h.z)) < 9);
            if (near) {
                want = near.x >= v.course.xAt(near.z) ? 1 : -1;
                this.say('wind', `Wreckage drifts onto the course. The made-up player looks ${want > 0 ? 'right' : 'left'}: the wind turns and blows it away. The wind never moves the ship.`);
            }
        }
        this.look += (want - this.look) * (1 - Math.exp(-SAMPLE_MS / 300));
        out.push({ k: 'gaze', t, raw: CAL.center - 0.02 * this.look, open: 0.3, head: null });
    }

    /** The made-up player's chest in the voyage: reach the course, or the scripted mistake. */
    voyageChest(t, v) {
        const course = v.course;
        const posAt = (z) => course.xAt(z) / AMP_M;
        const pos = posAt(v.ship.z + ANTICIPATE_S * v.ship.speed);
        const vt = (t - this.voyageAt) / 1000;
        // The mistake: right after a gate, breathe too fast for one breath of the course.
        if (!this.mistakeDone && !this.mistake && vt > MISTAKE_AFTER_S && (course.phase === 'slow' || course.phase === 'light')) {
            const justPassed = course.gates.some((g) => g.ok != null && v.ship.z - g.z < 2);
            if (justPassed) this.mistake = { from: t, to: t + course.P * 1000, amp: course.A, pos0: pos };
        }
        if (this.mistake) {
            const m = this.mistake;
            if (t >= m.to) {
                this.mistake = null;
                this.mistakeDone = true;
            } else {
                const k = (t - m.from) / 1000;
                const fast = m.pos0 * Math.cos((2 * Math.PI * k * MISTAKE_SPEED) / course.P);
                const blend = smooth((t - m.from) / 600) * smooth((m.to - t) / 600);
                this.say('mistake', 'Here the made-up player breathes too fast for one breath: the ship misses the gap, and the note says why. The next gaps wait for them.', 'now');
                return (pos + (fast - pos) * blend) * (DEPTH / 2);
            }
        }
        return pos * (DEPTH / 2);
    }

    voyageCaptions(t, v) {
        const vt = (t - this.voyageAt) / 1000;
        const c = v.course;
        if (v.phase === 'storm') {
            this.say('start', 'Breathing in sails the ship right, breathing out sails it left. The chart below shows the made-up chest; the lighthouse lamp shows it too.');
            if (vt > 6) this.say('gaps', 'At every turn the rocks leave a gap: a red light on the inside, a green one outside. The first breath is practice.');
            if (c.phase === 'slow' && c.P > c.P0 + 0.01) this.say('slower', 'The gaps come further apart and wider: to reach them, the player breathes slower and deeper. Never more air per minute than at the start.');
            if (vt > 30) this.say('pulse', 'The red lamp on the mast blinks with the pulse (only if the player opts in). A calmer pulse brings smaller waves.');
            if (c.phase === 'light') this.say('light', 'Slow pace reached: 6 breaths a minute. Now the gaps come closer to the middle: lighter breaths.');
            if (c.calm) this.say('calm', 'Calm, light breathing: the storm breaks up. (Without it, the storm still ends after the storm length.)', 'only');
        } else {
            this.say('ending', 'The calm sea. The sea and the sun breathe with the player. The logbook shows how many breaths went through the gaps.', 'only');
        }
    }
}

module.exports = { BreathTourSource, CAL: CAL };
