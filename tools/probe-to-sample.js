// tools/probe-to-sample.js — turn a storm-probe recording into a replay sample (development only).
//   node tools/probe-to-sample.js <probe-result.json> [out.json]   (default samples/dev-probe.json)
// The real judge sample is recorded in the game; this is for testing the replay path early.

'use strict';

const fs = require('fs');
const path = require('path');

const [, , input, output = path.join(__dirname, '..', 'samples', 'dev-probe.json')] = process.argv;
if (!input) {
    console.error('usage: node tools/probe-to-sample.js <probe-result.json> [out.json]');
    process.exit(1);
}
const rec = JSON.parse(fs.readFileSync(input, 'utf8'));
const start = Date.parse(rec.startedAt);
const sdkTime = (row) => (row[1] != null && row[1] > 1e11 ? row[1] + rec.t0 - start : row[1] ?? row[0]);

const out = [];
for (const r of rec.gaze || []) out.push(['g', r[0], r[2], r[5]]);
for (const r of rec.chest || []) out.push(['c', sdkTime(r), r[2]]);
for (const r of rec.rate || []) out.push(['r', r[0], r[2], r[3]]);
for (const r of rec.pulse || []) out.push(['p', r[0], r[2], r[3]]);
for (const r of rec.talking || []) out.push(['k', r[0], r[1]]);
// Only validation changes are kept.
let prev = null;
for (const r of rec.validation || []) {
    if (r[3] === prev) continue;
    prev = r[3];
    out.push(['v', r[0], r[3], r[2], '']);
}
const t0 = Math.min(...out.map((a) => a[1]));
for (const a of out) a[1] = Math.round((a[1] - t0) * 10) / 10;
out.sort((a, b) => a[1] - b[1]);

const cal = rec.calibration && rec.calibration.ok
    ? { ok: true, left: rec.calibration.left, center: rec.calibration.center, right: rec.calibration.right }
    : null;
const sample = {
    version: 1,
    label: `Development sample from the probe (${path.basename(input)})`,
    recordedAt: rec.startedAt,
    calibration: cal,
    durationMs: out[out.length - 1][1],
    samples: out,
};
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(sample));
console.log(`wrote ${output}: ${out.length} samples, ${(sample.durationMs / 1000).toFixed(1)} s, calibration ${cal ? 'yes' : 'no'}`);
