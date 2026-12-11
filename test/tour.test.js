'use strict';

// The guided tour (made-up signals) must show each feature at its scripted moment, through the
// real processor and storm model.

const test = require('node:test');
const assert = require('node:assert');
const { runTour, at, maxIn, minIn } = require('../tools/check-tour');
const { buildTour } = require('../tools/make-tour');

const tour = buildTour();
const log = runTour({ tour, seed: 3 });

test('tour: calm baseline from the 10 s check-in', () => {
    assert.ok(Math.abs(log.baseline.breathRate - 12) < 1.5, `rate ${log.baseline.breathRate}`);
    assert.ok(Math.abs(log.baseline.pulse - 70) < 3, `pulse ${log.baseline.pulse}`);
});

test('tour: looking left then right turns the ship both ways', () => {
    assert.ok(at(log.steer, 10) < -0.6, `steer at 10 s ${at(log.steer, 10)}`);
    assert.ok(at(log.steer, 16) > 0.6, `steer at 16 s ${at(log.steer, 16)}`);
});

test('tour: exactly the two scripted sharp breaths make gusts', () => {
    assert.deepStrictEqual(log.gusts.map(Math.round), [55, 61]);
});

test('tour: fast breathing raises the wind, slow breathing drops it', () => {
    assert.ok(maxIn(log.breathT, 35, 55) > 0.6);
    assert.ok(minIn(log.breathT, 85, 110) < 0.25);
});

test('tour: the pulse demo raises the waves', () => {
    assert.ok(minIn(log.pulseT, 60, 85) < 0.2);
    assert.ok(maxIn(log.pulseT, 100, 125) > 0.55);
});

test('tour: in step with the guide only in the guide part, and the storm ends', () => {
    assert.ok(maxIn(log.sync, 20, 110) < 0.5, `early sync ${maxIn(log.sync, 20, 110)}`);
    assert.ok(at(log.sync, 130) > 0.7, `sync at 130 s ${at(log.sync, 130)}`);
    assert.ok(log.endingAt > 150 && log.endingAt < 240, `ending at ${log.endingAt}`);
});

test('tour: captions are in time order and end with the calm sea', () => {
    const timed = tour.tour.captions.filter((c) => Number.isFinite(c.at)).map((c) => c.at);
    assert.deepStrictEqual(timed, [...timed].sort((a, b) => a - b));
    assert.strictEqual(tour.tour.captions[tour.tour.captions.length - 1].on, 'ending');
});
