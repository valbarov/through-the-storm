'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { layoutPoints } = require('../src/face-dots');

// A made-up face: 468 points in an oval + 10 iris points, in camera pixels (640 x 480).
function fakeFace(cx = 400, cy = 240, r = 80) {
    const pts = [];
    for (let i = 0; i < 468; i++) {
        const a = (i / 468) * Math.PI * 2;
        const k = (i % 7) / 7;
        pts.push({ x: cx + Math.cos(a) * r * 0.8 * k, y: cy + Math.sin(a) * r * k });
    }
    for (let i = 0; i < 5; i++) pts.push({ x: cx - 30 + i, y: cy - 20 }); // image-left eye
    for (let i = 0; i < 5; i++) pts.push({ x: cx + 30 + i, y: cy - 20 }); // image-right eye
    return pts;
}

test('face points: fitted into the box with a border, aspect kept, irises marked', () => {
    const laid = layoutPoints(fakeFace(), 640, 480, 384, 216);
    assert.strictEqual(laid.length, 478);
    assert.strictEqual(laid.filter((p) => p.iris).length, 10);
    for (const p of laid) {
        assert.ok(p.x >= 384 * 0.12 - 1e-6 && p.x <= 384 * 0.88 + 1e-6, `x ${p.x}`);
        assert.ok(p.y >= 216 * 0.12 - 1e-6 && p.y <= 216 * 0.88 + 1e-6, `y ${p.y}`);
    }
    const xs = laid.map((p) => p.x);
    const ys = laid.map((p) => p.y);
    const w = Math.max(...xs) - Math.min(...xs);
    const h = Math.max(...ys) - Math.min(...ys);
    assert.ok(Math.abs(w / h - 0.8) < 0.02, `aspect ${w / h}`);
});

test('face points: mirrored like the selfie picture; 0..1 points use the frame aspect', () => {
    const face = fakeFace();
    const m = layoutPoints(face, 640, 480, 384, 216, true);
    const u = layoutPoints(face, 640, 480, 384, 216, false);
    assert.ok(m[468].x > m[473].x, 'image-left eye drawn on the right when mirrored');
    assert.ok(u[468].x < u[473].x);
    const norm = face.map((p) => ({ x: p.x / 640, y: p.y / 480 }));
    const n = layoutPoints(norm, 640, 480, 384, 216, false);
    for (let i = 0; i < n.length; i += 50) assert.ok(Math.abs(n[i].x - u[i].x) < 1e-6 && Math.abs(n[i].y - u[i].y) < 1e-6);
});

test('face points: too few or broken points give null (shown as "no face points")', () => {
    assert.strictEqual(layoutPoints([], 640, 480, 384, 216), null);
    assert.strictEqual(layoutPoints(null, 640, 480, 384, 216), null);
    assert.strictEqual(layoutPoints(fakeFace().map(() => ({ x: NaN, y: 1 })), 640, 480, 384, 216), null);
});
