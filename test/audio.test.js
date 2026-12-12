'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { mixLevels, rogueNear, VOLUMES, BowSplash } = require('../src/audio');

test('sound mix: a rough storm is loud with rain and wind; the calm sea is quiet with birds and no tone', () => {
    const storm = mixLevels({ screen: 'voyage', phase: 'storm', S: 1, wind: 0.9, waves: 0.9 });
    const calm = mixLevels({ screen: 'voyage', phase: 'ending', S: 0, wind: 0.05, waves: 0.05, ending: 0.8 });
    assert.ok(storm.rain > 0.25 && storm.wind > 0.25 && storm.sea > 0.3);
    assert.ok(calm.rain < 0.05 && calm.wind < 0.05);
    assert.ok(calm.birds > 0.5);
    assert.ok(!('pad' in calm) && !('pad' in storm), 'no steady chord (removed: monotonous)');
});

test('sound mix: wind follows the wind (breathing), sea follows the waves (pulse)', () => {
    const a = mixLevels({ screen: 'voyage', phase: 'storm', S: 0.6, wind: 0.2, waves: 0.8 });
    const b = mixLevels({ screen: 'voyage', phase: 'storm', S: 0.6, wind: 0.8, waves: 0.2 });
    assert.ok(b.wind > a.wind && b.windFreq > a.windFreq && b.howl > a.howl);
    assert.ok(a.sea > b.sea);
});

test('sound mix: no guide sound; paused play is ducked', () => {
    const on = mixLevels({ screen: 'voyage', phase: 'storm', S: 1, wind: 0.5, waves: 0.5, guide: 0.8 });
    assert.ok(!('guide' in on) && !('guideInhale' in on));
    assert.ok(mixLevels({ screen: 'voyage', phase: 'storm', S: 1, paused: true }).duck < 0.5);
});

test('bow wash: louder with speed and rough seas, fades as the ship sails away, none in menus', () => {
    const m = (o) => mixLevels({ screen: 'voyage', phase: 'storm', S: 1, wind: 0.5, waves: 0.5, speed: 9, ...o });
    assert.ok(m({ waves: 0.9 }).bow > m({ waves: 0.1 }).bow);
    assert.ok(m({ speed: 40 }).bow > m({ speed: 9 }).bow);
    assert.ok(m({ phase: 'ending', ending: 0.5, speed: 60, bow: { near: 0 } }).bow === 0);
    assert.strictEqual(mixLevels({ screen: 'menu' }).bow, 0);
    // Splashes only from the storm's bow motion, not while paused.
    assert.strictEqual(m({ paused: true, bow: { vy: -8 } }).bowVy, 0);
    assert.strictEqual(m({ bow: { vy: -8 } }).bowVy, -8);
});

test('bow splash: when a fast drop stops, stronger for faster drops; small bobs and quick repeats make none', () => {
    const feed = (d, vys, t0 = 0) => vys.map((vy, i) => d.feed(vy, t0 + i / 30));
    const d = new BowSplash();
    const out = feed(d, [-1, -6, -9, -4, 0.5, 2]);
    assert.strictEqual(out.filter((x) => x > 0).length, 1);
    assert.ok(out[4] > 0, 'splash when the bow stops going down');
    const weak = feed(new BowSplash(), [-4, 1])[1];
    const strong = feed(new BowSplash(), [-10, 1])[1];
    assert.ok(strong > weak && weak > 0 && strong <= 1);
    assert.deepStrictEqual(feed(new BowSplash(), [-1, -1.8, 1]), [0, 0, 0]);
    // A second drop right after: no splash (cool-down); later: a splash.
    assert.strictEqual(feed(d, [-9, 1], 0.5)[1], 0);
    assert.ok(feed(d, [-9, 1], 5)[1] > 0);
    assert.strictEqual(d.feed(NaN, 9), 0);
});

test('rogue wave warning: louder as it nears, panned to its side', () => {
    const v = (z, x) => ({ ship: { x: 0, z: 0 }, hazards: [{ type: 'wave', x, z, halfWidth: 9 }] });
    const far = rogueNear(v(70, -10));
    const near = rogueNear(v(10, -10));
    assert.ok(near.near > far.near);
    assert.ok(near.pan < 0);
    assert.strictEqual(rogueNear(v(120, 0)), null);
    assert.ok(mixLevels({ screen: 'voyage', phase: 'storm', S: 1, rogue: near }).roar > mixLevels({ screen: 'voyage', phase: 'storm', S: 1, rogue: far }).roar);
});

test('volume steps', () => {
    assert.deepStrictEqual(Object.keys(VOLUMES), ['off', 'low', 'normal', 'high']);
    assert.strictEqual(VOLUMES.off, 0);
});
