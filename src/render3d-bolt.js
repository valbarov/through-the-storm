// src/render3d-bolt.js — a lightning bolt for the three.js renderer.
//
// Shape: a main channel from the cloud base to the water made by midpoint displacement (jagged
// at every scale, like a real channel), with forked branches and a few sub-branches that taper
// and end in the air.
// Drawing: camera-facing ribbons (widened in the vertex shader), two layers: a thin white-hot
// core and a wide blue-violet glow, additive and not fogged (lightning shows through rain).
// Animation (strike(age)): the stepped leader creeps down (branches show), the return stroke
// lights the whole channel, then one or two re-strikes flicker on the main channel and it fades.

'use strict';

const THREE = require('./render3d-three.mjs');

const VERT = /* glsl */ `
attribute vec3 aDir;
attribute float aSide;
attribute float aWidth;
attribute float aAlong;   // 0 at the cloud .. 1 at the water (main channel scale)
attribute float aLevel;   // 0 main channel, 1 branch, 2 sub-branch
attribute float aTip;     // 0 at the start of this polyline .. 1 at its end
uniform float uWidthScale;
varying float vSide;
varying float vAlong;
varying float vLevel;
varying float vTip;
void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vec3 dir = normalize(mat3(modelMatrix) * aDir);
    vec3 toCam = normalize(cameraPosition - wp.xyz);
    vec3 side = cross(dir, toCam);
    float l = length(side);
    side = l > 1e-4 ? side / l : vec3(1.0, 0.0, 0.0);
    wp.xyz += side * aSide * aWidth * uWidthScale;
    vSide = aSide;
    vAlong = aAlong;
    vLevel = aLevel;
    vTip = aTip;
    gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uSharp;     // core: steep falloff; glow: soft
uniform float uReveal;    // channel drawn down to this aAlong
uniform float uMain;      // brightness of the main channel
uniform float uBranch;    // brightness of branches
varying float vSide;
varying float vAlong;
varying float vLevel;
varying float vTip;
void main() {
    if (vAlong > uReveal) discard;
    float x = abs(vSide);
    float a = exp(-x * x * uSharp);
    float level = vLevel < 0.5 ? uMain : uBranch * (vLevel < 1.5 ? 1.0 : 0.6);
    // The leading edge of the leader is brightest; tips of branches fade out.
    float head = 1.0 + 1.5 * smoothstep(uReveal - 0.04, uReveal, vAlong) * step(uReveal, 0.999);
    a *= level * head * (1.0 - 0.6 * vTip * step(0.5, vLevel));
    gl_FragColor = vec4(uColor * a, a);
    #include <colorspace_fragment>
}
`;

/** Seeded random 0..1. */
function seeded(seed) {
    let s = (seed >>> 0) || 1;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A random unit vector perpendicular to d. */
function perpendicular(d, rnd) {
    const a = Math.abs(d.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(d, a).normalize();
    const v = new THREE.Vector3().crossVectors(d, u).normalize();
    const ang = rnd() * Math.PI * 2;
    return u.multiplyScalar(Math.cos(ang)).add(v.multiplyScalar(Math.sin(ang)));
}

/** Jagged path from a to b: midpoint displacement, `levels` times, roughness relative to length. */
function jagged(a, b, levels, rough, rnd) {
    let pts = [a.clone(), b.clone()];
    let r = rough;
    for (let l = 0; l < levels; l++) {
        const out = [pts[0]];
        for (let i = 1; i < pts.length; i++) {
            const p = pts[i - 1];
            const q = pts[i];
            const d = new THREE.Vector3().subVectors(q, p);
            const len = d.length();
            const mid = p.clone().add(q).multiplyScalar(0.5);
            mid.add(perpendicular(d.normalize(), rnd).multiplyScalar((rnd() - 0.5) * 2 * r * len));
            out.push(mid, q);
        }
        pts = out;
        r *= 0.92;
    }
    return pts;
}

/**
 * Bolt geometry in local space: from `top` (cloud) down to (0, waterY, 0).
 * Returns { geometry, top } for the two ribbon layers.
 */
function boltGeometry(seed, waterY = 0) {
    const rnd = seeded(seed);
    // Cloud base low enough that the whole bolt fits the view (the scene is scaled down).
    const top = new THREE.Vector3((rnd() - 0.5) * 40, 72 + rnd() * 14, (rnd() - 0.5) * 20);
    const bottom = new THREE.Vector3(0, waterY, 0);
    const main = jagged(top, bottom, 7, 0.16, rnd);
    const height = top.y - waterY;
    const polylines = [{ pts: main, level: 0, width: 0.95 }];

    // Branches: fork downward and outward from the upper two thirds of the main channel.
    const nBranch = 4 + Math.floor(rnd() * 4);
    for (let b = 0; b < nBranch; b++) {
        const i = Math.floor((0.08 + rnd() * 0.6) * (main.length - 1));
        const from = main[i];
        const down = new THREE.Vector3().subVectors(main[Math.min(main.length - 1, i + 4)], from).normalize();
        const out = perpendicular(down, rnd).setY(0).normalize();
        const len = height * (0.18 + rnd() * 0.3);
        const dir = down.clone().multiplyScalar(0.7).add(out.multiplyScalar(0.8)).normalize();
        dir.y = Math.min(dir.y, -0.35);
        const end = from.clone().add(dir.normalize().multiplyScalar(len));
        if (end.y < waterY + 8) end.y = waterY + 8 + rnd() * 10;
        const pts = jagged(from, end, 5, 0.22, rnd);
        polylines.push({ pts, level: 1, width: 0.5 });
        // Sub-branch.
        if (rnd() < 0.6) {
            const j = Math.floor((0.2 + rnd() * 0.5) * (pts.length - 1));
            const f2 = pts[j];
            const d2 = dir.clone().add(perpendicular(dir, rnd).multiplyScalar(0.9)).normalize();
            d2.y = Math.min(d2.y, -0.3);
            const e2 = f2.clone().add(d2.normalize().multiplyScalar(len * (0.3 + rnd() * 0.3)));
            polylines.push({ pts: jagged(f2, e2, 4, 0.25, rnd), level: 2, width: 0.3 });
        }
    }

    // Ribbons: two vertices per point (side -1 / +1).
    const pos = [];
    const dirs = [];
    const sides = [];
    const widths = [];
    const alongs = [];
    const levels = [];
    const tips = [];
    const index = [];
    for (const pl of polylines) {
        const base = pos.length / 3;
        const n = pl.pts.length;
        for (let k = 0; k < n; k++) {
            const p = pl.pts[k];
            // Ribbon direction from a wider window (+/-3 points): at sharp kinks a local direction
            // flips the ribbon sideways and draws spikes.
            const q = pl.pts[Math.min(n - 1, k + 3)];
            const o = pl.pts[Math.max(0, k - 3)];
            const d = new THREE.Vector3().subVectors(q, o).normalize();
            const tip = k / (n - 1);
            const along = (top.y - p.y) / height;
            const w = pl.width * (pl.level === 0 ? 1 - 0.35 * tip : 1 - 0.8 * tip);
            for (const s of [-1, 1]) {
                pos.push(p.x, p.y, p.z);
                dirs.push(d.x, d.y, d.z);
                sides.push(s);
                widths.push(w);
                alongs.push(Math.max(0, Math.min(1, along)));
                levels.push(pl.level);
                tips.push(tip);
            }
            if (k < n - 1) {
                const a = base + k * 2;
                index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
            }
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aDir', new THREE.Float32BufferAttribute(dirs, 3));
    g.setAttribute('aSide', new THREE.Float32BufferAttribute(sides, 1));
    g.setAttribute('aWidth', new THREE.Float32BufferAttribute(widths, 1));
    g.setAttribute('aAlong', new THREE.Float32BufferAttribute(alongs, 1));
    g.setAttribute('aLevel', new THREE.Float32BufferAttribute(levels, 1));
    g.setAttribute('aTip', new THREE.Float32BufferAttribute(tips, 1));
    g.setIndex(index);
    return { geometry: g, top };
}

function layerMaterial(color, widthScale, sharp) {
    return new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: {
            uColor: { value: new THREE.Color(color) },
            uWidthScale: { value: widthScale },
            uSharp: { value: sharp },
            uReveal: { value: 0 },
            uMain: { value: 0 },
            uBranch: { value: 0 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
    });
}

/** Brightness over time (s since the strike): { reveal, main, branch, light } 0..1. */
function strikeCurve(age) {
    const LEADER = 0.07;
    if (age < 0) return { reveal: 0, main: 0, branch: 0, light: 0 };
    if (age < LEADER) {
        const r = age / LEADER;
        return { reveal: r * r, main: 0.45, branch: 0.55, light: 0.15 };
    }
    const t = age - LEADER;
    let main = Math.exp(-t / 0.05);                                 // return stroke
    main = Math.max(main, 0.85 * Math.exp(-Math.max(0, t - 0.12) / 0.04) * (t > 0.12 ? 1 : 0)); // re-strike
    main = Math.max(main, 0.6 * Math.exp(-Math.max(0, t - 0.26) / 0.05) * (t > 0.26 ? 1 : 0));  // re-strike
    main = Math.max(main, 0.25 * Math.exp(-t / 0.35));              // afterglow of the channel
    const branch = Math.exp(-t / 0.06);
    return { reveal: 1, main, branch, light: main };
}

/** A bolt object: { group, update(age) -> light 0..1, dispose() }. */
function createBolt(seed, waterY, { reducedMotion = false } = {}) {
    const { geometry, top } = boltGeometry(seed, waterY);
    const glow = layerMaterial('#8fa6ff', 5, 2.2);
    const core = layerMaterial('#f6f8ff', 1, 6);
    const group = new THREE.Group();
    const gMesh = new THREE.Mesh(geometry, glow);
    const cMesh = new THREE.Mesh(geometry, core);
    gMesh.frustumCulled = false;
    cMesh.frustumCulled = false;
    group.add(gMesh, cMesh);
    const dim = reducedMotion ? 0.45 : 1;
    return {
        group,
        top,
        update(age) {
            const c = strikeCurve(age);
            core.uniforms.uReveal.value = glow.uniforms.uReveal.value = c.reveal;
            core.uniforms.uMain.value = Math.min(1, 1.6 * c.main) * dim;
            core.uniforms.uBranch.value = c.branch * dim;
            glow.uniforms.uMain.value = 0.7 * c.main * dim;
            glow.uniforms.uBranch.value = 0.4 * c.branch * dim;
            group.visible = c.main > 0.01 || c.branch > 0.01;
            return c.light * dim;
        },
        dispose() {
            geometry.dispose();
            glow.dispose();
            core.dispose();
        },
    };
}

module.exports = { createBolt, boltGeometry, strikeCurve };
