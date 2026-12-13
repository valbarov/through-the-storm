// src/steady-feed.js — a steady 30 fps copy of the camera for the SDK.
//
// Why: in dim light a laptop camera drops to about 20 fps, and the SDK then reports
// kFrameRateTooLow (the game pauses with "The camera is too slow") and may fail with
// "processing failed". The SDK gets this feed, not the camera: every 1/30 s it holds the newest
// camera picture again, with a new time stamp.
//
// Two ways to make the feed:
//
// - 'worker' (normal): a Worker reads the camera track (MediaStreamTrackProcessor) and writes to
//   a MediaStreamTrackGenerator on its own clock. The page does no work per frame, so a busy
//   page (the 3D scene, the SDK's own frame reader) cannot slow the feed down. The worker also
//   copies each camera picture to plain RGBA memory, so the SDK's reader on the page has no
//   GPU read-back to do. Smoke check with the real SDK and a 20 fps test camera
//   (`--smoke --show --smoke-feed=sdk`): the SDK took 30.0 frames/s; with held camera frames
//   28, with the page-timer feed 27. With a busy page (60 ms block every 10th frame): 29.9
//   (with the reader buffer in sdk-source.js) against 19.4 for the page-timer feed.
// - 'canvas' (fallback, when the browser lacks those APIs or the worker fails): a page timer
//   draws the camera <video> onto a canvas and pushes one frame with captureStream(0) +
//   requestFrame(). The timer runs on the page, so the feed follows the game's frame rate:
//   playtest 5 log (dim room, integrated GPU): camera 19/s, game 26 fps, feed only 25-27/s,
//   and the SDK said kFrameRateTooLow again and again. That is why the worker came.
//
// A picture is repeated only while it is younger than maxRepeatMs: when the camera stalls, the
// SDK sees the gap, so the session watchdog still notices.

'use strict';

const FPS = 30;
const MAX_REPEAT_MS = 1000;
const RATE_WINDOW_MS = 2000;
const MARK_MS = 250;

/**
 * The pacer. This function is the whole source of the Worker (see workerUrl), so it may use
 * only what is inside its own body.
 */
function pacerWorker() {
    // The newest camera picture. Normally a copy of its pixels (RGBA, plain memory): the camera
    // frame is given back at once, and the SDK's reader on the page gets frames that cost it no
    // GPU read-back. If this browser cannot copy that way, the camera frame itself is held.
    let newest = null;      // held camera VideoFrame (owned here), "hold" way only
    let shot = null;        // { pixels, width, height }, "copy" way only
    let copyWay = null;     // null = not tried yet, true = works, false = hold frames
    let newestAt = 0;
    let lastStamp = -1;
    let busy = false;       // a write is still pending
    let stopped = false;
    let pictures = 0;
    let sent = 0;
    let reader = null;
    let writer = null;
    let clock = null;
    let reporter = null;

    const drop = () => {
        if (newest) {
            try {
                newest.close();
            } catch {
                // already closed
            }
        }
        newest = null;
    };

    const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(clock);
        clearInterval(reporter);
        try {
            if (reader) reader.cancel();
        } catch {
            // already closed
        }
        try {
            if (writer) writer.close();
        } catch {
            // already closed
        }
        drop();
        shot = null;
        self.postMessage({ kind: 'stopped' });
    };

    const fail = (err) => {
        if (stopped) return;
        self.postMessage({ kind: 'error', message: String((err && err.message) || err) });
        stop();
    };

    /** Copy the frame's pixels into `shot`; false when this browser or frame cannot do it. */
    async function copyPixels(frame, spare) {
        const rect = frame.visibleRect;
        const width = rect.width;
        const height = rect.height;
        const options = { format: 'RGBA', colorSpace: 'srgb' };
        if (frame.allocationSize(options) !== width * height * 4) return false;
        const pixels = spare && spare.byteLength === width * height * 4 ? spare : new Uint8Array(width * height * 4);
        const layout = await frame.copyTo(pixels, options);
        if (layout.length !== 1 || layout[0].offset !== 0 || layout[0].stride !== width * 4) return false;
        shot = { pixels, width, height };
        return true;
    }

    async function readCamera() {
        let spare = null; // the pixel buffer not in use (two buffers take turns)
        while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            if (stopped) {
                value.close();
                break;
            }
            if (copyWay !== false) {
                const before = shot;
                let ok = false;
                try {
                    ok = await copyPixels(value, spare);
                } catch {
                    ok = false;
                }
                if (ok) {
                    copyWay = true;
                    spare = before ? before.pixels : null;
                    value.close();
                } else if (copyWay) {
                    value.close(); // one bad frame: keep the last picture
                    continue;
                } else {
                    copyWay = false;
                }
            }
            if (copyWay === false) {
                drop();
                newest = value;
            }
            newestAt = performance.now();
            pictures++;
        }
    }

    /** A new frame of the newest picture with this time stamp, or null when there is none. */
    function frameAt(stamp) {
        if (shot) return new VideoFrame(shot.pixels, { format: 'RGBA', codedWidth: shot.width, codedHeight: shot.height, timestamp: stamp });
        if (newest) return new VideoFrame(newest, { timestamp: stamp });
        return null;
    }

    function start({ readable, writable, frameMs, maxRepeatMs }) {
        reader = readable.getReader();
        writer = writable.getWriter();
        readCamera().catch(fail);
        let due = performance.now() + frameMs;
        const tick = () => {
            if (stopped) return;
            const now = performance.now();
            if ((shot || newest) && now - newestAt <= maxRepeatMs && !busy) {
                let stamp = Math.round(now * 1000); // microseconds, always rising
                if (stamp <= lastStamp) stamp = lastStamp + 1;
                lastStamp = stamp;
                let copy = null;
                try {
                    copy = frameAt(stamp);
                } catch (err) {
                    return fail(err);
                }
                busy = true;
                sent++;
                writer.write(copy).then(
                    () => {
                        busy = false;
                    },
                    (err) => {
                        busy = false;
                        try {
                            copy.close();
                        } catch {
                            // already closed
                        }
                        fail(err);
                    },
                );
            }
            // Fixed grid: a late tick skips the missed slots, it does not send a burst.
            due += frameMs;
            if (due <= now) due = now + frameMs;
            clock = setTimeout(tick, Math.max(0, due - performance.now()));
        };
        clock = setTimeout(tick, frameMs);
        reporter = setInterval(() => self.postMessage({ kind: 'stats', pictures, sent, way: copyWay === null ? '' : copyWay ? 'copy' : 'hold' }), 250);
    }

    self.onmessage = (e) => {
        const m = e.data || {};
        try {
            if (m.kind === 'start') start(m);
            else if (m.kind === 'stop') stop();
        } catch (err) {
            fail(err);
        }
    };
}

function workerSupported() {
    const g = globalThis;
    return ['MediaStreamTrackProcessor', 'MediaStreamTrackGenerator', 'VideoFrame', 'Worker', 'Blob', 'MediaStream'].every((n) => typeof g[n] === 'function');
}

/** Frames per second of `key` over the last RATE_WINDOW_MS of marks ({ t, pictures, sent }). */
function rateFromMarks(marks, key, now, windowMs = RATE_WINDOW_MS) {
    if (marks.length < 2) return 0;
    const last = marks[marks.length - 1];
    if (now - last.t > 1000) return 0; // no news for a second: stopped
    let first = last;
    for (let i = marks.length - 2; i >= 0 && last.t - marks[i].t <= windowMs; i--) first = marks[i];
    if (first === last) return 0;
    return Math.round(((last[key] - first[key]) / (last.t - first.t)) * 10000) / 10;
}

class SteadyFeed {
    /**
     * @param {MediaStream} cameraStream
     * @param {{ fps?: number, maxRepeatMs?: number, mode?: 'auto' | 'canvas' }} [options]
     */
    constructor(cameraStream, { fps = FPS, maxRepeatMs = MAX_REPEAT_MS, mode = SteadyFeed.defaultMode } = {}) {
        const track = cameraStream.getVideoTracks()[0];
        const s = (track && track.getSettings && track.getSettings()) || {};
        this.width = s.width || 1280;
        this.height = s.height || 720;
        this.fps = fps;
        this.maxRepeatMs = maxRepeatMs;
        this.stats = { pictures: 0, sent: 0 };
        this.marks = [];
        this.mode = null;
        this.failed = null;   // text when the worker died (the caller then builds a canvas feed)
        this.stopped = false;
        if (mode !== 'canvas' && track && workerSupported()) {
            try {
                this.startWorker(track);
            } catch (err) {
                console.warn('[feed] worker feed did not start, using the page timer:', err);
                this.stopWorker();
            }
        }
        if (!this.mode) this.startCanvas(cameraStream);
    }

    mark(now = performance.now()) {
        this.marks.push({ t: now, pictures: this.stats.pictures, sent: this.stats.sent });
        if (this.marks.length > 40) this.marks.shift();
    }

    // ---- worker feed ----

    startWorker(track) {
        this.input = track.clone(); // own clone: the preview keeps the camera track
        const processor = new MediaStreamTrackProcessor({ track: this.input });
        const generator = new MediaStreamTrackGenerator({ kind: 'video' });
        this.generator = generator;
        const url = URL.createObjectURL(new Blob([`(${pacerWorker.toString()})()`], { type: 'text/javascript' }));
        this.workerUrl = url;
        this.worker = new Worker(url);
        this.worker.onmessage = (e) => this.onWorker(e.data || {});
        this.worker.onerror = (e) => this.onWorker({ kind: 'error', message: (e && e.message) || 'worker error' });
        this.worker.postMessage(
            { kind: 'start', readable: processor.readable, writable: generator.writable, frameMs: 1000 / this.fps, maxRepeatMs: this.maxRepeatMs },
            [processor.readable, generator.writable],
        );
        this.track = generator;
        this.stream = new MediaStream([generator]);
        this.mode = 'worker';
    }

    onWorker(m) {
        if (m.kind === 'stats') {
            this.stats.pictures = m.pictures;
            this.stats.sent = m.sent;
            this.way = m.way || this.way; // 'copy' (pixels copied in the worker) or 'hold'
            this.mark();
        } else if (m.kind === 'error') {
            if (!this.stopped && !this.failed) {
                this.failed = m.message || 'worker error';
                console.warn('[feed] worker feed failed:', this.failed);
            }
        } else if (m.kind === 'stopped') {
            this.endWorker();
        }
    }

    endWorker() {
        if (this.worker) this.worker.terminate();
        this.worker = null;
        if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
        this.workerUrl = null;
    }

    stopWorker() {
        if (this.worker) {
            try {
                this.worker.postMessage({ kind: 'stop' }); // it closes its frames, then says 'stopped'
            } catch {
                // already gone
            }
            setTimeout(() => this.endWorker(), 500);
        }
        for (const t of [this.input, this.generator]) {
            try {
                if (t) t.stop();
            } catch {
                // already stopped
            }
        }
        this.input = null;
        this.generator = null;
    }

    // ---- canvas feed (fallback) ----

    startCanvas(cameraStream) {
        this.lastPictureAt = 0;
        this.video = document.createElement('video');
        this.video.muted = true;
        this.video.playsInline = true;
        this.video.srcObject = cameraStream;
        this.video.play().catch((err) => console.warn('[feed] camera video did not start:', err));

        this.canvas = document.createElement('canvas');
        this.canvas.width = this.width;
        this.canvas.height = this.height;
        this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
        this.stream = this.canvas.captureStream(0);
        this.track = this.stream.getVideoTracks()[0];
        this.mode = 'canvas';

        this.watchPictures();
        this.timer = setInterval(() => this.tick(), 1000 / this.fps);
    }

    /** Note the time of each new camera picture. */
    watchPictures() {
        const v = this.video;
        if (typeof v.requestVideoFrameCallback === 'function') {
            const onFrame = () => {
                if (!this.timer) return;
                this.lastPictureAt = performance.now();
                this.stats.pictures++;
                v.requestVideoFrameCallback(onFrame);
            };
            v.requestVideoFrameCallback(onFrame);
        } else {
            this.lastPictureAt = performance.now(); // no frame callback: assume live
            this.noCallback = true;
        }
    }

    tick() {
        const now = performance.now();
        const lastMark = this.marks[this.marks.length - 1];
        if (!lastMark || now - lastMark.t >= MARK_MS) this.mark(now);
        if (this.noCallback && this.video.readyState >= 2) this.lastPictureAt = now;
        if (!this.lastPictureAt || now - this.lastPictureAt > this.maxRepeatMs) return; // camera stalled
        if (this.video.readyState < 2) return;
        this.ctx.drawImage(this.video, 0, 0, this.width, this.height);
        if (typeof this.track.requestFrame === 'function') this.track.requestFrame();
        this.stats.sent++;
    }

    // ---- both ----

    /** Pictures per second the camera itself delivers (last 2 s), or null when unknown. */
    cameraFps(now = performance.now()) {
        if (this.noCallback) return null;
        return rateFromMarks(this.marks, 'pictures', now);
    }

    /** Frames per second this feed actually sent to the SDK (last 2 s). */
    sentFps(now = performance.now()) {
        return rateFromMarks(this.marks, 'sent', now);
    }

    stop() {
        this.stopped = true;
        if (this.mode === 'worker') return this.stopWorker();
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        try {
            this.track.stop();
        } catch {
            // already stopped
        }
        this.video.srcObject = null;
    }
}

SteadyFeed.defaultMode = 'auto'; // tests and benches may set 'canvas'

module.exports = { SteadyFeed, pacerWorker, rateFromMarks, workerSupported, FPS, MAX_REPEAT_MS };
