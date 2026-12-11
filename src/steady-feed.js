// src/steady-feed.js — a steady 30 fps copy of the camera for the SDK.
//
// Why: in dim light a laptop camera drops to about 20 fps, and the SDK then fails with
// "processing failed" after a few seconds (Round 1 testing). Here the camera plays in a hidden
// <video>; a timer draws the newest picture onto a canvas 30 times a second and pushes one frame
// with canvas.captureStream(0) + track.requestFrame(). A picture is repeated only while it is
// younger than MAX_REPEAT_MS: when the camera stalls, the SDK sees the gap, so the session
// watchdog still notices.
// (Playtest 3 log: the laptop camera gave 19.8 pictures/s indoors. Forwarding pictures as they
// came, with only a gap filler, gave the SDK ~24 fps and kFrameRateTooLow all the time; the
// fixed 30 fps output is what keeps the SDK happy.)

'use strict';

const FPS = 30;
const MAX_REPEAT_MS = 1000;

class SteadyFeed {
    /** @param {MediaStream} cameraStream */
    constructor(cameraStream, { fps = FPS, maxRepeatMs = MAX_REPEAT_MS } = {}) {
        const track = cameraStream.getVideoTracks()[0];
        const s = (track && track.getSettings && track.getSettings()) || {};
        this.width = s.width || 1280;
        this.height = s.height || 720;
        this.maxRepeatMs = maxRepeatMs;
        this.frameMs = 1000 / fps;
        this.lastSentAt = 0;
        this.pictureTimes = [];
        this.sentTimes = [];
        this.lastPictureAt = 0;
        this.stats = { pictures: 0, sent: 0 };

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

        this.watchPictures();
        this.timer = setInterval(() => this.tick(), 1000 / fps);
    }

    /** Note the time of each new camera picture. */
    watchPictures() {
        const v = this.video;
        if (typeof v.requestVideoFrameCallback === 'function') {
            const onFrame = () => {
                if (!this.timer) return;
                this.lastPictureAt = performance.now();
                this.stats.pictures++;
                this.pictureTimes.push(this.lastPictureAt);
                if (this.pictureTimes.length > 60) this.pictureTimes.shift();
                v.requestVideoFrameCallback(onFrame);
            };
            v.requestVideoFrameCallback(onFrame);
        } else {
            this.lastPictureAt = performance.now(); // no frame callback: assume live
            this.noCallback = true;
        }
    }

    /** Pictures per second the camera itself delivers (last 2 s), or null when unknown. */
    cameraFps(now = performance.now()) {
        if (this.noCallback) return null;
        const recent = this.pictureTimes.filter((t) => now - t <= 2000);
        return recent.length / 2;
    }

    /** Frames per second this feed actually sent to the SDK (last 2 s). */
    sentFps(now = performance.now()) {
        return this.sentTimes.filter((t) => now - t <= 2000).length / 2;
    }

    tick() {
        const now = performance.now();
        if (this.noCallback && this.video.readyState >= 2) this.lastPictureAt = now;
        if (!this.lastPictureAt || now - this.lastPictureAt > this.maxRepeatMs) return; // camera stalled
        if (this.video.readyState < 2) return;
        this.ctx.drawImage(this.video, 0, 0, this.width, this.height);
        if (typeof this.track.requestFrame === 'function') this.track.requestFrame();
        this.lastSentAt = now;
        this.stats.sent++;
        this.sentTimes.push(now);
        if (this.sentTimes.length > 90) this.sentTimes.shift();
    }

    stop() {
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

module.exports = { SteadyFeed };
