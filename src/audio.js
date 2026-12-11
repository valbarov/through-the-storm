// src/audio.js — the storm's sound, made live with Web Audio (no sound files, so no licences).
//
// Loops (noise through filters, levels follow the storm every frame):
//   rain      white noise, high band          ~ storm S
//   wind      noise, moving band + a howl     ~ wind (breathing), louder in gusts
//   sea       surf that washes in and out     ~ waves (pulse)
//   bow wash  water rushing past the bow: louder with speed and when the bow is down in a wave
//   roar      a rogue wave coming, panned to its side, louder as it nears (a warning)
//   calm pad  a quiet chord as the storm ends, with birds in the calm sea
// One-shots: bow splash (each time the bow slams down into a wave, from the 3D ship's motion),
// thunder, hits (rock / debris / wave), cargo chime, gust whoosh, lightning crackle.
// No steady low rumble or steady tone: in testing they sounded like a ship engine ("monotonous,
// annoying"), so the sea has no deep floor and the lighthouse guide has no sound.
//
// mixLevels() is pure (tested in node); SoundEngine needs an AudioContext (or OfflineAudioContext
// for the smoke check).

'use strict';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
};

const VOLUMES = { off: 0, low: 0.35, normal: 0.7, high: 1 };
// Bow drop speeds seen in the 3D scene (ship moving, inertial hull, 98th pct): calm sea ~1.2 m/s,
// waves 0.5 ~3.2, waves 0.9 ~7. A splash at most every 2.2 s so it is not a monotonous beat.
const BOW_MIN_DOWN = 2.2;  // m/s: slower bow drops make no splash
const BOW_FULL_DOWN = 7.5; // m/s: a full-strength splash
const BOW_COOL_S = 2.2;

/**
 * Target levels (0..1 gains before the master volume) for the scene now.
 * state: { screen, phase, S, wind, waves, ending (0..1), paused, speed (m/s), windDir,
 *          rogue: { near 0..1, pan -1..1 } | null,
 *          bow: { vy m/s, sub 0..1 (how deep the bow is in the water), near 0..1 } | null }
 */
function mixLevels(st) {
    const out = { rain: 0, wind: 0, windFreq: 400, howl: 0, sea: 0, roar: 0, roarPan: 0, bow: 0, bowSub: 0.5, bowVy: 0, pad: 0, birds: 0, duck: 1, windPan: 0 };
    if (st.screen !== 'voyage') {
        // Menus: a distant storm, quiet.
        out.rain = 0.1;
        out.wind = 0.06;
        out.windFreq = 380;
        out.sea = 0.1;
        out.duck = st.screen === 'pause' ? 0.5 : 1;
        return out;
    }
    const S = clamp(st.S ?? 1, 0, 1);
    const wind = clamp(st.wind ?? 0.6, 0, 1);
    const waves = clamp(st.waves ?? 0.6, 0, 1);
    const end = st.phase === 'storm' ? 0 : clamp(st.ending ?? 0, 0, 1);
    const calm = st.phase === 'storm' ? smooth(0.2, 0, S) : 1;
    out.rain = 0.3 * Math.pow(S, 0.8) * (1 - end);
    out.wind = (0.04 + 0.3 * wind) * (1 - 0.7 * end);
    out.windFreq = 320 + 650 * wind;
    out.howl = 0.08 * wind * wind * (1 - end);
    out.windPan = clamp(st.windDir || 0, -1, 1) * 0.4 * wind;
    out.sea = (0.1 + 0.3 * waves) * (1 - 0.5 * end) + 0.05 * end;
    if (st.rogue && st.phase === 'storm') {
        out.roar = 0.5 * st.rogue.near * st.rogue.near;
        out.roarPan = clamp(st.rogue.pan, -1, 1);
    }
    // Bow wash: more with speed (it grows as the ship speeds off in the ending) and rougher seas;
    // it fades as the ship sails away from the camera.
    const bow = st.bow || {};
    const speed = clamp((st.speed ?? 9) / 9, 0.4, 8);
    out.bow = (0.05 + 0.16 * waves) * Math.pow(speed, 0.5) * clamp(bow.near ?? 1, 0, 1);
    out.bowSub = clamp(bow.sub ?? 0.5, 0, 1);
    out.bowVy = st.paused || st.phase !== 'storm' ? 0 : bow.vy || 0;
    out.pad = 0.045 * Math.max(calm, end);
    out.birds = Math.max(calm, end);
    out.duck = st.paused ? 0.3 : 1;
    return out;
}

/**
 * Bow splash detector. feed(vy, t) with the bow's vertical speed (m/s) each frame; returns a
 * splash strength 0..1 at the moment the bow stops going down (it has slammed into the wave),
 * else 0. Small bobs (slower than minDown) make no splash; there is a short cool-down.
 */
class BowSplash {
    constructor({ minDown = BOW_MIN_DOWN, fullDown = BOW_FULL_DOWN, coolS = BOW_COOL_S } = {}) {
        Object.assign(this, { minDown, fullDown, coolS, peak: 0, last: -Infinity });
    }

    feed(vy, t) {
        if (!Number.isFinite(vy)) return 0;
        if (vy < 0) {
            this.peak = Math.max(this.peak, -vy);
            return 0;
        }
        const peak = this.peak;
        this.peak = 0;
        if (peak < this.minDown || t - this.last < this.coolS) return 0;
        this.last = t;
        return clamp((peak - this.minDown) / (this.fullDown - this.minDown), 0.15, 1);
    }
}

/** The nearest rogue wave coming at the ship: { near, pan } or null. */
function rogueNear(v) {
    let best = null;
    for (const hz of v.hazards || []) {
        if (hz.type !== 'wave' || hz.hit) continue;
        const dz = hz.z - v.ship.z;
        if (dz < -2 || dz > 75) continue;
        const dx = hz.x - v.ship.x;
        if (Math.abs(dx) > (hz.halfWidth || 9) + 18) continue;
        const near = 1 - clamp(dz, 0, 75) / 75;
        if (!best || near > best.near) best = { near, pan: clamp(dx / 20, -1, 1) };
    }
    return best;
}

function noiseBuffer(ctx, seconds, kind) {
    const n = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
        const d = buf.getChannelData(ch);
        let last = 0;
        for (let i = 0; i < n; i++) {
            const w = Math.random() * 2 - 1;
            if (kind === 'brown') {
                last = (last + 0.02 * w) / 1.02;
                d[i] = last * 3.5;
            } else d[i] = w;
        }
        // Fade the ends a little so the loop point does not click.
        const f = Math.min(400, n >> 4);
        for (let i = 0; i < f; i++) {
            d[i] *= i / f;
            d[n - 1 - i] *= i / f;
        }
    }
    return buf;
}

class SoundEngine {
    constructor(ctx, { destination = ctx.destination } = {}) {
        this.ctx = ctx;
        this.white = noiseBuffer(ctx, 4.1, 'white');
        this.brown = noiseBuffer(ctx, 5.3, 'brown');
        this.limiter = ctx.createDynamicsCompressor();
        this.limiter.threshold.value = -6;
        this.limiter.knee.value = 6;
        this.limiter.ratio.value = 12;
        this.limiter.attack.value = 0.004;
        this.limiter.release.value = 0.25;
        this.limiter.connect(destination);
        this.master = ctx.createGain();
        this.master.gain.value = 0;
        this.master.connect(this.limiter);
        this.mix = ctx.createGain(); // pause ducking
        this.mix.connect(this.master);
        this.volume = 0;
        this.t0 = ctx.currentTime;
        this.nextBird = 0;
        this.splash = new BowSplash();
        this.build();
    }

    loop(buffer, rate = 1) {
        const s = this.ctx.createBufferSource();
        s.buffer = buffer;
        s.loop = true;
        s.playbackRate.value = rate;
        s.start();
        return s;
    }

    filter(type, freq, q = 0.7) {
        const f = this.ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = freq;
        f.Q.value = q;
        return f;
    }

    gain(v = 0) {
        const g = this.ctx.createGain();
        g.gain.value = v;
        return g;
    }

    panner() {
        return this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    }

    chain(...nodes) {
        const list = nodes.filter(Boolean);
        for (let i = 0; i < list.length - 1; i++) list[i].connect(list[i + 1]);
        return list[list.length - 1];
    }

    build() {
        const c = this;
        // Rain: bright hiss.
        this.rainG = c.gain();
        c.chain(c.loop(this.white), c.filter('highpass', 1800), c.filter('lowpass', 9000), this.rainG, this.mix);
        // Wind: a moving band of noise, plus a narrow howl.
        this.windF = c.filter('bandpass', 500, 0.9);
        this.windG = c.gain();
        this.windPan = c.panner();
        c.chain(c.loop(this.brown, 3), c.filter('highpass', 180), this.windF, this.windG, this.windPan, this.mix);
        this.howlF = c.filter('bandpass', 900, 9);
        this.howlG = c.gain();
        c.chain(c.loop(this.white, 0.9), this.howlF, this.howlG, this.windPan || this.mix);
        // Sea: surf that washes in and out (its filter opens on each wave) + hiss on the crests.
        // The noise is played fast and the low end cut, so there is no steady engine-like rumble.
        this.seaG = c.gain();
        this.seaF = c.filter('lowpass', 500, 0.5);
        c.chain(c.loop(this.brown, 3.2), c.filter('highpass', 140), this.seaF, this.seaG, this.mix);
        this.surfG = c.gain();
        c.chain(c.loop(this.white, 0.8), c.filter('bandpass', 850, 0.6), this.surfG, this.mix);
        // Bow wash: a hiss of water rushing past + a churn under it while the bow is down.
        this.bowF = c.filter('bandpass', 1500, 0.5);
        this.bowG = c.gain();
        c.chain(c.loop(this.white, 1.1), c.filter('highpass', 450), this.bowF, this.bowG, this.mix);
        this.churnG = c.gain();
        c.chain(c.loop(this.brown, 4.3), c.filter('highpass', 220), c.filter('lowpass', 1000), this.churnG, this.mix);
        // Rogue wave roar (panned).
        this.roarG = c.gain();
        this.roarPan = c.panner();
        c.chain(c.loop(this.brown, 0.6), c.filter('lowpass', 380), this.roarG, this.roarPan, this.mix);
        // Calm pad: a quiet major chord, slowly breathing.
        this.padG = c.gain();
        const padF = c.filter('lowpass', 1400);
        for (const [f, type] of [[130.81, 'triangle'], [196, 'sine'], [261.63, 'sine'], [329.63, 'sine']]) {
            const o = this.ctx.createOscillator();
            o.type = type;
            o.frequency.value = f;
            o.detune.value = (Math.random() - 0.5) * 8;
            o.connect(padF);
            o.start();
        }
        padF.connect(this.padG).connect(this.mix);
    }

    setVolume(v) {
        this.volume = clamp(v, 0, 1);
        this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.15);
    }

    /** Per frame: glide every loop to its level. */
    update(levels) {
        const now = this.ctx.currentTime;
        const t = now - this.t0;
        const set = (param, v, tau = 0.25) => param.setTargetAtTime(v, now, tau);
        set(this.mix.gain, levels.duck, 0.3);
        set(this.rainG.gain, levels.rain, 0.6);
        // The wind band wanders a little so it never sounds like a steady hiss.
        const wander = 1 + 0.18 * Math.sin(t * 0.37) + 0.1 * Math.sin(t * 1.3 + 1);
        set(this.windF.frequency, levels.windFreq * wander, 0.4);
        set(this.windG.gain, levels.wind * (0.8 + 0.2 * Math.sin(t * 0.23)), 0.4);
        set(this.howlF.frequency, (levels.windFreq * 1.8) * (1 + 0.12 * Math.sin(t * 0.5)), 0.5);
        set(this.howlG.gain, levels.howl, 0.5);
        if (this.windPan) set(this.windPan.pan, levels.windPan, 1);
        // Waves wash in and out: two slow cycles.
        const wash = clamp(0.5 + 0.35 * Math.sin(t * 0.9) + 0.15 * Math.sin(t * 0.55 + 2) + 0.1 * Math.sin(t * 1.7 + 4), 0, 1);
        set(this.seaG.gain, levels.sea * (0.1 + 0.9 * wash * wash), 0.3);
        set(this.seaF.frequency, 300 + 1100 * wash, 0.3);
        set(this.surfG.gain, levels.sea * 0.35 * Math.pow(wash, 3), 0.2);
        set(this.roarG.gain, levels.roar, 0.15);
        if (this.roarPan) set(this.roarPan.pan, levels.roarPan, 0.2);
        // Bow wash: deeper bow = louder and darker; a fast random flutter makes it sound like
        // moving water, not a steady hiss.
        const sub = levels.bowSub;
        const flutter = 0.8 + 0.4 * Math.random();
        set(this.bowG.gain, levels.bow * (0.3 + 0.7 * Math.pow(sub, 1.5)) * flutter, 0.05);
        set(this.bowF.frequency, 2200 - 1100 * sub, 0.1);
        set(this.churnG.gain, levels.bow * 1.2 * sub * sub * (0.7 + 0.6 * Math.random()), 0.06);
        const hit = this.splash.feed(levels.bowVy, now);
        if (hit > 0 && levels.bow > 0) this.bowSplash(hit, Math.min(1.5, levels.bow / 0.15));
        set(this.padG.gain, levels.pad * (0.8 + 0.2 * Math.sin(t * 0.4)), 1.2);
        if (levels.birds > 0.5 && now >= this.nextBird) {
            this.bird();
            this.nextBird = now + 0.8 + Math.random() * 2.2;
        }
    }

    // ---- one-shots ----------------------------------------------------------------------------

    burst(buffer, { at = 0, filters = [], peak = 0.5, attack = 0.005, decay = 1, pan = 0, rate = 1 }) {
        const ctx = this.ctx;
        const t = ctx.currentTime + at;
        const s = ctx.createBufferSource();
        s.buffer = buffer;
        s.playbackRate.value = rate;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(peak, t + attack);
        g.gain.setTargetAtTime(0, t + attack, decay / 4);
        const p = this.panner();
        if (p) p.pan.value = clamp(pan, -1, 1);
        this.chain(s, ...filters, g, p, this.mix);
        s.start(t, Math.random() * 2);
        s.stop(t + attack + decay * 1.5);
        return { g, t };
    }

    /** Thunder: a crack, then a rolling rumble. near 0..1 (1 = right over the ship). */
    thunder(near = 0.7, pan = 0) {
        const ctx = this.ctx;
        const delay = 0.05 + (1 - near) * 0.5;
        this.burst(this.white, { at: delay, filters: [this.filter('highpass', 700), this.filter('lowpass', 6000)], peak: 0.25 + 0.35 * near, attack: 0.004, decay: 0.35, pan });
        const lp = this.filter('lowpass', 900);
        const t = ctx.currentTime + delay + 0.05;
        lp.frequency.setValueAtTime(900, t);
        lp.frequency.exponentialRampToValueAtTime(140, t + 2.5);
        const { g } = this.burst(this.brown, { at: delay + 0.05, filters: [lp], peak: 0.55 + 0.35 * near, attack: 0.08, decay: 4.2, pan: pan * 0.5, rate: 0.7 });
        // Rolls: a few swells on the way down.
        for (let i = 1; i <= 3; i++) {
            const tt = t + 0.4 * i + Math.random() * 0.3;
            g.gain.setTargetAtTime((0.4 + 0.3 * near) / i, tt, 0.08);
            g.gain.setTargetAtTime(0, tt + 0.15, 0.9);
        }
    }

    /** A soft electric crackle while lightning is about to strike. */
    crackle(pan = 0) {
        const { g, t } = this.burst(this.white, { filters: [this.filter('highpass', 3500)], peak: 0.0, attack: 0.01, decay: 1.4, pan });
        for (let i = 0; i < 14; i++) {
            const tt = t + i * 0.09 + Math.random() * 0.05;
            g.gain.setValueAtTime(0.05 + 0.08 * Math.random(), tt);
            g.gain.setValueAtTime(0, tt + 0.02);
        }
    }

    hit(kind = 'rock') {
        const ctx = this.ctx;
        const t = ctx.currentTime;
        if (kind === 'wave') {
            const bp = this.filter('bandpass', 700, 0.5);
            bp.frequency.setValueAtTime(900, t);
            bp.frequency.exponentialRampToValueAtTime(250, t + 1.2);
            this.burst(this.white, { filters: [bp], peak: 0.7, attack: 0.03, decay: 1.5 });
        } else {
            this.burst(this.white, { filters: [this.filter('bandpass', kind === 'debris' ? 2400 : 1600, 2.5)], peak: 0.5, attack: 0.002, decay: 0.12 });
        }
        if (kind === 'lightning') return;
        // Low thump of the hull.
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.setValueAtTime(kind === 'debris' ? 140 : 95, t);
        o.frequency.exponentialRampToValueAtTime(38, t + 0.35);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(kind === 'debris' ? 0.4 : 0.8, t + 0.008);
        g.gain.setTargetAtTime(0, t + 0.01, 0.12);
        o.connect(g).connect(this.mix);
        o.start(t);
        o.stop(t + 0.8);
    }

    /** Cargo picked up: a small bright two-note chime. */
    pickup() {
        const ctx = this.ctx;
        const t0 = ctx.currentTime;
        [[987.77, 0], [1318.51, 0.09]].forEach(([f, at]) => {
            const t = t0 + at;
            for (const [mult, amp] of [[1, 0.3], [2.76, 0.06]]) {
                const o = ctx.createOscillator();
                o.type = 'sine';
                o.frequency.value = f * mult;
                const g = ctx.createGain();
                g.gain.setValueAtTime(0, t);
                g.gain.linearRampToValueAtTime(amp, t + 0.006);
                g.gain.setTargetAtTime(0, t + 0.01, 0.22);
                o.connect(g).connect(this.mix);
                o.start(t);
                o.stop(t + 1.2);
            }
        });
    }

    /** The bow slams into a wave: a dull thud, a burst of spray, then drops falling back. */
    bowSplash(strength = 0.5, level = 1) {
        const ctx = this.ctx;
        const k = strength * level;
        const pan = (Math.random() - 0.5) * 0.3;
        this.burst(this.brown, { filters: [this.filter('lowpass', 420)], peak: 0.7 * k, attack: 0.012, decay: 0.4, pan, rate: 1.4 });
        const t = ctx.currentTime + 0.06;
        const bp = this.filter('bandpass', 2600, 0.6);
        bp.frequency.setValueAtTime(2800, t);
        bp.frequency.exponentialRampToValueAtTime(1000, t + 0.8);
        this.burst(this.white, { at: 0.06, filters: [this.filter('highpass', 300), bp], peak: 1.1 * k, attack: 0.025, decay: 1.1, pan });
        // Drops: short ticks of bright noise as the spray falls back on the deck and the sea.
        const { g, t: t2 } = this.burst(this.white, { at: 0.3, filters: [this.filter('bandpass', 4200, 1.2)], peak: 0, attack: 0.01, decay: 1.2, pan: -pan });
        const n = Math.round(4 + 10 * strength);
        for (let i = 0; i < n; i++) {
            const tt = t2 + Math.random() * 0.9;
            g.gain.setValueAtTime(0.25 * k * (0.4 + Math.random()), tt);
            g.gain.setValueAtTime(0, tt + 0.008 + Math.random() * 0.01);
        }
    }

    /** Gust: a whoosh that sweeps across in the push direction. */
    gust(dir = 1) {
        const ctx = this.ctx;
        const t = ctx.currentTime;
        const bp = this.filter('bandpass', 300, 1.1);
        bp.frequency.setValueAtTime(300, t);
        bp.frequency.exponentialRampToValueAtTime(1300, t + 0.35);
        bp.frequency.exponentialRampToValueAtTime(450, t + 1.1);
        const s = ctx.createBufferSource();
        s.buffer = this.white;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.9, t + 0.3);
        g.gain.setTargetAtTime(0, t + 0.35, 0.3);
        const p = this.panner();
        if (p) {
            p.pan.setValueAtTime(-0.7 * dir, t);
            p.pan.linearRampToValueAtTime(0.7 * dir, t + 1);
        }
        this.chain(s, bp, g, p, this.mix);
        s.start(t, Math.random() * 2);
        s.stop(t + 1.8);
    }

    /** A gull-like chirp somewhere in the calm. */
    bird() {
        const ctx = this.ctx;
        const t0 = ctx.currentTime;
        const n = 2 + Math.floor(Math.random() * 3);
        const base = 1800 + Math.random() * 900;
        const p = this.panner();
        if (p) p.pan.value = Math.random() * 1.6 - 0.8;
        const g = ctx.createGain();
        g.gain.value = 0.035;
        if (p) g.connect(p).connect(this.mix);
        else g.connect(this.mix);
        for (let i = 0; i < n; i++) {
            const t = t0 + i * (0.13 + Math.random() * 0.05);
            const o = ctx.createOscillator();
            o.type = 'sine';
            o.frequency.setValueAtTime(base, t);
            o.frequency.exponentialRampToValueAtTime(base * 1.45, t + 0.05);
            o.frequency.exponentialRampToValueAtTime(base * 0.9, t + 0.1);
            const eg = ctx.createGain();
            eg.gain.setValueAtTime(0, t);
            eg.gain.linearRampToValueAtTime(1, t + 0.01);
            eg.gain.setTargetAtTime(0, t + 0.06, 0.02);
            o.connect(eg).connect(g);
            o.start(t);
            o.stop(t + 0.25);
        }
    }
}

module.exports = { SoundEngine, BowSplash, mixLevels, rogueNear, VOLUMES };
