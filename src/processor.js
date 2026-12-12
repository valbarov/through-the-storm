// src/processor.js — turns signal samples into game controls and events (pure, no DOM).
//
// Samples come from the camera (src/sdk-source.js) or from a replay file (src/replay.js), in
// one format:
//   { k: 'gaze',  t, raw, open }          iris ratio between the eye corners, eye openness
//   { k: 'chest', t, v }                  chest breathing trace
//   { k: 'rate',  t, v, stable }          breathing rate (SDK)
//   { k: 'pulse', t, v, stable }          pulse rate (SDK, only when the player opted in)
//   { k: 'talk',  t, on }
//   { k: 'valid', t, ok, name, hint }     SDK validation status
// t is in ms on the page clock.
//
// update(t) returns the controls; drain() returns events since the last call:
//   { type: 'gust', strength, t }    a sharp breath in (only during the voyage)
//   { type: 'inhale', t, sharp }     every breath in
//   { type: 'eyesClosed', t }        eyes closed for EYES_CLOSED_HOLD_MS (pause)

'use strict';

const { mapGaze, Smoother, EAR_CLOSED } = require('./gaze');
const { BreathDetector, CheckIn, TensionModel, GuideSync, ChestPosition, detectSign, median } = require('./calm');

const STEER_TAU_MS = 120;        // probe: 150 ms gave 543-642 ms delay; calibration now spans only
                                 // the middle half of the screen, so the raw value is noisier
const STEER_DEADZONE = 0.2;
const STEER_FULL = 0.85;
const STEER_ZONE = 0.25;         // full steering this far from the screen centre (share of width)         // |gaze| at or beyond this = full turn (the calibration dots are 1.0)
const TRAIL_MS = 15000;          // chest trace kept for the on-screen breathing panel
const GAZE_FRESH_MS = 500;
const RATE_FRESH_MS = 5000;
const EYES_CLOSED_HOLD_MS = 1500;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function deadzone(v, dz, full = 1) {
    const a = Math.abs(v);
    return a <= dz ? 0 : Math.sign(v) * Math.min(1, (a - dz) / (full - dz));
}

class SignalProcessor {
    /**
     * options: { usePulse, breathSign (+1/-1), sensitivity (0.5..2), control ('breath' | 'eyes') }
     * Breath mode: the chest level steers (breathPos), the eyes set the wind (steer), no gusts.
     */
    constructor({ usePulse = false, breathSign = 1, sensitivity = 1, control = 'eyes' } = {}) {
        this.usePulse = usePulse;
        this.control = control;
        this.chestPos = new ChestPosition({ sign: breathSign });
        this.cues = null;              // breath mode check-in: { start, periodMs, count }
        this.signCheck = null;         // { sign, r, lagMs } from the cues
        this.sensitivity = sensitivity;
        this.calibration = null;
        this.breath = new BreathDetector({ sign: breathSign });
        this.tension = new TensionModel();
        this.guide = new GuideSync({ sign: breathSign });
        this.smoother = new Smoother(STEER_TAU_MS);
        this.checkIn = null;
        this.voyage = false;           // gusts only during the voyage
        this.events = [];
        this.gaze = null;              // { t, raw, open }
        this.rate = null;              // { t, v, stable }
        this.pulse = null;
        this.talking = false;
        this.valid = { ok: false, name: 'waiting', hint: '', since: null };
        this.closedSince = null;
        this.closedFired = false;
        this.lastT = 0;
        this.out = null;
        this.trail = [];               // recent chest trace (display only)
        this.lastStablePulse = null;   // display only
        this.breathSign = breathSign;
        this.latePulses = [];          // stable pulse readings for a late pulse baseline
        this.chestLevel = null;        // 0 (lungs empty) .. 1 (full), smoothed, display only
        this.chestT = null;
    }

    setCalibration(cal) {
        this.calibration = cal && cal.ok ? cal : null;
        this.smoother.reset();
    }

    beginCheckIn() {
        this.checkIn = new CheckIn();
        this.checkInStart = this.lastT || null;
        this.cues = null;
    }

    /** Breath mode check-in: breathing cues start at t (to find which way is "in"). */
    startCues(t, periodMs, count) {
        this.cues = { start: t, periodMs, count };
    }

    /** Ends the check-in, applies the baseline and returns it. */
    endCheckIn() {
        const ci = this.checkIn;
        this.checkIn = null;
        if (!ci) return null;
        const baseline = ci.result(this.breath.ownRate());
        if (!this.usePulse) baseline.pulse = null;
        if (this.cues) {
            // Which way is "in": the trace against the cues. Unclear: keep the SDK's way.
            const c = this.cues;
            this.signCheck = detectSign(this.chestPos.samples, c.start, c.periodMs, c.count);
            if (this.signCheck.sign < 0) {
                this.setBreathSign(-this.breathSign);
                baseline.peaks = [];
            }
        }
        if (this.control === 'breath') {
            const t1 = this.lastT;
            const t0 = this.checkInStart ?? t1 - 20000;
            const period = Number.isFinite(baseline.breathRate) && baseline.breathRate > 0 ? 60000 / baseline.breathRate : 5000;
            const depth = this.chestPos.estimateDepth(t0, t1, period);
            this.chestPos.setDepth(depth);
            baseline.depth = depth;
        }
        this.cues = null;
        this.applyBaseline(baseline);
        return baseline;
    }

    setBreathSign(sign) {
        this.breathSign = sign;
        this.breath.setSign(sign);
        this.guide.sign = sign;
        this.chestPos.setSign(sign);
    }

    applyBaseline(baseline) {
        this.tension.setBaseline(baseline);
        if (baseline.peaks && baseline.peaks.length) this.breath.seedPeaks(baseline.peaks);
    }

    setVoyage(on) {
        this.voyage = on;
    }

    /** Lighthouse breathing guide: start at time t (null stops it). */
    startGuide(t) {
        if (t == null) this.guide.stop();
        else this.guide.begin(t);
    }

    ingest(s) {
        if (!s || !Number.isFinite(s.t)) return;
        switch (s.k) {
            case 'gaze':
                this.gaze = { t: s.t, raw: s.raw, open: s.open, head: Number.isFinite(s.head) ? s.head : null };
                this.trackEyes(s);
                // Smooth per gaze sample (update() may run many times between samples).
                if (this.valid.ok && Number.isFinite(s.open) && s.open >= EAR_CLOSED) {
                    const g = mapGaze(this.calibration, s.raw, s.head);
                    if (g != null) this.smoother.push(g, s.t);
                }
                break;
            case 'chest': {
                this.trail.push({ t: s.t, v: s.v });
                while (this.trail.length && this.trail[0].t < s.t - TRAIL_MS) this.trail.shift();
                this.guide.push(s.t, s.v);
                this.chestPos.push(s.t, s.v);
                const ev = this.breath.push(s.t, s.v);
                if (!ev) break;
                if (this.checkIn && !this.cues) this.checkIn.addInhale(ev); // cued breaths are not the normal ones
                this.events.push({ type: 'inhale', t: s.t, sharp: ev.sharp });
                if (ev.sharp && this.voyage && this.valid.ok && !this.talking && this.control !== 'breath') {
                    this.events.push({ type: 'gust', t: s.t, strength: clamp((ev.ratio - 1) / 2, 0.3, 1) });
                }
                break;
            }
            case 'rate':
                this.rate = { t: s.t, v: s.v, stable: Boolean(s.stable) };
                if (this.checkIn && !this.cues) this.checkIn.addRate(s.v, s.stable);
                break;
            case 'pulse':
                if (!this.usePulse) break;
                this.pulse = { t: s.t, v: s.v, stable: Boolean(s.stable) };
                if (s.stable) this.lastStablePulse = { t: s.t, v: s.v };
                if (this.checkIn) this.checkIn.addPulse(s.v, s.stable);
                break;
            case 'talk':
                this.talking = Boolean(s.on);
                break;
            case 'valid':
                if (s.ok !== this.valid.ok) this.valid.since = s.t;
                this.valid = { ok: Boolean(s.ok), name: s.name || '', hint: s.hint || '', since: this.valid.since ?? s.t };
                break;
            default:
                break;
        }
    }

    trackEyes(s) {
        const closed = Number.isFinite(s.open) && s.open < EAR_CLOSED;
        if (!closed) {
            this.closedSince = null;
            this.closedFired = false;
            return;
        }
        if (this.closedSince == null) this.closedSince = s.t;
        if (!this.closedFired && s.t - this.closedSince >= EYES_CLOSED_HOLD_MS) {
            this.closedFired = true;
            this.events.push({ type: 'eyesClosed', t: s.t });
        }
    }

    /** Controls at time t. */
    update(t) {
        this.lastT = t;
        const gz = this.gaze;
        const fresh = gz && t - gz.t <= GAZE_FRESH_MS;
        const eyesOpen = fresh && Number.isFinite(gz.open) && gz.open >= EAR_CLOSED;
        const gazeOk = Boolean(this.valid.ok && fresh && eyesOpen && (Number.isFinite(gz.raw) || Number.isFinite(gz.head)));
        const g = gazeOk ? mapGaze(this.calibration, gz.raw, gz.head) : null;
        let steer = 0;
        if (g != null && this.smoother.value != null) {
            const gs = this.smoother.value;
            // Calibration dots may sit wider than the steering zone (dotSpread: share of the
            // screen width from the centre to a dot); full turn stays at 25% from the centre.
            const gain = this.calibration && this.calibration.dotSpread ? this.calibration.dotSpread / STEER_ZONE : 1;
            steer = deadzone(gs * gain * this.sensitivity, STEER_DEADZONE, STEER_FULL);
        }

        const rateFresh = this.rate && t - this.rate.t <= RATE_FRESH_MS;
        const rate = rateFresh && this.rate.stable ? this.rate.v : this.breath.ownRate();
        const pulseFresh = this.usePulse && this.pulse && t - this.pulse.t <= RATE_FRESH_MS && this.pulse.stable;
        const sync = this.guide.update(t, this.valid.ok && !this.talking);
        this.lateBaseline(t, rate);
        this.lateDepth(t, rate);
        const breathPos = this.valid.ok ? this.chestPos.value(t) : (this.chestPos.value(t), null);
        const tens = this.tension.update(t, {
            rate,
            cv: this.breath.intervalCv(),
            pulse: this.lastStablePulse && t - this.lastStablePulse.t <= 10000 ? this.lastStablePulse.v : null,
            valid: this.valid.ok,
            talking: this.talking,
            sinceInhaleMs: this.breath.sinceInhale(t),
            sync,
        });
        this.out = {
            steer,
            gaze: g,
            gazeRaw: gz ? gz.raw : null,
            gazeOk,
            eyesOpen: Boolean(eyesOpen),
            valid: this.valid.ok,
            validName: this.valid.name,
            hint: this.valid.hint,
            invalidMs: this.valid.ok || this.valid.since == null ? 0 : t - this.valid.since,
            talking: this.talking,
            breathTension: tens.breath,
            pulseTension: tens.pulse,
            tension: tens.tension,
            breathHold: tens.breathHold,
            sync,                              // 0..1, in step with the lighthouse guide
            guide: this.guide.guide(t),        // 0..1 guide "lungs", null when off
            baseline: { ...this.tension.baseline },
            // Display values for the signals panel (shown only if the player keeps it on).
            rate: Number.isFinite(rate) ? rate : null,
            pulse: this.lastStablePulse && t - this.lastStablePulse.t <= 10000 ? this.lastStablePulse.v : null,
            chest: this.chestNow(t),
            breathPos,                         // breath mode: -1.8..1.8 (null: hold course)
        };
        return this.out;
    }

    /** Fill a baseline the check-in missed (short check-in, slow pulse lock). */
    lateBaseline(t, rate) {
        if (!this.voyage || !this.tension.initial || !this.valid.ok || this.talking) return;
        const b = this.tension.baseline;
        if (b.breathRate == null && Number.isFinite(rate)) this.tension.fillBaseline({ breathRate: rate });
        if (this.usePulse && b.pulse == null && this.lastStablePulse) {
            const last = this.latePulses[this.latePulses.length - 1];
            if (!last || last.t !== this.lastStablePulse.t) this.latePulses.push(this.lastStablePulse);
            if (this.latePulses.length >= 3) this.tension.fillBaseline({ pulse: median(this.latePulses.map((p) => p.v)) });
        }
    }

    /** Breath mode: a breath depth the check-in missed is learned from the first 12 s of trace. */
    lateDepth(t, rate) {
        if (this.control !== 'breath' || this.chestPos.depth > 0 || !this.voyage) return;
        if (this.voyageStart == null) this.voyageStart = t;
        if (t - this.voyageStart < 12000) return;
        const period = Number.isFinite(rate) && rate > 0 ? 60000 / rate : 5000;
        this.chestPos.setDepth(this.chestPos.estimateDepth(t - 12000, t, period));
    }

    /**
     * Chest level now, 0 (out) .. 1 (in), from the last 15 s of the trace; null when the trace is
     * stale. Smoothed (~250 ms) so lights and the sea move softly.
     */
    chestNow(t) {
        const tr = this.trail;
        if (tr.length < 10 || t - tr[tr.length - 1].t > 1500) {
            this.chestLevel = null;
            return null;
        }
        let lo = Infinity;
        let hi = -Infinity;
        for (const p of tr) {
            const v = p.v * this.breathSign;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
        }
        const span = hi - lo;
        if (!(span > 0)) return this.chestLevel;
        const raw = clamp((tr[tr.length - 1].v * this.breathSign - lo) / span, 0, 1);
        const dt = this.chestT == null ? 0 : Math.max(0, t - this.chestT);
        this.chestT = t;
        this.chestLevel = this.chestLevel == null ? raw : this.chestLevel + (raw - this.chestLevel) * (1 - Math.exp(-dt / 250));
        return this.chestLevel;
    }

    drain() {
        const ev = this.events;
        this.events = [];
        return ev;
    }
}

module.exports = { SignalProcessor, deadzone, STEER_DEADZONE, STEER_FULL };
