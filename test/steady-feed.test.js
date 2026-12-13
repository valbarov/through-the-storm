// test/steady-feed.test.js — the worker pacer of the camera feed, run in Node with fakes.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { pacerWorker, rateFromMarks } = require('../src/steady-feed');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeVideoFrame {
    constructor(source, init) {
        this.source = source;
        this.format = init.format || 'held';
        this.timestamp = init.timestamp;
        // The pacer's pixel buffers take turns, so keep the first byte as it was at this moment.
        this.firstByte = source instanceof Uint8Array ? source[0] : null;
    }

    close() {}
}

/** A camera frame of 4x2 pixels whose pixels all have the value `shade`. */
function cameraFrame(shade, { canCopy = true } = {}) {
    return {
        shade,
        closed: false,
        visibleRect: { width: 4, height: 2 },
        allocationSize() {
            if (!canCopy) throw new TypeError('format not supported');
            return 32;
        },
        async copyTo(buffer) {
            buffer.fill(shade);
            return [{ offset: 0, stride: 16 }];
        },
        close() {
            this.closed = true;
        },
    };
}

/** Start the pacer with fake streams. Returns { push(frame), written, messages, stop() }. */
function startPacer({ frameMs = 5, maxRepeatMs = 1000 } = {}) {
    const waiting = [];
    const queued = [];
    const written = [];
    const messages = [];
    const self = { postMessage: (m) => messages.push(m), onmessage: null };
    globalThis.self = self;
    globalThis.VideoFrame = FakeVideoFrame;
    pacerWorker();
    const readable = {
        getReader: () => ({
            read: () => (queued.length ? Promise.resolve({ value: queued.shift(), done: false }) : new Promise((resolve) => waiting.push(resolve))),
            cancel() {
                for (const resolve of waiting.splice(0)) resolve({ done: true });
            },
        }),
    };
    const writable = {
        getWriter: () => ({
            write: (frame) => {
                written.push(frame);
                return Promise.resolve();
            },
            close() {},
        }),
    };
    self.onmessage({ data: { kind: 'start', readable, writable, frameMs, maxRepeatMs } });
    return {
        written,
        messages,
        push(frame) {
            const resolve = waiting.shift();
            if (resolve) resolve({ value: frame, done: false });
            else queued.push(frame);
        },
        stop: () => self.onmessage({ data: { kind: 'stop' } }),
    };
}

test('the pacer repeats the newest picture on its own clock, with rising time stamps', async () => {
    const p = startPacer();
    const first = cameraFrame(10);
    p.push(first);
    await sleep(60);
    const second = cameraFrame(20);
    p.push(second);
    await sleep(60);
    p.stop();
    // (Windows timers tick about every 16 ms, so the count is well under 120 ms / 5 ms.)
    assert.ok(p.written.length >= 4, `two camera pictures became ${p.written.length} feed frames`);
    assert.ok(p.written.every((f) => f.format === 'RGBA'), 'frames are made from copied pixels');
    assert.ok(first.closed && second.closed, 'camera frames are given back at once');
    for (let i = 1; i < p.written.length; i++) assert.ok(p.written[i].timestamp > p.written[i - 1].timestamp, 'time stamps rise');
    assert.strictEqual(p.written[0].firstByte, 10);
    assert.strictEqual(p.written[p.written.length - 1].firstByte, 20, 'the newest picture is the one sent');
    assert.ok(p.messages.some((m) => m.kind === 'stopped'));
    assert.ok(!p.messages.some((m) => m.kind === 'error'));
});

test('the pacer holds the camera frame when pixels cannot be copied', async () => {
    const p = startPacer();
    const first = cameraFrame(1, { canCopy: false });
    p.push(first);
    await sleep(40);
    assert.ok(p.written.length >= 2);
    assert.ok(p.written.every((f) => f.source === first), 'frames come from the held camera frame');
    assert.strictEqual(first.closed, false, 'the held frame stays open while it is the newest');
    const second = cameraFrame(2, { canCopy: false });
    p.push(second);
    await sleep(40);
    assert.strictEqual(first.closed, true, 'the older frame is closed when a new one comes');
    assert.strictEqual(p.written[p.written.length - 1].source, second);
    p.stop();
    assert.strictEqual(second.closed, true, 'stop closes the held frame');
});

test('the pacer stops repeating when the camera stalls', async () => {
    const p = startPacer({ frameMs: 5, maxRepeatMs: 40 });
    p.push(cameraFrame(5));
    await sleep(120);
    const count = p.written.length;
    await sleep(60);
    p.stop();
    assert.ok(count >= 1 && count <= 12, `sent ${count} frames in the 40 ms the picture was fresh`);
    assert.strictEqual(p.written.length, count, 'no frames after the picture got old');
});

test('rateFromMarks gives frames per second over the last two seconds', () => {
    const marks = [];
    for (let i = 0; i <= 20; i++) marks.push({ t: i * 250, pictures: i * 5, sent: Math.round(i * 7.5) });
    assert.strictEqual(rateFromMarks(marks, 'pictures', 5000), 20);
    assert.strictEqual(rateFromMarks(marks, 'sent', 5000), 30);
    assert.strictEqual(rateFromMarks(marks, 'sent', 6500), 0, 'no news for over a second counts as stopped');
    assert.strictEqual(rateFromMarks([], 'sent', 0), 0);
});
