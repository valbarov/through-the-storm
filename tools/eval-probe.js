// tools/eval-probe.js — run the game's BreathDetector on the probe's breath recordings.
//   node tools/eval-probe.js [probe-results-dir]   (default ../storm-probe/results)
// For each cue: was an inhale found starting 0-3.5 s after it, and was it judged sharp?
// The detector learns its "normal inhale" from the rest phase, as the game's check-in does.

'use strict';

const fs = require('fs');
const path = require('path');
const { BreathDetector } = require('../src/calm');

const dir = process.argv[2] || path.join(__dirname, '..', '..', 'storm-probe', 'results');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('breath') && f.endsWith('.json')).sort();

/** Probe files before the clock fix kept epoch timestamps (minus t0). */
function chestTime(rec, row) {
    const t = row[1];
    if (t == null) return row[0];
    if (t > 1e11) return t + rec.t0 - Date.parse(rec.startedAt);
    return t;
}

for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const det = new BreathDetector();
    const events = [];
    for (const row of rec.chest) {
        const ev = det.push(chestTime(rec, row), row[2]);
        if (ev) events.push(ev);
    }
    const cuesAt = (rec.phases.find((p) => p.name === 'cues') || {}).t;
    const zeros = rec.chest.filter((r) => r[2] === 0).length / rec.chest.length;
    if (zeros > 0.5) {
        console.log(`${f}: skipped, chest trace flat ${(zeros * 100).toFixed(0)}% (kChestNotVisible run)`);
        continue;
    }
    const restInhales = events.filter((e) => e.start < cuesAt).length;
    let found = 0;
    let right = 0;
    const rows = [];
    for (const cue of rec.cues) {
        const ev = events.find((e) => e.start >= cue.t && e.start <= cue.t + 3500);
        if (ev) found++;
        const sharp = Boolean(ev && ev.sharp);
        if (ev && sharp === (cue.kind === 'sharp')) right++;
        rows.push(`${cue.kind === 'sharp' ? 'S' : 'n'}:${ev ? (ev.ratio == null ? '?' : ev.ratio.toFixed(1)) + (sharp ? '!' : '') : '-'}`);
    }
    const extra = events.filter((e) => e.start >= cuesAt && !rec.cues.some((c) => e.start >= c.t && e.start <= c.t + 3500)).length;
    console.log(`${f}: rest inhales ${restInhales}, cues ${rec.cues.length}, inhale found ${found}, sharp/normal right ${right}/${rec.cues.length}, inhales outside cue windows ${extra}`);
    console.log(`   ${rows.join('  ')}`);
}
