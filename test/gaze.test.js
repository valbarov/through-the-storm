'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { gazeFromLandmarks, makeCalibration, mapGaze, EYES } = require('../src/gaze');
const { deadzone, STEER_DEADZONE, STEER_FULL } = require('../src/processor');

/** 478 points, eyes 40 px wide, iris (centre + 4 ring points of radius 6) at `pos` between the corners. */
function face(pos, { ringNoise = 0 } = {}) {
    const pts = Array.from({ length: 478 }, () => ({ x: 600, y: 300 }));
    for (const [x0, eye] of [[560, EYES[0]], [680, EYES[1]]]) {
        pts[eye.corners[0]] = { x: eye === EYES[0] ? x0 : x0 + 40, y: 300 };
        pts[eye.corners[1]] = { x: eye === EYES[0] ? x0 + 40 : x0, y: 300 };
        pts[eye.lids[0]] = { x: x0 + 20, y: 295 };
        pts[eye.lids[1]] = { x: x0 + 20, y: 305 };
        const cx = x0 + 40 * pos;
        pts[eye.iris] = { x: cx + ringNoise, y: 300 };
        const [r1, r2, r3, r4] = eye.ring;
        pts[r1] = { x: cx + 6, y: 300 };
        pts[r2] = { x: cx, y: 294 };
        pts[r3] = { x: cx - 6, y: 300 };
        pts[r4] = { x: cx, y: 306 };
    }
    return pts;
}

test('iris centre is the mean of the centre and ring points', () => {
    assert.ok(Math.abs(gazeFromLandmarks(face(0.5)).raw - 0.5) < 1e-9);
    assert.ok(Math.abs(gazeFromLandmarks(face(0.25)).raw - 0.25) < 1e-9);
    // a 5 px error on the centre point moves the value by only 1/5 of it
    const g = gazeFromLandmarks(face(0.5, { ringNoise: 5 })).raw;
    assert.ok(Math.abs(g - (0.5 + 1 / 40)) < 1e-9, `raw ${g}`);
});

test('mapping and the middle-half steering curve', () => {
    const cal = makeCalibration(0.51, 0.49, 0.47);
    assert.ok(cal.ok);
    assert.ok(Math.abs(mapGaze(cal, 0.51) + 1) < 1e-9);
    assert.strictEqual(deadzone(0.1, STEER_DEADZONE, STEER_FULL), 0);
    assert.strictEqual(deadzone(STEER_FULL, STEER_DEADZONE, STEER_FULL), 1);
    assert.strictEqual(deadzone(-1.4, STEER_DEADZONE, STEER_FULL), -1);
    const half = deadzone((STEER_DEADZONE + STEER_FULL) / 2, STEER_DEADZONE, STEER_FULL);
    assert.ok(Math.abs(half - 0.5) < 1e-9);
});

const { makeFusedCalibration, headTurn } = require('../src/gaze');

test('head turn: nose position between the face sides', () => {
    const pts = face(0.5);
    pts[234] = { x: 500, y: 320 };
    pts[454] = { x: 760, y: 320 };
    pts[1] = { x: 630, y: 330 };
    assert.ok(Math.abs(headTurn(pts) - 0.5) < 1e-9);
    pts[1] = { x: 682, y: 330 };
    assert.ok(Math.abs(headTurn(pts) - 0.7) < 1e-9);
    assert.ok(Math.abs(gazeFromLandmarks(pts).head - 0.7) < 1e-9);
});

function noisy(seed) {
    let s = seed;
    for (let i = 0; i < 20; i++) s = (s * 16807) % 2147483647; // warm up
    return () => {
        s = (s * 16807) % 2147483647;
        return (s / 2147483647 - 0.5) * 2;
    };
}

test('fused calibration weighs the steadier feature; a still head leaves the eyes in charge', () => {
    const rnd = noisy(123457);
    // eye: span 0.02, noise 0.006; head: span 0.08, noise 0.004 (turning player)
    const turning = { L: [], C: [], R: [] };
    const still = { L: [], C: [], R: [] };
    for (const [t, k] of [['L', -1], ['C', 0], ['R', 1]]) {
        for (let i = 0; i < 60; i++) {
            turning[t].push({ raw: 0.5 + 0.02 * k + 0.006 * rnd(), head: 0.5 + 0.08 * k + 0.004 * rnd() });
            still[t].push({ raw: 0.5 + 0.02 * k + 0.006 * rnd(), head: 0.5 + 0.004 * rnd() });
        }
    }
    const a = makeFusedCalibration(turning);
    assert.ok(a.ok && a.wHead > a.wEye * 5, `wEye ${a.wEye} wHead ${a.wHead}`);
    assert.ok(a.noise < a.noiseEye / 2);
    assert.ok(Math.abs(mapGaze(a, 0.52, 0.58) - 1) < 0.1);
    assert.ok(Math.abs(mapGaze(a, 0.5, 0.5)) < 0.1);
    const b = makeFusedCalibration(still);
    assert.ok(b.ok && b.wHead === 0 && b.wEye > 0, `wEye ${b.wEye} wHead ${b.wHead}`);
    const c = makeFusedCalibration(turning, { useHead: false });
    assert.ok(c.ok && c.wHead === 0);
    assert.ok(Math.abs(mapGaze(c, 0.48, 0.42) + 1) < 0.1);
});
