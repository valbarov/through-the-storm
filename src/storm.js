// src/storm.js — the voyage simulation (pure, seeded, no DOM). docs/DESIGN.md "Storm model",
// "Hazards", "Score".
//
// World: the ship sails forward (+z) at `speed` m/s inside a channel |x| <= HALF_WIDTH m.
// Hazards are placed ahead in world z and the ship sails into them. Steering sets a target
// sideways speed; wind drift and gusts push the ship sideways.
//
// Storm progress S goes from 1 down to 0 and never goes back up:
//   dS/dt = -(1 / stormLengthS) * (1 + calmHelp * (1 - tension) + calmHelp * GUIDE_HELP * sync)
// Roughness now: wind = S * (0.6 + 0.4 * breathTension) * (1 - LANE_WIND * sync),
//                waves = S * (0.6 + 0.4 * pulseTension)
// (pulseTension = breathTension when pulse is off). Rogue waves were removed (user, 2026-12-11:
// "remove giant waves"); the 'wave' hazard code stays but never spawns (weight 0). `sync` (0..1) is how well the player breathes
// in step with the lighthouse guide: it also opens a calm lane (fewer new hazards).

//
// Breath mode (control 'breath', the default): the chest steers. input.shipX (-1.8..1.8, null =
// hold course) sets where the ship sails; a breathing path with rock gates (src/course.js) sets
// the pace. The eyes set the wind direction (input.windDir -1..1): the wind does not move the
// ship, it blows the floating debris off the path. No rogue waves; lightning only far off the
// path (no damage); hits do not slow the ship (the path is laid in time at a fixed speed).
// `sync` is how close the ship keeps to the path. Calm breathing at the end of the path (course
// 'calm') breaks the storm up within about 10 s.

'use strict';

const { BreathCourse, AMP_M } = require('./course');

const HALF_WIDTH = 30;           // m, channel half width
const SHIP_RADIUS = 2.2;         // m
const BASE_SPEED = 9;            // m/s
const HIT_SPEED_FACTOR = 0.5;    // speed right after a hit, recovers over HIT_RECOVER_S
const HIT_RECOVER_S = 3;
const INVULNERABLE_S = 1.5;
const STEER_SPEED = 14;          // m/s sideways at full steer
const STEER_RESPONSE_S = 0.25;   // time constant of sideways speed (sharp response)
const WIND_DRIFT = 2.5;          // m/s sideways at wind 1
const GUST_KICK = 7;             // m/s sideways at gust strength 1 and S = 1
const SPAWN_AHEAD = 170;         // m ahead of the ship where hazards appear
const DESPAWN_BEHIND = 20;
const SPAWN_RATE_MAX = 0.65;     // hazards per second at S = 1 (first guess; tune in play)
const SPAWN_STOP_S = 0.15;       // no new hazards below this S: the last part of the storm is quiet
const ENDING_S = 10;             // seconds of the calm-sea ending, then the voyage is done
const ENDING_SPEED = 75;         // m/s: the ship sails off to the horizon in the ending (~550 m in
                                 // the 10 s, far enough to shrink onto the horizon line)
const ENDING_RAMP_S = 6;
const HULL_MAX = 100;
const GUIDE_HELP = 1;            // extra calming at full sync (times calmHelp)
const LANE_WIND = 0.5;           // wind cut at full sync
const LANE_SPAWN = 0.5;          // new-hazard cut at full sync
const IN_STEP_SYNC = 0.5;
// Rough sea (pulseTension, or breathTension when pulse is off) makes rogue waves more common and
// wider: weight x0.5 (calm) .. x2 (tense), half width 9 -/+ 3 m.
const SWELL_WEIGHT_MIN = 0.5;
const SWELL_WEIGHT_MAX = 2;
const SWELL_EXTRA_HALF_WIDTH = 6;
const SWELL_TAU_S = 2;        // sync above this counts as "in step" in the logbook

// Lost cargo: yellow crates afloat. Sailing into one picks it up for a small bonus. The goal of
// the game stays the calm sea (the calm bonus is much bigger); cargo is something to do while
// calming down. Own random stream, so a seed gives the same hazards with or without cargo.
const CARGO = { radius: 1.7, score: 25, ratePerS: 0.13, keepClear: 8 };

const HAZARDS = {
    reef: { weight: 0, radius: 1.6, damage: 6, score: 15 },   // gate rocks (breath mode), laid by the course
    rock: { weight: 3, radius: 3.5, damage: 20, score: 60 },
    debris: { weight: 3, radius: 1.8, damage: 8, score: 25 },
    wave: { weight: 0, halfWidth: 9, depth: 3, damage: 15, score: 50, speed: 6, warnS: 3 },
    lightning: { weight: 2, radius: 6, damage: 15, score: 50, warnS: 1.5 },
};

// Breath mode.
const BREATH_RESPONSE_S = 0.2;   // ship x follows the chest with this time constant
const DEBRIS_WIND = 5;           // m/s sideways drift of debris at wind 1, wind straight sideways
const BREATH_SPAWN_RATE = 0.16;  // debris per second at S = 1 (on the path ahead)
const BREATH_LIGHTNING_RATE = 0.05;
const FOLLOW_TAU_S = 2;
const CALM_BREAK_S = 10;
const COURSE_PULL = 0.85;        // storm left at the end of the path: 1 - this (then calm breaks it in CALM_BREAK_S)

const SETTINGS = {
    stormLengthS: { short: 120, normal: 240, long: 360 },
    calmHelp: { off: 0, normal: 1, strong: 2 },
};

/** Small seeded PRNG (mulberry32). */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * New voyage. options: { seed, stormLengthS (60..600), calmHelp (0..2) }.
 */
function createVoyage({ seed = 1, stormLengthS = 240, calmHelp = 1, quietS = 0, control = 'eyes', startRate = null, leadS = undefined } = {}) {
    const breath = control === 'breath';
    return {
        seed,
        control: breath ? 'breath' : 'eyes',
        course: breath ? new BreathCourse({ startRate: startRate ?? 12, speed: BASE_SPEED, halfWidth: HALF_WIDTH, leadS }) : null,
        lightningDebt: 0,
        quietS,                    // no hazards before this time (guided tour: the steering demo)
        random: rng(seed),
        stormLengthS: clamp(stormLengthS, 60, 600),
        calmHelp: clamp(calmHelp, 0, 3),
        phase: 'storm',            // 'storm' -> 'ending' -> 'done'
        time: 0,                   // s of storm (paused time does not count)
        endingTime: 0,
        S: 1,
        wind: 0.6,
        waves: 0.6,
        windDir: 1,                // +1 pushes right, -1 left; changes now and then
        windTurnIn: 20,
        ship: { x: 0, z: 0, vx: 0, speed: BASE_SPEED, hull: HULL_MAX, hitTimer: 0, invulnerable: 0, spin: 0 },
        hazards: [],
        nextId: 1,
        spawnDebt: 0,
        cargo: [],                 // { id, x, z, age, taken, takenAge }
        cargoDebt: 0.6,
        cargoRandom: rng((seed ^ 0x5bd1e995) >>> 0),
        picked: 0,
        hits: 0,
        hitPenalty: 0,
        gusts: 0,
        sync: 0,
        inStepS: 0,
        swell: 0.5,                // 0..1 how rough the sea is for the body (not the storm)
    };
}

/** Breath mode: debris drifts in on the path ahead; lightning strikes far off the path. */
function spawnBreath(v, type, events) {
    const ship = v.ship;
    const id = v.nextId++;
    if (type === 'lightning') {
        const h = HAZARDS.lightning;
        const z = ship.z + ship.speed * (h.warnS + 0.5) + 20;
        const side = v.random() < 0.5 ? -1 : 1;
        const x = clamp(v.course.xAt(z) + side * (20 + v.random() * 10), -HALF_WIDTH - 15, HALF_WIDTH + 15);
        v.hazards.push({ id, type, x, z, radius: h.radius, age: 0, strikeIn: h.warnS, struck: false, harmless: true });
        events.push({ type: 'lightningWarn', id, x, z });
        return;
    }
    const z = ship.z + 85 + v.random() * 10;
    const x = clamp(v.course.xAt(z) + (v.random() - 0.5) * 4, -HALF_WIDTH + 2, HALF_WIDTH - 2);
    v.hazards.push({ id, type: 'debris', x, z, radius: HAZARDS.debris.radius, age: 0, drift: (v.random() - 0.5) * 0.6 });
}

/** Hazard weights now: rogue waves get more common as the sea gets rougher (pulse). */
function hazardWeights(v) {
    const w = {};
    for (const [type, h] of Object.entries(HAZARDS)) if (h.weight > 0) w[type] = h.weight;
    w.wave = HAZARDS.wave.weight * (SWELL_WEIGHT_MIN + (SWELL_WEIGHT_MAX - SWELL_WEIGHT_MIN) * v.swell);
    return w;
}

function pickHazardType(random, weights) {
    const entries = Object.entries(weights);
    const total = entries.reduce((s, [, w]) => s + w, 0);
    let r = random() * total;
    for (const [type, w] of entries) {
        r -= w;
        if (r <= 0) return type;
    }
    return entries[entries.length - 1][0];
}

function spawn(v, events) {
    const type = pickHazardType(v.random, hazardWeights(v));
    const h = HAZARDS[type];
    const ship = v.ship;
    const id = v.nextId++;
    if (type === 'wave') {
        // A wall across part of the channel, coming towards the ship; warned WARN_S ahead.
        const x = clamp(ship.x + (v.random() - 0.5) * 30, -HALF_WIDTH + h.halfWidth, HALF_WIDTH - h.halfWidth);
        const z = ship.z + (ship.speed + h.speed) * h.warnS + 10;
        const halfWidth = h.halfWidth + SWELL_EXTRA_HALF_WIDTH * (v.swell - 0.5);
        const x2 = clamp(x, -HALF_WIDTH + halfWidth, HALF_WIDTH - halfWidth);
        v.hazards.push({ id, type, x: x2, z, halfWidth, age: 0 });
    } else if (type === 'lightning') {
        // Strikes a spot the ship reaches in about warnS + 0.5 s, near its path.
        const z = ship.z + ship.speed * (h.warnS + 0.5);
        const x = clamp(ship.x + (v.random() - 0.5) * 16, -HALF_WIDTH + 2, HALF_WIDTH - 2);
        v.hazards.push({ id, type, x, z, radius: h.radius, age: 0, strikeIn: h.warnS, struck: false });
        events.push({ type: 'lightningWarn', id, x, z });
    } else {
        const x = (v.random() * 2 - 1) * (HALF_WIDTH - 3);
        const z = ship.z + SPAWN_AHEAD * (0.8 + 0.2 * v.random());
        const drift = type === 'debris' ? (v.random() - 0.5) * 2 : 0;
        v.hazards.push({ id, type, x, z, radius: h.radius, age: 0, drift });
    }
}

function spawnCargo(v) {
    const r = v.cargoRandom;
    const ship = v.ship;
    for (let tries = 0; tries < 5; tries++) {
        // Breath mode: on the path (a reward for following it), between the gates.
        const z = v.course ? ship.z + 75 + 10 * r() : ship.z + SPAWN_AHEAD * (0.85 + 0.15 * r());
        const x = v.course ? v.course.xAt(z) : (r() * 2 - 1) * (HALF_WIDTH - 5);
        const blocked = v.hazards.some((hz) => Math.abs(hz.x - x) < (hz.type === 'reef' ? 4 : CARGO.keepClear) + (hz.halfWidth || hz.radius || 0) && Math.abs(hz.z - z) < 15);
        if (blocked) continue;
        v.cargo.push({ id: v.nextId++, x, z, age: 0, taken: false, takenAge: 0 });
        return;
    }
}

function hit(v, hz, events) {
    const ship = v.ship;
    const h = HAZARDS[hz.type];
    ship.hull = Math.max(0, ship.hull - h.damage);
    ship.hitTimer = v.course ? 0 : HIT_RECOVER_S; // breath mode: the path is laid in time, keep the speed
    ship.invulnerable = INVULNERABLE_S;
    if (hz.type === 'wave') ship.spin = 1;
    v.hits++;
    v.hitPenalty += h.score;
    hz.hit = true;
    events.push({ type: 'hit', hazard: hz.type, id: hz.id, hull: ship.hull });
}

/**
 * Advance the voyage by dt seconds.
 * input: { steer (-1..1), breathTension (0..1), pulseTension (0..1 or null), tension (0..1),
 *          gust: null | { strength 0..1 } }
 * Returns a list of events: hit, gust, lightningWarn, strike, stormEnd, done.
 */
function step(v, dt, input) {
    const events = [];
    if (v.phase === 'done' || !(dt > 0)) return events;
    dt = Math.min(dt, 0.1);
    const ship = v.ship;
    const steer = clamp(Number(input.steer) || 0, -1, 1);
    const breathT = clamp(Number.isFinite(input.breathTension) ? input.breathTension : 0.5, 0, 1);
    const pulseT = Number.isFinite(input.pulseTension) ? clamp(input.pulseTension, 0, 1) : breathT;
    const tension = clamp(Number.isFinite(input.tension) ? input.tension : breathT, 0, 1);
    let sync = clamp(Number(input.sync) || 0, 0, 1);
    if (v.course) {
        // How close the ship keeps to the breathing path (1 on it, 0 a gate width off).
        const off = Math.abs(ship.x - v.course.xAt(ship.z));
        const follow = v.phase === 'storm' && v.course.phase !== 'warmup' ? clamp(1 - off / 6, 0, 1) : 0;
        v.follow = (v.follow || 0) + (follow - (v.follow || 0)) * (1 - Math.exp(-dt / FOLLOW_TAU_S));
        sync = v.follow;
    }
    v.sync = v.phase === 'storm' ? sync : 0;

    if (v.phase === 'storm') {
        v.time += dt;
        if (v.course) {
            // Breath mode: the storm length is a time limit; following the path down to calm
            // breathing pulls the storm down (progress), and calm breaks it up.
            v.S = Math.max(0, v.S - dt / v.stormLengthS);
            v.S = Math.min(v.S, 1 - COURSE_PULL * v.course.progress());
            if (v.course.calm) v.S = Math.max(0, v.S - (dt * (1 - COURSE_PULL)) / CALM_BREAK_S);
        } else {
            v.S = Math.max(0, v.S - (dt / v.stormLengthS) * calmRate(v, tension, sync));
        }
        if (sync > IN_STEP_SYNC) v.inStepS += dt;
        if (v.S <= 0) {
            v.phase = 'ending';
            v.hazards = v.hazards.filter((hz) => hz.z < ship.z); // clear water ahead
            events.push({ type: 'stormEnd', time: v.time });
        }
    } else if (v.phase === 'ending') {
        v.endingTime += dt;
        if (v.endingTime >= ENDING_S) {
            v.phase = 'done';
            events.push({ type: 'done' });
        }
    }

    v.wind = v.S * (0.6 + 0.4 * breathT) * (1 - LANE_WIND * v.sync);
    v.waves = v.S * (0.6 + 0.4 * pulseT);
    v.swell += (pulseT - v.swell) * (1 - Math.exp(-dt / SWELL_TAU_S));
    if (v.course) {
        // The eyes set the wind direction (smoothly); it does not move the ship.
        const want = Number.isFinite(input.windDir) ? clamp(input.windDir, -1, 1) : v.windDir;
        v.windDir += (want - v.windDir) * (1 - Math.exp(-dt / 0.6));
    } else {
        v.windTurnIn -= dt;
        if (v.windTurnIn <= 0) {
            v.windDir = -v.windDir;
            v.windTurnIn = 15 + v.random() * 15;
        }
    }

    // Ship sideways motion. Breath mode: towards the chest position (null: hold course).
    // Eyes: steering target + wind drift; gusts kick.
    if (v.course) {
        const shipX = Number.isFinite(input.shipX) ? input.shipX : null;
        const targetX = shipX == null || v.phase !== 'storm' ? ship.x : clamp(shipX * AMP_M, -HALF_WIDTH, HALF_WIDTH);
        ship.vx = ((targetX - ship.x) * (1 - Math.exp(-dt / BREATH_RESPONSE_S))) / dt;
    } else {
        const targetVx = steer * STEER_SPEED + v.windDir * v.wind * WIND_DRIFT;
        ship.vx += (targetVx - ship.vx) * (1 - Math.exp(-dt / STEER_RESPONSE_S));
    }
    if (input.gust && v.phase === 'storm' && !v.course) {
        const strength = clamp(Number(input.gust.strength) || 0.5, 0, 1);
        ship.vx += v.windDir * GUST_KICK * strength * Math.max(0.3, v.S);
        v.gusts++;
        events.push({ type: 'gust', strength, dir: v.windDir });
    }
    ship.x += ship.vx * dt;
    if (Math.abs(ship.x) > HALF_WIDTH) {
        ship.x = Math.sign(ship.x) * HALF_WIDTH;
        ship.vx = 0;
    }

    ship.hitTimer = Math.max(0, ship.hitTimer - dt);
    ship.invulnerable = Math.max(0, ship.invulnerable - dt);
    ship.spin = Math.max(0, ship.spin - dt / 1.5);
    const recover = 1 - ship.hitTimer / HIT_RECOVER_S;
    ship.speed = BASE_SPEED * (HIT_SPEED_FACTOR + (1 - HIT_SPEED_FACTOR) * recover);
    if (v.phase !== 'storm') {
        const r = Math.min(1, v.endingTime / ENDING_RAMP_S);
        ship.speed = BASE_SPEED + (ENDING_SPEED - BASE_SPEED) * r * r * (3 - 2 * r);
    }
    ship.z += ship.speed * dt;

    // Breath mode: the path and its gates ahead; judge the gates passed.
    if (v.course && v.phase === 'storm') {
        v.course.quiet = v.S <= SPAWN_STOP_S;
        for (const r of v.course.update(ship.x, ship.z, SHIP_RADIUS)) v.hazards.push({ id: v.nextId++, age: 0, ...r });
        for (const e of v.course.drain()) events.push(e);
    }

    // Spawning: fewer and fewer as the storm fades.
    if (v.course) {
        if (v.phase === 'storm' && v.S > SPAWN_STOP_S && v.time >= (v.quietS || 0)) {
            v.spawnDebt += dt * BREATH_SPAWN_RATE * (0.4 + 0.6 * v.S);
            v.lightningDebt += dt * BREATH_LIGHTNING_RATE * v.S;
            if (v.spawnDebt >= 1) {
                v.spawnDebt -= 1;
                spawnBreath(v, 'debris', events);
            }
            if (v.lightningDebt >= 1) {
                v.lightningDebt -= 1;
                spawnBreath(v, 'lightning', events);
            }
        }
    } else if (v.phase === 'storm' && v.S > SPAWN_STOP_S && v.time >= (v.quietS || 0)) {
        v.spawnDebt += dt * SPAWN_RATE_MAX * (0.25 + 0.75 * v.S) * (1 - LANE_SPAWN * sync);
        while (v.spawnDebt >= 1) {
            v.spawnDebt -= 1;
            spawn(v, events);
        }
    }

    // Lost cargo: appears ahead (not on top of a hazard), picked up by sailing into it.
    if (v.phase === 'storm' && v.S > SPAWN_STOP_S) {
        v.cargoDebt += dt * CARGO.ratePerS;
        if (v.cargoDebt >= 1) {
            v.cargoDebt -= 1;
            spawnCargo(v);
        }
    }
    for (const c of v.cargo) {
        c.age += dt;
        if (c.taken) {
            c.takenAge += dt;
            continue;
        }
        if (Math.hypot(ship.x - c.x, ship.z - c.z) < CARGO.radius + SHIP_RADIUS) {
            c.taken = true;
            c.takenAge = 0;
            v.picked++;
            events.push({ type: 'pickup', id: c.id, count: v.picked, score: CARGO.score });
        }
    }
    v.cargo = v.cargo.filter((c) => (c.taken ? c.takenAge < 0.8 : c.z > ship.z - DESPAWN_BEHIND));

    // Hazards move and collide.
    for (const hz of v.hazards) {
        hz.age += dt;
        if (hz.type === 'debris') {
            // Breath mode: the eyes' wind blows debris at a strength set by the storm only (a calm
            // body must not take the wind away from the eyes).
            const push = v.course ? v.windDir * DEBRIS_WIND * (0.5 + 0.5 * v.S) : v.windDir * v.wind;
            hz.x = clamp(hz.x + (hz.drift + push) * dt, -HALF_WIDTH - 10, HALF_WIDTH + 10);
        }
        if (hz.type === 'wave') hz.z -= HAZARDS.wave.speed * dt;
        if (hz.type === 'lightning') hz.strikeIn -= dt; // keeps counting after a hit (bolt fades)
        if (hz.hit) continue;
        if (hz.type === 'lightning') {
            if (!hz.struck && hz.strikeIn <= 0) {
                hz.struck = true;
                events.push({ type: 'strike', id: hz.id, x: hz.x, z: hz.z });
                const d = Math.hypot(ship.x - hz.x, ship.z - hz.z);
                if (d < hz.radius + SHIP_RADIUS && ship.invulnerable <= 0 && !hz.harmless) hit(v, hz, events);
            }
            continue;
        }
        if (ship.invulnerable > 0) continue;
        if (hz.type === 'wave') {
            const dz = Math.abs(ship.z - hz.z);
            if (dz < HAZARDS.wave.depth && Math.abs(ship.x - hz.x) < hz.halfWidth + SHIP_RADIUS) hit(v, hz, events);
        } else if (Math.hypot(ship.x - hz.x, ship.z - hz.z) < hz.radius + SHIP_RADIUS) {
            hit(v, hz, events);
        }
    }
    v.hazards = v.hazards.filter((hz) => hz.z > ship.z - DESPAWN_BEHIND && !(hz.type === 'lightning' && hz.struck && hz.strikeIn < -1));
    return events;
}

/**
 * Logbook result: time to calm, hits, score. The bonus rewards ending the storm sooner than its
 * set length (calm play); hits cost points. No body values.
 */
function result(v) {
    const earlyS = Math.max(0, v.stormLengthS - v.time);
    const score = Math.max(0, Math.round(1000 + earlyS * 5 + v.picked * CARGO.score - v.hitPenalty));
    return {
        timeToCalmS: Math.round(v.time),
        stormLengthS: v.stormLengthS,
        hits: v.hits,
        hull: Math.round(v.ship.hull),
        gusts: v.gusts,
        inStepS: Math.round(v.inStepS),
        control: v.control,
        gatesOk: v.course ? v.course.gatesOk : null,
        gatesTotal: v.course ? v.course.gatesTotal : null,
        cargo: v.picked,
        score,
    };
}

/** Seconds until calm at the current pace (for the HUD), or 0 once the storm is over. */
function etaSeconds(v, tension = 0.5, sync = 0) {
    if (v.phase !== 'storm') return 0;
    return (v.S * v.stormLengthS) / calmRate(v, clamp(tension, 0, 1), clamp(sync, 0, 1));
}

/** How many times faster than the set length the storm fades now. */
function calmRate(v, tension, sync) {
    return 1 + v.calmHelp * (1 - tension) + v.calmHelp * GUIDE_HELP * sync;
}

/**
 * Autopilot for the guided tour (made-up signals cannot see the random hazards): steer towards
 * the clearest spot ahead. Returns steer -1..1. Not used in real play.
 */
function autopilot(v) {
    const ship = v.ship;
    const reachSpeed = STEER_SPEED * 0.8;
    let best = ship.x;
    let bestCost = Infinity;
    for (let x = -HALF_WIDTH + 4; x <= HALF_WIDTH - 4; x += 1) {
        const dx = x - ship.x;
        let cost = 0.01 * Math.abs(dx) + 0.004 * Math.abs(x);
        for (const hz of v.hazards) {
            if (hz.hit) continue;
            const dz = hz.z - ship.z;
            if (dz < -3 || dz > 80) continue;
            // Where the ship is when it reaches the hazard (sailing straight towards x), and
            // where the hazard is then.
            const closing = ship.speed + (hz.type === 'wave' ? HAZARDS.wave.speed : 0);
            const tA = Math.max(0, dz) / closing;
            const shipX = ship.x + Math.sign(dx) * Math.min(Math.abs(dx), reachSpeed * tA);
            const hzX = hz.x + (hz.drift || 0) * tA;
            const reach = hz.type === 'wave' ? hz.halfWidth : hz.radius;
            const clear = reach + SHIP_RADIUS + 2.5;
            const off = Math.abs(shipX - hzX);
            if (off < clear) cost += (2 + (clear - off) / clear) / (1 + Math.max(0, dz) / 30);
        }
        // Lost cargo on the way: worth a small detour.
        for (const c of v.cargo) {
            const dz = c.z - ship.z;
            if (c.taken || dz < 4 || dz > 70) continue;
            const tA = dz / ship.speed;
            const shipX = ship.x + Math.sign(dx) * Math.min(Math.abs(dx), reachSpeed * tA);
            if (Math.abs(shipX - c.x) < CARGO.radius + SHIP_RADIUS - 0.5) cost -= 0.8 / (1 + dz / 30);
        }
        if (cost < bestCost) {
            bestCost = cost;
            best = x;
        }
    }
    return clamp((best - ship.x) / 2, -1, 1);
}

module.exports = { CARGO, autopilot, createVoyage, step, result, etaSeconds, calmRate, hazardWeights, rng, HAZARDS, SETTINGS, HALF_WIDTH, SHIP_RADIUS, BASE_SPEED, ENDING_S, ENDING_SPEED };
