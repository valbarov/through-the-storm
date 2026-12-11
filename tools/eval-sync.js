// tools/eval-sync.js — check GuideSync on probe recordings where the player breathed in on a cue
// every `cycleMs` (development only).
//   node tools/eval-sync.js <probe breath-*.json> [...]
// In step: guide started at the first cue. Controls: guide in anti-phase, and a 10 s guide.

'use strict';

const fs = require('fs');
const path = require('path');
const { GuideSync } = require('../src/calm');

function run(rec, { periodMs, offsetMs }) {
    const start = Date.parse(rec.startedAt);
    const sdkTime = (row) => (row[1] != null && row[1] > 1e11 ? row[1] + rec.t0 - start : row[1] ?? row[0]);
    const chest = (rec.chest || []).map((r) => ({ t: sdkTime(r), v: r[2] })).sort((a, b) => a.t - b.t);
    const cue0 = rec.cues[0].t;
    const cueEnd = rec.cues[rec.cues.length - 1].t + rec.settings.cycleMs;
    const gs = new GuideSync({ periodMs, inhale: 0.4 });
    gs.begin(cue0 + offsetMs);
    let i = 0;
    const rs = [];
    let sync = 0;
    for (let t = cue0; t <= cueEnd; t += 33) {
        while (i < chest.length && chest[i].t <= t) gs.push(chest[i].t, chest[i++].v);
        sync = gs.update(t);
        if (t - cue0 >= 20000 && Math.round(t) % 1000 < 33) {
            const r = gs.correlation(t);
            if (r != null) rs.push(r);
        }
    }
    const med = rs.length ? rs.slice().sort((a, b) => a - b)[Math.floor(rs.length / 2)] : null;
    return { n: rs.length, rMedian: med == null ? null : +med.toFixed(2), rMin: rs.length ? +Math.min(...rs).toFixed(2) : null, syncEnd: +sync.toFixed(2) };
}

for (const file of process.argv.slice(2)) {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    const P = rec.settings.cycleMs;
    console.log(path.basename(file));
    console.log('  in step      ', JSON.stringify(run(rec, { periodMs: P, offsetMs: 0 })));
    console.log('  anti-phase   ', JSON.stringify(run(rec, { periodMs: P, offsetMs: P / 2 })));
    console.log('  10 s guide   ', JSON.stringify(run(rec, { periodMs: 10000, offsetMs: 0 })));
}
