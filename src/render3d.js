// src/render3d.js — the three.js renderer (replaces src/render2d.js; same interface):
//   new Renderer(canvas, { reducedMotion }), draw(voyage, view, now), flash(), .reducedMotion
// Procedural only (no image, model or sound files).
//
// Scene: sky dome (fbm clouds, sun), Gerstner ocean that follows the camera, the ship (a 7 m
// cruising sloop: lofted hull with painted canvas textures, teak deck, coachroof, sprayhood,
// cockpit + wheel, lifelines, mast + standing rigging, mainsail + jib, flag; rides the waves
// through waveAt(), which mirrors the GLSL wave sum, with spring inertia), foam wake, hazards cached by id (rocks with foam rings, debris, rogue-wave
// walls, lightning glow + bolt), rain, bow spray, birds, a full-screen overlay for flashes,
// the ending glow and the storm vignette.
// Coordinates: sim (x, z forward) -> three.js (x, y up, -z).
// Mood: m = 1 in the storm .. 0 calm, from S on a curve that keeps the sky stormy until late.

'use strict';

const THREE = require('./render3d-three.mjs');
const { HALF_WIDTH, ENDING_S } = require('./storm');
const SH = require('./render3d-shaders');
const { createBolt } = require('./render3d-bolt');

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
};

// ---- waves (GLSL twin: render3d-shaders.js gerstner) -----------------------------------------

const WAVE_SET = [
    // wavelength m, direction angle (rad, 0 = towards the camera / -forward), amplitude weight
    [62, 0.0, 1.0],
    [38, 0.55, 0.62],
    [24, -0.45, 0.42],
    [14.5, 1.1, 0.26],
    [9, -1.0, 0.17],
    [5.5, 0.35, 0.1],
];
const BASE_DIR = Math.atan2(0.3, 1); // waves roll in slightly from the side
const WAVES = WAVE_SET.map(([L, ang, w]) => {
    const a = BASE_DIR + ang;
    return new THREE.Vector4(Math.sin(a), Math.cos(a), (2 * Math.PI) / L, w);
});

/** Water height and normal at world (x, z) for time t, amplitude amp, choppiness chop. */
function waveAt(x, z, t, amp, chop, dist = 0) {
    let y = 0;
    let nx = 0;
    let ny = 1;
    let nz = 0;
    const farFade = 1 - smooth(220, 650, dist);
    for (const w of WAVES) {
        const k = w.z;
        const L = (2 * Math.PI) / k;
        const A = amp * w.w * farFade * (1 - smooth(10 * L, 22 * L, dist));
        const c = Math.sqrt(9.8 / k);
        const th = k * (w.x * x + w.y * z - c * t);
        const C = Math.cos(th);
        const S = Math.sin(th);
        y += A * S;
        nx -= w.x * k * A * C;
        nz -= w.y * k * A * C;
        ny -= chop * k * A * S;
    }
    const len = Math.hypot(nx, ny, nz) || 1;
    return { y, nx: nx / len, ny: ny / len, nz: nz / len };
}

// ---- colours: storm -> calm ------------------------------------------------------------------

const C = (hex) => new THREE.Color(hex);
const PALETTE = {
    zenith: [C('#161d26'), C('#1f5fcc')],
    horizon: [C('#3b4651'), C('#a9d2f2')],
    cloudDark: [C('#14191f'), C('#9fb2c6')],
    cloudLight: [C('#4d5966'), C('#ffffff')],
    deep: [C('#061218'), C('#06324e')],
    shallow: [C('#1d3a45'), C('#1f86a6')],
    hemiSky: [C('#5a6876'), C('#c6e0f5')],
    hemiGround: [C('#0b1317'), C('#2b5468')],
    sun: [C('#8d99a6'), C('#fff0d0')],
};
const ENDING_HORIZON = C('#ffe2b0');

function mixColor(out, pair, t) {
    return out.copy(pair[0]).lerp(pair[1], t);
}

// ---- geometry builders -----------------------------------------------------------------------

/** Ocean grid: dense near the centre, coarse far out (s(u) = 0.08|u| + 0.92u^2). */
function oceanGeometry(radius = 1500, n = 240) {
    const pos = new Float32Array((n + 1) * (n + 1) * 3);
    const s = (u) => Math.sign(u) * (0.08 * Math.abs(u) + 0.92 * u * u) * radius;
    let p = 0;
    for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) {
            pos[p++] = s((i / n) * 2 - 1);
            pos[p++] = 0;
            pos[p++] = s((j / n) * 2 - 1);
        }
    }
    const idx = new Uint32Array(n * n * 6);
    let q = 0;
    for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
            const a = j * (n + 1) + i;
            const b = a + 1;
            const c = a + (n + 1);
            const d = c + 1;
            idx[q++] = a; idx[q++] = c; idx[q++] = b;
            idx[q++] = b; idx[q++] = c; idx[q++] = d;
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius * 1.5);
    return g;
}

// ---- the ship: a 7 m cruising sloop, bow at -z ------------------------------------------------
// Hull stations t: 0 = stern (z = +3.5) .. 1 = bow (z = -3.5). Waterline near local y = 0.15.

const HULL = {
    len: 7,
    sheer: (t) => 0.8 + 0.42 * Math.pow(t, 2.2), // deck edge rises towards the bow
    beam: (t) => (t < 0.42
        ? 1.16 + 0.29 * Math.sin((t / 0.42) * Math.PI / 2)
        : 1.45 * Math.pow(Math.max(0, Math.cos(((t - 0.42) / 0.58) * Math.PI / 2)), 0.8)),
    keel: (t) => -0.5 + 0.3 * (1 - smooth(0, 0.35, t)) + 0.6 * Math.pow(smooth(0.6, 1, t), 1.3),
};

/** A point on the hull skin. s: -1 port deck edge .. 0 keel .. 1 starboard deck edge. */
function hullPoint(t, s) {
    const th = s * Math.PI / 2;
    const top = HULL.sheer(t);
    const bot = HULL.keel(t);
    const sn = Math.sin(th);
    const x = HULL.beam(t) * Math.sign(sn) * Math.pow(Math.abs(sn), 0.7);
    const y = top - (top - bot) * Math.pow(Math.cos(th), 0.55);
    const up = (y - bot) / Math.max(1e-3, top - bot); // 0 keel .. 1 deck edge
    let z = HULL.len / 2 - HULL.len * t;
    z += 1.05 * (1 - up) * smooth(0.72, 1, t);        // raked stem: the forefoot is further aft
    z -= 0.42 * (1 - up) * (1 - smooth(0, 0.1, t));   // raked transom
    return [x, y, z];
}

function canvasTexture(w, h, paint, { repeat = false } = {}) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    paint(c.getContext('2d'), w, h);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    return tex;
}

const HULL_Y0 = -0.7;
const HULL_YSPAN = 2.2;

/**
 * Hull paint: u = height (absolute y), v = distance below the sheer. Antifouling below the
 * waterline, a navy boot stripe on it, white topsides (they stay visible in the dark storm) and
 * a navy cove stripe that follows the sheer.
 */
function hullTexture() {
    return canvasTexture(256, 256, (x, w, h) => {
        const img = x.createImageData(w, h);
        const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
        const [anti, boot, topside, cove, rub] = ['#5b1d1a', '#1a2b42', '#e9e6de', '#1a2b42', '#c8c4ba'].map(hex);
        for (let r = 0; r < h; r++) {
            const d = (r / h) * 1.5; // metres below the sheer (canvas row 0 = v 1 = the sheer)
            for (let px = 0; px < w; px++) {
                const y = HULL_Y0 + (px / w) * HULL_YSPAN;
                const c = y < 0.1 ? anti : y < 0.2 ? boot : d > 0.1 && d < 0.14 ? cove : d < 0.035 ? rub : topside;
                const k = (r * w + px) * 4;
                img.data[k] = c[0]; img.data[k + 1] = c[1]; img.data[k + 2] = c[2]; img.data[k + 3] = 255;
            }
        }
        x.putImageData(img, 0, 0);
    });
}

function hullUv(t, y) {
    return [(y - HULL_Y0) / HULL_YSPAN, 1 - (HULL.sheer(t) - y) / 1.5];
}

/** Hull skin, transom, deck and the sheer lines for rails. */
function yachtGeometries() {
    const NS = 48;
    const NJ = 30;
    const pos = [];
    const uv = [];
    for (let i = 0; i <= NS; i++) {
        const t = i / NS;
        for (let j = 0; j <= NJ; j++) {
            const p = hullPoint(t, -1 + (2 * j) / NJ);
            pos.push(...p);
            uv.push(...hullUv(t, p[1]));
        }
    }
    const idx = [];
    for (let i = 0; i < NS; i++) {
        for (let j = 0; j < NJ; j++) {
            const a = i * (NJ + 1) + j;
            const b = a + 1;
            const c = a + NJ + 1;
            const d = c + 1;
            idx.push(a, c, b, b, c, d);
        }
    }
    const hull = new THREE.BufferGeometry();
    hull.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    hull.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    hull.setIndex(idx);
    hull.computeVertexNormals();

    // Transom: the stern ring as a fan; uv over its bounding box (for the name board).
    const ring = [];
    for (let j = 0; j <= NJ; j++) ring.push(hullPoint(0, -1 + (2 * j) / NJ));
    const ys = ring.map((p) => p[1]);
    const ylo = Math.min(...ys);
    const yhi = Math.max(...ys);
    const xw = HULL.beam(0);
    const tpos = [0, (ylo + yhi) / 2, ring.reduce((s, p) => s + p[2], 0) / ring.length];
    const tuv = [0.5, 0.5];
    for (const p of ring) {
        tpos.push(...p);
        tuv.push((p[0] + xw) / (2 * xw), (p[1] - ylo) / (yhi - ylo));
    }
    // Close the top edge of the transom (deck edge to deck edge) with the fan as well.
    const tidx = [];
    for (let j = 0; j < NJ; j++) tidx.push(0, j + 1, j + 2); // faces +z (aft)
    tidx.push(0, NJ + 1, 1);
    const transom = new THREE.BufferGeometry();
    transom.setAttribute('position', new THREE.Float32BufferAttribute(tpos, 3));
    transom.setAttribute('uv', new THREE.Float32BufferAttribute(tuv, 2));
    transom.setIndex(tidx);
    transom.computeVertexNormals();

    // Deck: between the deck edges, a little camber; uv in metres for the teak planks.
    const K = 8;
    const dpos = [];
    const duv = [];
    const didx = [];
    for (let i = 0; i <= NS; i++) {
        const t = Math.min(i / NS, 0.995);
        const w = HULL.beam(t) - 0.03;
        const z = HULL.len / 2 - HULL.len * t;
        for (let k = 0; k <= K; k++) {
            const u = -1 + (2 * k) / K;
            const x = w * u;
            dpos.push(x, HULL.sheer(t) - 0.025 + 0.07 * (1 - u * u) * Math.min(1, w / 0.6), z);
            duv.push(x / 1.0, z / 3);
        }
        if (i < NS) {
            for (let k = 0; k < K; k++) {
                const a = i * (K + 1) + k;
                didx.push(a, a + K + 1, a + 1, a + 1, a + K + 1, a + K + 2);
            }
        }
    }
    const deck = new THREE.BufferGeometry();
    deck.setAttribute('position', new THREE.Float32BufferAttribute(dpos, 3));
    deck.setAttribute('uv', new THREE.Float32BufferAttribute(duv, 2));
    deck.setIndex(didx);
    deck.computeVertexNormals();

    // Sheer line, port stern -> bow -> starboard stern (for the toe rail).
    const sheerLine = [];
    for (let i = 0; i <= NS; i++) sheerLine.push(new THREE.Vector3(...hullPoint(i / NS, -1)));
    for (let i = NS - 1; i >= 0; i--) sheerLine.push(new THREE.Vector3(...hullPoint(i / NS, 1)));
    return { hull, transom, deck, sheerLine, transomY: [ylo, yhi] };
}

/** Deck point on a side at station t, `inset` m in from the edge, `up` m above the deck. */
function deckEdge(t, side, inset = 0, up = 0) {
    const [x, y, z] = hullPoint(t, side);
    return new THREE.Vector3(x - Math.sign(side) * inset, y + up, z);
}

/** A point on the centre line at station t, `up` m above the deck edge height. */
function centreLine(t, up = 0) {
    return new THREE.Vector3(0, HULL.sheer(t) + up, HULL.len / 2 - HULL.len * t);
}

/** Sprayhood over the companionway: canvas arching up from the coachroof and open aft. */
function dodgerGeometry(base, halfW, zBack) {
    const NA = 10;
    const NX = 8;
    const pos = [];
    const idx = [];
    for (let i = 0; i <= NA; i++) {
        const a = (i / NA) * Math.PI / 2;
        const z = 0.3 + (zBack - 0.3) * (1 - Math.cos(a));
        const y = base + 0.62 * Math.sin(a);
        for (let k = 0; k <= NX; k++) {
            const u = -1 + (2 * k) / NX;
            const w = halfW * (1 - 0.12 * Math.sin(a));
            pos.push(w * Math.sin((u * Math.PI) / 2), y - 0.18 * (1 - Math.cos((u * Math.PI) / 2)) * Math.sin(a), z);
            if (i < NA && k < NX) {
                const p = i * (NX + 1) + k;
                idx.push(p, p + 1, p + NX + 1, p + 1, p + NX + 2, p + NX + 1);
            }
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
}

/** t for a z position along the hull (deck level). */
function stationAt(z) {
    return clamp((HULL.len / 2 - z) / HULL.len, 0, 1);
}

function teakTexture() {
    return canvasTexture(256, 256, (x, w, h) => {
        const planks = 8;
        const pw = w / planks;
        for (let i = 0; i < planks; i++) {
            for (let seg = 0; seg < 2; seg++) {
                const shade = 150 + Math.floor(Math.random() * 30);
                x.fillStyle = `rgb(${shade}, ${Math.floor(shade * 0.72)}, ${Math.floor(shade * 0.46)})`;
                const off = ((i * 37) % 7) / 7;
                const y0 = ((seg / 2 + off / 2) % 1) * h;
                x.fillRect(i * pw, y0, pw, h / 2);
                if (y0 + h / 2 > h) x.fillRect(i * pw, y0 - h, pw, h / 2);
                x.fillStyle = 'rgba(20,12,6,0.7)';
                x.fillRect(i * pw, y0, pw, 1.5);
            }
            // grain
            x.strokeStyle = 'rgba(70,45,20,0.18)';
            for (let g = 0; g < 4; g++) {
                x.beginPath();
                const gx = i * pw + 3 + Math.random() * (pw - 6);
                x.moveTo(gx, 0);
                x.bezierCurveTo(gx + 2, h * 0.3, gx - 2, h * 0.6, gx + 1, h);
                x.stroke();
            }
            x.fillStyle = '#1b130c';
            x.fillRect(i * pw, 0, 2, h); // caulking
        }
    }, { repeat: true });
}

/** Transom: white with the ship's name in navy; waterline bands at the bottom (v = height). */
function transomTexture(ylo, yhi) {
    return canvasTexture(512, 256, (x, w, h) => {
        const row = (y) => (1 - (y - ylo) / (yhi - ylo)) * h;
        x.fillStyle = '#e9e6de';
        x.fillRect(0, 0, w, h);
        x.fillStyle = '#1a2b42';
        x.fillRect(0, row(0.2), w, h);
        x.fillRect(0, row(yhi - 0.1), w, row(yhi - 0.14) - row(yhi - 0.1));
        x.fillStyle = '#5b1d1a';
        x.fillRect(0, row(0.1), w, h);
        x.fillStyle = '#c8c4ba';
        x.fillRect(0, 0, w, row(yhi - 0.035));
        x.fillStyle = '#1a2b42';
        x.textAlign = 'center';
        x.textBaseline = 'middle';
        const mid = (row(0.2) + row(yhi - 0.14)) / 2;
        x.font = 'bold 58px Georgia, serif';
        x.fillText('STEADY', w / 2, mid - 14);
        x.font = '22px Georgia, serif';
        x.fillText('LIGHTHOUSE BAY', w / 2, mid + 30);
    });
}

function sailTexture() {
    return canvasTexture(256, 512, (x, w, h) => {
        x.fillStyle = '#eee7d8';
        x.fillRect(0, 0, w, h);
        // panel seams
        x.strokeStyle = 'rgba(120,110,90,0.35)';
        x.lineWidth = 2;
        for (let i = 1; i < 9; i++) {
            const y = (i / 9) * h;
            x.beginPath();
            x.moveTo(0, y + 10);
            x.lineTo(w, y - 10);
            x.stroke();
        }
        // battens (on the leech side)
        x.fillStyle = 'rgba(90,85,75,0.35)';
        for (const v of [0.22, 0.42, 0.62, 0.8]) x.fillRect(w * (0.5 + 0.2 * v), (1 - v) * h - 3, w * (0.5 - 0.2 * v), 6);
        // corner patches
        x.fillStyle = 'rgba(180,170,150,0.4)';
        x.beginPath(); x.moveTo(0, h); x.lineTo(w * 0.22, h); x.lineTo(0, h * 0.88); x.fill();
        x.beginPath(); x.moveTo(w, h); x.lineTo(w * 0.78, h); x.lineTo(w, h * 0.9); x.fill();
        x.beginPath(); x.moveTo(0, 0); x.lineTo(w * 0.35, 0); x.lineTo(0, h * 0.08); x.fill();
        // edge tapes
        x.fillStyle = 'rgba(110,100,85,0.45)';
        x.fillRect(0, 0, 4, h);
        x.fillRect(w - 4, 0, 4, h);
        x.fillRect(0, h - 4, w, 4);
    });
}

/** Grid for the sail (rows x cols); positions are rewritten every frame. */
function gridGeometry(rows, cols) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array((rows + 1) * (cols + 1) * 3), 3));
    const uv = [];
    for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) uv.push(c / cols, r / rows);
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    const idx = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const a = r * (cols + 1) + c;
            idx.push(a, a + 1, a + cols + 1, a + 1, a + cols + 2, a + cols + 1);
        }
    }
    g.setIndex(idx);
    return g;
}

/** Rock: displaced icosahedron, about 1 unit radius; flat shading. */
function rockGeometry(seed) {
    const g = new THREE.IcosahedronGeometry(1, 2);
    const p = g.attributes.position;
    const v = new THREE.Vector3();
    for (let i = 0; i < p.count; i++) {
        v.fromBufferAttribute(p, i);
        const n = Math.sin(v.x * 3.1 + seed) * 0.18 + Math.sin(v.y * 4.3 + seed * 1.7) * 0.14 + Math.sin(v.z * 5.7 + seed * 2.3) * 0.12;
        v.multiplyScalar(1 + n);
        v.y = v.y > 0 ? v.y * 1.35 : v.y * 0.6;
        p.setXYZ(i, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
    return g;
}

/** Foam ribbon that sits on the rogue wave crest and lip (RGBA vertex colours). */
function rogueFoamGeometry(halfWidth) {
    const prof = [[-2.2, 0.9], [-1, 0.975], [0.6, 1.04], [1.9, 0.98], [2.75, 0.83], [2.45, 0.64], [1.75, 0.5]];
    const alpha = [0, 0.75, 1, 1, 0.95, 0.55, 0];
    const cols = 56;
    const width = halfWidth * 2 + 8;
    const pos = [];
    const col = [];
    for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        const x = (u - 0.5) * width;
        const taper = Math.pow(Math.min(1, Math.sin(u * Math.PI) * 2.4), 0.8);
        const jag = 0.75 + 0.25 * Math.sin(i * 2.7) * Math.sin(i * 1.3 + 1);
        for (let j = 0; j < prof.length; j++) {
            const [z, y] = prof[j];
            pos.push(x, y * taper + 0.015, (z + 0.06) * (0.6 + 0.4 * taper));
            col.push(0.93, 0.96, 0.97, alpha[j] * jag * Math.min(1, taper * 1.6));
        }
    }
    const idx = [];
    const R = prof.length;
    for (let i = 0; i < cols; i++) {
        for (let j = 0; j < R - 1; j++) {
            const a = i * R + j;
            idx.push(a, a + 1, a + R, a + 1, a + R + 1, a + R);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    g.setIndex(idx);
    return g;
}

/** Rogue wave wall: unit height, curling crest towards +z (the ship), tapered ends. */
function rogueWaveGeometry(halfWidth) {
    // Profile (z, y) from the back slope over the crest and lip to the front foot.
    const prof = [[-12, 0], [-7, 0.4], [-3.5, 0.78], [-1, 0.96], [0.6, 1.02], [1.9, 0.96], [2.7, 0.82], [2.4, 0.64], [1.7, 0.5], [1.6, 0.32], [2.4, 0.14], [4.5, 0]];
    const foamAt = [0, 0, 0.05, 0.35, 0.8, 1, 1, 0.7, 0.2, 0.05, 0.1, 0.3];
    const cols = 28;
    const width = halfWidth * 2 + 8;
    const pos = [];
    const col = [];
    const body = C('#0d2a35');
    const top = C('#2f6f80');
    const white = C('#e4edf1');
    const tmp = new THREE.Color();
    for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        const x = (u - 0.5) * width;
        const taper = Math.pow(Math.min(1, Math.sin(u * Math.PI) * 2.4), 0.8);
        for (let j = 0; j < prof.length; j++) {
            const [z, y] = prof[j];
            pos.push(x, y * taper, z * (0.6 + 0.4 * taper));
            tmp.copy(body).lerp(top, y).lerp(white, foamAt[j] * taper);
            col.push(tmp.r, tmp.g, tmp.b);
        }
    }
    const idx = [];
    const R = prof.length;
    for (let i = 0; i < cols; i++) {
        for (let j = 0; j < R - 1; j++) {
            const a = i * R + j;
            idx.push(a, a + 1, a + R, a + 1, a + R + 1, a + R);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
}

// ---- renderer --------------------------------------------------------------------------------

class Renderer {
    constructor(canvas, { reducedMotion = false } = {}) {
        this.canvas = canvas;
        this.reducedMotion = reducedMotion;
        this.t0 = performance.now();
        this.lastNow = null;
        this.flashLevel = 0;
        this.voyage = null;
        this.endCam = null;
        this.hazards = new Map();
        this.camPos = new THREE.Vector3();
        this.camLook = new THREE.Vector3();
        this.camSnap = true;
        this.lastShipZ = 0;

        const r = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
        r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        r.toneMapping = THREE.ACESFilmicToneMapping;
        r.toneMappingExposure = 1.0;
        r.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer = r;

        this.scene = new THREE.Scene();
        this.scene.fog = new THREE.FogExp2(0x3b4651, 0.012);
        this.camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.3, 4000);
        this.scene.add(this.camera);

        this.hemi = new THREE.HemisphereLight(0x5a6876, 0x0b1317, 1.0);
        this.sun = new THREE.DirectionalLight(0xffffff, 1.0);
        this.scene.add(this.hemi, this.sun, this.sun.target);
        this.boltLight = new THREE.PointLight(0xcfe0ff, 0, 400, 1.2);
        this.scene.add(this.boltLight);

        this.sunDir = new THREE.Vector3();
        this.keyDir = new THREE.Vector3();
        this.colors = {
            zenith: new THREE.Color(), horizon: new THREE.Color(), cloudDark: new THREE.Color(), cloudLight: new THREE.Color(),
            deep: new THREE.Color(), shallow: new THREE.Color(), sun: new THREE.Color(),
        };
        // Shared uniforms (same objects in every material).
        this.U = {
            uTime: { value: 0 },
            uWaves: { value: WAVES },
            uAmp: { value: 1 },
            uChop: { value: 0.5 },
            uFogColor: { value: this.colors.horizon },
            uFogDensity: { value: 0.012 },
            uSunDir: { value: this.sunDir },
            uSunColor: { value: this.colors.sun },
            uFlash: { value: 0 },
            uSeaLevel: { value: 0 },
        };
        this.seaLevel = 0;
        this.beat = 0;          // pulse lamp phase (beats)
        this.breathShown = 0.5; // lighthouse lamp level

        this.buildSky();
        this.buildOcean();
        this.buildShip();
        this.buildWake();
        this.buildRain();
        this.buildSpray();
        this.buildBirds();
        this.buildLighthouse();
        this.buildLane();
        this.buildPath();
        this.buildOverlay();
        this.buildShared();
    }

    // ---- building -----------------------------------------------------------------------------

    buildSky() {
        const U = this.U;
        this.skyMat = new THREE.ShaderMaterial({
            vertexShader: SH.SKY_VERT,
            fragmentShader: SH.SKY_FRAG,
            uniforms: {
                uTime: U.uTime, uSunDir: U.uSunDir, uSunColor: U.uSunColor, uFlash: U.uFlash,
                uZenith: { value: this.colors.zenith }, uHorizon: { value: this.colors.horizon },
                uCloudDark: { value: this.colors.cloudDark }, uCloudLight: { value: this.colors.cloudLight },
                uCover: { value: 0.8 }, uCloudSpeed: { value: 0.02 }, uWindX: { value: 0 }, uSunDisc: { value: 0 },
            },
            side: THREE.BackSide,
            depthWrite: false,
            fog: false,
        });
        this.sky = new THREE.Mesh(new THREE.SphereGeometry(3000, 48, 24), this.skyMat);
        this.sky.frustumCulled = false;
        this.sky.renderOrder = -10;
        this.scene.add(this.sky);
    }

    buildOcean() {
        const U = this.U;
        this.oceanMat = new THREE.ShaderMaterial({
            vertexShader: SH.OCEAN_VERT,
            fragmentShader: SH.OCEAN_FRAG,
            uniforms: {
                ...U,
                uSunStrength: { value: 0 },
                uZenith: { value: this.colors.zenith }, uHorizon: { value: this.colors.horizon },
                uDeep: { value: this.colors.deep }, uShallow: { value: this.colors.shallow },
                uFoam: { value: 1 }, uRough: { value: 1 },
            },
            fog: false,
        });
        this.ocean = new THREE.Mesh(oceanGeometry(), this.oceanMat);
        this.ocean.frustumCulled = false;
        this.scene.add(this.ocean);
    }

    decalMaterial(mode, color, opacity, { additive = false, lift = 0.08 } = {}) {
        const U = this.U;
        return new THREE.ShaderMaterial({
            vertexShader: SH.DECAL_VERT,
            fragmentShader: SH.DECAL_FRAG,
            uniforms: {
                uTime: U.uTime, uWaves: U.uWaves, uAmp: U.uAmp, uChop: U.uChop, uFogColor: U.uFogColor, uFogDensity: U.uFogDensity, uSeaLevel: U.uSeaLevel,
                uMode: { value: mode }, uColor: { value: new THREE.Color(color) }, uOpacity: { value: opacity }, uLift: { value: lift },
            },
            transparent: true,
            depthWrite: false,
            blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
            fog: false,
        });
    }

    /** 1 = solid ship, 0 = gone (ending: fades into the horizon haze). */
    setShipFade(f) {
        if (f === this.shipFadeNow) return;
        this.shipFadeNow = f;
        for (const m of [...this.shipMats, this.bulbMat]) {
            m.transparent = f < 1;
            m.opacity = f;
            m.depthWrite = f > 0.5;
        }
        this.ship.visible = f > 0.01;
        this.wake.visible = f > 0.3;
    }

    buildShip() {
        const std = (o) => new THREE.MeshStandardMaterial(o);
        const hullMat = std({ map: hullTexture(), roughness: 0.32, side: THREE.DoubleSide });
        const geo = yachtGeometries();
        const transomMat = std({ map: transomTexture(...geo.transomY), roughness: 0.32, side: THREE.DoubleSide });
        const teak = teakTexture();
        const deckMat = std({ map: teak, roughness: 0.75, side: THREE.DoubleSide });
        const teakTrim = std({ color: 0x8a6440, roughness: 0.6 });
        const gelcoat = std({ color: 0xeeebe3, roughness: 0.35 });
        const glass = std({ color: 0x0d1620, roughness: 0.1, metalness: 0.3 });
        const canvas = std({ color: 0x23364f, roughness: 0.85, side: THREE.DoubleSide });
        const steel = std({ color: 0xc4c9ce, roughness: 0.3, metalness: 0.6 });
        const spar = std({ color: 0xc9ced3, roughness: 0.4, metalness: 0.45 });
        const cloth = std({ map: sailTexture(), roughness: 0.85, side: THREE.DoubleSide });
        const red = std({ color: 0xb8342c, roughness: 0.8, side: THREE.DoubleSide });
        const wire = new THREE.LineBasicMaterial({ color: 0x2b3036 });
        const lifeline = new THREE.LineBasicMaterial({ color: 0x9aa1a8 });
        this.shipMats = [hullMat, transomMat, deckMat, teakTrim, gelcoat, glass, canvas, steel, spar, cloth, red, wire, lifeline];

        const g = new THREE.Group();
        g.add(new THREE.Mesh(geo.hull, hullMat), new THREE.Mesh(geo.transom, transomMat), new THREE.Mesh(geo.deck, deckMat));
        // Toe rail along the deck edge.
        const rail = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(geo.sheerLine), 160, 0.035, 5, false), teakTrim);
        rail.position.y = 0.02;
        g.add(rail);
        // Keel fin and rudder (seen when the ship pitches out of a wave).
        const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.95, 1.1), hullMat);
        fin.geometry.translate(0, -0.45, 0);
        fin.position.set(0, -0.45, -0.1);
        fin.rotation.x = -0.12;
        const rudder = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.85, 0.45), hullMat);
        rudder.position.set(0, -0.45, 2.75);
        g.add(fin, rudder);

        // Coachroof (cabin): a rounded plan, extruded up with soft edges; dark windows on the sides.
        const deckAt = (z) => HULL.sheer(stationAt(z));
        const cab = new THREE.Shape();
        const zf = -1.45;
        const za = 1.0;
        cab.moveTo(-0.85, -za);
        cab.lineTo(0.85, -za);
        cab.lineTo(0.68, -zf - 0.45);
        cab.quadraticCurveTo(0.6, -zf + 0.02, 0, -zf + 0.08);
        cab.quadraticCurveTo(-0.6, -zf + 0.02, -0.68, -zf - 0.45);
        cab.lineTo(-0.85, -za);
        const cabGeo = new THREE.ExtrudeGeometry(cab, { depth: 0.34, bevelEnabled: true, bevelThickness: 0.07, bevelSize: 0.06, bevelSegments: 3, curveSegments: 10 });
        cabGeo.rotateX(-Math.PI / 2);
        const cabin = new THREE.Mesh(cabGeo, gelcoat);
        const cabBase = deckAt(-0.2) + 0.02;
        cabin.position.y = cabBase;
        g.add(cabin);
        const cabTop = cabBase + 0.34 + 0.07;
        for (const side of [-1, 1]) {
            const win = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.13, 1.25), glass);
            win.position.set(side * 0.8, cabBase + 0.2, -0.25);
            win.rotation.y = side * 0.075;
            const port = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.03, 12), glass);
            port.rotation.z = Math.PI / 2;
            port.position.set(side * 0.86, cabBase + 0.2, 0.62);
            g.add(win, port);
        }
        // Hatches on the coachroof, companionway slide, sprayhood (dodger) over it.
        const hatch = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.07, 0.55), teakTrim);
        hatch.position.set(0, cabTop + 0.03, -0.15);
        const slide = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.06, 0.7), teakTrim);
        slide.position.set(0, cabTop + 0.02, 0.55);
        g.add(hatch, slide);
        g.add(new THREE.Mesh(dodgerGeometry(cabTop, 0.62, 1.02), canvas));

        // Cockpit: coamings, a darker floor between them, the wheel on its pedestal.
        for (const side of [-1, 1]) {
            const coaming = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.26, 2.0), gelcoat);
            coaming.position.set(side * 0.82, deckAt(2.0) + 0.1, 2.05);
            g.add(coaming);
        }
        const well = new THREE.Mesh(new THREE.BoxGeometry(1.56, 0.04, 1.95), std({ color: 0x5e4630, roughness: 0.8 }));
        this.shipMats.push(well.material);
        well.position.set(0, deckAt(2.0) + 0.04, 2.05);
        g.add(well);
        const wheelY = deckAt(2.75) + 0.62;
        const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.08, 0.6, 10), steel);
        pedestal.position.set(0, deckAt(2.75) + 0.3, 2.62);
        this.wheel = new THREE.Group();
        this.wheel.position.set(0, wheelY, 2.75);
        this.wheel.add(new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.022, 8, 28), steel));
        for (let k = 0; k < 3; k++) {
            const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.025, 0.025), steel);
            spoke.rotation.z = (k * Math.PI) / 3;
            this.wheel.add(spoke);
        }
        g.add(pedestal, this.wheel);

        // Stanchions, lifelines and the bow pulpit.
        const stT = [0.05, 0.19, 0.33, 0.47, 0.61, 0.75, 0.86];
        const stGeo = new THREE.CylinderGeometry(0.014, 0.014, 0.62, 5);
        stGeo.translate(0, 0.31, 0);
        const linePts = { hi: [], lo: [] };
        for (const side of [-1, 1]) {
            const ts = side < 0 ? stT : stT.slice().reverse();
            for (const t of ts) {
                const p = deckEdge(t, side, 0.1);
                const s = new THREE.Mesh(stGeo, steel);
                s.position.copy(p);
                s.rotation.z = side * 0.06;
                g.add(s);
                linePts.hi.push(deckEdge(t, side, 0.13, 0.62));
                linePts.lo.push(deckEdge(t, side, 0.12, 0.33));
            }
            if (side < 0) {
                // pulpit around the bow
                for (const t of [0.93, 0.975]) linePts.hi.push(deckEdge(t, side, 0.06, 0.62 - (t - 0.9) * 2));
                linePts.hi.push(centreLine(0.99, 0.48));
                for (const t of [0.975, 0.93]) linePts.hi.push(deckEdge(t, 1, 0.06, 0.62 - (t - 0.9) * 2));
                linePts.lo.push(null); // break the lower line at the bow
            }
        }
        const polyline = (pts) => {
            const out = [];
            for (let i = 0; i < pts.length - 1; i++) if (pts[i] && pts[i + 1]) out.push(pts[i], pts[i + 1]);
            return new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(out), lifeline);
        };
        g.add(polyline(linePts.hi), polyline(linePts.lo));

        // Mast, spreaders and standing rigging.
        const MAST_Z = -0.8;
        const mastBase = cabTop;
        const mastTop = 9.45;
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.09, mastTop - mastBase, 12), spar);
        mast.position.set(0, (mastTop + mastBase) / 2, MAST_Z);
        const spreader = new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.04, 0.07), spar);
        spreader.position.set(0, 6.0, MAST_Z + 0.06);
        g.add(mast, spreader);
        const stemHead = centreLine(1, 0.05);
        const sternHead = new THREE.Vector3(0, HULL.sheer(0) + 0.05, HULL.len / 2 - 0.05);
        const chain = (side, dz) => deckEdge(stationAt(MAST_Z + dz), side, 0.05);
        const V = (x, y, z) => new THREE.Vector3(x, y, z);
        const rigging = [
            V(0, mastTop - 0.35, MAST_Z), stemHead,                   // forestay
            V(0, mastTop, MAST_Z), sternHead,                          // backstay
        ];
        for (const side of [-1, 1]) {
            const tip = V(side * 0.77, 6.0, MAST_Z + 0.06);
            rigging.push(V(0, mastTop - 0.4, MAST_Z), tip, tip, chain(side, 0.15)); // cap shroud
            rigging.push(V(0, 5.95, MAST_Z), chain(side, -0.35), V(0, 5.95, MAST_Z), chain(side, 0.55)); // lowers
        }
        g.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(rigging), wire));
        this.forestay = { lo: stemHead.clone(), hi: V(0, mastTop - 0.35, MAST_Z) };

        // Boom + mainsail rotate around the mast.
        this.rig = new THREE.Group();
        this.rig.position.set(0, 0, MAST_Z);
        const boom = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 3.4, 8), spar);
        boom.rotation.x = Math.PI / 2;
        boom.position.set(0, 2.05, 1.7);
        const vang = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([V(0, mastBase + 0.15, 0.08), V(0, 2.0, 0.9)]), wire);
        this.rig.add(boom, vang);
        this.sailGeo = gridGeometry(12, 8);
        this.sail = new THREE.Mesh(this.sailGeo, cloth);
        this.rig.add(this.sail);
        g.add(this.rig);
        // Jib on the forestay (its clew is sheeted to leeward every frame).
        this.jibGeo = gridGeometry(10, 6);
        this.jib = new THREE.Mesh(this.jibGeo, cloth);
        g.add(this.jib);
        this.flagGeo = gridGeometry(3, 6);
        this.flag = new THREE.Mesh(this.flagGeo, red);
        this.flag.position.set(0, mastTop - 0.25, MAST_Z);
        g.add(this.flag);
        this.bowPoint = centreLine(0.98, 0);
        // Pulse lamp on the cabin roof: blinks at the player's pulse rate.
        this.bulbMat = new THREE.MeshStandardMaterial({ color: 0x401010, emissive: 0xff3b30, emissiveIntensity: 0, roughness: 0.4 });
        // Masthead lamp: high up, seen against the sky from behind the ship.
        this.bulb = new THREE.Mesh(new THREE.SphereGeometry(0.28, 14, 10), this.bulbMat);
        this.bulb.position.set(0, 9.7, -0.8);
        const glowTex = (() => {
            const c = document.createElement('canvas');
            c.width = c.height = 64;
            const x = c.getContext('2d');
            const grd = x.createRadialGradient(32, 32, 0, 32, 32, 32);
            grd.addColorStop(0, 'rgba(255,255,255,1)');
            grd.addColorStop(0.3, 'rgba(255,120,100,0.6)');
            grd.addColorStop(1, 'rgba(255,60,40,0)');
            x.fillStyle = grd;
            x.fillRect(0, 0, 64, 64);
            const t = new THREE.CanvasTexture(c);
            t.colorSpace = THREE.SRGBColorSpace;
            return t;
        })();
        this.bulbGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xff5a48, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
        this.bulbGlow.position.copy(this.bulb.position);
        this.bulbLight = new THREE.PointLight(0xff4a3a, 0, 9, 1.5);
        this.bulbLight.position.copy(this.bulb.position).add(new THREE.Vector3(0, 0.3, 0));
        g.add(this.bulb, this.bulbGlow, this.bulbLight);
        this.ship = g;
        this.scene.add(g);
    }

    buildWake() {
        const geo = new THREE.PlaneGeometry(1, 1, 4, 30);
        // Rotate flat and shape: x across (-0.5..0.5), uv.y along (0 at the ship).
        const p = geo.attributes.position;
        const uv = geo.attributes.uv;
        for (let i = 0; i < p.count; i++) {
            const along = 1 - uv.getY(i);
            uv.setY(i, along);
            const width = 2.6 + along * 12;
            p.setXYZ(i, p.getX(i) * width, 0, 2.6 + along * 34);
        }
        this.wakeMat = this.decalMaterial(0, '#e9f1f4', 0.7, { lift: 0.12 });
        this.wake = new THREE.Mesh(geo, this.wakeMat);
        this.wake.frustumCulled = false;
        this.scene.add(this.wake);
    }

    buildRain() {
        const N = 2200;
        this.rainN = N;
        this.rainPos = new Float32Array(N * 6);
        this.rainSeed = new Float32Array(N * 3);
        for (let i = 0; i < N; i++) {
            this.rainSeed[i * 3] = Math.random();
            this.rainSeed[i * 3 + 1] = Math.random();
            this.rainSeed[i * 3 + 2] = Math.random();
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(this.rainPos, 3));
        this.rainMat = new THREE.LineBasicMaterial({ color: 0xc8d4de, transparent: true, opacity: 0.4, depthWrite: false });
        this.rain = new THREE.LineSegments(g, this.rainMat);
        this.rain.frustumCulled = false;
        this.scene.add(this.rain);
    }

    buildSpray() {
        const N = 260;
        this.sprayN = N;
        this.sprayPos = new Float32Array(N * 3);
        this.sprayVel = new Float32Array(N * 3);
        this.sprayLife = new Float32Array(N);
        this.sprayNext = 0;
        this.sprayDebt = 0;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(this.sprayPos, 3));
        const dot = document.createElement('canvas');
        dot.width = dot.height = 32;
        const dc = dot.getContext('2d');
        const grad = dc.createRadialGradient(16, 16, 0, 16, 16, 16);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(0.45, 'rgba(255,255,255,0.55)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        dc.fillStyle = grad;
        dc.fillRect(0, 0, 32, 32);
        this.dotTex = new THREE.CanvasTexture(dot);
        this.sprayMat = new THREE.PointsMaterial({ color: 0xe4ecf0, size: 0.3, map: this.dotTex, transparent: true, opacity: 0.8, depthWrite: false });
        this.spray = new THREE.Points(g, this.sprayMat);
        this.spray.frustumCulled = false;
        this.scene.add(this.spray);
        for (let i = 0; i < N; i++) this.sprayPos[i * 3 + 1] = -1000;
    }

    /** Lighthouse far ahead (moves with the camera, so it guides but is never reached). */
    buildLighthouse() {
        const g = new THREE.Group();
        const white = new THREE.MeshStandardMaterial({ color: 0xe8e4da, roughness: 0.7 });
        const red = new THREE.MeshStandardMaterial({ color: 0xa8322b, roughness: 0.7 });
        const rockMat = new THREE.MeshStandardMaterial({ color: 0x2c3236, roughness: 1, flatShading: true });
        const rock = new THREE.Mesh(rockGeometry(11), rockMat);
        rock.scale.set(26, 9, 18);
        rock.position.y = -2;
        g.add(rock);
        const bands = 5;
        const h = 32;
        for (let i = 0; i < bands; i++) {
            const r0 = lerp(4.2, 2.6, i / bands);
            const r1 = lerp(4.2, 2.6, (i + 1) / bands);
            const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, h / bands, 16), i % 2 ? red : white);
            m.position.y = 4 + (i + 0.5) * (h / bands);
            g.add(m);
        }
        const gallery = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.4, 0.6, 16), red);
        gallery.position.y = 4 + h + 0.3;
        const cap = new THREE.Mesh(new THREE.ConeGeometry(2.6, 3, 16), red);
        cap.position.y = 4 + h + 4.6;
        g.add(gallery, cap);
        // Lamp: additive sprites that ignore fog (the light reaches through the storm).
        const tex = (() => {
            const c = document.createElement('canvas');
            c.width = c.height = 128;
            const x = c.getContext('2d');
            const grd = x.createRadialGradient(64, 64, 0, 64, 64, 64);
            grd.addColorStop(0, 'rgba(255,255,255,1)');
            grd.addColorStop(0.2, 'rgba(255,236,180,0.8)');
            grd.addColorStop(0.5, 'rgba(255,210,120,0.25)');
            grd.addColorStop(1, 'rgba(255,200,100,0)');
            x.fillStyle = grd;
            x.fillRect(0, 0, 128, 128);
            const t = new THREE.CanvasTexture(c);
            t.colorSpace = THREE.SRGBColorSpace;
            return t;
        })();
        const lampMat = (opacity) => new THREE.SpriteMaterial({ map: tex, color: 0xffe2a0, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
        this.lamp = new THREE.Sprite(lampMat(1));
        this.halo = new THREE.Sprite(lampMat(0.6));
        this.lamp.position.y = this.halo.position.y = 4 + h + 2;
        g.add(this.lamp, this.halo);
        this.lighthouse = g;
        this.lighthouseMats = [white, red, rockMat, this.lamp.material, this.halo.material];
        this.scene.add(g);
    }

    /** Calm lane: a band of light on the water ahead of the ship, as bright as the sync. */
    buildLane() {
        const geo = new THREE.PlaneGeometry(1, 1, 6, 60);
        const p = geo.attributes.position;
        const uv = geo.attributes.uv;
        for (let i = 0; i < p.count; i++) {
            const along = 1 - uv.getY(i);
            uv.setY(i, along);
            p.setXYZ(i, p.getX(i) * lerp(8, 18, along), 0, -(4 + along * 300));
        }
        this.laneMat = this.decalMaterial(3, '#ffd98a', 0, { additive: true, lift: 0.1 });
        this.laneMat.side = THREE.DoubleSide; // the strip is mirrored in z (faces down otherwise)
        this.lane = new THREE.Mesh(geo, this.laneMat);
        this.lane.frustumCulled = false;
        this.scene.add(this.lane);
    }

    /**
     * Breath mode: the breathing path as a band of light on the water. A strip of rows along z;
     * each frame its rows are moved onto the path (course.xAt) from just behind the ship ahead.
     */
    buildPath() {
        const ROWS = 120;
        const COLS = 5;
        this.pathRows = ROWS;
        this.pathCols = COLS;
        const pos = new Float32Array(ROWS * COLS * 3);
        const uv = new Float32Array(ROWS * COLS * 2);
        const index = [];
        for (let r = 0; r < ROWS; r++) {
            for (let c = 0; c < COLS; c++) {
                uv[(r * COLS + c) * 2] = c / (COLS - 1);
                uv[(r * COLS + c) * 2 + 1] = r / (ROWS - 1);
                if (r < ROWS - 1 && c < COLS - 1) {
                    const a = r * COLS + c;
                    index.push(a, a + COLS, a + 1, a + 1, a + COLS, a + COLS + 1);
                }
            }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        geo.setIndex(index);
        this.pathMat = this.decalMaterial(3, '#ffe0a0', 0, { additive: true, lift: 0.12 });
        this.pathMat.side = THREE.DoubleSide;
        this.path = new THREE.Mesh(geo, this.pathMat);
        this.path.frustumCulled = false;
        this.path.visible = false;
        this.scene.add(this.path);
    }

    updatePath(v, mood) {
        const course = v.course;
        this.path.visible = Boolean(course) && v.phase === 'storm' && Boolean(this.showPath);
        if (!this.path.visible) return;
        const pos = this.path.geometry.attributes.position;
        const z0 = v.ship.z - 6;
        const len = 130;
        const half = 3.6;
        for (let r = 0; r < this.pathRows; r++) {
            const z = z0 + (len * r) / (this.pathRows - 1);
            const x = course.xAt(z);
            // Across the path: perpendicular to its direction, so turns keep their width.
            const dx = (course.xAt(z + 1) - course.xAt(z - 1)) / 2;
            const n = Math.hypot(1, dx);
            for (let c = 0; c < this.pathCols; c++) {
                const k = (c / (this.pathCols - 1) - 0.5) * 2 * half;
                pos.setXYZ(r * this.pathCols + c, x + k / n, 0, -(z - (k * dx) / n));
            }
        }
        pos.needsUpdate = true;
        this.pathMat.uniforms.uOpacity.value = (1.1 + 0.8 * clamp(v.sync || 0, 0, 1)) * (1 + 0.6 * mood);
    }

    buildBirds() {
        this.birds = [];
        const mat = new THREE.MeshBasicMaterial({ color: 0x252a30, side: THREE.DoubleSide, transparent: true, opacity: 0 });
        this.birdMat = mat;
        for (let i = 0; i < 9; i++) {
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(18), 3));
            const m = new THREE.Mesh(g, mat);
            m.frustumCulled = false;
            this.birds.push({ mesh: m, phase: Math.random() * 6.28, r: 20 + Math.random() * 40, h: 22 + Math.random() * 18, speed: 0.15 + Math.random() * 0.12, a: Math.random() * 6.28 });
            this.scene.add(m);
        }
    }

    buildOverlay() {
        this.overlayMat = new THREE.ShaderMaterial({
            vertexShader: SH.OVERLAY_VERT,
            fragmentShader: SH.OVERLAY_FRAG,
            uniforms: {
                uFlashColor: { value: new THREE.Color('#eef4ff') }, uFlash: { value: 0 },
                uGlowColor: { value: new THREE.Color('#fff5e0') }, uGlow: { value: 0 },
                uVignette: { value: 0.4 },
            },
            transparent: true,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
        });
        this.overlay = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.overlayMat);
        this.overlay.frustumCulled = false;
        this.overlay.renderOrder = 999;
        this.scene.add(this.overlay);
    }

    buildShared() {
        this.rockGeos = [1.3, 4.7, 8.1, 11.9].map((s) => rockGeometry(s));
        this.rockMat = new THREE.MeshStandardMaterial({ color: 0x3a3e42, roughness: 0.95, flatShading: true });
        this.ringGeo = new THREE.RingGeometry(2.6, 7.5, 48, 1).rotateX(-Math.PI / 2);
        this.ringMat = this.decalMaterial(1, '#e8f0f3', 0.85, { lift: 0.1 });
        this.plankGeo = new THREE.BoxGeometry(3.2, 0.22, 0.55);
        this.barrelGeo = new THREE.CylinderGeometry(0.45, 0.45, 1.1, 14).rotateZ(Math.PI / 2);
        this.crateGeo = new THREE.BoxGeometry(1.1, 1.0, 1.1);
        this.debrisMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2b, roughness: 0.9 });
        this.waveGeo = rogueWaveGeometry(9);
        this.waveMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.05, emissive: 0x0a2128, side: THREE.DoubleSide });
        this.waveFoamGeo = rogueFoamGeometry(9);
        this.waveFoamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
        this.glowGeo = new THREE.CircleGeometry(1, 40).rotateX(-Math.PI / 2);
        // Lost cargo: a bright yellow crate with dark straps, a gold glow on the water around it.
        this.cargoGeo = new THREE.BoxGeometry(1.3, 1.1, 1.3);
        this.cargoStrapGeo = new THREE.BoxGeometry(1.36, 0.16, 1.36);
        this.cargoMat = new THREE.MeshStandardMaterial({ color: 0xf2b42c, roughness: 0.6, emissive: 0x5a3a00, emissiveIntensity: 0.35 });
        this.cargoStrapMat = new THREE.MeshStandardMaterial({ color: 0x3b2716, roughness: 0.8 });
        this.cargoObjs = new Map();
        // Gap beacons (breath mode gates).
        this.beaconPoleGeo = new THREE.CylinderGeometry(0.07, 0.09, 2.6, 6);
        this.beaconPoleMat = new THREE.MeshStandardMaterial({ color: 0x2a2f33, roughness: 0.8 });
        this.beaconGeo = new THREE.SphereGeometry(0.28, 10, 8);
        this.beaconRed = new THREE.MeshBasicMaterial({ color: 0xff5040 });
        this.beaconGreen = new THREE.MeshBasicMaterial({ color: 0x50ff90 });
        const glowMat = (color) => new THREE.SpriteMaterial({ map: this.dotTex, color, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
        this.beaconGlowRed = glowMat(0xff6050);
        this.beaconGlowGreen = glowMat(0x60ff9a);
        // Cloud glow where a bolt leaves the cloud base (soft additive sprite, not fogged).
        const c = document.createElement('canvas');
        c.width = c.height = 128;
        const x = c.getContext('2d');
        const grd = x.createRadialGradient(64, 64, 0, 64, 64, 64);
        grd.addColorStop(0, 'rgba(220,228,255,0.9)');
        grd.addColorStop(0.4, 'rgba(150,165,230,0.35)');
        grd.addColorStop(1, 'rgba(120,130,200,0)');
        x.fillStyle = grd;
        x.fillRect(0, 0, 128, 128);
        this.cloudGlowTex = new THREE.CanvasTexture(c);
        this.cloudGlowTex.colorSpace = THREE.SRGBColorSpace;
    }

    flash() {
        this.flashLevel = this.reducedMotion ? 0.25 : 0.55; // the bolt itself carries the strike
    }

    // ---- hazards ------------------------------------------------------------------------------

    makeHazard(h) {
        const root = new THREE.Group();
        const o = { root, type: h.type, dispose: () => {} };
        if (h.type === 'rock' || h.type === 'reef') {
            // Reef: the smaller rocks of a breath-mode gate.
            const reef = h.type === 'reef';
            const m = new THREE.Mesh(this.rockGeos[h.id % this.rockGeos.length], this.rockMat);
            const k = reef ? 0.5 : 1;
            m.scale.set(3.3 * k, (2.6 + (h.id % 3) * 0.6) * (reef ? 0.4 : 1), 3.3 * k); // reef: low, the ship stays in view
            m.rotation.y = h.id * 1.7;
            m.position.y = -0.8;
            const ring = new THREE.Mesh(this.ringGeo, this.ringMat);
            ring.frustumCulled = false;
            if (reef) ring.scale.setScalar(0.5);
            root.add(m, ring);
            o.ring = ring;
            if (reef && h.mark) {
                // A small beacon on the rock at each edge of the gap: red inside, green outside.
                const green = h.mark === 'outer';
                const pole = new THREE.Mesh(this.beaconPoleGeo, this.beaconPoleMat);
                pole.position.y = 1.4;
                const lamp = new THREE.Mesh(this.beaconGeo, green ? this.beaconGreen : this.beaconRed);
                lamp.position.y = 2.7;
                const glow = new THREE.Sprite(green ? this.beaconGlowGreen : this.beaconGlowRed);
                glow.scale.setScalar(2.6);
                glow.position.y = 2.7;
                root.add(pole, lamp, glow);
            }
            o.rock = m;
        } else if (h.type === 'debris') {
            const kind = h.id % 3;
            if (kind === 0) {
                const a = new THREE.Mesh(this.plankGeo, this.debrisMat);
                const b = new THREE.Mesh(this.plankGeo, this.debrisMat);
                b.rotation.y = 0.9;
                b.position.set(0.3, 0.1, 0.2);
                root.add(a, b);
            } else if (kind === 1) {
                root.add(new THREE.Mesh(this.barrelGeo, this.debrisMat));
            } else {
                const c = new THREE.Mesh(this.crateGeo, this.debrisMat);
                const p = new THREE.Mesh(this.plankGeo, this.debrisMat);
                p.position.set(1.2, -0.2, 0.6);
                p.rotation.y = -0.5;
                root.add(c, p);
            }
            o.spinY = (h.id * 0.37) % 6.28;
        } else if (h.type === 'wave') {
            const m = new THREE.Mesh(this.waveGeo, this.waveMat);
            m.frustumCulled = false;
            const foam = new THREE.Mesh(this.waveFoamGeo, this.waveFoamMat);
            foam.frustumCulled = false;
            m.add(foam);
            root.add(m);
            o.wall = m;
        } else if (h.type === 'lightning') {
            const mat = this.decalMaterial(2, '#bcd6ff', 0.0, { additive: true, lift: 0.15 });
            const glow = new THREE.Mesh(this.glowGeo, mat);
            glow.scale.setScalar(h.radius || 6);
            glow.frustumCulled = false;
            root.add(glow);
            o.glow = glow;
            o.glowMat = mat;
            o.bolt = null;
            o.dispose = () => {
                mat.dispose();
                if (o.bolt) o.bolt.dispose();
                if (o.cloudGlow) o.cloudGlow.material.dispose();
            };
        }
        return o;
    }

    updateHazards(v, t, amp, chop) {
        const seen = new Set();
        let boltI = 0;
        // In the ending, leftover hazards sink away so they do not block the view of the ship.
        const ending = v.phase === 'storm' ? 0 : clamp(v.endingTime / ENDING_S, 0, 1);
        const sink = smooth(0, 0.45, ending) * 14;
        for (const h of v.hazards) {
            seen.add(h.id);
            let o = this.hazards.get(h.id);
            if (!o || o.type !== h.type) {
                if (o) this.removeHazard(h.id);
                o = this.makeHazard(h);
                this.hazards.set(h.id, o);
                this.scene.add(o.root);
            }
            const x = h.x;
            const z = -h.z;
            const dist = Math.hypot(x - this.camera.position.x, z - this.camera.position.z);
            const w = waveAt(x, z, t, amp, chop, dist);
            w.y += this.seaLevel;
            if (h.type === 'rock' || h.type === 'reef') {
                // Gate rocks rise out of the water when they are laid (no pop-in).
                // Gate rocks rise when laid; passed ones are hidden (they would block the camera
                // behind the ship, and sunk ones showed dark patches through their foam).
                const rise = h.type === 'reef' ? 1 - smooth(0, 1.2, h.age || 0) : 0;
                o.root.position.set(x, -4 * rise, z);
                o.ring.position.set(0, 4 * rise, 0);
                o.root.visible = h.type !== 'reef' || h.z > v.ship.z - 3;
            } else if (h.type === 'debris') {
                o.root.position.set(x, w.y + 0.05, z);
                o.root.rotation.set(Math.atan2(w.nz, w.ny) * 0.8, o.spinY + t * 0.1, -Math.atan2(w.nx, w.ny) * 0.8);
            } else if (h.type === 'wave') {
                o.root.position.set(x, w.y * 0.3 - 0.6, z);
                o.wall.scale.y = 4 + 6 * v.waves;
                o.root.scale.x = (2 * (h.halfWidth || 9) + 8) / 26; // geometry is built for half width 9
                o.wall.position.z = Math.sin(t * 1.3 + h.id) * 0.3;
            } else if (h.type === 'lightning') {
                o.root.position.set(x, 0, z);
                if (!h.struck) {
                    o.glowMat.uniforms.uOpacity.value = 0.35 + 0.45 * Math.abs(Math.sin(t * 9));
                } else {
                    o.glowMat.uniforms.uOpacity.value = Math.max(0, 0.9 + h.strikeIn * 2);
                    const age = -h.strikeIn;
                    if (!o.bolt) {
                        o.bolt = createBolt(h.id * 7919 + 17, w.y, { reducedMotion: this.reducedMotion });
                        o.root.add(o.bolt.group);
                        o.cloudGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.cloudGlowTex, color: 0xc8d2ff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
                        o.cloudGlow.position.copy(o.bolt.top);
                        o.cloudGlow.scale.set(140, 70, 1);
                        o.root.add(o.cloudGlow);
                        if (!o.flashed) {
                            o.flashed = true;
                            if (this.flashLevel < 0.5) this.flash();
                        }
                    }
                    const light = o.bolt.update(age);
                    o.cloudGlow.material.opacity = 0.9 * light;
                    if (light > 0.02 && boltI === 0) {
                        this.boltLight.position.set(x, 30, z);
                        this.boltLight.intensity = light * 9000;
                        this.flashLevel = Math.max(this.flashLevel, light * (this.reducedMotion ? 0.25 : 0.5)); // keep the sky darker than the bolt
                        boltI++;
                    }
                }
            }
            if (sink > 0) o.root.position.y -= sink;
        }
        if (boltI === 0) this.boltLight.intensity = 0;
        for (const id of [...this.hazards.keys()]) if (!seen.has(id)) this.removeHazard(id);
    }

    removeHazard(id) {
        const o = this.hazards.get(id);
        if (!o) return;
        this.scene.remove(o.root);
        o.dispose();
        this.hazards.delete(id);
    }

    clearHazards() {
        for (const id of [...this.hazards.keys()]) this.removeHazard(id);
        for (const id of [...this.cargoObjs.keys()]) this.removeCargo(id);
    }

    makeCargo() {
        const root = new THREE.Group();
        const box = new THREE.Group();
        const crate = new THREE.Mesh(this.cargoGeo, this.cargoMat);
        const s1 = new THREE.Mesh(this.cargoStrapGeo, this.cargoStrapMat);
        s1.position.y = 0.25;
        const s2 = s1.clone();
        s2.position.y = -0.25;
        box.add(crate, s1, s2);
        const ringMat = this.decalMaterial(2, '#ffd36b', 0.0, { additive: true, lift: 0.12 });
        const ring = new THREE.Mesh(this.glowGeo, ringMat);
        ring.scale.setScalar(3.2);
        ring.frustumCulled = false;
        const spark = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.cloudGlowTex, color: 0xffd36b, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
        spark.scale.setScalar(2);
        root.add(box, ring, spark);
        return { root, box, ring, ringMat, spark, dispose: () => { ringMat.dispose(); spark.material.dispose(); } };
    }

    removeCargo(id) {
        const o = this.cargoObjs.get(id);
        if (!o) return;
        this.scene.remove(o.root);
        o.dispose();
        this.cargoObjs.delete(id);
    }

    /** Lost cargo bobs on the waves; picked up, it lifts, shrinks and sparkles. */
    updateCargo(v, t, amp, chop, sink) {
        const seen = new Set();
        for (const c of v.cargo || []) {
            seen.add(c.id);
            let o = this.cargoObjs.get(c.id);
            if (!o) {
                o = this.makeCargo();
                this.cargoObjs.set(c.id, o);
                this.scene.add(o.root);
            }
            const x = c.x;
            const z = -c.z;
            const dist = Math.hypot(x - this.camera.position.x, z - this.camera.position.z);
            const w = waveAt(x, z, t, amp, chop, dist);
            w.y += this.seaLevel;
            o.root.position.set(x, -sink, z);
            o.box.position.set(0, w.y + 0.25, 0);
            o.box.rotation.set(Math.atan2(w.nz, w.ny) * 0.7, c.id * 0.9 + t * 0.15, -Math.atan2(w.nx, w.ny) * 0.7);
            if (c.taken) {
                const k = clamp(c.takenAge / 0.6, 0, 1);
                o.box.position.y += 2.5 * k;
                o.box.scale.setScalar(Math.max(0.01, 1 - k));
                o.ringMat.uniforms.uOpacity.value = 0.6 * (1 - k);
                o.spark.position.set(0, w.y + 1 + 2.5 * k, 0);
                o.spark.scale.setScalar(2 + 10 * k);
                o.spark.material.opacity = 0.9 * (1 - k);
            } else {
                o.box.scale.setScalar(1);
                o.ringMat.uniforms.uOpacity.value = 0.28 + 0.14 * Math.sin(t * 2.4 + c.id);
                o.spark.material.opacity = 0;
            }
        }
        for (const id of [...this.cargoObjs.keys()]) if (!seen.has(id)) this.removeCargo(id);
    }

    // ---- per-frame parts ----------------------------------------------------------------------

    /**
     * The ship rides the waves with some inertia, like a real hull: the sea under the bow, stern
     * and both sides gives a target height, pitch and roll, and springs follow them (it lags,
     * then overshoots a little). It heels to leeward with the wind.
     */
    ridePose(v, sx, sz, t, amp, chop, dt) {
        const at = (dx, dz) => waveAt(sx + dx, sz + dz, t, amp, chop, 25).y;
        const yC = at(0, 0);
        const yB = at(0, -3);
        const yS = at(0, 3);
        const yP = at(-1.3, 0);
        const yR = at(1.3, 0);
        const target = {
            y: 0.85 * (0.4 * yC + 0.15 * (yB + yS + yP + yR)) - 0.15,
            pitch: Math.atan2(yB - yS, 6) * 0.95,
            roll: Math.atan2(yR - yP, 2.6) * 0.85 - v.windDir * (0.03 + 0.13 * v.wind),
        };
        const P = this.pose;
        if (!P || this.camSnap || !(dt > 0)) {
            this.pose = { ...target, vy: 0, vp: 0, vr: 0 };
            return this.pose;
        }
        const n = Math.max(1, Math.ceil(dt / 0.02));
        const h = dt / n;
        const spring = (key, vkey, w0, zeta) => {
            const acc = w0 * w0 * (target[key] - P[key]) - 2 * zeta * w0 * P[vkey];
            P[vkey] += acc * h;
            P[key] += P[vkey] * h;
        };
        for (let i = 0; i < n; i++) {
            spring('y', 'vy', 3.4, 0.6);
            spring('pitch', 'vp', 2.8, 0.42);
            spring('roll', 'vr', 2.2, 0.28);
        }
        return P;
    }

    updateSail(v, t) {
        // Mainsail: luff on the mast, foot on the boom, a little roach on the leech.
        const p = this.sailGeo.attributes.position;
        const rows = 12;
        const cols = 8;
        const belly = (0.3 + 0.75 * v.wind) * v.windDir;
        const flutter = 0.04 + 0.1 * v.wind;
        let k = 0;
        for (let r = 0; r <= rows; r++) {
            const h = r / rows;
            const chord = 3.25 * (1 - h) + 0.22 * h + 0.28 * Math.sin(Math.PI * h);
            const y = 2.12 + h * 6.95;
            for (let c = 0; c <= cols; c++) {
                const f = c / cols;
                const bx = belly * Math.sin(Math.PI * Math.pow(f, 0.85)) * (1 - 0.5 * h) * (chord / 3.25) + flutter * Math.sin(t * 9 + f * 5 + h * 3) * f * f;
                p.setXYZ(k++, bx, y, 0.06 + f * chord);
            }
        }
        p.needsUpdate = true;
        this.sailGeo.computeVertexNormals();
        this.rig.rotation.y = v.windDir * (0.45 + 0.3 * v.wind);

        // Jib: tack at the bow, luff up the forestay, clew sheeted to leeward.
        const jp = this.jibGeo.attributes.position;
        const lo = this.forestay.lo;
        const hi = this.forestay.hi;
        const tack = new THREE.Vector3(lo.x, lo.y + 0.15, lo.z + 0.12);
        const head = new THREE.Vector3().lerpVectors(lo, hi, 0.82);
        const clew = new THREE.Vector3(v.windDir * (0.5 + 0.4 * v.wind), 1.6, -0.25);
        const jBelly = (0.22 + 0.45 * v.wind) * v.windDir;
        const L = new THREE.Vector3();
        const E = new THREE.Vector3();
        k = 0;
        for (let r = 0; r <= 10; r++) {
            const h = r / 10;
            L.lerpVectors(tack, head, h);
            E.lerpVectors(clew, head, h);
            for (let c = 0; c <= 6; c++) {
                const f = c / 6;
                const x = lerp(L.x, E.x, f) + jBelly * Math.sin(Math.PI * f) * (1 - 0.75 * h) + flutter * 0.8 * Math.sin(t * 10 + f * 4 + h * 5) * f * f;
                jp.setXYZ(k++, x, lerp(L.y, E.y, f), lerp(L.z, E.z, f));
            }
        }
        jp.needsUpdate = true;
        this.jibGeo.computeVertexNormals();
        // The wheel turns with the steering.
        this.wheel.rotation.z = -clamp(v.ship.vx * 0.3, -1.6, 1.6);

        const fp = this.flagGeo.attributes.position;
        k = 0;
        for (let r = 0; r <= 3; r++) {
            for (let c = 0; c <= 6; c++) {
                const f = c / 6;
                const wave = Math.sin(t * (6 + 8 * v.wind) - f * 6) * 0.12 * f;
                fp.setXYZ(k++, v.windDir * f * 0.9 * (0.4 + 0.6 * v.wind) + wave, (r / 3) * 0.5 - 0.25 + wave * 0.5, f * 0.9 * (1 - 0.5 * v.wind));
            }
        }
        fp.needsUpdate = true;
        this.flagGeo.computeVertexNormals();
    }

    updateRain(v, dt, mood) {
        const cam = this.camera.position;
        const n = v.S > 0.06 ? Math.floor(this.rainN * Math.pow(clamp(v.S, 0, 1), 1.3)) : 0;
        this.rain.geometry.setDrawRange(0, n * 2);
        this.rainMat.opacity = 0.25 + 0.3 * mood;
        if (!n) return;
        const slant = v.windDir * (0.25 + v.wind) * 0.9;
        const fall = 26;
        const time = (performance.now() - this.t0) / 1000;
        const P = this.rainPos;
        const S = this.rainSeed;
        for (let i = 0; i < n; i++) {
            const sx = S[i * 3];
            const sy = S[i * 3 + 1];
            const sz = S[i * 3 + 2];
            const y = 34 - ((sy * 34 + time * fall * (0.8 + 0.4 * sz)) % 34);
            const x = cam.x + (sx - 0.5) * 70 + (34 - y) * slant * 0.3;
            const z = cam.z - 4 - sz * 70;
            const yy = cam.y - 12 + y;
            P[i * 6] = x; P[i * 6 + 1] = yy; P[i * 6 + 2] = z;
            P[i * 6 + 3] = x + slant; P[i * 6 + 4] = yy - 1.2; P[i * 6 + 5] = z + 0.1;
        }
        this.rain.geometry.attributes.position.needsUpdate = true;
    }

    updateSpray(v, dt, bow, shipVelZ) {
        const rate = v.phase === 'storm' ? Math.pow(v.waves, 2) * 140 : 0;
        this.sprayDebt += rate * dt;
        const P = this.sprayPos;
        const Vv = this.sprayVel;
        while (this.sprayDebt >= 1) {
            this.sprayDebt -= 1;
            const i = this.sprayNext;
            this.sprayNext = (i + 1) % this.sprayN;
            P[i * 3] = bow.x + (Math.random() - 0.5) * 2.2;
            P[i * 3 + 1] = bow.y + 0.2;
            P[i * 3 + 2] = bow.z + (Math.random() - 0.3) * 1.5;
            Vv[i * 3] = (Math.random() - 0.5) * 5 + v.windDir * v.wind * 3;
            Vv[i * 3 + 1] = 2 + Math.random() * 4.5;
            Vv[i * 3 + 2] = shipVelZ * 0.8 + Math.random() * 2;
            this.sprayLife[i] = 0.9 + Math.random() * 0.5;
        }
        for (let i = 0; i < this.sprayN; i++) {
            if (this.sprayLife[i] <= 0) {
                P[i * 3 + 1] = -1000;
                continue;
            }
            this.sprayLife[i] -= dt;
            Vv[i * 3 + 1] -= 9.8 * dt;
            P[i * 3] += Vv[i * 3] * dt;
            P[i * 3 + 1] += Vv[i * 3 + 1] * dt;
            P[i * 3 + 2] += Vv[i * 3 + 2] * dt;
        }
        this.spray.geometry.attributes.position.needsUpdate = true;
    }

    updateBirds(show, t, centre) {
        this.birdMat.opacity = lerp(this.birdMat.opacity, show ? 0.9 : 0, 0.05);
        const on = this.birdMat.opacity > 0.02;
        for (const b of this.birds) {
            b.mesh.visible = on;
            if (!on) continue;
            b.a += b.speed * 0.033;
            const flap = Math.sin(t * 7 + b.phase) * 0.55;
            const span = 0.9;
            const p = b.mesh.geometry.attributes.position;
            // two wings: (body, tip, back) each side
            p.setXYZ(0, 0, 0, -0.3); p.setXYZ(1, -span, flap, 0.1); p.setXYZ(2, 0, 0, 0.3);
            p.setXYZ(3, 0, 0, -0.3); p.setXYZ(4, span, flap, 0.1); p.setXYZ(5, 0, 0, 0.3);
            p.needsUpdate = true;
            b.mesh.position.set(centre.x + Math.cos(b.a) * b.r, b.h + Math.sin(t * 0.5 + b.phase) * 2, centre.z + Math.sin(b.a) * b.r * 0.6);
            b.mesh.rotation.y = -b.a;
            b.mesh.scale.setScalar(1.6);
        }
    }

    /**
     * Render size budget in pixels. The SmartSpectra SDK reads every camera frame back from the
     * GPU in this same page; a GPU busy with the scene delays those reads, the SDK sees a slow
     * camera (kFrameRateTooLow) and the session stalls. So the scene is drawn at a capped pixel
     * count and stretched to the window.
     */
    setPixelBudget(pixels) {
        this.pixelBudget = pixels;
        this.w = null; // re-apply on the next draw
    }

    resize() {
        const c = this.canvas;
        const w = c.clientWidth || 1;
        const h = c.clientHeight || 1;
        if (this.w !== w || this.h !== h) {
            this.w = w;
            this.h = h;
            const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
            const budget = this.pixelBudget || Infinity;
            this.renderer.setPixelRatio(Math.max(0.5, Math.min(dpr, Math.sqrt(budget / (w * h)))));
            this.renderer.setSize(w, h, false);
            this.camera.aspect = w / h;
            this.camera.updateProjectionMatrix();
        }
    }

    // ---- frame --------------------------------------------------------------------------------

    draw(v, view, now) {
        this.resize();
        const dt = this.lastNow == null ? 1 / 30 : clamp((now - this.lastNow) / 1000, 0, 0.1);
        this.lastNow = now;
        const t = (now - this.t0) / 1000;
        if (v !== this.voyage) {
            this.voyage = v;
            this.clearHazards();
            this.endCam = null;
            this.camSnap = true;
        }
        if (v.ship.z < this.lastShipZ - 5) {
            this.clearHazards();
            this.endCam = null;
            this.camSnap = true;
        }
        this.lastShipZ = v.ship.z;

        const ending = v.phase === 'storm' ? 0 : clamp(v.endingTime / ENDING_S, 0, 1);
        const mood = v.phase === 'storm' ? Math.pow(clamp(v.S / 0.85, 0, 1), 0.75) : 0;
        const calm = 1 - mood;
        const sway = this.reducedMotion ? 0.25 : 1;

        // The player's breath and pulse in the scene (null when not measured).
        const chest = view && Number.isFinite(view.chest) ? view.chest : null;
        this.breathShown += ((chest ?? 0.5) - this.breathShown) * (1 - Math.exp(-dt / 0.15));
        // Near the end (last part of the storm, then the ending) the sea and the sun breathe
        // with the player: the water rises as the chest rises, the sun brightens on the inhale.
        const breathe = chest == null ? 0 : v.phase === 'storm' ? smooth(0.15, 0, v.S) * 0.6 : 1;
        const lungs = (this.breathShown - 0.5) * 2 * breathe; // -1 .. 1
        this.seaLevel = lungs * 0.9;
        this.U.uSeaLevel.value = this.seaLevel;

        // Colours, light, fog.
        const col = this.colors;
        mixColor(col.zenith, PALETTE.zenith, calm);
        mixColor(col.horizon, PALETTE.horizon, calm);
        if (ending > 0) col.horizon.lerp(ENDING_HORIZON, smooth(0, 1, ending) * 0.4);
        mixColor(col.cloudDark, PALETTE.cloudDark, calm);
        mixColor(col.cloudLight, PALETTE.cloudLight, calm);
        mixColor(col.deep, PALETTE.deep, calm);
        mixColor(col.shallow, PALETTE.shallow, calm);
        mixColor(col.sun, PALETTE.sun, calm);
        // The sun rises a little on the inhale and sinks on the exhale (about +/-3 degrees).
        const sunUp = lerp(0.75, 0.11, calm) + 0.055 * lungs;
        this.sunDir.set(0.22, sunUp, -1).normalize();
        this.scene.fog.color.copy(col.horizon);
        const fogDensity = lerp(0.0016, 0.0135, mood) * (1 - 0.4 * ending);
        this.scene.fog.density = fogDensity;
        this.U.uFogDensity.value = fogDensity;
        this.flashLevel *= Math.exp(-dt * 5);
        const flash = this.flashLevel;
        this.U.uFlash.value = flash * 0.8;
        this.hemi.color.copy(mixColor(new THREE.Color(), PALETTE.hemiSky, calm));
        this.hemi.groundColor.copy(mixColor(new THREE.Color(), PALETTE.hemiGround, calm));
        this.hemi.intensity = lerp(1.5, 1.3, calm) + flash * 2.5;
        this.sun.color.copy(col.sun);
        this.sun.intensity = lerp(1.1, 2.8, Math.pow(calm, 1.5)) * (1 + 0.3 * lungs);
        const sunDisc = Math.max(clamp((0.3 - v.S) / 0.3, 0, 1), ending > 0 ? 1 : 0);

        // Waves.
        const amp = 0.12 + 1.05 * Math.pow(clamp(v.waves, 0, 1), 1.15); // was 1.75: no giant seas (user, 2026-12-11)
        const chop = 0.22 + 0.4 * clamp(v.waves, 0, 1);
        this.U.uTime.value = t;
        this.U.uAmp.value = amp;
        this.U.uChop.value = chop;
        this.oceanMat.uniforms.uSunStrength.value = Math.pow(calm, 2) * (0.6 + 0.4 * sunDisc) * (1 + 0.35 * lungs);
        this.oceanMat.uniforms.uFoam.value = 0.25 + 0.95 * mood;
        this.oceanMat.uniforms.uRough.value = 0.35 + 0.9 * mood;

        const sk = this.skyMat.uniforms;
        sk.uCover.value = lerp(0.3, 0.97, mood) * (1 - 0.3 * ending);
        sk.uCloudSpeed.value = lerp(0.012, 0.06, mood);
        sk.uWindX.value = v.windDir * v.wind;
        sk.uSunDisc.value = sunDisc * (1 + 0.45 * lungs);
        this.renderer.toneMappingExposure = 1 + 0.12 * lungs;

        // Ship pose.
        const sx = v.ship.x;
        let sz = -v.ship.z;
        const pose = this.ridePose(v, sx, sz, t, amp, chop, dt);
        let shipY = pose.y + this.seaLevel;
        // Ending: the ship glides on the water towards the horizon; far out it fades into the
        // horizon haze (no dip: on a flat sea a dip looked like a dive, playtest 4).
        let shipFade = 1;
        if (v.phase !== 'storm' && this.endCam) {
            const away = Math.max(0, this.endCam.z - sz);
            shipFade = 1 - smooth(300, 540, away);
            shipY = lerp(shipY, this.seaLevel, smooth(60, 250, away)); // far waves are flat to the eye
        }
        this.setShipFade(shipFade);
        const pitch = pose.pitch * sway;
        const roll = (pose.roll - clamp(v.ship.vx * 0.025, -0.3, 0.3)) * sway;
        const spin = v.ship.spin * Math.sin(t * 9) * 0.35 * sway;
        this.ship.position.set(sx, shipY, sz);
        this.ship.rotation.set(pitch, spin, roll, 'YXZ');
        this.ship.visible = shipFade > 0.01 && !(v.ship.invulnerable > 0 && Math.floor(t * 10) % 2 === 0);
        this.updateSail(v, t);

        this.wake.position.set(sx, 0, sz);
        this.wake.rotation.y = clamp(-v.ship.vx * 0.03, -0.4, 0.4);
        this.wakeMat.uniforms.uOpacity.value = lerp(0.45, 0.7, clamp(v.ship.speed / 20, 0, 1));

        // Camera.
        const target = new THREE.Vector3();
        const look = new THREE.Vector3();
        if (v.phase === 'storm' || !this.endCam) {
            target.set(sx * 0.85, 8 + shipY * 0.3, sz + 25);
            look.set(sx * 0.9, 2.2, sz - 28);
            if (v.phase !== 'storm') this.endCam = { z: sz + 25, x: sx * 0.85 };
        } else {
            // The camera stays, sinks low over the water and looks level at the horizon, so the
            // ship shrinks onto the line where the sea meets the sky.
            const e = smooth(0, 0.6, ending);
            const camY = lerp(8, 3.2, e);
            target.set(this.endCam.x, camY, this.endCam.z);
            look.set(lerp(sx * 0.9, this.endCam.x * 0.5, e), lerp(2.2, camY - 0.9, e), lerp(sz - 28, this.endCam.z - 900, e));
        }
        if (this.viewOverride) {
            // Smoke pictures of the ship up close (--ship-view).
            const o = this.viewOverride;
            target.set(sx + o[0], shipY + o[1], sz + o[2]);
            look.set(sx, shipY + (o[3] ?? 2.6), sz);
            this.camSnap = true;
        }
        if (this.camSnap) {
            this.camPos.copy(target);
            this.camLook.copy(look);
            this.camSnap = false;
        } else {
            const k = 1 - Math.exp(-dt * 3.2);
            this.camPos.lerp(target, k);
            this.camLook.lerp(look, k);
        }
        const bob = Math.sin(t * 0.9) * 0.6 * v.waves * sway;
        this.camera.position.set(this.camPos.x, this.camPos.y + bob, this.camPos.z);
        this.camera.lookAt(this.camLook);
        this.camera.rotateZ(Math.sin(t * 0.7) * 0.035 * v.waves * sway);

        // Everything that follows the camera.
        const cam = this.camera.position;
        this.sky.position.copy(cam);
        this.ocean.position.set(Math.round(cam.x / 4) * 4, 0, Math.round(cam.z / 4) * 4);
        this.sun.position.copy(cam).add(this.keyDir.set(lerp(-0.6, 0.35, calm), lerp(0.9, 0.6, calm), lerp(0.7, -0.6, calm)).normalize().multiplyScalar(100));
        this.sun.target.position.copy(cam);

        this.updateHazards(v, t, amp, chop);
        this.updateCargo(v, t, amp, chop, v.phase === 'storm' ? 0 : smooth(0, 0.45, ending) * 14);
        this.updateRain(v, dt, mood);
        const bow = this.bowPoint.clone().applyEuler(this.ship.rotation).add(this.ship.position);
        this.updateSpray(v, dt, bow, -v.ship.speed);
        // For the sound: how fast the bow moves up/down, how deep it is in the water, and how near
        // the ship is to the camera (it sails away in the ending).
        const water = waveAt(bow.x, bow.z, t, amp, chop, 25).y + this.seaLevel;
        // (After a gap, e.g. a pause or a screen change, the step is not a real motion: no speed.)
        const bowDt = this.bowPrevNow == null ? 0 : (now - this.bowPrevNow) / 1000;
        const bowVy = this.bowPrevY == null || bowDt <= 0 || bowDt > 0.1 ? 0 : (bow.y - this.bowPrevY) / bowDt;
        this.bowPrevY = bow.y;
        this.bowPrevNow = now;
        const away = v.phase !== 'storm' && this.endCam ? Math.max(0, this.endCam.z - sz) : 0;
        this.bowInfo = { vy: bowVy, sub: clamp((water - bow.y + 1.75) / 1.6, 0, 1), near: 1 - smooth(40, 260, away) };
        this.updateBirds(v.S < 0.15 || v.phase !== 'storm', t, new THREE.Vector3(cam.x, 0, cam.z - 110));

        // Lighthouse guide and calm lane.
        // Lighthouse: with the guide on, the lamp AND the halo show the guide (the player follows
        // it; following your own breath is impossible, playtest 4). With the guide off, the lamp
        // shows your breath. In step, the halo grows wider.
        const guide = view && Number.isFinite(view.guide) ? view.guide : null;
        this.lighthouse.visible = guide != null || chest != null;
        if (this.lighthouse.visible) {
            // Dead ahead during the storm (looking at it must not steer); in the ending it slides
            // aside so the ship sails past it to the horizon.
            this.lighthouse.position.set(-110 * smooth(0, 0.35, ending), 0, cam.z - 420);
            const sync = clamp(v.sync || 0, 0, 1);
            const lamp = guide != null ? guide : this.breathShown;
            this.lamp.scale.setScalar(lerp(5, 17, lamp));
            this.lamp.material.opacity = lerp(0.25, 1, lamp);
            this.halo.visible = guide != null;
            if (guide != null) {
                this.halo.scale.setScalar(lerp(26, 64, guide) * (1 + 0.5 * sync));
                this.halo.material.opacity = lerp(0.08, 0.4, guide) * (0.6 + 0.4 * sync);
            }
        }

        // Pulse lamp on the ship: one blink per beat at the measured rate (not the real beat
        // times; the SDK gives a rate).
        const pulseOn = view && Number.isFinite(view.pulse);
        const bpm = pulseOn && view.pulse > 30 ? view.pulse : null;
        this.bulb.visible = pulseOn;
        if (pulseOn && bpm == null) {
            // Pulse on, no steady reading yet: a dim steady glow.
            this.bulbMat.emissiveIntensity = 0.6;
            this.bulbGlow.material.opacity = 0.2;
            this.bulbGlow.scale.setScalar(2.2);
            this.bulbLight.intensity = 0;
        } else if (bpm != null) {
            this.beat = (this.beat + (dt * bpm) / 60) % 1;
            const flashB = Math.exp(-this.beat * 7); // one blink per beat
            this.bulbMat.emissiveIntensity = 0.4 + 5 * flashB;
            this.bulbGlow.material.opacity = 0.15 + 0.85 * flashB;
            this.bulbGlow.scale.setScalar(2 + 4 * flashB);
            this.bulbLight.intensity = 10 * flashB;
        } else {
            this.bulbGlow.material.opacity = 0;
            this.bulbLight.intensity = 0;
        }
        this.bulbGlow.material.opacity *= this.shipFadeNow ?? 1;
        this.bulbLight.intensity *= this.shipFadeNow ?? 1;
        this.showPath = Boolean(view && view.showPath);
        this.updatePath(v, mood);
        this.lane.visible = !v.course && guide != null && (v.sync || 0) > 0.01;
        this.lane.position.set(sx, 0, sz);
        this.laneMat.uniforms.uOpacity.value = clamp(v.sync || 0, 0, 1) * (0.5 + 0.3 * (guide ?? 0)) * (1 + 0.6 * mood);

        const ov = this.overlayMat.uniforms;
        ov.uFlash.value = clamp(flash * 0.55, 0, 0.7);
        ov.uGlow.value = ending > 0.8 ? smooth(0.8, 1, ending) * 0.12 : 0;
        ov.uVignette.value = 0.15 + 0.4 * mood;

        this.renderer.render(this.scene, this.camera);
    }
}

module.exports = { Renderer, waveAt };
