'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { BreathDetector, CheckIn, TensionModel } = require('../src/calm');

/** Chest trace: breaths every periodMs; listed breaths (by index) are sharp (fast rise). */
function trace({ breaths = 12, periodMs = 4000, sharp = [], amp = 1, step = 33, sign = 1 } = {}) {
    const out = [];
    for (let t = 0; t < breaths * periodMs; t += step) {
        const i = Math.floor(t / periodMs);
        const dt = t - i * periodMs;
        const rise = sharp.includes(i) ? 350 : 1500;
        let v;
        if (dt < rise) v = dt / rise;
        else if (dt < rise + 2000) v = 1 - (dt - rise) / 2000;
        else v = 0;
        out.push([t, sign * amp * v]);
    }
    return out;
}

function run(det, samples) {
    const events = [];
    for (const [t, v] of samples) {
        const ev = det.push(t, v);
        if (ev) events.push(ev);
    }
    return events;
}

test('finds every inhale and flags only the sharp ones', () => {
    const det = new BreathDetector();
    const events = run(det, trace({ breaths: 14, sharp: [8, 11] }));
    assert.strictEqual(events.length, 14);
    const sharpIdx = events.map((e, i) => (e.sharp ? i : -1)).filter((i) => i >= 0);
    assert.deepStrictEqual(sharpIdx, [8, 11]);
});

test('no sharp judgement before enough history', () => {
    const det = new BreathDetector();
    const events = run(det, trace({ breaths: 4, sharp: [2] }));
    assert.ok(events.every((e) => !e.sharp));
});

test('an upside-down trace works with sign -1', () => {
    const det = new BreathDetector({ sign: -1 });
    const events = run(det, trace({ breaths: 10, sharp: [7], sign: -1 }));
    assert.strictEqual(events.length, 10);
    assert.ok(events[7].sharp);
});

test('own rate and evenness', () => {
    const det = new BreathDetector();
    run(det, trace({ breaths: 8, periodMs: 5000 }));
    assert.ok(Math.abs(det.ownRate() - 12) < 0.5, `rate ${det.ownRate()}`);
    assert.ok(det.intervalCv() < 0.05);
});

test('check-in medians, pulse needs 3 stable readings', () => {
    const ci = new CheckIn();
    [12, 13, 14].forEach((v) => ci.addRate(v, true));
    ci.addRate(30, false);
    ci.addPulse(70, true);
    ci.addPulse(72, true);
    let r = ci.result();
    assert.strictEqual(r.breathRate, 13);
    assert.strictEqual(r.pulse, null);
    ci.addPulse(74, true);
    r = ci.result();
    assert.strictEqual(r.pulse, 72);
});

test('tension rises with fast breathing and pulse, falls back when calm', () => {
    const tm = new TensionModel();
    tm.setBaseline({ breathRate: 12, pulse: 70 });
    let out;
    for (let t = 0; t <= 120000; t += 100) out = tm.update(t, { rate: 18, cv: 0.1, pulse: 85, valid: true, talking: false, sinceInhaleMs: 2000 });
    assert.ok(out.breath > 0.95 && out.pulse > 0.95 && out.tension > 0.95, JSON.stringify(out));
    for (let t = 120100; t <= 300000; t += 100) out = tm.update(t, { rate: 11, cv: 0.1, pulse: 68, valid: true, talking: false, sinceInhaleMs: 2000 });
    assert.ok(out.tension < 0.05, JSON.stringify(out));
});

test('missing signal or a held breath never counts as calm', () => {
    const tm = new TensionModel();
    tm.setBaseline({ breathRate: 12, pulse: null });
    let out;
    for (let t = 0; t <= 100000; t += 100) out = tm.update(t, { rate: 10, cv: 0.1, pulse: null, valid: true, talking: false, sinceInhaleMs: 2000 });
    assert.ok(out.tension < 0.05);
    for (let t = 100100; t <= 200000; t += 100) out = tm.update(t, { rate: 10, cv: 0.1, pulse: null, valid: true, talking: false, sinceInhaleMs: 20000 });
    assert.ok(out.breathHold);
    assert.ok(out.tension > 0.45, `held breath tension ${out.tension}`);
    assert.strictEqual(out.pulse, null);
});

const { GuideSync, guideValue } = require('../src/calm');

function syncFor(chestFn, ms = 40000) {
    const g = new GuideSync();
    g.begin(0);
    let s = 0;
    for (let t = 0; t <= ms; t += 33) {
        g.push(t, chestFn(t));
        s = g.update(t);
    }
    return s;
}

test('guide sync: high in step (even a little late), ~0 in anti-phase, other pace or a flat trace', () => {
    const noise = () => (Math.random() - 0.5) * 0.1;
    assert.ok(syncFor((t) => guideValue(t - 800, 0) + noise()) > 0.8);
    assert.ok(syncFor((t) => guideValue(t - 5000, 0) + noise()) < 0.1);
    assert.ok(syncFor((t) => Math.sin((2 * Math.PI * t) / 4000) + noise()) < 0.2);
    assert.ok(syncFor(() => 0.5) < 0.05);
});

test('baseline learns down to a calmer player, with a floor, and not from guided breathing', () => {
    const run = (input, ms = 600000) => {
        const m = new TensionModel();
        m.setBaseline({ breathRate: 18, pulse: 80 });
        for (let t = 0; t <= ms; t += 100) m.update(t, { valid: true, talking: false, sinceInhaleMs: 1000, cv: 0.1, ...input });
        return m;
    };
    const calmer = run({ rate: 14, pulse: 72 });
    assert.ok(calmer.baseline.breathRate < 14.5 && calmer.baseline.breathRate >= 14);
    assert.ok(calmer.baseline.pulse < 73);
    // A tense check-in: later breathing at the check-in level now reads as tense, not calm.
    assert.ok(calmer.update(600100, { rate: 18, pulse: 80, valid: true, talking: false, sinceInhaleMs: 1000, cv: 0.1 }).tension > 0);
    assert.strictEqual(run({ rate: 6 }).baseline.breathRate, 18 * 0.7);
    assert.strictEqual(run({ rate: 6, sync: 0.9 }).baseline.breathRate, 18);
    assert.strictEqual(run({ rate: 22 }).baseline.breathRate, 18);
});
