// tools/check-tour.js — run the guided tour through the real processor and storm model (no
// window) and report when each feature shows. Used by test/tour.test.js and by hand:
//   node tools/check-tour.js

'use strict';

const { buildTour } = require('./make-tour');
const { ReplaySource } = require('../src/replay');
const { SignalProcessor } = require('../src/processor');
const { createVoyage, step, autopilot, SETTINGS } = require('../src/storm');

function runTour({ seed = 7, tour = buildTour(), dtMs = 1000 / 60 } = {}) {
    const src = new ReplaySource(tour, { loop: false });
    const proc = new SignalProcessor({ usePulse: true });
    proc.setCalibration(src.calibration);
    const st = tour.tour.settings;
    const DT = dtMs;
    const V0 = tour.tour.voyageStartMs;
    src.begin(0);
    proc.beginCheckIn();
    let voyage = null;
    const log = { gusts: [], steer: [], breathT: [], pulseT: [], sync: [], S: [], endingAt: null, baseline: null, hits: 0 };
    for (let now = 0; now < tour.durationMs; now += DT) {
        for (const s of src.poll(now)) proc.ingest(s);
        const c = proc.update(now);
        const events = proc.events.splice(0);
        if (!voyage && now >= V0) {
            log.baseline = proc.endCheckIn();
            voyage = createVoyage({ seed, stormLengthS: SETTINGS.stormLengthS[st.stormLength], calmHelp: SETTINGS.calmHelp[st.calmHelp], quietS: tour.tour.quietS || 0 });
            proc.setVoyage(true);
            proc.startGuide(now);
        }
        if (!voyage) continue;
        const vs = (now - V0) / 1000;
        const gust = events.find((e) => e.type === 'gust');
        for (const e of step(voyage, DT / 1000, {
            steer: vs >= tour.tour.autopilotFromS ? autopilot(voyage) : c.steer, breathTension: c.breathTension, pulseTension: c.pulseTension, tension: c.tension, sync: c.sync,
            gust: gust ? { strength: gust.strength } : null,
        })) {
            if (e.type === 'gust') log.gusts.push(Math.round(vs * 10) / 10);
            if (e.type === 'pickup') log.pickups = (log.pickups || 0) + 1;
            if (e.type === 'hit') {
                log.hits++;
                (log.hitList = log.hitList || []).push(`${e.hazard}@${Math.round(vs)}`);
            }
        }
        if (Math.abs(vs - Math.round(vs)) < DT / 2000) {
            log.steer.push([Math.round(vs), c.steer]);
            log.breathT.push([Math.round(vs), c.breathTension]);
            log.pulseT.push([Math.round(vs), c.pulseTension]);
            log.sync.push([Math.round(vs), c.sync]);
            log.S.push([Math.round(vs), voyage.S]);
        }
        if (voyage.phase !== 'storm' && log.endingAt == null) log.endingAt = Math.round(vs);
        if (voyage.phase === 'done') break;
    }
    return log;
}

const at = (series, s) => (series.find(([t]) => t === s) || [])[1];
const maxIn = (series, a, b) => Math.max(...series.filter(([t]) => t >= a && t <= b).map(([, v]) => v ?? -Infinity));
const minIn = (series, a, b) => Math.min(...series.filter(([t]) => t >= a && t <= b).map(([, v]) => v ?? Infinity));

module.exports = { runTour, at, maxIn, minIn };

if (require.main === module) {
    const log = runTour();
    const f = (x) => (Number.isFinite(x) ? x.toFixed(2) : '-');
    console.log('baseline', JSON.stringify({ ...log.baseline, peaks: undefined }));
    console.log('gusts at', log.gusts.join(', '));
    console.log('steer at 10 / 16 s:', f(at(log.steer, 10)), f(at(log.steer, 16)));
    console.log('breath tension max 30-55:', f(maxIn(log.breathT, 30, 55)), ' min 75-110:', f(minIn(log.breathT, 75, 110)));
    console.log('pulse tension max 95-120:', f(maxIn(log.pulseT, 95, 120)), ' min 60-85:', f(minIn(log.pulseT, 60, 85)));
    console.log('sync max 100-118:', f(maxIn(log.sync, 100, 118)), ' at 135:', f(at(log.sync, 135)), ' at 150:', f(at(log.sync, 150)));
    console.log('storm at 0/60/110/150:', [0, 60, 110, 150].map((s) => f(at(log.S, s))).join(' '), ' ending at', log.endingAt, 's; hits', log.hits);
    for (let s = 0; s <= (log.endingAt || 200); s += 10) {
        console.log(`${String(s).padStart(3)} s  breathT ${f(at(log.breathT, s))}  pulseT ${f(at(log.pulseT, s))}  sync ${f(at(log.sync, s))}  S ${f(at(log.S, s))}`);
    }
}
