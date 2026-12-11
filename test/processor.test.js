'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { SignalProcessor } = require('../src/processor');
const { ReplaySource, Recorder, validateSample } = require('../src/replay');

const CAL = { ok: true, left: 0.52, center: 0.49, right: 0.45 };

function feedGaze(p, raw, from, to, open = 0.3) {
    for (let t = from; t <= to; t += 33) p.ingest({ k: 'gaze', t, raw, open });
}

test('gaze steers left / right after calibration; nothing while validation is not ok', () => {
    const p = new SignalProcessor();
    p.setCalibration(CAL);
    p.ingest({ k: 'valid', t: 0, ok: false, name: 'kChestNotVisible', hint: 'x' });
    feedGaze(p, 0.52, 0, 1000);
    let c = p.update(1000);
    assert.strictEqual(c.steer, 0);
    assert.strictEqual(c.gazeOk, false);
    assert.ok(c.invalidMs >= 1000);

    p.ingest({ k: 'valid', t: 1001, ok: true, name: 'kOk', hint: '' });
    feedGaze(p, 0.52, 1033, 2000);
    c = p.update(2000);
    assert.ok(c.steer < -0.9, `left ${c.steer}`);
    feedGaze(p, 0.45, 2033, 3000);
    c = p.update(3000);
    assert.ok(c.steer > 0.9, `right ${c.steer}`);
    feedGaze(p, 0.493, 3033, 4000);
    c = p.update(4000);
    assert.strictEqual(c.steer, 0, 'dead zone near the centre');
});

test('stale gaze or closed eyes: no steering; eyes closed 1.5 s gives one event', () => {
    const p = new SignalProcessor();
    p.setCalibration(CAL);
    p.ingest({ k: 'valid', t: 0, ok: true, name: 'kOk' });
    feedGaze(p, 0.52, 0, 500);
    assert.strictEqual(p.update(2000).steer, 0, 'stale');
    feedGaze(p, 0.52, 2000, 4000, 0.05);
    assert.strictEqual(p.update(4000).steer, 0, 'closed');
    const closed = p.drain().filter((e) => e.type === 'eyesClosed');
    assert.strictEqual(closed.length, 1);
});

test('gusts only during the voyage, from sharp breaths, not while talking', () => {
    const p = new SignalProcessor();
    p.ingest({ k: 'valid', t: 0, ok: true, name: 'kOk' });
    const breath = (i, sharp) => {
        const base = i * 4000;
        const rise = sharp ? 350 : 1500;
        for (let dt = 0; dt < 4000; dt += 33) {
            let v = 0;
            if (dt < rise) v = dt / rise;
            else if (dt < rise + 2000) v = 1 - (dt - rise) / 2000;
            p.ingest({ k: 'chest', t: base + dt, v });
        }
    };
    p.beginCheckIn();
    for (let i = 0; i < 6; i++) breath(i, false);
    const baseline = p.endCheckIn();
    assert.ok(baseline.peaks.length >= 4);
    breath(6, true);
    assert.strictEqual(p.drain().filter((e) => e.type === 'gust').length, 0, 'not in voyage yet');
    p.setVoyage(true);
    breath(7, false);
    breath(8, true);
    let gusts = p.drain().filter((e) => e.type === 'gust');
    assert.strictEqual(gusts.length, 1);
    p.ingest({ k: 'talk', t: 36000, on: true });
    breath(9, false);
    breath(10, true);
    gusts = p.drain().filter((e) => e.type === 'gust');
    assert.strictEqual(gusts.length, 0, 'talking');
});

test('pulse is ignored unless the player opted in', () => {
    const p = new SignalProcessor({ usePulse: false });
    p.beginCheckIn();
    for (let t = 0; t < 10000; t += 1000) p.ingest({ k: 'pulse', t, v: 70, stable: true });
    assert.strictEqual(p.endCheckIn().pulse, null);
    const q = new SignalProcessor({ usePulse: true });
    q.beginCheckIn();
    for (let t = 0; t < 10000; t += 1000) q.ingest({ k: 'pulse', t, v: 70, stable: true });
    assert.strictEqual(q.endCheckIn().pulse, 70);
});

test('recorder -> replay round trip, with looping', () => {
    const rec = new Recorder();
    for (let t = 1000; t <= 13000; t += 100) {
        rec.add({ k: 'chest', t, v: Math.sin(t / 700) });
        if (t % 1000 === 0) rec.add({ k: 'valid', t, ok: true, name: 'kOk', hint: '' });
    }
    const json = JSON.parse(JSON.stringify(rec.toJSON({ calibration: CAL })));
    assert.strictEqual(validateSample(json).durationMs, 12000);
    const rp = new ReplaySource(json, { loop: true });
    rp.begin(50000);
    const first = rp.poll(50000 + 6000);
    assert.ok(first.length > 50 && first.every((s) => s.t <= 56000));
    const more = rp.poll(50000 + 20000);
    assert.ok(more.some((s) => s.t > 50000 + 12000), 'looped');
    assert.deepStrictEqual(rp.calibration, CAL);
});

test('bad sample files are refused with a reason', () => {
    assert.throws(() => validateSample({ version: 2, samples: [] }), /version 1/);
    assert.throws(() => validateSample({ version: 1, samples: [['c', 0, 1], ['c', 5000, 1]] }), /shorter/);
});

test('wide calibration dots: full turn at 25% of the width from the centre', () => {
    const { SignalProcessor } = require('../src/processor');
    const p = new SignalProcessor();
    p.setCalibration({ ok: true, left: 0.48, center: 0.5, right: 0.52, dotSpread: 0.4 });
    p.ingest({ k: 'valid', t: 0, ok: true, name: 'kOk' });
    let c;
    for (let t = 0; t <= 1500; t += 33) {
        p.ingest({ k: 'gaze', t, raw: 0.5 + 0.02 * 0.625, open: 0.3 });
        c = p.update(t);
    }
    assert.ok(c.steer > 0.97, `steer ${c.steer}`);
    for (let t = 1533; t <= 3000; t += 33) {
        p.ingest({ k: 'gaze', t, raw: 0.5 - 0.02 * 0.3, open: 0.3 });
        c = p.update(t);
    }
    assert.ok(c.steer < -0.3 && c.steer > -0.9, `steer ${c.steer}`);
});
