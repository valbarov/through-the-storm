'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { BreathCourse, AMP_M, GATE_W, P_TARGET, A_DEEP, A_LIGHT } = require('../src/course');
const { createVoyage, step, result, SHIP_RADIUS } = require('../src/storm');
const { ChestPosition, detectSign, guideValue } = require('../src/calm');

/** A made-up breather: the chest follows the lighthouse cue, `lagS` late, times `depth`. */
function breathe(v, { lagS = 0.8, depth = 1, fixedDepth = null, seconds = 400 } = {}) {
    const cue = [];
    const events = [];
    const dt = 1 / 30;
    for (let t = 0; t < seconds && v.phase !== 'done'; t += dt) {
        cue.push({ t, g: v.course.guideAt(v.ship.z), a: v.course.A });
        const past = cue.find((c) => c.t >= t - lagS) || cue[0];
        const shipX = (past.g * 2 - 1) * (fixedDepth ?? past.a) * depth;
        const d = v.hazards.find((h) => h.type === 'debris' && h.z > v.ship.z);
        const windDir = d ? (d.x >= v.course.xAt(d.z) ? 1 : -1) : 0;
        events.push(...step(v, dt, { shipX, windDir, breathTension: 0.3, tension: 0.3 }));
    }
    return events;
}

test('course: the path is continuous and swings to both sides', () => {
    const c = new BreathCourse({ startRate: 12, speed: 9 });
    c.update(0, 0, SHIP_RADIUS);
    let last = c.xAt(0);
    let lo = 0;
    let hi = 0;
    for (let z = 0; z < 80; z += 0.5) {
        const x = c.xAt(z);
        assert.ok(Math.abs(x - last) < 1.5, `jump at ${z}`);
        lo = Math.min(lo, x);
        hi = Math.max(hi, x);
        last = x;
    }
    assert.ok(hi > 0.9 * AMP_M && lo < -0.9 * AMP_M);
});

test('course: rocks from the start; the warmup breath has practice gates (outer walls only), then both walls', () => {
    const c = new BreathCourse({ startRate: 12, speed: 9 });
    const rocks = [];
    for (let z = 0; z < 200; z += 1) rocks.push(...c.update(c.xAt(z), z, SHIP_RADIUS).map((r) => ({ ...r, pathX: c.xAt(r.z) })));
    const byGate = new Map();
    for (const r of rocks) (byGate.get(r.gate) || byGate.set(r.gate, []).get(r.gate)).push(r);
    const gates = [...byGate.values()].sort((a, b) => a[0].z - b[0].z);
    assert.ok(gates[0][0].z < 9 * 5, `first gate at ${gates[0][0].z} m`);
    gates.forEach((list, i) => {
        const pathX = list[0].pathX;
        // Every gap is clear around its path point; each wall has one lit rock at the gap.
        assert.ok(list.every((r) => Math.abs(r.x - pathX) >= GATE_W + r.radius - 1e-6));
        const both = list.some((r) => r.x > pathX) && list.some((r) => r.x < pathX);
        assert.strictEqual(both, i >= 2, `gate ${i}`);
        assert.strictEqual(list.filter((r) => r.mark).length, both ? 2 : 1);
    });
    // Practice gates do not count.
    assert.strictEqual(c.gatesTotal, gates.filter((l) => l[0].z <= 199).length - 2);
});

test('course: following the path slows it to 6/min, deeper only as much as slower, then lighter, then calm', () => {
    const v = createVoyage({ seed: 3, control: 'breath', startRate: 15, stormLengthS: 600 });
    const events = breathe(v);
    const paces = events.filter((e) => e.type === 'pace');
    assert.ok(events.some((e) => e.type === 'calm'), 'calm reached');
    for (const p of paces) assert.ok(p.A <= Math.max(1, p.P / 4) + 1e-9, `depth ${p.A} at ${p.P} s: more air than at the start`);
    assert.ok(paces.some((p) => p.P >= P_TARGET - 1e-6));
    assert.ok(Math.max(...paces.map((p) => p.A)) >= A_DEEP - 1e-6);
    assert.ok(paces.some((p) => p.A <= A_LIGHT + 1e-6));
    const r = result(v);
    assert.strictEqual(r.hits, 0);
    assert.ok(r.timeToCalmS < 240, `calm at ${r.timeToCalmS} s`);
});

test('course: the lighthouse lead is learned when the chest comes later than assumed', () => {
    const v = createVoyage({ seed: 3, control: 'breath', startRate: 15, stormLengthS: 600, leadS: 0.3 });
    breathe(v, { lagS: 1.2, seconds: 60 });
    assert.ok(Math.abs(v.course.leadS - 1.2) < 0.25, `lead ${v.course.leadS}`);
});

test('course: a breather who never goes deeper is not stuck (the depth asked comes down)', () => {
    const v = createVoyage({ seed: 4, control: 'breath', startRate: 15, stormLengthS: 600 });
    const events = breathe(v, { fixedDepth: 1 });
    assert.ok(events.some((e) => e.type === 'calm'));
    assert.ok(v.course.aCap < A_DEEP);
});

test('course: a held breath does not move the path on (no good breaths)', () => {
    const v = createVoyage({ seed: 5, control: 'breath', startRate: 12, stormLengthS: 120 });
    const dt = 1 / 30;
    for (let t = 0; t < 120 && v.phase === 'storm'; t += dt) step(v, dt, { shipX: 0.3, windDir: 0, breathTension: 0.5, tension: 0.5 });
    assert.strictEqual(v.course.phase === 'light' || v.course.calm, false);
    assert.strictEqual(v.course.P, v.course.P0);
    assert.ok(v.course.gatesOk === 0);
});

test('breath mode: the storm length is the time limit; the wind does not move the ship', () => {
    const v = createVoyage({ seed: 6, control: 'breath', stormLengthS: 60 });
    const dt = 1 / 30;
    let stormEnd = null;
    for (let t = 0; t < 200 && v.phase !== 'done'; t += dt) {
        for (const e of step(v, dt, { shipX: null, windDir: 1, breathTension: 1, tension: 1 })) if (e.type === 'stormEnd') stormEnd = e.time;
        if (v.phase === 'storm') assert.strictEqual(v.ship.x, 0);
    }
    assert.ok(Math.abs(stormEnd - 60) < 0.5, `end ${stormEnd}`);
    assert.ok(v.windDir > 0.9, 'the eyes set the wind');
});

test('breath mode: the eyes blow the debris sideways', () => {
    const v = createVoyage({ seed: 7, control: 'breath' });
    v.hazards.push({ id: 999, type: 'debris', x: 0, z: 200, radius: 1.8, age: 0, drift: 0 });
    for (let i = 0; i < 60; i++) step(v, 1 / 30, { shipX: 0, windDir: -1, breathTension: 0.5, tension: 0.5 });
    const d = v.hazards.find((h) => h.id === 999);
    assert.ok(d.x < -3, `debris at ${d.x}`);
});

test('chest position: +1 at the top of a normal breath, follows drift, scales with depth', () => {
    const cp = new ChestPosition();
    const at = (t, depth = 1, drift = 0) => 5 + drift * t / 1000 + 0.5 * depth * Math.sin((2 * Math.PI * t) / 5000);
    for (let t = 0; t < 20000; t += 33) cp.push(t, at(t));
    cp.setDepth(cp.estimateDepth(0, 20000, 5000));
    assert.ok(Math.abs(cp.depth - 1) < 0.05, `depth ${cp.depth}`);
    // Slow drift upwards and a deeper breath: the top is still about +depth.
    let top = -Infinity;
    for (let t = 20000; t < 45000; t += 33) {
        cp.push(t, at(t, 1.4, 0.02));
        const v = cp.value(t);
        if (t > 35000) top = Math.max(top, v);
    }
    assert.ok(Math.abs(top - 1.4) < 0.2, `top ${top}`);
    assert.strictEqual(cp.value(47000), null, 'stale trace: no position');
});

test('detectSign: finds an upside-down trace and its delay', () => {
    const samples = [];
    for (let t = 0; t < 12000; t += 33) samples.push({ t, v: -guideValue(t - 700, 1000, 5000, 0.5) + 0.02 * Math.sin(t) });
    const r = detectSign(samples, 1000, 5000, 2);
    assert.strictEqual(r.sign, -1);
    assert.ok(Math.abs(r.lagMs - 700) <= 100, `lag ${r.lagMs}`);
    const flat = samples.map((s) => ({ t: s.t, v: 0.01 * Math.sin(s.t * 0.37) }));
    assert.strictEqual(detectSign(flat, 1000, 5000, 2).sign, 0);
});
