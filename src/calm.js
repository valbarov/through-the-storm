// src/calm.js — breath events, baselines and the tension value (pure, no DOM).
//
// BreathDetector turns the chest trace into inhale events. A sharp inhale (a gust) is judged
// against the player's OWN recent inhales: peak slope > SHARP_RATIO x the median of the last
// inhales (probe 2026-12-10: the rest-phase scale differed 2x between runs, while sharp/normal
// was 1.7-2.1x within a run).
//
// TensionModel turns breathing rate, breath evenness and pulse into tension 0..1 against the
// player's calm baseline (docs/DESIGN.md, "Tension value").

'use strict';

const SLOPE_WINDOW_MS = 400;
const RANGE_WINDOW_MS = 10000;
const HISTORY_MS = 30000;
const GAP_RESET_MS = 1000;
const RISE_FRACTION = 0.15;    // inhale starts when slope > this x recent range per second
const END_FRACTION = 0.5;      // ... and ends when slope falls below END_FRACTION of that
const MIN_INHALE_MS = 250;
const SHARP_RATIO = 1.5;
const SHARP_HISTORY = 8;
const SHARP_MIN_HISTORY = 4;
const INTERVALS_KEPT = 6;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function median(values) {
    const v = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

class BreathDetector {
    constructor({ sign = 1, sharpRatio = SHARP_RATIO } = {}) {
        this.sign = sign;
        this.sharpRatio = sharpRatio;
        this.peaks = [];        // peak slopes of recent inhales (for the sharp test)
        this.starts = [];       // inhale start times (for rate and evenness)
        this.reset();
    }

    /** Drop the trace (gap, restart). Keeps the inhale history. */
    reset() {
        this.samples = [];
        this.inhale = null;     // { start, peak } while breathing in
    }

    /** Seed the sharp test with inhale peaks from the calm check-in. */
    seedPeaks(peaks) {
        this.peaks = peaks.filter((p) => p > 0).slice(-SHARP_HISTORY);
    }

    valueAt(t) {
        const s = this.samples;
        for (let i = s.length - 1; i > 0; i--) {
            if (s[i - 1].t <= t) {
                const a = s[i - 1];
                const b = s[i];
                if (b.t === a.t) return b.v;
                return a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
            }
        }
        return null;
    }

    range(t, windowMs) {
        let lo = Infinity;
        let hi = -Infinity;
        for (const s of this.samples) {
            if (s.t < t - windowMs) continue;
            if (s.v < lo) lo = s.v;
            if (s.v > hi) hi = s.v;
        }
        return hi > lo ? hi - lo : 0;
    }

    /** One chest sample (t ms, raw value). Returns an inhale event when an inhale ends, else null. */
    push(t, raw) {
        if (!Number.isFinite(raw) || !Number.isFinite(t)) return null;
        const last = this.samples[this.samples.length - 1];
        if (last && t <= last.t) return null;
        if (last && t - last.t > GAP_RESET_MS) this.reset();
        const v = raw * this.sign;
        this.samples.push({ t, v });
        while (this.samples.length && this.samples[0].t < t - HISTORY_MS) this.samples.shift();

        const prev = this.valueAt(t - SLOPE_WINDOW_MS);
        if (prev == null) return null;
        const slope = (v - prev) / (SLOPE_WINDOW_MS / 1000);
        // Scale from the recent range, but not below half of the 30 s range (a held breath
        // must not shrink the dead zone to noise).
        const scale = Math.max(this.range(t, RANGE_WINDOW_MS), 0.5 * this.range(t, HISTORY_MS));
        if (!(scale > 0)) return null;
        const rise = RISE_FRACTION * scale;

        if (!this.inhale) {
            if (slope > rise) {
                this.inhale = { start: t, peak: slope };
                this.starts.push(t);
                if (this.starts.length > INTERVALS_KEPT + 1) this.starts.shift();
            }
            return null;
        }
        if (slope > this.inhale.peak) this.inhale.peak = slope;
        if (slope >= rise * END_FRACTION) return null;

        const { start, peak } = this.inhale;
        this.inhale = null;
        if (t - start < MIN_INHALE_MS) return null;
        const base = this.peaks.length >= SHARP_MIN_HISTORY ? median(this.peaks) : null;
        const ratio = base ? peak / base : null;
        const sharp = ratio != null && ratio > this.sharpRatio;
        this.peaks.push(peak);
        if (this.peaks.length > SHARP_HISTORY) this.peaks.shift();
        return { type: 'inhale', t, start, durationMs: t - start, peak, ratio, sharp };
    }

    /** Breaths per minute from the inhale starts, or null. */
    ownRate() {
        if (this.starts.length < 3) return null;
        const iv = [];
        for (let i = 1; i < this.starts.length; i++) iv.push(this.starts[i] - this.starts[i - 1]);
        const m = median(iv);
        return m > 0 ? 60000 / m : null;
    }

    /** Unevenness of the breath intervals: coefficient of variation, or null. */
    intervalCv() {
        if (this.starts.length < 4) return null;
        const iv = [];
        for (let i = 1; i < this.starts.length; i++) iv.push(this.starts[i] - this.starts[i - 1]);
        const mean = iv.reduce((a, b) => a + b, 0) / iv.length;
        const sd = Math.sqrt(iv.reduce((a, b) => a + (b - mean) ** 2, 0) / iv.length);
        return mean > 0 ? sd / mean : null;
    }

    /** Ms since the last inhale started (Infinity before the first). */
    sinceInhale(t) {
        return this.starts.length ? t - this.starts[this.starts.length - 1] : Infinity;
    }
}

/** Collects the calm check-in: stable SDK rates, stable pulses, own inhale peaks and rate. */
class CheckIn {
    constructor() {
        this.rates = [];
        this.pulses = [];
        this.peaks = [];
    }

    addRate(v, stable) {
        if (stable && Number.isFinite(v) && v > 2 && v < 60) this.rates.push(v);
    }

    addPulse(v, stable) {
        if (stable && Number.isFinite(v) && v > 35 && v < 200) this.pulses.push(v);
    }

    addInhale(ev) {
        if (ev && ev.peak > 0) this.peaks.push(ev.peak);
    }

    /** { breathRate, pulse, peaks }: medians; null where nothing stable was seen. */
    result(ownRate = null) {
        return {
            breathRate: median(this.rates) ?? ownRate ?? null,
            pulse: this.pulses.length >= 3 ? median(this.pulses) : null,
            peaks: this.peaks.slice(-SHARP_HISTORY),
        };
    }
}

const BREATH_SPAN = 6;        // breaths/min above baseline for full breath tension
const PULSE_SPAN = 15;        // bpm above baseline for full pulse tension
const CV_CALM = 0.15;         // breath interval CV at or below this: even
const CV_SPAN = 0.35;
const CV_WEIGHT = 0.3;
const BREATH_TAU_MS = 15000;
const PULSE_TAU_MS = 25000;
const NEUTRAL_TAU_MS = 10000;
const NO_BREATH_MS = 12000;
const NEUTRAL = 0.5;
const LEARN_TAU_MS = 60000;   // baseline follows a calmer player with this time constant
const LEARN_MAX_CV = 0.25;    // ... only from steady breathing
const LEARN_MAX_SYNC = 0.3;   // ... and not while following the guide
const BREATH_FLOOR = 0.7;     // never below 70% of the check-in breathing rate
const PULSE_FLOOR = 0.85;     // never below 85% of the check-in pulse

function ease(value, target, dtMs, tauMs) {
    if (value == null) return target;
    return value + (target - value) * (1 - Math.exp(-Math.max(0, dtMs) / tauMs));
}

class TensionModel {
    constructor() {
        this.baseline = { breathRate: null, pulse: null };
        this.breath = NEUTRAL;
        this.pulse = null;
        this.t = null;
        this.breathHold = false;
    }

    setBaseline({ breathRate = null, pulse = null } = {}) {
        this.baseline = { breathRate, pulse };
        this.initial = { breathRate, pulse };
        this.pulse = pulse != null ? NEUTRAL : null;
    }

    /**
     * Late baseline: a value the short check-in could not learn is taken from the first usable
     * reading in the voyage (then it learns downwards as usual).
     */
    fillBaseline({ breathRate = null, pulse = null } = {}) {
        if (!this.initial) this.setBaseline({});
        if (this.baseline.breathRate == null && Number.isFinite(breathRate)) {
            this.baseline.breathRate = this.initial.breathRate = breathRate;
        }
        if (this.baseline.pulse == null && Number.isFinite(pulse)) {
            this.baseline.pulse = this.initial.pulse = pulse;
            if (this.pulse == null) this.pulse = NEUTRAL;
        }
    }

    /**
     * The baseline learns downwards: when the player is calmer than at the check-in (a tense
     * check-in must not make "tense" count as calm), it moves slowly to the calmer value.
     * Breathing learns only while NOT following the lighthouse guide (guided slow breathing is
     * not the player's natural calm). Floors keep it from running away.
     */
    learn(dt, { rate, cv, pulse, sync }) {
        const k = 1 - Math.exp(-Math.max(0, dt) / LEARN_TAU_MS);
        const b = this.baseline;
        const steady = !Number.isFinite(cv) || cv < LEARN_MAX_CV;
        if (b.breathRate != null && Number.isFinite(rate) && rate < b.breathRate && steady && !(sync > LEARN_MAX_SYNC)) {
            b.breathRate = Math.max(this.initial.breathRate * BREATH_FLOOR, b.breathRate + (rate - b.breathRate) * k);
        }
        if (b.pulse != null && Number.isFinite(pulse) && pulse < b.pulse) {
            b.pulse = Math.max(this.initial.pulse * PULSE_FLOOR, b.pulse + (pulse - b.pulse) * k);
        }
    }

    /**
     * input: { rate, cv, pulse (null when off or not stable), valid, talking, sinceInhaleMs }.
     * Returns { breath, pulse, tension, breathHold }.
     */
    update(t, input) {
        const dt = this.t == null ? 0 : t - this.t;
        this.t = t;
        const { rate, cv, pulse, valid, talking, sinceInhaleMs, sync } = input;
        this.breathHold = Number.isFinite(sinceInhaleMs) && sinceInhaleMs > NO_BREATH_MS;
        const usable = valid && !talking && !this.breathHold;
        if (usable) this.learn(dt, { rate, cv, pulse, sync });

        const baseRate = this.baseline.breathRate;
        if (usable && Number.isFinite(rate) && baseRate != null) {
            let target = clamp((rate - baseRate) / BREATH_SPAN, 0, 1);
            if (Number.isFinite(cv)) target = clamp(target + CV_WEIGHT * clamp((cv - CV_CALM) / CV_SPAN, 0, 1), 0, 1);
            this.breath = ease(this.breath, target, dt, BREATH_TAU_MS);
        } else {
            // Missing or unusable signal: hold, then drift to neutral. Never towards calm.
            this.breath = ease(this.breath, NEUTRAL, dt, NEUTRAL_TAU_MS);
        }

        const basePulse = this.baseline.pulse;
        if (basePulse != null) {
            if (usable && Number.isFinite(pulse)) {
                this.pulse = ease(this.pulse, clamp((pulse - basePulse) / PULSE_SPAN, 0, 1), dt, PULSE_TAU_MS);
            } else {
                this.pulse = ease(this.pulse, NEUTRAL, dt, NEUTRAL_TAU_MS);
            }
        }
        const tension = this.pulse != null ? Math.max(this.breath, this.pulse) : this.breath;
        return { breath: this.breath, pulse: this.pulse, tension, breathHold: this.breathHold };
    }
}

// ---- lighthouse breathing guide -----------------------------------------------------------

const GUIDE_PERIOD_MS = 10000;   // 6 breaths per minute
const GUIDE_INHALE = 0.4;        // 4 s in, 6 s out
const SYNC_WINDOW_MS = 20000;    // two guide breaths
const SYNC_STEP_MS = 100;        // 10 Hz grid
// Lag search, as a share of the guide period: people may lead the light a little (they see it
// coming) or follow it late (reaction + SDK delay). 10 s guide: -1..+2 s. Probe, 6 s cues: best
// lag was -0.5 s. A wider window would let an anti-phase breather count as in step.
const SYNC_LAG_MIN = -0.1;
const SYNC_LAG_MAX = 0.2;
const SYNC_EVERY_MS = 500;
const SYNC_TAU_MS = 3000;
const SYNC_R_LOW = 0.35;         // correlation at or below this: not in step (probe controls: median <= 0.29)
const SYNC_R_HIGH = 0.7;         // at or above this: fully in step (probe, breathing on cue: median 0.73)

/** Guide "lungs" 0..1 at time t: smooth rise for the inhale part, smooth fall for the rest. */
function guideValue(t, start, periodMs = GUIDE_PERIOD_MS, inhale = GUIDE_INHALE) {
    const p = ((((t - start) % periodMs) + periodMs) % periodMs) / periodMs;
    if (p < inhale) return 0.5 - 0.5 * Math.cos((Math.PI * p) / inhale);
    return 0.5 + 0.5 * Math.cos((Math.PI * (p - inhale)) / (1 - inhale));
}

function pearson(a, b) {
    const n = a.length;
    let ma = 0;
    let mb = 0;
    for (let i = 0; i < n; i++) {
        ma += a[i];
        mb += b[i];
    }
    ma /= n;
    mb /= n;
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    for (let i = 0; i < n; i++) {
        const da = a[i] - ma;
        const db = b[i] - mb;
        sab += da * db;
        saa += da * da;
        sbb += db * db;
    }
    if (!(saa > 1e-12) || !(sbb > 1e-12)) return 0;
    return sab / Math.sqrt(saa * sbb);
}

/**
 * How well the chest trace follows the guide: best Pearson correlation over a small lag range in the
 * last 20 s, mapped 0.3..0.8 -> 0..1 and smoothed. A held breath or other rhythm gives ~0.
 */
class GuideSync {
    constructor({ sign = 1, periodMs = GUIDE_PERIOD_MS, inhale = GUIDE_INHALE } = {}) {
        this.sign = sign;
        this.periodMs = periodMs;
        this.inhale = inhale;
        this.start = null;
        this.samples = [];
        this.sync = 0;
        this.r = 0;
        this.lastCalc = null;
        this.t = null;
    }

    begin(t) {
        this.start = t;
        this.sync = 0;
        this.samples = [];
        this.lastCalc = null;
        this.t = null;
    }

    stop() {
        this.start = null;
        this.sync = 0;
    }

    guide(t) {
        return this.start == null ? null : guideValue(t, this.start, this.periodMs, this.inhale);
    }

    push(t, v) {
        if (this.start == null || !Number.isFinite(v)) return;
        const last = this.samples[this.samples.length - 1];
        if (last && t <= last.t) return;
        this.samples.push({ t, v: v * this.sign });
        const keep = t - SYNC_WINDOW_MS - 1000;
        while (this.samples.length && this.samples[0].t < keep) this.samples.shift();
    }

    valueAt(t) {
        const s = this.samples;
        for (let i = s.length - 1; i > 0; i--) {
            if (s[i - 1].t <= t) {
                if (s[i].t < t || s[i].t - s[i - 1].t > 600) return null;
                const a = s[i - 1];
                const b = s[i];
                return b.t === a.t ? b.v : a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
            }
        }
        return null;
    }

    /** Correlation now (raw r), or null when the trace does not cover the window. */
    correlation(t) {
        const n = Math.floor(SYNC_WINDOW_MS / SYNC_STEP_MS);
        const chest = [];
        const times = [];
        for (let i = 0; i < n; i++) {
            const ti = t - SYNC_WINDOW_MS + i * SYNC_STEP_MS;
            const v = this.valueAt(ti);
            if (v == null) continue;
            chest.push(v);
            times.push(ti);
        }
        if (chest.length < n * 0.8) return null;
        let best = -1;
        const step = this.periodMs / 50;
        for (let lag = SYNC_LAG_MIN * this.periodMs; lag <= SYNC_LAG_MAX * this.periodMs + 1; lag += step) {
            const g = times.map((ti) => guideValue(ti - lag, this.start, this.periodMs, this.inhale));
            best = Math.max(best, pearson(chest, g));
        }
        return best;
    }

    /** Smoothed sync 0..1 at time t. `usable` false (bad signal, talking) lets it fall to 0. */
    update(t, usable = true) {
        const dt = this.t == null ? 0 : t - this.t;
        this.t = t;
        if (this.start == null) return (this.sync = 0);
        if (this.lastCalc == null || t - this.lastCalc >= SYNC_EVERY_MS) {
            this.lastCalc = t;
            const r = usable && t - this.start >= SYNC_WINDOW_MS / 2 ? this.correlation(t) : null;
            this.r = r == null ? 0 : r;
        }
        const target = Math.max(0, Math.min(1, (this.r - SYNC_R_LOW) / (SYNC_R_HIGH - SYNC_R_LOW)));
        this.sync += (target - this.sync) * (1 - Math.exp(-dt / SYNC_TAU_MS));
        return this.sync;
    }
}

module.exports = { BreathDetector, CheckIn, TensionModel, GuideSync, guideValue, pearson, median, SHARP_RATIO, NO_BREATH_MS, GUIDE_PERIOD_MS };
