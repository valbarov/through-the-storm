'use strict';

// The breath-mode guided tour through the real processor, course and storm (the game loop
// without the page): the made-up player must show every feature and reach calm.

const test = require('node:test');
const assert = require('node:assert');
const { BreathTourSource } = require('../src/breath-tour');
const { SignalProcessor } = require('../src/processor');
const { createVoyage, step } = require('../src/storm');

function runTour({ skipCheckIn = false } = {}) {
    const G = { proc: null, voyage: null, screen: 'checkin' };
    const src = new BreathTourSource(() => G);
    const proc = new SignalProcessor({ usePulse: true, control: 'breath' });
    G.proc = proc;
    proc.setCalibration(src.calibration);
    const dt = 1000 / 30;
    let t = 1000;
    src.begin(t);
    proc.update(t);
    proc.beginCheckIn();
    const end = t + (skipCheckIn ? 4000 : 20000);
    for (; t < end; t += dt) {
        if (!skipCheckIn && t >= 11000 && !proc.cues) proc.startCues(t, 5000, 2);
        for (const s of src.poll(t)) proc.ingest(s);
        proc.update(t);
    }
    const base = proc.endCheckIn();
    const sc = proc.signCheck;
    G.voyage = createVoyage({ seed: 11, control: 'breath', stormLengthS: 240, startRate: base.breathRate, leadS: sc && sc.sign ? sc.lagMs / 1000 : undefined });
    G.screen = 'voyage';
    if (!(proc.chestPos.depth > 0)) proc.chestPos.setDepth(src.depth);
    src.seek(t);
    proc.setVoyage(true);
    const events = [];
    const captions = [];
    for (let i = 0; i < 30 * 400 && G.voyage.phase !== 'done'; i++, t += dt) {
        for (const s of src.poll(t)) proc.ingest(s);
        const c = proc.update(t);
        events.push(...step(G.voyage, dt / 1000, { shipX: c.breathPos, windDir: c.gazeOk ? c.steer : null, breathTension: c.breathTension, pulseTension: c.pulseTension, tension: c.tension }));
        const cap = src.captionAt(t);
        if (cap && captions[captions.length - 1] !== cap) captions.push(cap);
    }
    return { base, sc, v: G.voyage, events, captions };
}

test('breath tour: the check-in finds the trace direction, the delay and the breath depth', () => {
    const { base, sc } = runTour();
    assert.strictEqual(sc.sign, 1);
    assert.ok(Math.abs(sc.lagMs - 700) <= 200, `lag ${sc.lagMs}`);
    assert.ok(Math.abs(base.depth - 1) < 0.25, `depth ${base.depth}`);
    assert.ok(Math.abs(base.breathRate - 15) < 2, `rate ${base.breathRate}`);
});

test('breath tour: slower and deeper, then lighter, one scripted miss, wreckage blown away, calm', () => {
    const { v, events, captions } = runTour();
    const paces = events.filter((e) => e.type === 'pace');
    assert.ok(paces.some((p) => p.change === 'deeper'));
    assert.ok(paces.some((p) => p.phase === 'light'));
    assert.ok(events.some((e) => e.type === 'calm'), 'calm reached');
    const misses = events.filter((e) => e.type === 'gate' && !e.ok);
    assert.ok(misses.length >= 1 && misses.length <= 3, `misses ${misses.length}`);
    assert.ok(v.course.gatesOk / v.course.gatesTotal > 0.9, `${v.course.gatesOk}/${v.course.gatesTotal}`);
    assert.ok(!events.some((e) => e.type === 'hit' && e.hazard === 'debris'), 'the wind cleared the wreckage');
    assert.strictEqual(v.phase, 'done');
    for (const key of ['Breathing in sails', 'red light', 'further apart', 'too fast', 'Slow pace reached', 'storm breaks up', 'calm sea']) {
        assert.ok(captions.some((c) => c.includes(key)), `caption: ${key}`);
    }
});

test('breath tour: works when the check-in is skipped (Enter)', () => {
    const { v, events } = runTour({ skipCheckIn: true });
    assert.ok(events.some((e) => e.type === 'calm'));
    assert.strictEqual(v.phase, 'done');
});
