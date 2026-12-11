// tools/make-tour.js — build the guided-tour sample (samples/tour.json).
//   node tools/make-tour.js [out.json]
//
// The tour is a made-up player (no camera, no real person): every signal is generated here from
// a script, so each game feature shows at a known moment, with a caption that explains it. The
// captions say what the "player" does (the cause); the game's own notes show the effect.
//
// Timeline (seconds of the voyage; the check-in before it is 10 s):
//   0   calm breathing 12/min, pulse 70, eyes at the centre
//   7   looks left, then (13) right: steering
//   22  breathes faster (22/min): the wind rises
//   50  back to 12/min; sharp breaths at 54 and 60: gusts
//   64  slow, even breathing (8/min): the wind drops
//   88  pulse rises to 98: bigger and more rogue waves, the mast lamp blinks faster
//   106 pulse settles; from 116 the breathing follows the lighthouse guide: calm lane, faster calm
//   ... until the storm ends; the ending caption is shown when the calm sea comes.

'use strict';

const fs = require('fs');
const path = require('path');
const { guideValue, GUIDE_PERIOD_MS } = require('../src/calm');

const CHECKIN_MS = 10000;          // the game's check-in (src/game.js CHECKIN_MS)
const TOTAL_MS = CHECKIN_MS + 330000;
const FRAME_MS = 1000 / 30;        // gaze and chest at the SDK's 30 per second
const CAL = { ok: true, left: 0.52, center: 0.5, right: 0.48 };

const V = (s) => CHECKIN_MS + s * 1000; // voyage seconds -> tour ms

// Small seeded noise, so the file is the same on every build.
let seed = 20261227;
function rand() {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
const noise = (a) => (rand() * 2 - 1) * a;
const lerp = (a, b, x) => a + (b - a) * Math.max(0, Math.min(1, x));
const ramp = (t, t0, t1) => Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));

/** Breaths per minute the script wants at time t (ms). */
function rateAt(t) {
    if (t < V(22)) return 12;
    if (t < V(50)) return lerp(12, 22, ramp(t, V(22), V(28)));
    if (t < V(64)) return lerp(22, 12, ramp(t, V(50), V(52)));
    if (t < GUIDE_FROM) return lerp(12, 8, ramp(t, V(64), V(68)));
    return 6; // the guide's pace
}

const SHARP_AT = [V(54), V(60)];
const GUIDE_FROM = V(116);         // first guide cycle the player follows (guide starts at V(0))
const GUIDE_LAG_MS = 300;          // a person follows a little late

/**
 * The breaths, one by one: { start, period, inhale (share of the period), amp }.
 * Faster breathing is shallower (amp ~ 1/rate), so the inhale speed stays about the same and
 * only the scripted sharp breaths count as sharp.
 */
function breaths() {
    const list = [];
    let t = -2000;
    let sharp = 0;
    while (t < TOTAL_MS) {
        if (t >= GUIDE_FROM - GUIDE_PERIOD_MS) {
            // Follow the guide: breaths start on the guide's cycle.
            const k = Math.ceil((t - CHECKIN_MS - GUIDE_LAG_MS) / GUIDE_PERIOD_MS);
            const start = CHECKIN_MS + k * GUIDE_PERIOD_MS + GUIDE_LAG_MS;
            if (start > t + 50 && start - t < GUIDE_PERIOD_MS && t < GUIDE_FROM) {
                // Rest (lungs empty) until the first guided breath: no extra quick inhale.
                list.push({ start: t, period: start - t, inhale: 0.4, amp: 0 });
                t = start;
                continue;
            }
            list.push({ start: t, period: GUIDE_PERIOD_MS, inhale: 0.4, amp: 1.25 + noise(0.05) });
            t += GUIDE_PERIOD_MS;
            continue;
        }
        if (sharp < SHARP_AT.length && t + 6000 > SHARP_AT[sharp] && t <= SHARP_AT[sharp]) {
            // One quick, deep breath in, then a long breath out.
            list.push({ start: SHARP_AT[sharp], period: 6000, inhale: 0.13, amp: 2.2, sharp: true });
            if (SHARP_AT[sharp] > t) list.splice(list.length - 1, 0, { start: t, period: SHARP_AT[sharp] - t, inhale: 0.4, amp: 0.6 });
            t = SHARP_AT[sharp] + 6000;
            sharp++;
            continue;
        }
        const rate = rateAt(t);
        const period = (60000 / rate) * (1 + noise(0.06));
        list.push({ start: t, period, inhale: 0.4 + noise(0.03), amp: (12 / rate) * (1 + noise(0.08)) });
        t += period;
    }
    return list;
}

/** Chest value at t: breathe in from the floor to floor + amp, then out again (cosine shapes). */
function chestTrace(list) {
    let i = 0;
    return (t) => {
        while (i < list.length - 1 && list[i + 1].start <= t) i++;
        const b = list[i];
        const p = Math.max(0, Math.min(1, (t - b.start) / b.period));
        const up = p < b.inhale ? 0.5 - 0.5 * Math.cos((Math.PI * p) / b.inhale) : 0.5 + 0.5 * Math.cos((Math.PI * (p - b.inhale)) / (1 - b.inhale));
        return 0.5 + 0.12 * b.amp * up + 0.01 * Math.sin(t / 7300) + noise(0.002);
    };
}

/** Steering script: -1 left .. +1 right. */
function gazeAt(t) {
    if (t < V(7)) return 0;
    if (t < V(12.5)) return -0.85;
    if (t < V(13.5)) return 0;
    if (t < V(19)) return 0.85;
    if (t < V(21)) return 0;
    // Afterwards the tour's autopilot steers (the hazards are random); the eyes rest near the centre.
    return 0.15 * Math.sin((2 * Math.PI * (t - V(21))) / 9000);
}

function pulseAt(t) {
    if (t < V(88)) return 70;
    if (t < V(112)) return lerp(70, 98, ramp(t, V(88), V(96)));
    return lerp(98, 66, ramp(t, V(106), V(122)));
}

const CAPTIONS = [
    { at: 0, text: 'Guided tour with made-up signals: no camera and no real person. First the game learns the player\'s calm breathing and pulse (10 s).' },
    { at: V(1), text: 'The voyage starts. The red lamp on the mast blinks once per heartbeat; the breathing chart below shows the chest moving.' },
    { at: V(7), text: 'Steering: the player looks to the left of the screen centre → the ship turns left.' },
    { at: V(13.5), text: '… looks to the right → the ship turns right. Looking at the centre sails straight.' },
    { at: V(21), text: 'From here an autopilot steers around obstacles, so you can watch the weather. The player breathes faster now: watch the Wind bar at the top.' },
    { at: V(36), text: 'Yellow crates are lost cargo: sail into them for a small bonus. The goal stays the same: calm the storm.' },
    { at: V(51), text: 'Now a sudden, sharp breath in → a gust pushes the ship sideways (orange mark on the chart).' },
    { at: V(64), text: 'Slow, even breathing → the wind drops. The storm also fades by itself.' },
    { at: V(88), text: 'The pulse rises → bigger waves and more rogue waves. The mast lamp blinks faster.' },
    { at: V(108), text: 'The lighthouse is a breathing guide: breathe in as its light grows, out as it fades. The dashed line on the chart is the same guide.' },
    { at: V(118), text: 'The player now breathes with the lighthouse. Their chest line follows the dashed line.' },
    { at: V(124), text: 'In step → a calm lane opens on the water, the wind softens, and the storm ends sooner.' },
    { on: 'ending', text: 'Calm sea. The water rises and falls with the player\'s chest, and the sun brightens with each breath in.' },
];

function buildTour() {
    seed = 20261227;
    const list = breaths();
    const chest = chestTrace(list);
    const out = [['v', 0, 1, 'kOk', ''], ['k', 0, 0]];
    let nextRate = 1000;
    let nextPulse = 500;
    for (let t = 0; t <= TOTAL_MS; t += FRAME_MS) {
        const tt = Math.round(t * 10) / 10;
        const g = gazeAt(t);
        const raw = CAL.center + (g < 0 ? -g * (CAL.left - CAL.center) : g * (CAL.right - CAL.center)) + noise(0.0006);
        out.push(['g', tt, Math.round(raw * 10000) / 10000, Math.round((0.28 + noise(0.01)) * 10000) / 10000]);
        out.push(['c', tt, Math.round(chest(t) * 10000) / 10000]);
        if (t >= nextRate) {
            // The SDK's rate is smoothed over a few breaths.
            const r = 0.7 * rateAt(t - 4000) + 0.3 * rateAt(t);
            out.push(['r', tt, Math.round(r * 10) / 10, 1]);
            nextRate += 1000;
        }
        if (t >= nextPulse) {
            out.push(['p', tt, Math.round((pulseAt(t) + noise(1.2)) * 10) / 10, 1]);
            nextPulse += 1000;
        }
    }
    return {
        version: 1,
        label: 'Guided tour (made-up signals)',
        recordedAt: null,
        calibration: CAL,
        durationMs: TOTAL_MS,
        tour: {
            voyageStartMs: CHECKIN_MS,
            autopilotFromS: 21,
            quietS: 20,              // no hazards during the steering demo      // voyage seconds: after the steering demo an autopilot steers
            // Settings for the tour only (the player's own settings are kept).
            settings: { stormLength: 'long', calmHelp: 'normal', guide: true, showSignals: true },
            captions: CAPTIONS,
        },
        samples: out,
    };
}

module.exports = { buildTour, CHECKIN_MS, V, SHARP_AT, GUIDE_FROM };

if (require.main === module) {
    const output = process.argv[2] || path.join(__dirname, '..', 'samples', 'tour.json');
    const tour = buildTour();
    fs.writeFileSync(output, JSON.stringify(tour));
    console.log(`wrote ${output}: ${tour.samples.length} samples, ${(tour.durationMs / 1000).toFixed(0)} s, ${CAPTIONS.length} captions`);
}
