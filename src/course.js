// src/course.js — breath mode: the breathing path on the water (pure, no DOM).
//
// In breath mode the ship goes RIGHT while the player breathes in and LEFT while they breathe
// out (src/calm.js ChestPosition: the chest level, -1..1 for a normal breath, maps to the ship's
// x). The path the ship should follow is a breathing curve laid on the water: one half-cycle to
// the right (in), one to the left (out). At each turn (the top of an in-breath, the bottom of an
// out-breath) a gate of small rocks leaves a gap where the path is:
//   - an inner wall (slow phase only): a breath too shallow (or turned back too early) hits it;
//   - an outer wall: a breath too deep hits it.
// A breath counts as good when the ship passes inside both gaps of the breath.
// The rocks are the guide (user, 2026-12-11: "let the obstacles force the breath"): the gaps
// come further apart as the path slows, so the player must slow the breath to pass them. A band
// of light along the path is only an optional hint (setting), off by default.
// The pace and depth of the path change with how well the player follows it:
//   warmup: 1 breath at the player's own pace, practice gates (outer walls only, not counted);
//   slow:   each good breath (both gates clean) makes the next one ~12% longer, up to 10 s
//           (6 breaths/min). The path gets deeper only as much as it gets slower (depth <= pace
//           ratio, max 1.5), so the air per minute never goes above the check-in level
//           (no over-breathing);
//   light:  at the slow pace, each good breath makes the next one 0.1 shallower, down to 0.5;
//   calm:   2 good breaths at the light depth: calm is reached (the storm breaks up).
// Two missed breaths in a row step back one level: the path waits for the player, it never
// pushes. The out-breath is longer than the in-breath (40% in).
//
// Delay: the chest trace reaches the game some time after the player breathes (SDK delay plus
// how late a person follows a cue; probe: half the rise ~1.2-1.4 s after a cue). The breath
// mode check-in measures it with breathing cues (calm.js detectSign, lagMs). The lighthouse,
// the player's rhythm cue, runs that much AHEAD of the path (guideAt), so a player who
// breathes with the lighthouse puts the ship on the path. The lead keeps learning in play: at
// each turn the ship's track of the last breath is compared with the path shifted in time, and
// the lead moves half way to the best shift (fitLead).

'use strict';

const AMP_M = 9;                // m of ship x per unit of chest level (a normal breath = +/-1)
const GATE_W = 6;               // m, half the gap in a gate (clear water = GATE_W - ship radius)
const REEF_R = 1.6;             // m, radius of one gate rock
const REEF_SPACING = 3.4;       // m between gate rocks
const WALL_LEN = 11;            // m of rocks on each side of a gap
const INHALE_SHARE = 0.4;
const P_MIN = 3;                // s per breath at the fastest start (20/min)
const P_MAX_START = 8;
const P_TARGET = 10;            // s per breath at the end of the slow phase (6/min)
const P_STEP = 1.12;            // slower by 12% per good breath
const A_DEEP = 1.5;
const A_LIGHT = 0.5;
const A_STEP = 0.1;
const WARMUP_CYCLES = 1;
const CALM_CYCLES = 2;
const MISSES_TO_STEP_BACK = 2;
const LOOKAHEAD_MIN = 80;       // m of path laid ahead of the ship (short: changes show soon)
const LOOKAHEAD_CYCLES = 1.3;
const KEEP_BEHIND = 40;
const DEFAULT_LEAD_S = 0.8;     // cue -> chest trace delay when the check-in could not measure it
const MAX_LEAD_S = 1.6;
const LEAD_FIT_S = 0.8;         // search +/- this much shift

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const ease = (u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1));

/**
 * A gate passed at shipX: 'ok', 'deep' (past the gap outwards), 'shallow' (short of the gap),
 * 'late' (still on the other side of the middle: out of step with the path). In the light phase
 * a breath lighter than asked is fine as long as it reaches 1 m past the middle.
 */
function judge(g, shipX, shipRadius) {
    const tol = g.w - shipRadius;
    const short = g.dir * (g.c - shipX); // > 0: short of the turn, < 0: past it
    if (short < -tol) return 'deep';
    if (g.dir * shipX < (g.phase === 'light' ? 1 : 0)) return 'late';
    if (short > tol && g.phase !== 'light') return 'shallow';
    return 'ok';
}

class BreathCourse {
    /**
     * options: { startRate (breaths/min, the check-in value; 12 if unknown), speed (m/s),
     *            startZ (m), halfWidth (m, channel) }
     */
    constructor({ startRate = 12, speed = 9, startZ = 0, halfWidth = 30, leadS = DEFAULT_LEAD_S } = {}) {
        this.speed = speed;
        this.leadS = clamp(Number.isFinite(leadS) ? leadS : DEFAULT_LEAD_S, 0, MAX_LEAD_S);
        this.halfWidth = halfWidth;
        this.P0 = this.periodFor(startRate);
        this.P = this.P0;
        this.A = 1;
        this.phase = 'warmup';
        this.cycle = 0;              // breath cycles laid so far
        this.misses = 0;
        this.missWhy = {};
        this.aCap = A_DEEP;          // lowered when the player cannot breathe as deep as asked
        this.calmCount = 0;
        this.calm = false;
        this.quiet = false;
        this.segs = [];              // { z0, z1, x0, x1, l0, l1, kind, cycle }
        this.gates = [];             // { id, z, c, w, dir, cycle, ok }
        this.cycleGates = new Map(); // cycle -> [ok, ok]
        this.events = [];
        this.gatesOk = 0;
        this.gatesTotal = 0;
        this.nextGateId = 1;
        this.track = [];             // { z, x } of the ship, about every metre
        // Lead-in: straight water, then a half breath out from the middle.
        this.endZ = startZ + 12;
        this.endX = 0;
        this.endL = 0.5;
        this.segs.push({ z0: startZ - KEEP_BEHIND, z1: this.endZ, x0: 0, x1: 0, l0: 0.5, l1: 0.5, kind: 'lead', cycle: -1 });
        this.addSeg('out', this.endZ + this.speed * this.P * (1 - INHALE_SHARE) * 0.5, -AMP_M * this.A, 0, -1);
    }

    periodFor(rate) {
        return Number.isFinite(rate) && rate > 0 ? clamp(60 / rate, P_MIN, P_MAX_START) : 5;
    }

    /** During the warmup the start pace may still be learned (late baseline). */
    setStartRate(rate) {
        if (this.phase !== 'warmup' || !Number.isFinite(rate) || rate <= 0) return;
        this.P0 = this.P = this.periodFor(rate);
    }

    addSeg(kind, z1, x1, l1, cycle) {
        this.segs.push({ z0: this.endZ, z1, x0: this.endX, x1, l0: this.endL, l1, kind, cycle });
        this.endZ = z1;
        this.endX = x1;
        this.endL = l1;
    }

    /** Lay one breath (in, then out) at the current pace and depth, with gates at both turns. */
    layCycle(out) {
        const c = this.cycle++;
        const len = this.speed * this.P;
        const amp = Math.min(AMP_M * this.A, this.halfWidth - GATE_W);
        const gates = !this.quiet; // quiet: the last part of the storm
        this.addSeg('in', this.endZ + len * INHALE_SHARE, amp, 1, c);
        if (gates) this.addGate(this.endZ, amp, 1, c, out);
        this.addSeg('out', this.endZ + len * (1 - INHALE_SHARE), -amp, 0, c);
        if (gates) this.addGate(this.endZ, -amp, -1, c, out);
        if (this.phase === 'warmup' && this.cycle >= WARMUP_CYCLES) this.phase = 'slow';
    }

    /** A gate at a turn: the gap around the path, rocks inside and outside it. */
    addGate(z, c, dir, cycle, out) {
        const id = this.nextGateId++;
        const practice = this.phase === 'warmup';
        this.gates.push({ id, z, c, w: GATE_W, dir, cycle, ok: null, phase: this.phase, practice });
        if (!practice && !this.cycleGates.has(cycle)) this.cycleGates.set(cycle, []);
        // Outer wall always (it also caps the depth: no over-breathing). Inner wall only while the
        // path asks for slower, deeper breaths; in the light phase a breath too light is not
        // punished (it just does not count as a good breath).
        const sides = this.phase === 'slow' ? [1, -1] : [1];
        for (const side of sides) { // 1: outer wall, -1: inner wall
            for (let k = 0; k * REEF_SPACING <= WALL_LEN; k++) {
                const x = c + side * dir * (GATE_W + REEF_R + k * REEF_SPACING);
                if (Math.abs(x) > this.halfWidth + REEF_R) break;
                // The rock at each edge of the gap carries a light (red inside, green outside).
                out.push({ type: 'reef', x, z, radius: REEF_R, gate: id, mark: k === 0 ? (side > 0 ? 'outer' : 'inner') : null });
            }
        }
    }

    /** Ship x of the path at distance z. */
    xAt(z) {
        const s = this.segAt(z);
        if (!s) return this.endX;
        return s.x0 + (s.x1 - s.x0) * ease((z - s.z0) / (s.z1 - s.z0));
    }

    /** Lungs of the path at z: 0 empty (left turn) .. 1 full (right turn). */
    lungsAt(z) {
        const s = this.segAt(z);
        if (!s) return this.endL;
        return s.l0 + (s.l1 - s.l0) * ease((z - s.z0) / (s.z1 - s.z0));
    }

    /** The rhythm cue (lighthouse) for a ship at z: the path's lungs, leadS ahead. */
    guideAt(z) {
        return this.lungsAt(z + this.leadS * this.speed);
    }

    segAt(z) {
        const segs = this.segs;
        for (let i = 0; i < segs.length; i++) if (z <= segs[i].z1) return z >= segs[i].z0 || i === 0 ? segs[i] : null;
        return null;
    }

    /**
     * Advance with the ship at (shipX, shipZ). Returns new gate rocks to place
     * ({ type: 'reef', x, z, radius, gate }) and fills this.events:
     *   { type: 'gate', ok, dir }  { type: 'pace', phase, P, A, change }  { type: 'calm' }
     */
    update(shipX, shipZ, shipRadius) {
        const out = [];
        const last = this.track[this.track.length - 1];
        if (!last || shipZ - last.z >= 1) this.track.push({ z: shipZ, x: shipX });
        while (this.track.length && this.track[0].z < shipZ - 2 * this.speed * P_TARGET) this.track.shift();
        // Judge the gates the ship passed.
        for (const g of this.gates) {
            if (g.ok != null || g.z > shipZ) continue;
            g.why = judge(g, shipX, shipRadius);
            g.ok = g.why === 'ok';
            this.fitLead(shipZ);
            if (g.practice) continue;
            this.gatesTotal++;
            if (g.ok) this.gatesOk++;
            this.events.push({ type: 'gate', ok: g.ok, why: g.why, dir: g.dir });
            const list = this.cycleGates.get(g.cycle);
            list.push(g.why);
            if (list.length === 2) {
                this.cycleGates.delete(g.cycle);
                this.cycleDone(list);
            }
        }
        this.gates = this.gates.filter((g) => g.ok == null || g.z > shipZ - KEEP_BEHIND);
        this.segs = this.segs.filter((s, i) => s.z1 > shipZ - KEEP_BEHIND || i === this.segs.length - 1);
        // Warmup has no gates: learn the lead at its turns too.
        for (const s of this.segs) {
            if (s.kind === 'lead' || s.fitted || s.z1 > shipZ) continue;
            s.fitted = true;
            if (this.phase === 'warmup' || s.cycle < WARMUP_CYCLES) this.fitLead(shipZ);
        }
        // Lay the path ahead.
        const ahead = Math.max(LOOKAHEAD_MIN, LOOKAHEAD_CYCLES * this.speed * this.P);
        while (this.endZ < shipZ + ahead) this.layCycle(out);
        return out;
    }

    /**
     * How late the ship is on the path over the last breath: the time shift that best lines the
     * track up with the path. The lead moves half way to it (small steps, no jumps).
     */
    fitLead(shipZ) {
        const span = this.speed * this.P * 1.2;
        const pts = this.track.filter((p) => p.z >= shipZ - span);
        if (pts.length < 12) return;
        let mean = 0;
        for (const p of pts) mean += p.x;
        mean /= pts.length;
        let varX = 0;
        for (const p of pts) varX += (p.x - mean) ** 2;
        if (varX / pts.length < (0.3 * AMP_M) ** 2) return; // the ship hardly moved: nothing to learn
        let best = null;
        for (let d = -LEAD_FIT_S; d <= LEAD_FIT_S + 1e-9; d += 0.05) {
            let err = 0;
            for (const p of pts) err += (p.x - this.xAt(p.z - d * this.speed)) ** 2;
            if (!best || err < best.err) best = { d, err };
        }
        const rms = Math.sqrt(best.err / pts.length);
        if (rms > 0.6 * AMP_M * this.A) return; // not following the path at all: no fit
        this.leadS = clamp(this.leadS + 0.5 * best.d, 0, MAX_LEAD_S);
    }

    /** Depth the slow phase asks for: as deep as it is slower (never more air per minute). */
    slowDepth() {
        return clamp(this.P / this.P0, 1, Math.min(A_DEEP, this.aCap));
    }

    /**
     * One breath of the path done (both gates passed): adapt the pace and depth.
     * whys: per gate 'ok' | 'shallow' | 'deep' | 'late' (wrong side of the middle: out of step).
     */
    cycleDone(whys) {
        if (this.calm) return;
        const good = whys.every((w) => w === 'ok');
        const before = { P: this.P, A: this.A, phase: this.phase };
        if (!good) for (const w of whys) if (w !== 'ok') this.missWhy[w] = (this.missWhy[w] || 0) + 1;
        if (good) {
            this.misses = 0;
            this.missWhy = {};
            if (this.phase === 'slow') {
                this.P = Math.min(P_TARGET, this.P * P_STEP);
                this.A = this.slowDepth();
                if (this.P >= P_TARGET - 1e-6) this.phase = 'light';
            } else if (this.phase === 'light') {
                if (this.A > A_LIGHT + 1e-6) this.A = Math.max(A_LIGHT, this.A - A_STEP);
                else if (++this.calmCount >= CALM_CYCLES) {
                    this.calm = true;
                    this.phase = 'calm';
                    this.events.push({ type: 'calm' });
                }
            }
        } else if (++this.misses >= MISSES_TO_STEP_BACK) {
            // Step back on what went wrong most. Slow phase: too shallow or too deep -> ask for
            // less depth, keep the pace; out of step -> a faster pace again. Light phase: too
            // deep -> less light.
            const w = this.missWhy;
            const top = ['late', 'shallow', 'deep'].sort((a, b) => (w[b] || 0) - (w[a] || 0))[0];
            this.misses = 0;
            this.missWhy = {};
            this.calmCount = 0;
            if (this.phase === 'slow') {
                if ((top === 'shallow' || top === 'deep') && this.A > 1 + 1e-6) this.aCap = Math.max(1, this.A - 0.15);
                else this.P = Math.max(this.P0, this.P / P_STEP);
                this.A = this.slowDepth();
            } else if (this.phase === 'light' && top === 'deep') {
                this.A = Math.min(this.slowDepth(), this.A + A_STEP);
            }
        }
        if (this.P !== before.P || this.A !== before.A || this.phase !== before.phase) {
            const change = !good ? 'easier' : this.phase !== before.phase ? this.phase : this.A > before.A + 1e-6 ? 'deeper' : this.A < before.A - 1e-6 ? 'lighter' : 'slower';
            this.events.push({ type: 'pace', phase: this.phase, P: this.P, A: this.A, change });
        }
    }

    drain() {
        const ev = this.events;
        this.events = [];
        return ev;
    }

    /** 0 at the start .. 0.5 at the slow pace .. 1 at calm (light breaths, then calm). */
    progress() {
        if (this.calm) return 1;
        const slow = this.P0 >= P_TARGET ? 1 : clamp((this.P - this.P0) / (P_TARGET - this.P0), 0, 1);
        if (this.phase !== 'light') return 0.5 * slow;
        const aStart = clamp(P_TARGET / this.P0, 1, A_DEEP);
        const light = aStart <= A_LIGHT ? 1 : clamp((aStart - this.A) / (aStart - A_LIGHT), 0, 1);
        return 0.5 + 0.45 * light + 0.05 * (this.calmCount / CALM_CYCLES);
    }

    /** Breaths per minute and depth of the path being laid now (for notes and the HUD). */
    pace() {
        return { rate: 60 / this.P, depth: this.A, phase: this.phase };
    }
}

module.exports = { BreathCourse, AMP_M, GATE_W, REEF_R, P_TARGET, A_DEEP, A_LIGHT, INHALE_SHARE };
