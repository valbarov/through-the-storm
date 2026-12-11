// src/gaze.js — horizontal eye gaze from SmartSpectra face landmarks (pure, no DOM).
// Calibration looks at the middle half of the screen (25% / 50% / 75%): full steering there.
//
// Steering uses the eyes AND the head (playtest 2, 2026-12-10: eyes only over the middle half of
// the screen was too small a movement to steer well). Real gaze is head turn + eye turn. Each
// feature is calibrated on its own; they are mixed by how steady each one was during the
// calibration (inverse variance). A player who keeps the head still steers with the eyes; a
// player who turns the head a little gets a much cleaner signal.
//
// Landmarks are the 478-point MediaPipe layout with iris (verified with SDK 3.4.0 in Round 1).
// Per eye, the gaze value is where the iris centre sits between the two eye corners, measured
// along the corner-to-corner line from the corner with the smaller image x (0) to the corner
// with the larger image x (1). So both eyes move the same way when the gaze moves, and a small
// head roll does not change the value. Points may be pixels or 0..1; pass the frame size so
// 0..1 points get the right aspect (needed for the eye openness value).

'use strict';

const MIN_POINTS = 478;
const NORMALIZED_MAX = 1.5; // all coordinates <= this: points are 0..1

// Subject's right eye (image left in an unmirrored frame) and left eye.
// iris: centre point, ring: the 4 iris edge points. The iris centre used is the mean of all 5,
// which is steadier than the centre point alone.
const EYES = [
    { corners: [33, 133], lids: [159, 145], iris: 468, ring: [469, 470, 471, 472] },
    { corners: [263, 362], lids: [386, 374], iris: 473, ring: [474, 475, 476, 477] },
];

const HEAD = { nose: 1, sides: [234, 454] }; // nose tip, left / right face edge (cheek outline)

const EAR_CLOSED = 0.12; // eye openness (lid gap / eye width) below this: treat the eye as closed

function finite(p) {
    return p && Number.isFinite(p.x) && Number.isFinite(p.y);
}

/** True when every point is within 0..NORMALIZED_MAX (normalized coordinates). */
function isNormalized(points) {
    for (const p of points) {
        if (p && (p.x > NORMALIZED_MAX || p.y > NORMALIZED_MAX)) return false;
    }
    return true;
}

/**
 * One eye: { ratio, open } or null. ratio = iris position between the corners (0..1, ordered by
 * image x); open = lid gap / corner distance.
 */
function eyeGaze(points, eye, sx, sy) {
    const a = points[eye.corners[0]];
    const b = points[eye.corners[1]];
    const t = points[eye.lids[0]];
    const u = points[eye.lids[1]];
    const irisPts = [eye.iris, ...(eye.ring || [])].map((i) => points[i]).filter(finite);
    if (![a, b, t, u].every(finite) || !finite(points[eye.iris])) return null;
    const c = {
        x: irisPts.reduce((sum, p) => sum + p.x, 0) / irisPts.length,
        y: irisPts.reduce((sum, p) => sum + p.y, 0) / irisPts.length,
    };
    const P = (p) => ({ x: p.x * sx, y: p.y * sy });
    let lo = P(a);
    let hi = P(b);
    if (lo.x > hi.x) [lo, hi] = [hi, lo];
    const iris = P(c);
    const vx = hi.x - lo.x;
    const vy = hi.y - lo.y;
    const len2 = vx * vx + vy * vy;
    if (!(len2 > 0)) return null;
    const ratio = ((iris.x - lo.x) * vx + (iris.y - lo.y) * vy) / len2;
    const lt = P(t);
    const lu = P(u);
    const open = Math.hypot(lt.x - lu.x, lt.y - lu.y) / Math.sqrt(len2);
    return { ratio, open };
}

/**
 * Gaze from one landmarks list: { raw, open, eyes } or null.
 * raw: mean ratio of the open eyes (null when both eyes look closed); open: mean openness;
 * eyes: how many eyes gave a ratio.
 */
function gazeFromLandmarks(points, frameWidth = 1, frameHeight = 1) {
    if (!points || points.length < MIN_POINTS) return null;
    const norm = isNormalized(points);
    const sx = norm ? frameWidth || 1 : 1;
    const sy = norm ? frameHeight || 1 : 1;
    const per = EYES.map((eye) => eyeGaze(points, eye, sx, sy)).filter(Boolean);
    if (!per.length) return null;
    const open = per.reduce((s, e) => s + e.open, 0) / per.length;
    const openEyes = per.filter((e) => e.open >= EAR_CLOSED);
    const raw = openEyes.length ? openEyes.reduce((s, e) => s + e.ratio, 0) / openEyes.length : null;
    return { raw, open, eyes: openEyes.length, perEye: per.map((e) => e.ratio), head: headTurn(points, sx, sy) };
}

/**
 * Head turn: where the nose tip sits between the two sides of the face, along the side-to-side
 * line (0..1, ordered by image x; about 0.5 facing the camera). null when points are missing.
 */
function headTurn(points, sx = 1, sy = 1) {
    const n = points[HEAD.nose];
    let a = points[HEAD.sides[0]];
    let b = points[HEAD.sides[1]];
    if (![n, a, b].every(finite)) return null;
    a = { x: a.x * sx, y: a.y * sy };
    b = { x: b.x * sx, y: b.y * sy };
    if (a.x > b.x) [a, b] = [b, a];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    if (!(len2 > 0)) return null;
    return ((n.x * sx - a.x) * vx + (n.y * sy - a.y) * vy) / len2;
}

/**
 * Calibration from the median raw values while looking at the left edge, centre and right edge
 * of the screen. Returns { ok, reason, left, center, right, spanLeft, spanRight }.
 */
function makeCalibration(left, center, right, minSpan = 0.01) {
    const out = { ok: false, reason: '', left, center, right, spanLeft: null, spanRight: null };
    if (![left, center, right].every(Number.isFinite)) {
        out.reason = 'missing samples for a target';
        return out;
    }
    const dL = left - center;
    const dR = right - center;
    out.spanLeft = Math.abs(dL);
    out.spanRight = Math.abs(dR);
    if (dL * dR >= 0) {
        out.reason = 'left and right are on the same side of the centre';
        return out;
    }
    if (Math.min(out.spanLeft, out.spanRight) < minSpan) {
        out.reason = `span too small (${Math.min(out.spanLeft, out.spanRight).toFixed(4)} < ${minSpan})`;
        return out;
    }
    out.ok = true;
    return out;
}

/** One feature, piecewise linear: left target -1, centre 0, right target +1 (not clamped). */
function mapOne(cal, raw) {
    const d = raw - cal.center;
    const dL = cal.left - cal.center;
    const dR = cal.right - cal.center;
    return d * dL > 0 ? -(d / dL) : d / dR;
}

/**
 * Raw value(s) -> -1 (left target) .. 0 (centre) .. +1 (right target), clamped to ±1.5.
 * cal: a single calibration (makeCalibration) or a fused one (makeFusedCalibration); `head` is
 * used only by a fused calibration.
 */
function mapGaze(cal, raw, head = null) {
    if (!cal || !cal.ok) return null;
    let g;
    if (cal.kind === 'fused') {
        let sum = 0;
        let w = 0;
        if (cal.eye && cal.wEye > 0 && Number.isFinite(raw)) {
            sum += cal.wEye * mapOne(cal.eye, raw);
            w += cal.wEye;
        }
        if (cal.head && cal.wHead > 0 && Number.isFinite(head)) {
            sum += cal.wHead * mapOne(cal.head, head);
            w += cal.wHead;
        }
        if (!(w > 0)) return null;
        g = sum / w;
    } else {
        if (!Number.isFinite(raw)) return null;
        g = mapOne(cal, raw);
    }
    return Math.max(-1.5, Math.min(1.5, g));
}

/** Spread of a list: median absolute deviation scaled to a standard deviation. */
function robustSd(values) {
    const m = median(values);
    if (m == null) return null;
    return 1.4826 * median(values.map((v) => Math.abs(v - m)));
}

/**
 * Calibration from samples at the three targets: { L: [{ raw, head }], C: [...], R: [...] }.
 * Each feature (eye, head) gets its own calibration; the weight of a feature is 1 / noise^2,
 * noise = spread of its mapped values while the player held the gaze on a target.
 * options.useHead false: eyes only.
 */
function makeFusedCalibration(byTarget, { useHead = true, minEyeSpan = 0.01, minHeadSpan = 0.01 } = {}) {
    const pick = (key) => {
        const med = (t) => median((byTarget[t] || []).map((s) => s[key]).filter(Number.isFinite));
        const cal = makeCalibration(med('L'), med('C'), med('R'), key === 'raw' ? minEyeSpan : minHeadSpan);
        if (!cal.ok) return { cal, weight: 0, noise: null };
        const spreads = ['L', 'C', 'R']
            .map((t) => robustSd((byTarget[t] || []).map((s) => s[key]).filter(Number.isFinite).map((v) => mapOne(cal, v))))
            .filter(Number.isFinite);
        const noise = Math.max(0.05, median(spreads) ?? 1);
        return { cal, weight: 1 / (noise * noise), noise };
    };
    const eye = pick('raw');
    const head = useHead ? pick('head') : { cal: null, weight: 0, noise: null };
    const out = {
        kind: 'fused',
        ok: eye.weight > 0 || head.weight > 0,
        reason: '',
        eye: eye.cal && eye.cal.ok ? eye.cal : null,
        head: head.cal && head.cal.ok ? head.cal : null,
        wEye: eye.weight,
        wHead: head.weight,
        noiseEye: eye.noise,
        noiseHead: head.noise,
    };
    if (!out.ok) out.reason = eye.cal.reason || (head.cal && head.cal.reason) || 'no usable feature';
    // Expected noise of the mix (mapped units), for the log and the article.
    out.noise = out.ok ? 1 / Math.sqrt(out.wEye + out.wHead) : null;
    return out;
}

/** 'L', 'C' or 'R' for a mapped gaze value. */
function zoneOf(g, threshold = 0.5) {
    if (g == null || !Number.isFinite(g)) return null;
    if (g < -threshold) return 'L';
    if (g > threshold) return 'R';
    return 'C';
}

/** Exponential smoother in continuous time (tau in ms). */
class Smoother {
    constructor(tauMs) {
        this.tauMs = tauMs;
        this.value = null;
        this.t = null;
    }

    reset() {
        this.value = null;
        this.t = null;
    }

    push(x, t) {
        if (x == null || !Number.isFinite(x)) return this.value;
        if (this.value == null || this.t == null || t <= this.t || this.tauMs <= 0) {
            this.value = x;
        } else {
            this.value += (x - this.value) * (1 - Math.exp(-(t - this.t) / this.tauMs));
        }
        this.t = t;
        return this.value;
    }
}

function median(values) {
    const v = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

module.exports = {
    EYES,
    EAR_CLOSED,
    MIN_POINTS,
    gazeFromLandmarks,
    makeCalibration,
    makeFusedCalibration,
    headTurn,
    robustSd,
    mapGaze,
    zoneOf,
    Smoother,
    median,
    isNormalized,
};
