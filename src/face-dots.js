// src/face-dots.js — "Hide my face": draw only the face points the SmartSpectra SDK sends, in
// place of the camera picture (user request 2026-12-11, for recording a demo without showing the
// player). The points are the live SDK landmarks (478, MediaPipe layout with iris); nothing about
// the picture itself is shown, and the points are never stored or recorded.
//
// layoutPoints() is pure (tested in node); drawFaceDots() needs a 2D canvas context.

'use strict';

const IRIS_FROM = 468;      // 468..477: iris centre + ring, both eyes
const STALE_MS = 700;       // no new points for this long: "no face"
const PAD = 0.12;           // empty border around the face, share of the box

const finite = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y);

/**
 * Fit the face points into a w x h box (keep the aspect, centred, mirrored like the selfie
 * camera picture). Points may be pixels or 0..1 (then scaled by the frame size for the aspect).
 * Returns [{ x, y, iris }] or null when there are too few points.
 */
function layoutPoints(points, frameW, frameH, w, h, mirror = true) {
    if (!points || points.length < 100) return null;
    const pts = points.filter(finite);
    if (pts.length < 100) return null;
    const norm = pts.every((p) => Math.abs(p.x) <= 1.5 && Math.abs(p.y) <= 1.5);
    const sx = norm ? frameW || 1 : 1;
    const sy = norm ? frameH || 1 : 1;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pts) {
        x0 = Math.min(x0, p.x * sx);
        x1 = Math.max(x1, p.x * sx);
        y0 = Math.min(y0, p.y * sy);
        y1 = Math.max(y1, p.y * sy);
    }
    const fw = x1 - x0;
    const fh = y1 - y0;
    if (!(fw > 0 && fh > 0)) return null;
    const k = Math.min((w * (1 - 2 * PAD)) / fw, (h * (1 - 2 * PAD)) / fh);
    const ox = (w - fw * k) / 2;
    const oy = (h - fh * k) / 2;
    return points.map((p, i) => {
        if (!finite(p)) return null;
        let x = (p.x * sx - x0) * k;
        if (mirror) x = fw * k - x;
        return { x: ox + x, y: oy + (p.y * sy - y0) * k, iris: i >= IRIS_FROM };
    }).filter(Boolean);
}

/**
 * Draw the face points (or "no face") on a canvas. face: { points, frameW, frameH, t, rate }
 * from the game; now: performance.now().
 */
function drawFaceDots(canvas, face, now) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#07121c';
    ctx.fillRect(0, 0, w, h);
    const fs = Math.max(9, Math.min(26, Math.round(h / 11)));
    const top = fs * 1.7;
    const bottom = fs * 1.4;
    const live = face && face.points && now - face.t < STALE_MS;
    const laid = live ? layoutPoints(face.points, face.frameW, face.frameH, w, h - top - bottom) : null;
    if (laid) for (const p of laid) p.y += top;
    const small = Math.max(1, Math.round(w / 220));
    if (laid) {
        ctx.fillStyle = 'rgba(127, 200, 240, 0.85)';
        for (const p of laid) if (!p.iris) ctx.fillRect(p.x - small / 2, p.y - small / 2, small, small);
        ctx.fillStyle = '#ffe066';
        const r = small * 1.6;
        for (const p of laid) {
            if (!p.iris) continue;
            ctx.beginPath();
            ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            ctx.fill();
        }
    } else {
        ctx.fillStyle = '#8fa9bc';
        ctx.font = `${fs}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText('no face points', w / 2, h / 2);
    }
    // Status: this is the SDK output, live, and the picture is hidden.
    ctx.font = `${fs}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillStyle = laid ? '#9ff0c6' : '#ffc58a';
    const rate = laid && face.rate ? ` · ${Math.round(face.rate)}/s` : '';
    ctx.fillText(`● SmartSpectra face points${rate}`, fs * 0.6, fs * 1.3);
    ctx.fillStyle = '#8fa9bc';
    ctx.fillText('camera picture hidden', fs * 0.6, h - fs * 0.6);
}

module.exports = { layoutPoints, drawFaceDots, STALE_MS };
