'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createVoyage, step, result, HALF_WIDTH } = require('../src/storm');

function sail(v, input, maxS = 1000, dt = 1 / 30) {
    const events = [];
    for (let t = 0; t < maxS && v.phase !== 'done'; t += dt) events.push(...step(v, dt, typeof input === 'function' ? input(v) : input));
    return events;
}

test('storm length: tense ends at the set length, fully calm in half (calm help normal)', () => {
    const tense = createVoyage({ seed: 1, stormLengthS: 120, calmHelp: 1 });
    const evT = sail(tense, { steer: 0, breathTension: 1, pulseTension: null, tension: 1 });
    const endT = evT.find((e) => e.type === 'stormEnd').time;
    assert.ok(Math.abs(endT - 120) < 0.5, `tense ${endT}`);

    const calm = createVoyage({ seed: 1, stormLengthS: 120, calmHelp: 1 });
    const evC = sail(calm, { steer: 0, breathTension: 0, pulseTension: null, tension: 0 });
    const endC = evC.find((e) => e.type === 'stormEnd').time;
    assert.ok(Math.abs(endC - 60) < 0.5, `calm ${endC}`);
    assert.strictEqual(calm.phase, 'done');
});

test('calm help off: the body does not change the length', () => {
    const v = createVoyage({ seed: 2, stormLengthS: 90, calmHelp: 0 });
    const ev = sail(v, { steer: 0, breathTension: 0, tension: 0 });
    assert.ok(Math.abs(ev.find((e) => e.type === 'stormEnd').time - 90) < 0.5);
});

test('storm progress never goes up', () => {
    const v = createVoyage({ seed: 3, stormLengthS: 60 });
    let last = v.S;
    for (let i = 0; i < 3000 && v.phase === 'storm'; i++) {
        step(v, 1 / 30, { steer: 0, breathTension: i % 2, tension: i % 2 });
        assert.ok(v.S <= last);
        last = v.S;
    }
});

test('roughness follows the body, scaled by the storm', () => {
    const v = createVoyage({ seed: 4 });
    step(v, 1 / 30, { breathTension: 1, pulseTension: 0, tension: 1 });
    assert.ok(Math.abs(v.wind - v.S) < 1e-9);
    assert.ok(Math.abs(v.waves - 0.6 * v.S) < 1e-9);
});

test('same seed and inputs give the same voyage', () => {
    const a = createVoyage({ seed: 9, stormLengthS: 60 });
    const b = createVoyage({ seed: 9, stormLengthS: 60 });
    const input = (v) => ({ steer: Math.sin(v.time), breathTension: 0.5, tension: 0.5 });
    sail(a, input);
    sail(b, input);
    assert.deepStrictEqual(result(a), result(b));
});

test('a ship that never steers gets hit; the run still ends; score drops', () => {
    const v = createVoyage({ seed: 5, stormLengthS: 120 });
    sail(v, { steer: 0, breathTension: 0.5, tension: 0.5 });
    const r = result(v);
    assert.strictEqual(v.phase, 'done');
    assert.ok(r.hits > 0, 'expected hits');
    assert.ok(r.score < 1000 + 120 * 5);
});

test('steering moves the ship and the channel walls hold it', () => {
    const v = createVoyage({ seed: 6 });
    for (let i = 0; i < 300; i++) step(v, 1 / 30, { steer: 1, breathTension: 0, tension: 0 });
    assert.strictEqual(v.ship.x, HALF_WIDTH);
});

test('a gust pushes the ship sideways with the wind', () => {
    const v = createVoyage({ seed: 7 });
    step(v, 1 / 30, { steer: 0, breathTension: 0, tension: 0 });
    const vx = v.ship.vx;
    const ev = step(v, 1 / 30, { steer: 0, breathTension: 0, tension: 0, gust: { strength: 1 } });
    assert.ok(ev.some((e) => e.type === 'gust'));
    assert.ok(Math.sign(v.ship.vx - vx) === v.windDir);
});

test('the result has no body values', () => {
    const v = createVoyage({ seed: 8, stormLengthS: 60 });
    sail(v, { steer: 0, breathTension: 0, tension: 0 });
    const keys = Object.keys(result(v)).sort();
    assert.deepStrictEqual(keys, ['cargo', 'gusts', 'hits', 'hull', 'inStepS', 'score', 'stormLengthS', 'timeToCalmS']);
});

test('breathing in step with the guide ends the storm sooner, cuts wind and hazards, and is logged', () => {
    const run = (sync) => {
        const v = createVoyage({ seed: 5, stormLengthS: 120, calmHelp: 1 });
        const events = sail(v, { steer: 0, breathTension: 0.5, tension: 0.5, sync });
        return { v, spawned: v.nextId - 1, events };
    };
    const off = run(0);
    const on = run(1);
    assert.ok(on.v.time < off.v.time * 0.8, `${on.v.time} vs ${off.v.time}`);
    assert.ok(on.spawned < off.spawned, `${on.spawned} vs ${off.spawned}`);
    assert.strictEqual(result(off.v).inStepS, 0);
    assert.ok(result(on.v).inStepS >= Math.floor(on.v.time) - 1);
    const a = createVoyage({ seed: 1 });
    const b = createVoyage({ seed: 1 });
    step(a, 0.1, { steer: 0, breathTension: 0.5, tension: 0.5, sync: 0 });
    step(b, 0.1, { steer: 0, breathTension: 0.5, tension: 0.5, sync: 1 });
    assert.ok(b.wind < a.wind * 0.6);
});

test('a rough sea (tense pulse) brings more and wider rogue waves', () => {
    const run = (pulseTension) => {
        const v = createVoyage({ seed: 9, stormLengthS: 600, calmHelp: 0 });
        const widths = [];
        let i = 0;
        while (v.time < 300) {
            step(v, 1 / 30, { steer: Math.sin(i++ / 50), breathTension: 0.5, pulseTension, tension: 0.5 });
            for (const h of v.hazards) if (h.type === 'wave' && h.age === 1 / 30) widths.push(h.halfWidth);
        }
        return { n: widths.length, w: widths.reduce((a, b) => a + b, 0) / Math.max(1, widths.length) };
    };
    const calm = run(0);
    const tense = run(1);
    assert.ok(tense.n > calm.n * 2, `${tense.n} vs ${calm.n}`);
    assert.ok(tense.w > calm.w + 4, `${tense.w} vs ${calm.w}`);
});

test('a lightning strike keeps its clock after hitting the ship (the bolt fades, the hazard goes)', () => {
    const v = createVoyage({ seed: 2 });
    v.hazards.push({ id: 99, type: 'lightning', x: 0, z: v.ship.z + 1, radius: 6, age: 0, strikeIn: 0.01, struck: false });
    v.nextId = 100;
    const events = sail(v, { steer: 0, breathTension: 0.5, tension: 0.5 }, 0.2);
    assert.ok(events.some((e) => e.type === 'hit' && e.hazard === 'lightning'));
    const hz = v.hazards.find((h) => h.id === 99);
    assert.ok(hz && hz.strikeIn < -0.15, String(hz && hz.strikeIn));
    sail(v, { steer: 0, breathTension: 0.5, tension: 0.5 }, 1.2);
    assert.ok(!v.hazards.some((h) => h.id === 99));
});

test('lost cargo: appears during the storm, sailing into it picks it up and adds a small bonus', () => {
    const { CARGO } = require('../src/storm');
    const v = createVoyage({ seed: 11, stormLengthS: 240 });
    let picked = 0;
    for (let i = 0; i < 60 * 30; i++) {
        // Steer straight at the nearest cargo ahead.
        const c = v.cargo.filter((k) => !k.taken && k.z > v.ship.z).sort((a, b) => a.z - b.z)[0];
        const steer = c ? Math.max(-1, Math.min(1, (c.x - v.ship.x) / 3)) : 0;
        for (const e of step(v, 1 / 30, { steer, breathTension: 0.3, tension: 0.3, sync: 0 })) if (e.type === 'pickup') picked++;
    }
    assert.ok(picked >= 3, `picked ${picked}`);
    assert.strictEqual(result(v).cargo, picked);
    const none = createVoyage({ seed: 11, stormLengthS: 240 });
    none.time = v.time;
    none.hitPenalty = v.hitPenalty;
    none.picked = 0;
    assert.strictEqual(result(v).score - result(none).score, picked * CARGO.score);
});

test('lost cargo: the calm bonus stays the main score (cargo is a side task)', () => {
    const { CARGO } = require('../src/storm');
    // A full storm offers about ratePerS * length crates; even all of them are worth less than
    // ending a 4-minute storm one minute early... per minute of calm: 60 * 5 = 300 points.
    const allCargoPerMinute = CARGO.ratePerS * 60 * CARGO.score;
    assert.ok(allCargoPerMinute < 300, `${allCargoPerMinute}`);
});

test('lost cargo: hazards are the same with and without cargo (own random stream)', () => {
    const a = createVoyage({ seed: 5 });
    const b = createVoyage({ seed: 5 });
    b.cargoRandom = () => 0.5;
    for (let i = 0; i < 30 * 30; i++) {
        step(a, 1 / 30, { steer: 0, breathTension: 0.5, tension: 0.5 });
        step(b, 1 / 30, { steer: 0, breathTension: 0.5, tension: 0.5 });
    }
    assert.deepStrictEqual(a.hazards.map((h) => [h.type, Math.round(h.x)]), b.hazards.map((h) => [h.type, Math.round(h.x)]));
});
