// src/sdk-source.js — the live signal source: camera + SmartSpectra session -> samples
// (the format in src/processor.js).
//
// - The game owns the camera stream; the SDK gets a steady 30 fps copy made in a worker
//   (src/steady-feed.js).
// - Watchdog: a frame gap of ~2 s or error 8 "processing failed" leaves the SDK session dead
//   with no event (Round 1). No output for STALL_MS, a retryable error, or the error status
//   rebuilds the session (same camera stream), with back-off.
// - SDK timestamps are Unix-epoch microseconds (SDK 3.5.0); chest samples are moved onto the
//   page clock so breath slopes use the real sample spacing.
// - Telemetry is off unless the player ticked the box on the consent screen.

'use strict';

const { SteadyFeed } = require('./steady-feed');
const { gazeFromLandmarks } = require('./gaze');

const CAMERA = { video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' }, audio: false };
const STOP_TIMEOUT_MS = 4000;
const STARTUP_SILENCE_MS = 8000;
const STALL_MS = 3000;
const MIN_GAP_MS = 1000;
const MAX_GAP_MS = 10000;
const GOOD_SESSION_MS = 30000;
const TICK_MS = 250;
const READ_BUFFER_FRAMES = 4; // waiting frames for the SDK's reader (about 130 ms of busy page)

let mod = null;
function sdk() {
    if (mod) return mod;
    const renderer = require('@smartspectra/node-sdk/renderer');
    const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
    const names = (codes) => Object.fromEntries(Object.entries(codes).map(([k, v]) => [v, k]));
    mod = {
        SDK: renderer.SmartSpectraSDK,
        version: renderer.SmartSpectraSDK.version,
        decodeMetrics,
        MetricType: renderer.MetricType,
        okCode: renderer.ValidationCode.kOk,
        errorStatus: renderer.ProcessingStatus.kError,
        validationNames: names(renderer.ValidationCode),
    };
    return mod;
}

function tsMs(ts) {
    if (ts == null) return null;
    let n;
    if (typeof ts === 'number') n = ts;
    else if (typeof ts === 'bigint') n = Number(ts);
    else if (typeof ts.toNumber === 'function') n = ts.toNumber();
    else n = Number(ts);
    if (!Number.isFinite(n)) return null;
    const ms = n / 1000;
    return ms > 1e12 ? ms - performance.timeOrigin : ms;
}

function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The SDK reads the frames on the page, with a MediaStreamTrackProcessor it makes in start().
 * By default that reader holds one waiting frame: each time the page is busy for longer than a
 * frame (a slow scene draw, a pause of the browser), a frame is lost, and a few lost frames a
 * second bring the SDK under its 25 frames/s limit (kFrameRateTooLow). While the SDK starts,
 * its reader gets room for a few frames: after a busy moment it catches up, and the frames keep
 * their own time stamps. Call the returned function to put the browser's own class back.
 */
function roomForWaitingFrames(frames = READ_BUFFER_FRAMES) {
    const Original = globalThis.MediaStreamTrackProcessor;
    if (typeof Original !== 'function') return () => {};
    class Roomy extends Original {
        constructor(init) {
            super({ maxBufferSize: frames, ...init });
        }
    }
    globalThis.MediaStreamTrackProcessor = Roomy;
    return () => {
        if (globalThis.MediaStreamTrackProcessor === Roomy) globalThis.MediaStreamTrackProcessor = Original;
    };
}

/** Friendly text for SDK validation codes the player can fix. */
const HINTS = {
    kChestNotVisible: 'Sit back a little so the camera sees your shoulders and upper chest.',
    kNoFaceFound: 'The camera cannot see your face.',
    kMultipleFacesFound: 'Only one person in front of the camera, please.',
    kFaceNotCentered: 'Move so your face is in the middle of the camera view.',
    kFaceSizeOutOfRange: 'Move a little closer to or further from the camera.',
    kFaceTooClose: 'Move back a little.',
    kFaceTooFar: 'Move a little closer.',
    kFaceTooHigh: 'Move down a little, or tilt the screen up.',
    kFaceTooLow: 'Move up a little, or tilt the screen down.',
    kFaceNotForward: 'Face the screen.',
    kTooDark: 'It is too dark. Turn on a light in front of you.',
    kTooBright: 'There is too much light. Avoid a bright window behind or in front of you.',
    kFrameRateTooLow: 'The camera pictures come too slowly. The game lowers its graphics; more light also helps.',
    kExcessiveMotion: 'Hold still for a moment.',
    kCameraTuning: 'The camera is adjusting…',
};

class SdkSource {
    /**
     * options: { apiKey, usePulse, telemetry, onSample(sample), onStream(stream), onLog(text),
     *   onLandmarks(points, frameW, frameH, now) } — onLandmarks gets the newest face points for
     *   the "Hide my face" view only; they are not samples, so they are never recorded.
     */
    constructor({ apiKey, usePulse = false, telemetry = false, onSample, onStream, onLog, onLandmarks }) {
        this.onLandmarks = onLandmarks || null;
        this.apiKey = apiKey;
        this.usePulse = usePulse;
        this.telemetry = telemetry;
        this.onSample = onSample || (() => {});
        this.onStream = onStream || (() => {});
        this.log = onLog || ((t) => console.log('[sdk]', t));
        this.sdk = null;
        this.stream = null;
        this.feed = null;
        this.active = false;
        this.live = false;
        this.restarting = false;
        this.restarts = 0;
        this.gapMs = MIN_GAP_MS;
        this.lastOutput = null;
        this.sessionStart = 0;
        this.failure = null;
        this.fatal = null;
        this.gates = {};
        this.frames = { taken: 0, refused: 0 };
        this.chain = Promise.resolve();
        this.ticker = null;
    }

    static version() {
        return sdk().version;
    }

    serial(step) {
        const run = this.chain.then(step);
        this.chain = run.catch(() => {});
        return run;
    }

    start() {
        this.active = true;
        if (!this.ticker) this.ticker = setInterval(() => this.watchdog(), TICK_MS);
        return this.serial(() => this.open());
    }

    stop() {
        this.active = false;
        if (this.ticker) clearInterval(this.ticker);
        this.ticker = null;
        return this.serial(async () => {
            await this.close();
            this.releaseCamera();
        });
    }

    async ensureCamera() {
        if (this.stream && this.stream.getVideoTracks().some((t) => t.readyState === 'live')) return;
        this.releaseCamera();
        const stream = await navigator.mediaDevices.getUserMedia(CAMERA);
        this.stream = stream;
        const track = stream.getVideoTracks()[0];
        const s = track.getSettings ? track.getSettings() : {};
        this.frameWidth = s.width || 1280;
        this.frameHeight = s.height || 720;
        track.addEventListener('ended', () => {
            if (this.stream === stream) this.failure = this.failure || 'camera track ended';
        });
        try {
            this.feed = new SteadyFeed(stream);
        } catch (err) {
            this.feed = null;
            this.log(`steady feed unavailable, the SDK gets the camera as it is (${err.message || err})`);
        }
        this.onStream(stream);
    }

    releaseCamera() {
        if (this.feed) this.feed.stop();
        this.feed = null;
        if (this.stream) for (const t of this.stream.getTracks()) t.stop();
        this.stream = null;
    }

    async open() {
        const m = sdk();
        const names = ['CHEST_BREATHING', 'BREATHING_RATE', 'FACE_LANDMARKS', 'TALKING'];
        if (this.usePulse) names.push('PULSE_RATE');
        const requestedMetrics = names.map((n) => m.MetricType[n]).filter((v) => v !== undefined);
        const s = new m.SDK({ apiKey: this.apiKey, requestedMetrics, enableAccumulatedOutput: false, enableTelemetry: Boolean(this.telemetry) });
        this.sdk = s;
        this.live = false;
        this.failure = null;
        this.lastOutput = null;
        this.gates = {};
        const guard = (fn) => (...args) => {
            if (s !== this.sdk) return;
            try {
                fn(...args);
            } catch (err) {
                console.error('[sdk] event handling failed:', err);
            }
        };
        s.on('processingStatus', guard((status) => {
            if (status === m.errorStatus && !this.fatal) this.failure = this.failure || 'SDK error status';
        }));
        s.on('validationStatus', guard((code, _ts, hint) => {
            this.lastOutput = performance.now();
            const name = m.validationNames[code] || `Code(${code})`;
            this.onSample({ k: 'valid', t: this.lastOutput, ok: code === m.okCode, name, hint: HINTS[name] || hint || '' });
        }));
        s.on('metrics', guard((buf) => {
            const now = performance.now();
            this.lastOutput = now;
            this.ingest(m.decodeMetrics(buf), now);
        }));
        s.on('error', guard((code, message, retryable) => {
            this.log(`SDK error ${code}: ${message}${retryable ? '' : ' (not retryable)'}`);
            if (retryable) this.failure = this.failure || `error ${code}`;
            else this.fatal = { code, message };
        }));
        // Frames the SDK core took / refused (per frame the page read back for it): for the log.
        s.on('frameSentThrough', guard((sent) => {
            if (sent) this.frames.taken++;
            else this.frames.refused++;
        }));
        try {
            await this.ensureCamera();
            if (this.feed && this.feed.failed && this.stream) {
                // The worker feed died: go on with the page-timer feed (same camera stream).
                this.log(`worker feed failed (${this.feed.failed}); using the page-timer feed`);
                this.feed.stop();
                this.feed = new SteadyFeed(this.stream, { mode: 'canvas' });
            }
            s.useMediaStream(this.feed ? this.feed.stream : this.stream);
            const restore = SdkSource.readBuffer > 1 ? roomForWaitingFrames(SdkSource.readBuffer) : () => {};
            try {
                await s.start();
            } finally {
                restore();
            }
        } catch (err) {
            if (this.sdk === s) this.sdk = null;
            try {
                s.destroy();
            } catch {
                // ignore
            }
            throw err;
        }
        this.live = true;
        this.sessionStart = performance.now();
    }

    async close() {
        const s = this.sdk;
        this.sdk = null;
        this.live = false;
        if (!s) return;
        try {
            await withTimeout(s.stop(), STOP_TIMEOUT_MS, 'SDK stop');
        } catch (err) {
            console.warn('[sdk] stop failed:', err);
        }
        try {
            s.destroy();
        } catch (err) {
            console.warn('[sdk] destroy failed:', err);
        }
    }

    /** New samples of a list (timestamps newer than the last one seen for `key`). */
    fresh(list, key) {
        const out = [];
        for (const s of list || []) {
            const t = tsMs(s.timestamp);
            if (t == null) continue;
            if (this.gates[key] != null && t <= this.gates[key]) continue;
            this.gates[key] = t;
            out.push({ s, t });
        }
        return out;
    }

    ingest(m, now) {
        const face = m.face || {};
        const breathing = m.breathing || {};
        const cardio = m.cardio || {};
        let newest = null;
        for (const { s } of this.fresh(face.landmarks, 'landmarks')) {
            const gz = gazeFromLandmarks(s.value || [], this.frameWidth, this.frameHeight);
            if (gz) this.onSample({ k: 'gaze', t: now, raw: gz.raw, open: gz.open, head: gz.head });
            newest = s.value;
        }
        if (newest && this.onLandmarks) this.onLandmarks(newest, this.frameWidth, this.frameHeight, now);
        for (const { s, t } of this.fresh(breathing.upperTrace, 'chest')) {
            const v = Number(s.value);
            if (Number.isFinite(v)) this.onSample({ k: 'chest', t, v });
        }
        for (const { s } of this.fresh(breathing.rate, 'rate')) {
            this.onSample({ k: 'rate', t: now, v: Number(s.value), stable: Boolean(s.stable) });
        }
        if (this.usePulse) {
            for (const { s } of this.fresh(cardio.pulseRate, 'pulse')) {
                this.onSample({ k: 'pulse', t: now, v: Number(s.value), stable: Boolean(s.stable) });
            }
        }
        const talk = this.fresh(face.talking, 'talking');
        if (talk.length) this.onSample({ k: 'talk', t: now, on: Boolean(talk[talk.length - 1].s.detected) });
    }

    watchdog() {
        if (!this.active || this.restarting || !this.live) return;
        const now = performance.now();
        if (now - this.sessionStart > GOOD_SESSION_MS) this.gapMs = MIN_GAP_MS;
        if (now - this.sessionStart < this.gapMs) return;
        let reason = this.failure;
        if (!reason && this.feed && this.feed.failed) reason = 'camera feed failed';
        if (!reason && this.lastOutput == null && now - this.sessionStart > STARTUP_SILENCE_MS) reason = 'no SDK output after start';
        if (!reason && this.lastOutput != null && now - this.lastOutput > STALL_MS) reason = 'SDK output stopped';
        if (!reason || this.fatal) return;
        this.restarting = true;
        this.restarts++;
        this.gapMs = Math.min(MAX_GAP_MS, this.gapMs * 2);
        this.log(`restarting the SDK session: ${reason}`);
        this.serial(async () => {
            if (!this.active) return;
            await this.close();
            if (this.active) await this.open();
        })
            .catch((err) => {
                this.log(`restart failed: ${err.message || err}`);
                this.live = true;
                this.sessionStart = performance.now();
                this.failure = 'restart failed';
            })
            .finally(() => {
                this.restarting = false;
            });
    }
}

SdkSource.readBuffer = READ_BUFFER_FRAMES; // benches may set 1 (the browser's default)

module.exports = { SdkSource, HINTS, roomForWaitingFrames };
