'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { ReplaySource } = require('../src/replay');

test('replay seek: jumps to a position and skips the samples before it', () => {
    const samples = [];
    for (let t = 0; t <= 20000; t += 100) samples.push(['c', t, t / 20000]);
    const src = new ReplaySource({ version: 1, samples }, { loop: false });
    src.begin(1000);
    assert.strictEqual(src.poll(1500).length, 6);
    src.seek(5000, 10000);
    assert.strictEqual(src.position(5000), 10000);
    const out = src.poll(5000);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].t, 5000);
});
