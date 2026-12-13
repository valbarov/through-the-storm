// src/game.js — the page: screens, the run flow and the frame loop (docs/DESIGN.md "Run flow").
//
// Modes: 'camera' (live SDK), 'sample' (replay file, labelled SAMPLE RECORDING), 'keyboard'.
// Control (setting): 'breath' (default: breathing in sails right, out sails left, along a
// breathing path; the eyes turn the wind) or 'eyes' (the eyes steer). The guided tour follows
// the setting: breath mode runs src/breath-tour.js (a made-up player made live), eye mode plays
// samples/tour.json. The recorded sample uses 'eyes'.
// Flow (camera): consent -> framing check -> gaze calibration -> calm check-in -> voyage ->
// ending -> logbook. Sample: consent -> check-in (from the file) -> voyage. Keyboard: straight
// to the voyage (arrows steer, [ and ] set the simulated tension, G = gust).
// The loop runs at most 30 fps: the SDK's frame work shares this thread.

'use strict';

const { SignalProcessor } = require('./processor');
const { SdkSource } = require('./sdk-source');
const { SteadyFeed } = require('./steady-feed');
const { ReplaySource, Recorder } = require('./replay');
const { BreathTourSource } = require('./breath-tour');
const { createVoyage, step, result, etaSeconds, autopilot, SETTINGS } = require('./storm');
const { SoundEngine, BowSplash, mixLevels, rogueNear, VOLUMES } = require('./audio');
const { drawFaceDots } = require('./face-dots');
const { guideValue } = require('./calm');
const { AMP_M } = require('./course');
const { Renderer } = require('./render3d');
const { makeFusedCalibration } = require('./gaze');

const FRAME_MS = 1000 / 30;
const FRAMING_OK_MS = 2000;
const CALIB_ORDER = ['C', 'L', 'R', 'C'];
const CALIB_STEP_MS = 3000;
const CALIB_SETTLE_MS = 900;
const CALIB_MIN_SAMPLES = 25;     // good gaze samples per dot (the SDK gives ~15-30 per second)
const CALIB_MAX_STEP_MS = 12000;
// Dots near the screen edges: a wide look gives a big, clean signal and a sure direction
// (playtest 4: dots at 25/75% gave an eye span of 0.008 of the eye width, below the noise; the
// steering came out reversed). Steering still turns fully at 25/75% (processor STEER_ZONE).
const CALIB_X = { L: '10%', C: '50%', R: '90%' };
const CALIB_SPREAD = 0.4;
const CALIB_MAX_NOISE = 0.35;   // mixed noise (calibration units) above this: try again
const CHECKIN_MS = 10000; // 30 s, then 15 s felt too long; missing values are learned in the voyage
// Breath mode check-in: after the 10 s of normal breathing, two cued breaths (2.5 s in, 2.5 s
// out) show which way the chest trace goes on this camera and how late it comes.
const CUE_PERIOD_MS = 5000;
const CUE_COUNT = 2;
const KB_BREATH_TAU_S = 1.1;      // keyboard breath: hold = breathe in, the level eases to +/-1.8
const INVALID_PAUSE_MS = 1000;
const RESUME_VALID_MS = 1000;
const LOOK_CENTRE_MS = 1500;
const SENSITIVITY = { low: 0.75, medium: 1, high: 1.35 };
const SETTINGS_KEY = 'tts.settings';
const CALIB_KEY = 'tts.calibration';
// Scene size in pixels (see Renderer.setPixelBudget). Bench, Intel integrated GPU, 2467x1545
// window: full size 31 ms/frame (GPU saturated, the SDK starved); 1.2 M pixels 6-12 ms.
const PIXEL_BUDGETS = [1200000, 800000, 500000];

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const G = {
    screen: 'consent',
    mode: null,
    settings: loadSettings(),
    apiKey: '',
    proc: null,
    source: null,        // SdkSource or ReplaySource
    sampleLabel: '',
    renderer: null,
    voyage: null,
    paused: null,        // null | { kind: 'framing' | 'eyes' | 'menu', since, okSince, centreSince }
    framing: { okSince: null },
    calib: null,         // { index, stepStart, raws: { L, C, R }, tries }
    checkin: null,       // { start }
    keys: new Set(),
    kb: { tension: 0.3, steer: 0, gust: false, sync: 0 },
    guideStart: null,    // keyboard mode: guide clock (camera/sample: the processor keeps it)
    recorder: null,
    lastFrame: 0,
    lastSteer: 0,
    baselineNote: '',
};

// ---- settings ------------------------------------------------------------------------------

function loadSettings() {
    const base = { control: 'breath', showPath: false, stormLength: 'normal', calmHelp: 'normal', sensitivity: 'medium', reducedMotion: false, showSignals: true, faceDots: false, guide: true, steerHead: true, usePulse: false, sound: 'normal' };
    try {
        return { ...base, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
    } catch {
        return base;
    }
}

function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(G.settings));
}

function bindSettings() {
    const map = [['setControl', 'control'], ['setLength', 'stormLength'], ['setHelp', 'calmHelp'], ['setSens', 'sensitivity'], ['setSound', 'sound']];
    for (const [id, key] of map) {
        $(id).value = G.settings[key];
        $(id).addEventListener('change', () => {
            G.settings[key] = $(id).value;
            saveSettings();
        });
    }
    $('setSound').addEventListener('change', () => applyVolume());
    $('setSignals').checked = G.settings.showSignals;
    $('setSignals').onchange = () => {
        G.settings.showSignals = $('setSignals').checked;
        saveSettings();
    };
    $('optPulse').checked = Boolean(G.settings.usePulse); // remembered; untick to stop
    $('optPulse').onchange = () => {
        G.settings.usePulse = $('optPulse').checked;
        saveSettings();
    };
    $('setHead').checked = G.settings.steerHead;
    $('setHead').onchange = () => {
        G.settings.steerHead = $('setHead').checked;
        saveSettings();
        sessionStorage.removeItem(CALIB_KEY); // calibrate again with the new choice
    };
    $('setPath').checked = G.settings.showPath;
    $('setPath').onchange = () => {
        G.settings.showPath = $('setPath').checked;
        saveSettings();
    };
    $('setGuide').checked = G.settings.guide;
    $('setGuide').onchange = () => {
        G.settings.guide = $('setGuide').checked;
        saveSettings();
    };
    $('setFaceDots').checked = Boolean(G.settings.faceDots);
    $('setFaceDots').onchange = () => {
        G.settings.faceDots = $('setFaceDots').checked;
        saveSettings();
        showCameraViews();
    };
    $('setReduced').checked = G.settings.reducedMotion;
    $('setReduced').addEventListener('change', () => {
        G.settings.reducedMotion = $('setReduced').checked;
        saveSettings();
        if (G.renderer) G.renderer.reducedMotion = G.settings.reducedMotion;
    });
}

// ---- sound ---------------------------------------------------------------------------------
// The audio starts on the first click or key (browsers allow sound only after a user action).

function startAudio() {
    if (G.audio || SMOKE) return;
    try {
        const ctx = new AudioContext({ latencyHint: 'playback' });
        G.audio = new SoundEngine(ctx);
        applyVolume();
    } catch (err) {
        console.warn('sound off:', err);
    }
}

function applyVolume() {
    if (!G.audio) return;
    const v = G.muted ? 0 : VOLUMES[G.settings.sound] ?? VOLUMES.normal;
    G.audio.setVolume(v);
    if (v > 0 && G.audio.ctx.state === 'suspended') G.audio.ctx.resume();
}

function soundState(now) {
    const v = G.voyage;
    const screen = G.screen === 'voyage' || G.screen === 'pause' ? G.screen : 'menu';
    if (!v || screen === 'menu') return { screen: 'menu' };
    return {
        screen: 'voyage',
        phase: v.phase,
        S: v.S,
        wind: v.wind,
        waves: v.waves,
        windDir: v.windDir,
        ending: v.phase === 'storm' ? 0 : Math.min(1, v.endingTime / 10),
        speed: v.ship.speed,
        bow: G.renderer && G.renderer.bowInfo ? G.renderer.bowInfo : null,
        paused: Boolean(G.paused),
        rogue: rogueNear(v),
    };
}

/** One-shot sounds for the storm's events. */
function soundEvent(e, v) {
    const a = G.audio;
    if (!a) return;
    const ship = v.ship;
    const pan = (x) => Math.max(-1, Math.min(1, (x - ship.x) / 25));
    if (e.type === 'strike') a.thunder(1 - Math.min(1, Math.hypot(e.x - ship.x, e.z - ship.z) / 60), pan(e.x));
    else if (e.type === 'lightningWarn') a.crackle(pan(e.x));
    else if (e.type === 'hit') a.hit(e.hazard);
    else if (e.type === 'pickup') a.pickup();
    else if (e.type === 'gust') a.gust(e.dir || 1);
}

// ---- screens -------------------------------------------------------------------------------

function show(name) {
    G.screen = name;
    if (name !== 'voyage' && name !== 'pause') hideCalmBanner();
    for (const el of document.querySelectorAll('.screen')) el.classList.toggle('on', el.id === name);
    $('hud').classList.toggle('on', name === 'voyage' || name === 'pause');
    const signals = G.settings.showSignals && G.mode && G.mode !== 'keyboard' && (name === 'voyage' || name === 'pause' || name === 'checkin');
    $('instruments').classList.toggle('on', Boolean(signals));
    showCameraViews();
    $('camNote').style.display = G.mode === 'sample' ? 'flex' : 'none';
    $('pulseBox').style.display = G.proc && G.proc.usePulse ? 'flex' : 'none';
    $('sampleTag').style.display = G.mode === 'sample' && name !== 'consent' && name !== 'logbook' ? 'block' : 'none';
    $('calibDot').style.display = name === 'calibrate' ? 'block' : 'none';
}

function msg(text) {
    $('msg').textContent = text;
}

let toastTimer = null;
function toast(text, ms = 2500) {
    const el = $('toast');
    el.textContent = text;
    el.style.display = text ? 'block' : 'none';
    clearTimeout(toastTimer);
    if (text && ms) toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}

// ---- starting a mode -----------------------------------------------------------------------

function breathMode() {
    return G.settings.control !== 'eyes';
}

function newProcessor(usePulse) {
    const proc = new SignalProcessor({ usePulse, sensitivity: SENSITIVITY[G.settings.sensitivity] || 1, control: breathMode() ? 'breath' : 'eyes' });
    return proc;
}

function onSample(s) {
    G.proc.ingest(s);
    if (G.recorder) G.recorder.add(s);
    if (G.screen === 'calibrate' && s.k === 'gaze') collectCalibration(s);
}

async function startCamera() {
    if (!G.apiKey) {
        msg('Add your SmartSpectra API key first (or play with the keyboard).');
        return;
    }
    G.mode = 'camera';
    G.cameraSince = performance.now();
    const usePulse = $('optPulse').checked;
    console.info(`[sdk] camera mode, pulse ${usePulse ? 'on' : 'off'}`);
    if (!usePulse) toast('Pulse is off: tick "Use my pulse" on the start screen for the waves and the ship\'s pulse lamp.', 5000);
    G.proc = newProcessor(usePulse);
    const saved = loadCalibration(); // kept for this app session: "Sail again" skips calibration
    if (saved) G.proc.setCalibration(saved);
    G.source = new SdkSource({
        apiKey: G.apiKey,
        usePulse,
        telemetry: $('optTelemetry').checked,
        onSample,
        onStream: (stream) => {
            $('preview').srcObject = stream;
            $('cam').srcObject = stream;
        },
        onLog: (text) => console.log('[sdk]', text),
        onLandmarks: onFacePoints,
    });
    G.framing.okSince = null;
    show('framing');
    $('framingText').textContent = 'Starting the camera…';
    try {
        await G.source.start();
    } catch (err) {
        console.warn('camera start failed:', err);
        await stopSource();
        show('consent');
        msg(`The camera or the SDK did not start: ${err.message || err}`);
    }
}

/** Guided tour in breath mode: a made-up player whose signals are made live (no file). */
function startBreathTour() {
    const source = new BreathTourSource(() => ({ proc: G.proc, voyage: G.voyage, screen: G.screen }));
    G.mode = 'sample';
    G.sampleLabel = 'Guided tour';
    G.tour = { breath: true, settings: { stormLength: 'normal', calmHelp: 'normal', showSignals: true } };
    G.tourCaption = null;
    G.savedSettings = G.settings;
    G.settings = { ...G.settings, ...G.tour.settings, control: 'breath' };
    $('sampleTag').textContent = 'GUIDED TOUR';
    $('camNote').innerHTML = 'Guided tour<br>(made-up signals, no camera)';
    G.proc = newProcessor(true);
    G.proc.setCalibration(source.calibration);
    G.source = source;
    source.begin(performance.now());
    startCheckIn();
}

async function startSample() {
    if (breathMode()) return startBreathTour();
    let loaded = null;
    try {
        loaded = await window.host.loadSample();
    } catch (err) {
        console.warn(err);
    }
    if (!loaded) {
        msg('No sample voyage file was found (samples/voyage.json).');
        return;
    }
    const tour = loaded.json.tour || null;
    let source;
    try {
        source = new ReplaySource(loaded.json, { loop: !tour });
    } catch (err) {
        msg(`The sample file cannot be used: ${err.message}`);
        return;
    }
    G.mode = 'sample';
    G.sampleLabel = loaded.json.label || loaded.name;
    // Guided tour: its own settings for this run only (the player's settings come back after).
    // The tour and the recorded sample were made for eye steering.
    G.tour = tour;
    G.tourCaption = null;
    G.savedSettings = G.settings;
    G.settings = { ...G.settings, control: 'eyes', ...(tour ? tour.settings || {} : {}) };
    $('sampleTag').textContent = tour ? 'GUIDED TOUR' : 'SAMPLE RECORDING';
    $('camNote').innerHTML = tour ? 'Guided tour<br>(made-up signals, no camera)' : 'Sample recording<br>(no video is stored)';
    G.proc = newProcessor(loaded.json.samples.some((a) => a[0] === 'p'));
    G.proc.setCalibration(source.calibration);
    G.source = source;
    source.begin(performance.now());
    startCheckIn();
}

function startKeyboard() {
    G.mode = 'keyboard';
    G.proc = null;
    G.kb = { tension: 0.3, steer: 0, gust: false, sync: 0 };
    startVoyage();
}

async function stopSource() {
    const src = G.source;
    G.source = null;
    if (src && typeof src.stop === 'function') await src.stop().catch((err) => console.warn(err));
    $('preview').srcObject = null;
    $('cam').srcObject = null;
    G.face = null;
}

async function toMenu() {
    if (G.recorder) await stopRecording();
    await stopSource();
    G.voyage = null;
    G.paused = null;
    G.mode = null;
    if (G.savedSettings) {
        G.settings = G.savedSettings;
        G.savedSettings = null;
    }
    G.tour = null;
    showCaption(null);
    toast('');
    show('consent');
    msg('');
}

// ---- framing, calibration, check-in --------------------------------------------------------

function loadCalibration() {
    try {
        const c = JSON.parse(sessionStorage.getItem(CALIB_KEY) || 'null');
        return c && c.ok ? c : null;
    } catch {
        return null;
    }
}

function updateFraming(c, now) {
    if (c.valid) {
        if (G.framing.okSince == null) G.framing.okSince = now;
        $('framingText').textContent = 'Good. Hold still…';
        if (now - G.framing.okSince >= FRAMING_OK_MS) {
            if (G.proc.calibration) startCheckIn();
            else startCalibration();
        }
    } else {
        G.framing.okSince = null;
        $('framingText').textContent = c.hint || 'Waiting for the camera…';
    }
}

function startCalibration() {
    G.calib = { index: 0, stepStart: performance.now(), raws: { L: [], C: [], R: [] }, tries: 1 };
    const goal = breathMode() ? 'Your eyes will turn the wind. ' : '';
    const after = breathMode() ? 'In the game, the wind turns fully a bit before the dots.' : 'In the game, the ship turns fully a bit before the dots.';
    $('calibText').textContent = goal + (G.settings.steerHead
        ? `Look at the yellow dot and turn your head a little toward it, the way you naturally would. ${after}`
        : `Keep your head still. Look at the yellow dot with your eyes only. ${after}`);
    show('calibrate');
    setCalibDot('C');
}

/** Move the dot, and the text box under it (kept inside the window). */
function setCalibDot(key) {
    $('calibDot').style.left = CALIB_X[key];
    const box = $('calibBox');
    const W = window.innerWidth;
    const x = (parseFloat(CALIB_X[key]) / 100) * W;
    const w = box.offsetWidth || 380;
    box.style.left = `${Math.max(12, Math.min(W - w - 12, x - w / 2))}px`;
}

function collectCalibration(s) {
    const cb = G.calib;
    if (!cb || cb.index >= CALIB_ORDER.length) return;
    if (!G.proc.valid.ok || !Number.isFinite(s.raw) || !(s.open >= 0.12)) return;
    if (s.t - cb.stepStart < CALIB_SETTLE_MS) return;
    cb.raws[CALIB_ORDER[cb.index]].push({ raw: s.raw, head: s.head });
}

/**
 * A dot moves on when it has CALIB_MIN_SAMPLES good gaze samples (after the settle time) and has
 * been shown CALIB_STEP_MS; time with a bad camera reading does not count, and the hint says what
 * to fix. After CALIB_MAX_STEP_MS the dot moves on anyway.
 * (Playtest 3: the SDK kept flipping between kChestNotVisible and kFrameRateTooLow, no sample was
 * valid, the 2.5 s dots ran out three times and the game went back to the menu without a word.)
 */
function updateCalibration(now, c) {
    const cb = G.calib;
    if (now < cb.stepStart) return;
    const key = CALIB_ORDER[cb.index];
    const got = cb.raws[key].length - (cb.before || 0);
    const ok = c && c.valid;
    $('calibHint').textContent = ok ? '' : (c && c.hint) || 'Waiting for the camera…';
    if (!ok) {
        cb.badMs = (cb.badMs || 0) + (now - (cb.lastNow || now));
        cb.lastNow = now;
        return;
    }
    cb.lastNow = now;
    const shown = now - cb.stepStart - (cb.badMs || 0);
    const enough = got >= CALIB_MIN_SAMPLES && shown >= CALIB_STEP_MS;
    if (!enough && now - cb.stepStart < CALIB_MAX_STEP_MS) return;
    cb.index++;
    cb.stepStart = now;
    cb.badMs = 0;
    if (cb.index < CALIB_ORDER.length) {
        cb.before = CALIB_ORDER[cb.index] === 'C' ? cb.raws.C.length : 0;
        setCalibDot(CALIB_ORDER[cb.index]);
        return;
    }
    const cal = makeFusedCalibration(cb.raws, { useHead: G.settings.steerHead });
    cal.dotSpread = CALIB_SPREAD;
    if (cal.ok && cal.noise > CALIB_MAX_NOISE) {
        cal.ok = false;
        cal.reason = `too noisy (${cal.noise.toFixed(2)})`;
    }
    if (!cb.best || (Number.isFinite(cal.noise) && cal.noise < (cb.best.noise ?? Infinity))) cb.best = { ...cal };
    console.info(`[calibration] samples L/C/R ${cb.raws.L.length}/${cb.raws.C.length}/${cb.raws.R.length}; ` +
        `eye noise ${fmt(cal.noiseEye)}, head noise ${fmt(cal.noiseHead)}, mixed ${fmt(cal.noise)}${cal.ok ? '' : `; failed: ${cal.reason}`}`);
    if (cal.ok) {
        G.proc.setCalibration(cal);
        sessionStorage.setItem(CALIB_KEY, JSON.stringify(cal));
        startCheckIn();
    } else if (cb.tries < 3) {
        $('calibText').textContent = G.settings.steerHead
            ? 'Once more, and this time turn your head a little toward each dot — the camera sees that much better than the eyes alone.'
            : 'Once more: hold your gaze on each dot until it moves.';
        G.calib = { index: 0, stepStart: now + 1500, raws: { L: [], C: [], R: [] }, tries: cb.tries + 1, best: cb.best };
        setCalibDot('C');
    } else if (cb.best && cb.best.noise != null && cb.best.noise < 0.6 && (cb.best.eye || cb.best.head)) {
        cb.best.ok = true;
        console.info(`[calibration] using the best try (noise ${fmt(cb.best.noise)}); steering will be rough`);
        G.proc.setCalibration(cb.best);
        toast('Steering may feel rough. A small head turn toward where you look helps.', 5000);
        startCheckIn();
    } else {
        toMenu().then(() => msg(`Eye calibration did not work (${cal.reason}). Check that the camera sees your face and shoulders, add light, or play with the keyboard.`));
    }
}

function fmt(x) {
    return Number.isFinite(x) ? x.toFixed(3) : '-';
}

/** Check-in length: breath mode (camera) adds the cued breaths. */
function checkInMs() {
    return G.checkin && G.checkin.cues ? CHECKIN_MS + CUE_PERIOD_MS * CUE_COUNT : CHECKIN_MS;
}

function startCheckIn() {
    G.checkin = { start: performance.now(), cues: breathMode() && (G.mode === 'camera' || Boolean(G.tour && G.tour.breath)), cueStart: null };
    G.proc.beginCheckIn();
    $('checkinText').innerHTML = G.checkin.cues
        ? 'Breathe normally for 10 seconds. Then breathe with the ring twice: <b>in</b> as it fills, <b>out</b> as it empties.'
        : 'Breathe normally for 10 seconds. The ship learns what <i>calm</i> is for you.';
    $('checkinNote').textContent = G.mode !== 'sample' ? '' : G.tour ? 'Guided tour: made-up breathing and pulse.' : 'Sample recording: the breathing comes from the file.';
    show('checkin');
}

function updateCheckIn(c, now) {
    const ck = G.checkin;
    const elapsed = now - ck.start;
    const total = checkInMs();
    if (ck.cues && elapsed >= CHECKIN_MS) {
        // Cued breaths: the ring fills on "in" and empties on "out".
        if (ck.cueStart == null) {
            ck.cueStart = now;
            G.proc.startCues(now, CUE_PERIOD_MS, CUE_COUNT);
        }
        const lungs = guideValue(now, ck.cueStart, CUE_PERIOD_MS, 0.5);
        const inhale = guideValue(now + 50, ck.cueStart, CUE_PERIOD_MS, 0.5) > lungs;
        $('ring').style.setProperty('--p', String(lungs * 100));
        $('ringText').textContent = elapsed >= total ? '' : inhale ? 'in' : 'out';
    } else {
        const left = Math.max(0, Math.ceil((CHECKIN_MS - elapsed) / 1000));
        $('ring').style.setProperty('--p', String(Math.min(100, (elapsed / CHECKIN_MS) * 100)));
        $('ringText').textContent = String(left);
    }
    if (G.mode === 'camera' && !c.valid) $('checkinNote').textContent = c.hint || '';
    if (elapsed < total) return;
    const base = G.proc.endCheckIn();
    G.baseline = base;
    const sc = G.proc.signCheck;
    if (sc) console.info(`[breath] cues: r ${sc.r.toFixed(2)}, delay ${sc.lagMs} ms, ${sc.sign < 0 ? 'trace flipped' : sc.sign > 0 ? 'trace as is' : 'unclear, kept as is'}; depth ${base.depth != null ? base.depth.toPrecision(3) : 'unknown'}`);
    const notes = [];
    if (base.breathRate == null) notes.push('Still learning your calm breathing: the first moments of the voyage finish it.');
    if (breathMode() && G.mode === 'camera' && base.depth == null) notes.push('Still learning how deep you breathe: the ship starts to follow your breath in a few seconds.');
    if (G.proc.usePulse && base.pulse == null) notes.push('Your pulse is not steady yet: the waves join in when it is.');
    G.baselineNote = notes.join(' ');
    startVoyage();
}

// ---- voyage --------------------------------------------------------------------------------

function startVoyage() {
    const st = G.settings;
    const breath = breathMode();
    const sc = G.proc && G.proc.signCheck;
    G.voyage = createVoyage({
        seed: Math.floor(Math.random() * 1e9),
        stormLengthS: SETTINGS.stormLengthS[st.stormLength] || 240,
        calmHelp: SETTINGS.calmHelp[st.calmHelp] ?? 1,
        quietS: G.tour ? G.tour.quietS || 0 : 0,
        control: breath ? 'breath' : 'eyes',
        startRate: G.mode === 'keyboard' ? 12 : (G.baseline && G.baseline.breathRate) || null,
        leadS: sc && sc.sign !== 0 ? sc.lagMs / 1000 : undefined,
    });
    G.kb.lungs = -1;
    G.guideTrail = [];
    if (G.proc) G.proc.setVoyage(true);
    G.causes = {};
    G.gusts = 0;
    G.gustMarks = [];
    G.hitList = [];
    const now = performance.now();
    // Guided tour: the voyage part of the file starts now (also when the check-in was skipped),
    // so the made-up breathing stays in step with the guide and the captions.
    if (G.tour && G.source) G.source.seek(now, G.tour.voyageStartMs);
    // Breath tour: the made-up breath depth is known (also when Enter skipped the check-in).
    if (G.tour && G.tour.breath && !(G.proc.chestPos.depth > 0)) G.proc.chestPos.setDepth(G.source.depth);
    // Breath mode: the path is the guide (the lighthouse follows it); no fixed-pace guide.
    G.guideStart = st.guide && !breath ? now : null;
    if (G.proc) G.proc.startGuide(G.guideStart);
    G.paused = null;
    G.lastFrame = performance.now();
    $('steerLabel').textContent = breath ? 'Breath' : G.mode === 'keyboard' ? 'Keys' : 'Eyes';
    show('voyage');
    if (breath) {
        const how = G.mode === 'keyboard'
            ? 'Hold Space to breathe in (the ship sails right), let go to breathe out (left) · ← → turn the wind'
            : 'Breathe in: the ship sails right. Breathe out: it sails left.';
        toast(G.baselineNote || how, 6000);
        setTimeout(() => { if (G.screen === 'voyage') toast('Sail through the gaps in the rocks (between the red and green lights). When the gaps come further apart, breathe slower.', 7000); }, 6500);
        setTimeout(() => { if (G.screen === 'voyage') toast(G.mode === 'keyboard' ? 'Arrows turn the wind: it blows floating wreckage away.' : 'Look left or right to turn the wind: it blows floating wreckage away.', 5000); }, 14500);
    } else {
        if (G.baselineNote) toast(G.baselineNote, 6000);
        else toast(G.mode === 'keyboard' ? `Arrows steer · [ ] calmer / tenser · G gust${st.guide ? ' · hold B = in step' : ''}` : 'Look where you want to go', 3500);
        if (st.guide) setTimeout(() => { if (G.screen === 'voyage') toast('Breathe with the lighthouse: in as its light grows, out as it fades. The dashed line on your breathing chart is the same guide.', 6000); }, 4000);
    }
}

/**
 * End of the storm: a banner over the calm sea for the 10 s ending. Calm reached (breath mode:
 * the path's calm; eye mode: the storm ended clearly sooner than by itself) gets the
 * congratulations; a storm that simply ran out its time gets a kind word.
 */
function showCalmBanner(v) {
    const calm = v.course ? v.course.calm : v.time < v.stormLengthS * 0.95;
    $('bannerTitle').textContent = calm ? 'Congratulations!' : 'The storm has passed';
    $('bannerText').textContent = calm
        ? 'You are calm and focused now. Sailing home…'
        : 'Well done for staying with it. Sailing home…';
    const el = $('calmBanner');
    el.classList.remove('on');
    void el.offsetWidth; // replay the fade-in
    el.classList.add('on');
}

function hideCalmBanner() {
    $('calmBanner').classList.remove('on');
}

function pause(kind, now) {
    if (G.paused) return;
    G.paused = { kind, since: now, okSince: null, centreSince: null };
    const text = {
        framing: 'Sit back so the camera sees your shoulders and upper chest.',
        eyes: 'Eyes closed. Look at the middle of the screen to sail on.',
        menu: 'The ship waits.',
    }[kind];
    const slow = G.proc && G.proc.out && G.proc.out.validName === 'kFrameRateTooLow';
    $('pauseTitle').textContent = kind === 'framing' ? (slow ? 'The camera is too slow' : 'The camera lost you') : 'Paused';
    $('pauseText').textContent = text;
    show('pause');
}

function resume() {
    G.paused = null;
    G.lastFrame = performance.now();
    show('voyage');
}

function updatePause(c, now) {
    const p = G.paused;
    if (p.kind === 'framing') {
        if (c && c.hint) $('pauseText').textContent = c.hint;
        if (c && c.valid) {
            if (p.okSince == null) p.okSince = now;
            if (now - p.okSince >= RESUME_VALID_MS) resume();
        } else p.okSince = null;
    } else if (p.kind === 'eyes' && c) {
        const centre = c.gazeOk && c.gaze != null && Math.abs(c.gaze) < 0.35;
        if (centre) {
            if (p.centreSince == null) p.centreSince = now;
            if (now - p.centreSince >= LOOK_CENTRE_MS) resume();
        } else p.centreSince = null;
    }
}

function keyboardControls(dt) {
    const k = G.keys;
    if (G.voyage && G.voyage.course) {
        // Breath mode: hold Space (or Up) = breathe in; the "chest" eases towards full / empty.
        const inhale = k.has(' ') || k.has('ArrowUp');
        G.kb.lungs += ((inhale ? 1.8 : -1.8) - G.kb.lungs) * (1 - Math.exp(-dt / KB_BREATH_TAU_S));
        if (G.kb.autoBreath) G.kb.lungs = G.voyage.course.xAt(G.voyage.ship.z) / AMP_M; // smoke pictures
        const windDir = (k.has('ArrowRight') ? 1 : 0) - (k.has('ArrowLeft') ? 1 : 0);
        if (k.has(']')) G.kb.tension = Math.min(1, G.kb.tension + dt * 0.4);
        if (k.has('[')) G.kb.tension = Math.max(0, G.kb.tension - dt * 0.4);
        return { shipX: G.kb.lungs, windDir, breathTension: G.kb.tension, pulseTension: null, tension: G.kb.tension, gust: null, sync: 0 };
    }
    const target = (k.has('ArrowRight') ? 1 : 0) - (k.has('ArrowLeft') ? 1 : 0);
    G.kb.steer += (target - G.kb.steer) * Math.min(1, dt * 8);
    if (k.has(']')) G.kb.tension = Math.min(1, G.kb.tension + dt * 0.4);
    if (k.has('[')) G.kb.tension = Math.max(0, G.kb.tension - dt * 0.4);
    const gust = G.kb.gust ? { strength: 0.8 } : null;
    G.kb.gust = false;
    // B held = "breathing in step" (keyboard test only); rises like the real sync (about 3 s).
    const inStep = G.settings.guide && (k.has('b') || k.has('B')) ? 1 : 0;
    G.kb.sync += (inStep - G.kb.sync) * (1 - Math.exp(-dt / 3));
    if (G.kb.syncHold != null) G.kb.sync = G.kb.syncHold; // smoke test
    return { steer: G.kb.steer, breathTension: G.kb.tension, pulseTension: null, tension: G.kb.tension, gust, sync: G.kb.sync };
}

function updateVoyage(c, events, now, dt) {
    const v = G.voyage;
    if (G.mode !== 'keyboard') {
        if (c.invalidMs > INVALID_PAUSE_MS && v.phase === 'storm') return pause('framing', now);
        if (events.some((e) => e.type === 'eyesClosed') && v.phase === 'storm') return pause('eyes', now);
    }
    let input;
    if (G.mode === 'keyboard') input = keyboardControls(dt);
    else {
        const gust = events.find((e) => e.type === 'gust');
        const auto = G.tour && !G.tour.breath && G.source && (G.source.position(now) - G.tour.voyageStartMs) / 1000 >= G.tour.autopilotFromS;
        if (v.course) {
            // Breath mode: the chest steers, the eyes turn the wind.
            input = { shipX: c.breathPos, windDir: c.gazeOk ? c.steer : null, breathTension: c.breathTension, pulseTension: c.pulseTension, tension: c.tension, sync: 0, gust: null };
            if (v.course.phase === 'warmup' && Number.isFinite(c.rate)) v.course.setStartRate(c.rate);
        } else {
            input = { steer: auto ? autopilot(v) : c.steer, breathTension: c.breathTension, pulseTension: c.pulseTension, tension: c.tension, sync: c.sync, gust: gust ? { strength: gust.strength } : null };
        }
        if (c.breathHold && v.phase === 'storm') toast('Breathe normally — holding your breath does not help.', 2500);
    }
    G.lastSteer = v.course ? (Number.isFinite(input.shipX) ? Math.max(-1, Math.min(1, input.shipX / 1.5)) : G.lastSteer) : input.steer;
    if (v.phase === 'storm') causeFeedback(input, now);
    const procGust = events.find((e) => e.type === 'gust');
    for (const e of step(v, dt, input)) {
        soundEvent(e, v);
        if (e.type === 'gust') onGust(e, procGust ? procGust.t : now);
        if (e.type === 'pickup') onPickup(e);
        if (e.type === 'strike') G.renderer.flash();
        if (e.type === 'hit') (G.hitList = G.hitList || []).push(`${e.hazard}@${Math.round(v.time)}`);
        if (e.type === 'hit') toast(e.hazard === 'wave' ? 'A wave hit the ship!' : e.hazard === 'lightning' ? 'Lightning!' : 'Crash!', 1200);
        if (e.type === 'stormEnd') showCalmBanner(v);
        if (e.type === 'gate' || e.type === 'pace' || e.type === 'calm') courseNote(e, now);
        if (e.type === 'done') finishVoyage();
    }
}

// ---- guided tour captions -------------------------------------------------------------------

const CAPTION_MS = 14000;

function showCaption(text) {
    if (text === G.tourCaption) return;
    G.tourCaption = text;
    const el = $('tourCaption');
    el.classList.remove('on');
    if (!text) return;
    $('tourText').textContent = text;
    void el.offsetWidth; // replay the fade-in
    el.classList.add('on');
}

/** The caption for the tour's position now; the 'ending' caption once the calm sea comes. */
function updateCaption(now) {
    if (!G.source || !(G.screen === 'checkin' || G.screen === 'voyage')) return showCaption(null);
    if (G.tour.breath) return showCaption(G.source.captionAt(now));
    const pos = G.source.position(now);
    let text = null;
    for (const cap of G.tour.captions || []) {
        if (cap.on === 'ending') {
            if (G.voyage && G.voyage.phase !== 'storm') text = cap.text;
        } else if (Number.isFinite(cap.at) && cap.at <= pos && !(G.voyage && G.voyage.phase !== 'storm')) {
            // Before the voyage only the check-in captions apply.
            if (G.screen === 'checkin' && cap.at >= G.tour.voyageStartMs) continue;
            text = pos - cap.at < CAPTION_MS ? cap.text : null; // fades after a while: free view
        }
    }
    showCaption(text);
}

// ---- cause -> effect feedback ----------------------------------------------------------------
// The player should see what the body did: a sharp breath makes a gust (streaks + note + a mark
// on the breathing trace), faster/slower breathing raises/drops the wind, a higher/calmer pulse
// raises/settles the waves, breathing in step opens the calm lane. Notes use hysteresis and a
// cool-down so they do not chatter.

const NOTE_COOLDOWN_MS = 8000;

function note(text, kind, ms = 2200) {
    const el = $('causeNote');
    el.textContent = text;
    el.className = kind;
    // Above the signals panel when it is shown (playtest: the note covered the breathing chart).
    const panel = $('instruments');
    el.style.bottom = `${panel.classList.contains('on') ? panel.offsetHeight + 24 : 128}px`;
    el.style.display = 'block';
    clearTimeout(G.noteTimer);
    G.noteTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}

function onPickup(e) {
    note(e.count === 1 ? `Lost cargo picked up! +${e.score} (a bonus: the goal is still a calm sea)` : `Cargo +${e.score}`, 'down', e.count === 1 ? 3200 : 1400);
}

function onGust(e, t) {
    G.gusts = (G.gusts || 0) + 1;
    note(G.gusts <= 3 ? 'Sharp breath → a gust pushes the ship!' : 'Gust!', 'up', 1600);
    const fx = $('gustFx');
    fx.className = '';
    void fx.offsetWidth; // restart the animation
    fx.className = e.dir > 0 ? 'go-right' : 'go-left';
    (G.gustMarks = G.gustMarks || []).push(t);
    if (G.gustMarks.length > 20) G.gustMarks.shift();
}

/** One cause: crossing `hi` upwards says `upText`, falling below `lo` says `downText`. */
function crossing(key, value, hi, lo, upText, downText, now) {
    if (!Number.isFinite(value)) return;
    const st = (G.causes = G.causes || {})[key] || (G.causes[key] = { up: value > hi, at: 0 });
    if (now - st.at < NOTE_COOLDOWN_MS) return;
    if (!st.up && value > hi) {
        st.up = true;
        st.at = now;
        note(upText, 'up');
    } else if (st.up && value < lo) {
        st.up = false;
        st.at = now;
        note(downText, 'down');
    }
}

function causeFeedback(input, now) {
    crossing('wind', input.breathTension, 0.55, 0.25, 'Faster breathing → the wind rises', 'Slower breathing → the wind drops', now);
    if (Number.isFinite(input.pulseTension)) {
        crossing('waves', input.pulseTension, 0.55, 0.25, 'Pulse up → bigger waves', 'Pulse calmer → the sea settles', now);
    }
    if (G.settings.guide && !(G.voyage && G.voyage.course)) crossing('sync', input.sync, 0.5, 0.15, 'In step with the lighthouse → a calm lane opens', 'Out of step with the lighthouse', now);
}

/** A note at most every NOTE_COOLDOWN_MS per key. */
function noteOnce(key, text, kind, now, ms = 2600) {
    const st = (G.causes = G.causes || {});
    if (st[key] && now - st[key] < NOTE_COOLDOWN_MS) return;
    st[key] = now;
    note(text, kind, ms);
}

/** Breath mode: what the path asks for, and what a missed gate needs. */
function courseNote(e, now) {
    if (e.type === 'calm') return note('Calm breathing → the storm breaks up', 'down', 4000);
    if (e.type === 'pace') {
        const text = {
            deeper: 'Good. The gaps move further apart and wider: slower, deeper breaths',
            slower: 'Good. The gaps move further apart: breathe slower',
            light: 'Slow and steady. Now the gaps come closer to the middle: lighter breaths',
            lighter: 'Good. A little lighter',
            easier: 'The gaps wait for you: a little easier',
        }[e.change];
        if (text) noteOnce(`pace-${e.change}`, text, e.change === 'easier' ? 'up' : 'down', now);
        return;
    }
    if (e.ok) return;
    let late = 'Out of step: be at each gap as you pass it (in for the right, out for the left)';
    const rate = G.proc && G.proc.out ? G.proc.out.rate : null;
    const want = G.voyage && G.voyage.course ? G.voyage.course.pace().rate : null;
    if (Number.isFinite(rate) && want) {
        if (rate > want * 1.15) late = 'Breathe slower: the gaps are further apart';
        else if (rate < want * 0.85) late = 'A little faster: the gaps are closer together';
    }
    const text = {
        shallow: 'Breathe a little deeper to reach the gap',
        deep: 'Too deep: breathe a little lighter',
        late,
    }[e.why];
    if (text) noteOnce(`miss-${e.why}`, text, 'up', now, 3200);
}

function effectText(t) {
    if (!Number.isFinite(t)) return { text: '–', cls: 'effect' };
    if (t > 0.55) return { text: 'rising', cls: 'effect up' };
    if (t < 0.25) return { text: 'calm', cls: 'effect down' };
    return { text: 'steady', cls: 'effect' };
}

function updateHud() {
    const v = G.voyage;
    if (!v) return;
    $('stormBar').firstElementChild.style.width = `${(v.S * 100).toFixed(1)}%`;
    $('hullBar').firstElementChild.style.width = `${v.ship.hull}%`;
    $('steerDot').style.left = `${50 + G.lastSteer * 50}%`;
    $('cargoCount').textContent = `Cargo ${v.picked || 0}`;
    // Wind and waves now, coloured by how much the body adds (green calm .. orange tense).
    const c0 = G.proc && G.proc.out;
    const bt = G.mode === 'keyboard' ? G.kb.tension : c0 ? c0.breathTension : 0.5;
    const pt = G.mode === 'keyboard' ? G.kb.tension : c0 && Number.isFinite(c0.pulseTension) ? c0.pulseTension : bt;
    const tint = (x) => `hsl(${Math.round(140 - 110 * Math.max(0, Math.min(1, x)))}, 70%, 58%)`;
    $('windBar').firstElementChild.style.width = `${(v.wind * 100).toFixed(0)}%`;
    $('windBar').firstElementChild.style.background = tint(bt);
    $('waveBar').firstElementChild.style.width = `${(v.waves * 100).toFixed(0)}%`;
    $('waveBar').firstElementChild.style.background = tint(pt);
    $('waveLabel').title = G.proc && G.proc.usePulse ? 'Wave height: set by your pulse' : 'Wave height: set by your breathing (pulse is off)';
    const s = Math.floor(v.time);
    $('clock').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    const c = G.proc && G.proc.out;
    const eta = etaSeconds(v, G.mode === 'keyboard' ? G.kb.tension : c ? c.tension : 0.5, v.sync);
    $('eta').textContent = v.phase === 'storm' ? `calm in ~${fmtTime(Math.ceil(eta))}` : 'calm sea';
    // The guide is shown only by the lighthouse in the scene (the HUD box was removed as
    // excessive); being in step shows as the calm lane and the cause notes.
}

/**
 * Breath (chest 0..1) and pulse (bpm) for the lighthouse lamp, the ship's pulse lamp and the
 * breathing sea. Keyboard mode simulates them: 12 breaths/min (the guide while B is held) and a
 * pulse of 60..100 from the simulated tension.
 */
function bodyForScene(now, g) {
    if (G.mode === 'keyboard' && G.voyage && G.voyage.course) return { chest: (G.kb.lungs + 1.8) / 3.6, pulse: 60 + 40 * G.kb.tension };
    if (G.mode === 'keyboard') {
        const held = G.keys.has('b') || G.keys.has('B') || G.kb.syncHold;
        const chest = held && g ? g.value : 0.5 - 0.5 * Math.cos((2 * Math.PI * now) / 5000);
        return { chest, pulse: 60 + 40 * G.kb.tension };
    }
    const c = G.proc && G.proc.out;
    if (!c) return { chest: null, pulse: null };
    // Pulse on but no steady reading yet (the first ~12 s): the lamp glows dimly, waiting.
    return { chest: c.valid ? c.chest : null, pulse: G.proc.usePulse ? (c.pulse ?? 0) : null };
}

/** Guide now: { value 0..1, inhale } or null when off. Same clock as the processor's guide. */
function currentGuide(now) {
    const v = G.voyage;
    if (v && v.course) {
        // Breath mode: the lighthouse is the path's rhythm, a little ahead (the chest delay).
        if (v.phase !== 'storm') return null;
        if (!G.settings.showPath) return null; // the rocks are the guide; the lamp shows your breath
        const value = v.course.guideAt(v.ship.z);
        return { value, inhale: v.course.guideAt(v.ship.z + 0.5) > value };
    }
    if (!G.settings.guide || G.guideStart == null) return null;
    const value = guideValue(now, G.guideStart);
    return { value, inhale: guideValue(now + 50, G.guideStart) > value };
}

/** The signals panel: chest trace of the last 15 s, breathing rate, pulse with a beating heart. */
function drawSignals(c) {
    $('rateValue').textContent = c.rate != null ? `${c.rate.toFixed(0)} /min` : '–';
    const we = effectText(c.breathTension);
    $('windEffect').textContent = `→ wind: ${we.text}`;
    $('windEffect').className = we.cls;
    const pe = effectText(c.pulseTension);
    $('waveEffect').textContent = `→ waves: ${pe.text}`;
    $('waveEffect').className = pe.cls;
    $('pulseValue').textContent = c.pulse != null ? `${c.pulse.toFixed(0)} bpm` : 'waiting…';
    if (c.pulse != null) {
        const period = 60000 / c.pulse;
        const phase = (performance.now() % period) / period;
        $('heart').style.transform = `scale(${phase < 0.15 ? 1.25 : 1})`;
    }
    const cv = $('breathWave');
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    const trail = G.proc.trail;
    if (trail.length < 2) return;
    const t1 = trail[trail.length - 1].t;
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of trail) {
        if (p.v < lo) lo = p.v;
        if (p.v > hi) hi = p.v;
    }
    const span = hi - lo || 1;
    // The lighthouse guide behind the trace (dashed, same time axis): match its rise and fall.
    // Breath mode: the path's rhythm as it was shown (kept per frame).
    const trailG = G.voyage && G.voyage.course ? G.guideTrail : null;
    if (trailG && trailG.length > 1) {
        const now = performance.now();
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 220, 130, 0.55)';
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        trailG.forEach((p, i) => {
            const x = cv.width - ((now - p.t) / 15000) * cv.width;
            const y = cv.height - 6 - p.g * (cv.height - 12);
            if (i) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
    } else if (G.settings.guide && G.guideStart != null && !trailG) {
        const now = performance.now();
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 220, 130, 0.55)';
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let x = 0; x <= cv.width; x += 3) {
            const g = guideValue(now - (1 - x / cv.width) * 15000, G.guideStart);
            const y = cv.height - 6 - g * (cv.height - 12);
            if (x) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
    }
    ctx.strokeStyle = c.breathTension > 0.6 ? '#ffb36b' : '#7fe0b0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    trail.forEach((p, i) => {
        const x = cv.width - ((t1 - p.t) / 15000) * cv.width;
        const y = cv.height - 6 - ((p.v - lo) / span) * (cv.height - 12);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
    });
    ctx.stroke();
    // Gusts: an orange mark where the sharp breath was.
    ctx.fillStyle = '#ffb36b';
    ctx.strokeStyle = 'rgba(255, 179, 107, 0.8)';
    ctx.font = '10px system-ui';
    for (const g of G.gustMarks || []) {
        const x = cv.width - ((t1 - g) / 15000) * cv.width;
        if (x < 0 || x > cv.width) continue;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, cv.height);
        ctx.stroke();
        ctx.fillText('gust', Math.min(x + 2, cv.width - 22), 10);
    }
}

async function finishVoyage() {
    const v = G.voyage;
    const r = result(v);
    const entry = {
        date: new Date().toISOString(),
        mode: G.mode,
        control: v.control,
        settings: { stormLength: G.settings.stormLength, calmHelp: G.settings.calmHelp },
        ...r,
    };
    let book = null;
    try {
        book = await window.host.addLogbookEntry(entry);
    } catch (err) {
        console.warn('logbook save failed:', err);
    }
    if (G.recorder) await stopRecording();
    if (G.mode === 'camera') await stopSource(); // camera off on the logbook screen
    showLogbook(r, book);
}

function fmtTime(s) {
    return `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}

async function showLogbook(r, book) {
    if (!book) {
        try {
            book = await window.host.loadLogbook();
        } catch {
            book = { entries: [], path: '' };
        }
    }
    $('logTitle').textContent = r ? 'Calm sea' : 'Logbook';
    $('logResult').innerHTML = r
        ? `<p class="big">You calmed the storm in <b>${fmtTime(r.timeToCalmS)}</b>${r.timeToCalmS < r.stormLengthS ? ` — ${fmtTime(r.stormLengthS - r.timeToCalmS)} sooner than it would end by itself` : ''}.</p>` +
          `<p>${r.gatesTotal ? `Breaths through the gaps: ${r.gatesOk} of ${r.gatesTotal}. ` : r.inStepS ? `In step with the lighthouse: ${fmtTime(r.inStepS)}. ` : ''}Lost cargo picked up: ${r.cargo || 0}. Hits: ${r.hits}. Hull: ${r.hull}%.</p><p>Score <b>${r.score}</b> (most of it is for the calm).</p>`
        : '';
    const rows = book.entries.slice(-10).reverse().map((e) => `<tr><td>${new Date(e.date).toLocaleString()}</td><td>${e.mode}${e.control === 'breath' ? ' · breath' : ''}</td><td>${fmtTime(e.timeToCalmS)}</td><td>${e.cargo ?? '–'}</td><td>${e.hits}</td><td>${e.score}</td></tr>`);
    $('logTable').innerHTML = rows.length
        ? `<table><tr><th>Date</th><th>Mode</th><th>Time to calm</th><th>Cargo</th><th>Hits</th><th>Score</th></tr>${rows.join('')}</table>`
        : '<p class="note">No voyages yet.</p>';
    $('logPath').textContent = book.path ? `Saved in ${book.path}` : '';
    $('again').style.display = r ? '' : 'none';
    show('logbook');
}

async function sailAgain() {
    const mode = G.mode;
    if (mode === 'keyboard') return startKeyboard();
    if (mode === 'sample') {
        G.source.begin(performance.now());
        return startCheckIn();
    }
    // Camera: start the camera again; the calibration of this session is kept.
    return startCamera();
}

// ---- developer recording (F9) --------------------------------------------------------------

async function stopRecording() {
    const rec = G.recorder;
    G.recorder = null;
    if (!rec || !rec.samples.length) return;
    try {
        const { path } = await window.host.saveRecording(rec.toJSON({ label: 'Sample voyage', calibration: G.proc ? G.proc.calibration : null }));
        toast(`Recording saved: ${path}`, 5000);
    } catch (err) {
        toast(`Recording not saved: ${err.message || err}`, 5000);
    }
}

function toggleRecording() {
    if (G.mode !== 'camera') return;
    if (G.recorder) stopRecording();
    else {
        G.recorder = new Recorder();
        toast('Recording signals (F9 to stop)', 2500);
    }
}

// ---- loop ----------------------------------------------------------------------------------

// A hidden window gets no animation frames; the smoke test (hidden) uses a timer instead.
const SMOKE = params.get('smoke') === '1';
const nextFrame = SMOKE ? (fn) => setTimeout(() => fn(performance.now()), FRAME_MS) : requestAnimationFrame;

// ---- "Hide my face": the SDK face points instead of the camera picture ------------------------

/** Newest face points from the SDK (memory only, replaced each time, never stored). */
function onFacePoints(points, frameW, frameH, now) {
    const f = G.face || (G.face = { rate: 0 });
    if (f.t != null && now > f.t) {
        const r = 1000 / (now - f.t);
        f.rate = f.rate ? f.rate + (r - f.rate) * 0.1 : r;
    }
    Object.assign(f, { points, frameW, frameH, t: now });
}

/** Camera picture or face points, in the signals panel and the framing screen. */
function showCameraViews() {
    const cam = G.mode === 'camera';
    const dots = cam && Boolean(G.settings.faceDots);
    $('cam').style.display = cam && !dots ? 'block' : 'none';
    $('camDots').style.display = dots ? 'block' : 'none';
    $('preview').style.display = dots ? 'none' : 'block';
    $('previewDots').style.display = dots ? 'block' : 'none';
    if (!dots) G.face = null;
}

function drawFaceViews(now) {
    if (G.mode !== 'camera' || !G.settings.faceDots) return;
    if (G.screen === 'framing') drawFaceDots($('previewDots'), G.face, now);
    if ($('instruments').classList.contains('on')) drawFaceDots($('camDots'), G.face, now);
}

function frame(now) {
    nextFrame(frame);
    if (now - G.lastFrame < FRAME_MS - 2) return;
    const dt = Math.min(0.1, (now - G.lastFrame) / 1000);
    G.lastFrame = now;
    try {
        if (G.mode === 'sample' && G.source) for (const s of G.source.poll(now)) onSample(s);
        const c = G.proc ? G.proc.update(now) : null;
        const events = G.proc ? G.proc.drain() : [];
        if (G.screen === 'framing' && c) updateFraming(c, now);
        else if (G.screen === 'calibrate') updateCalibration(now, c);
        else if (G.screen === 'checkin' && c) updateCheckIn(c, now);
        else if (G.screen === 'voyage' && G.voyage) updateVoyage(c, events, now, dt);
        else if (G.screen === 'pause') updatePause(c, now);
        if (c && $('instruments').classList.contains('on')) drawSignals(c);
        drawFaceViews(now);
        if (c && G.mode === 'camera') watchCameraSpeed(c, now);
        if (c && G.mode === 'camera') logCamera(c, now);
        if (G.tour) updateCaption(now);
        if (G.audio) G.audio.update(mixLevels(soundState(now)));
        if (G.voyage) {
            const g = currentGuide(now);
            if (G.voyage.course && g && !G.paused) {
                G.guideTrail.push({ t: now, g: g.value });
                while (G.guideTrail.length && G.guideTrail[0].t < now - 15500) G.guideTrail.shift();
            }
            const body = bodyForScene(now, g);
            G.renderer.draw(G.voyage, { steer: G.lastSteer, paused: Boolean(G.paused), guide: g ? g.value : null, chest: body.chest, pulse: body.pulse, showPath: G.settings.showPath }, now);
            updateHud();
        } else {
            drawIdle(now);
        }
    } catch (err) {
        console.error('frame failed:', err);
    }
}

/** Technical log (session.log): validation changes, and camera/feed/frame rates every 10 s. */
function logCamera(c, now) {
    if (c.validName !== G.lastValidName) {
        G.lastValidName = c.validName;
        console.info(`[valid] ${c.validName}`);
    }
    G.frames = (G.frames || 0) + 1;
    if (!G.lastRateLog) G.lastRateLog = now;
    if (now - G.lastRateLog < 10000) return;
    const s = (now - G.lastRateLog) / 1000;
    const f = G.source && G.source.feed;
    const feed = f ? { ...f.stats, ...(G.source.frames || {}) } : null;
    const prev = G.lastFeedStats || { pictures: 0, sent: 0, taken: 0, refused: 0 };
    const per = (k) => (((feed[k] || 0) - (prev[k] || 0)) / s).toFixed(1);
    // camera = new pictures; feed = frames made for the SDK; SDK took = frames the page read
    // back and the SDK accepted (under about 25/s it says kFrameRateTooLow).
    const line = feed ? `camera ${per('pictures')}/s, feed ${per('sent')}/s (${f.mode}${f.way ? '/' + f.way : ''}), SDK took ${per('taken')}/s, refused ${per('refused')}/s` : 'no feed';
    console.info(`[feed] ${line}, game ${(G.frames / s).toFixed(1)} fps, scene ${G.renderer.renderer.domElement.width}x${G.renderer.renderer.domElement.height}, SDK restarts ${G.source ? G.source.restarts : 0}`);
    G.lastFeedStats = feed;
    G.frames = 0;
    G.lastRateLog = now;
}

/**
 * The SDK reads every feed frame on this page. kFrameRateTooLow has two causes. The page is
 * busy, so the SDK's reader loses frames: draw the scene with fewer pixels, one step at most
 * every 5 s, for this session. Or the camera stopped giving pictures for a while (the worker
 * feed then sends less than 30/s): graphics do not help.
 * (Playtest 5: the old rule called everything above 24 feed frames/s "camera side", so the
 * graphics never went down while the page-timer feed gave the SDK 25-27/s.)
 */
function watchCameraSpeed(c, now) {
    if (c.validName !== 'kFrameRateTooLow') return;
    const feed = G.source && G.source.feed;
    if (!feed) return;
    if (G.lastBudgetDrop && now - G.lastBudgetDrop < 5000) return;
    if (!G.cameraSince || now - G.cameraSince < 15000) return; // camera still warming up
    G.lastBudgetDrop = now;
    const sent = feed.sentFps(now);
    const cam = feed.cameraFps(now);
    if (feed.mode === 'worker' && sent < 27) {
        console.info(`[perf] SDK says slow; the camera stalls (feed ${sent}/s, camera ${cam}/s): camera side`);
        return;
    }
    const next = PIXEL_BUDGETS.find((x) => x < G.pixelBudget);
    if (!next) {
        if (!G.lowestLogged) console.info(`[perf] SDK says slow (feed ${sent}/s, camera ${cam}/s); the graphics are already at the lowest step`);
        G.lowestLogged = true;
        return;
    }
    console.info(`[perf] SDK says slow, page busy (feed ${sent}/s, camera ${cam}/s): scene pixels ${G.pixelBudget} -> ${next}`);
    G.pixelBudget = next;
    G.renderer.setPixelBudget(next);
    toast('Lowering the graphics so the camera keeps up.', 2500);
}

const idleVoyage = createVoyage({ seed: 7 });
function drawIdle(now) {
    // The menu shows a stormy sea in the background.
    step(idleVoyage, 1 / 30, { steer: Math.sin(now / 2500) * 0.3, breathTension: 0.6, tension: 0.6 });
    if (idleVoyage.phase !== 'storm') Object.assign(idleVoyage, createVoyage({ seed: 7 }));
    G.renderer.draw(idleVoyage, { steer: 0 }, now);
}

// ---- input ---------------------------------------------------------------------------------

function onKeyDown(e) {
    G.keys.add(e.key);
    startAudio();
    if ((e.key === 'm' || e.key === 'M') && G.screen !== 'consent') {
        G.muted = !G.muted;
        applyVolume();
        toast(G.muted ? 'Sound off (M)' : 'Sound on', 1200);
        return;
    }
    if (e.key === 'F9') return toggleRecording();
    if (e.key === 'Escape') {
        if (G.screen === 'voyage') return pause('menu', performance.now());
        if (G.screen !== 'consent') return toMenu();
    }
    if (G.screen === 'pause' && (e.key === ' ' || e.key === 'Enter')) return resume();
    if (G.screen === 'voyage' && G.mode === 'keyboard' && (e.key === 'g' || e.key === 'G')) G.kb.gust = true;
    if (G.screen === 'checkin' && G.mode === 'sample' && e.key === 'Enter') G.checkin.start -= checkInMs(); // skip for judges
    if (G.screen === 'voyage' && G.voyage && G.voyage.phase === 'ending' && e.key === 'Enter') G.voyage.endingTime = 1e9; // skip the ending
}

async function init() {
    G.renderer = new Renderer($('game'), { reducedMotion: G.settings.reducedMotion });
    delete G.settings.pixelBudget; // older builds kept a lowered budget; it is per session now
    G.pixelBudget = PIXEL_BUDGETS[0];
    G.renderer.setPixelBudget(G.pixelBudget);
    bindSettings();
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', startAudio);
    document.addEventListener('keyup', (e) => G.keys.delete(e.key));
    window.addEventListener('blur', () => G.keys.clear());
    $('goCamera').onclick = () => startCamera();
    $('goKeyboard').onclick = () => startKeyboard();
    $('goSample').onclick = () => startSample();
    $('showLog').onclick = () => showLogbook(null, null);
    $('again').onclick = () => sailAgain();
    $('toMenu').onclick = () => toMenu();
    $('quit').onclick = () => window.host.quit();
    $('deleteData').onclick = async () => {
        await window.host.deleteData();
        localStorage.removeItem(SETTINGS_KEY);
        sessionStorage.removeItem(CALIB_KEY);
        G.settings = loadSettings();
        bindSettings();
        msg('Your logbook, settings and recordings were deleted.');
    };
    $('forgetKey').onclick = async () => {
        await window.host.forgetKey();
        G.apiKey = (await window.host.getKey()) || '';
        $('keyRow').hidden = Boolean(G.apiKey);
        msg(G.apiKey ? 'The stored key was removed (a development .env key is still in use).' : 'The API key was removed.');
    };
    $('keySave').onclick = async () => {
        try {
            await window.host.setKey($('keyInput').value);
            G.apiKey = (await window.host.getKey()) || '';
            $('keyInput').value = '';
            $('keyRow').hidden = Boolean(G.apiKey);
            msg('Key saved.');
        } catch (err) {
            msg(`Key not saved: ${err.message || err}`);
        }
    };
    try {
        G.apiKey = (await window.host.getKey()) || '';
    } catch {
        G.apiKey = '';
    }
    $('keyRow').hidden = Boolean(G.apiKey);
    try {
        console.info(`SmartSpectra SDK ${SdkSource.version()}`);
    } catch (err) {
        console.error('SDK load failed:', err);
    }
    G.lastFrame = performance.now();
    nextFrame(frame);
}

window.__game = {
    ready: false,
    /**
     * Smoke test: render the sound offline for a few scenes. Returns per scene the loudness
     * (RMS, peak) and a 16-bit WAV (base64) to listen to.
     */
    async audioRender() {
        // A bow pitching up and down: height amp (m), period (s).
        const bowAt = (t, amp, period) => {
            const w = (2 * Math.PI) / period;
            return { vy: amp * w * Math.cos(w * t), sub: 0.5 - 0.5 * Math.sin(w * t), near: 1 };
        };
        const scenes = {
            storm: { secs: 9, state: (t) => ({ screen: 'voyage', phase: 'storm', S: 1, wind: 0.95, waves: 0.9, windDir: 1, bow: bowAt(t, 2.2, 2.4), rogue: t > 5.5 && t < 8 ? { near: (t - 5.5) / 2.5, pan: -0.6 } : null }),
                shots: [[1, (a) => a.crackle(0.3)], [2.2, (a) => a.thunder(0.9, 0.3)], [4.5, (a) => a.gust(1)], [6.5, (a) => a.pickup()], [7.6, (a) => a.hit('wave')]] },
            calming: { secs: 8, state: (t) => ({ screen: 'voyage', phase: 'storm', S: 0.3, wind: 0.25, waves: 0.25, windDir: -1, bow: bowAt(t, 0.35, 4.5) }), shots: [[3, (a) => a.hit('rock')], [5, (a) => a.pickup()]] },
            calmSea: { secs: 8, state: () => ({ screen: 'voyage', phase: 'ending', S: 0, wind: 0.05, waves: 0.08, ending: 0.6 }), shots: [] },
            bow: { secs: 8, state: (t) => ({ screen: 'voyage', phase: 'storm', S: 0, wind: 0, waves: 0.9, speed: 9, bow: bowAt(t, 2.2, 2.4) }), shots: [] },
            menu: { secs: 4, state: () => ({ screen: 'menu' }), shots: [] },
        };
        const out = {};
        for (const [name, sc] of Object.entries(scenes)) {
            const rate = 44100;
            const ctx = new OfflineAudioContext(2, rate * sc.secs, rate);
            const a = new SoundEngine(ctx);
            a.setVolume(0.7);
            const shots = sc.shots.slice();
            for (let k = 0; k < sc.secs * 10; k++) {
                const tt = k / 10;
                ctx.suspend(tt).then(() => {
                    a.update(mixLevels(sc.state(tt)));
                    while (shots.length && shots[0][0] <= tt) shots.shift()[1](a);
                    ctx.resume();
                });
            }
            const buf = await ctx.startRendering();
            const L = buf.getChannelData(0);
            const R = buf.getChannelData(1);
            let sum = 0;
            let peak = 0;
            for (let i = 0; i < L.length; i++) {
                sum += L[i] * L[i] + R[i] * R[i];
                peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
            }
            const n = L.length;
            const wav = new DataView(new ArrayBuffer(44 + n * 4));
            const str = (o, s) => { for (let i = 0; i < s.length; i++) wav.setUint8(o + i, s.charCodeAt(i)); };
            str(0, 'RIFF'); wav.setUint32(4, 36 + n * 4, true); str(8, 'WAVEfmt ');
            wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 2, true);
            wav.setUint32(24, rate, true); wav.setUint32(28, rate * 4, true); wav.setUint16(32, 4, true); wav.setUint16(34, 16, true);
            str(36, 'data'); wav.setUint32(40, n * 4, true);
            for (let i = 0; i < n; i++) {
                wav.setInt16(44 + i * 4, Math.max(-1, Math.min(1, L[i])) * 32767, true);
                wav.setInt16(46 + i * 4, Math.max(-1, Math.min(1, R[i])) * 32767, true);
            }
            const bytes = new Uint8Array(wav.buffer);
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            out[name] = { rms: +Math.sqrt(sum / (2 * n)).toFixed(4), peak: +peak.toFixed(3), nan: Number.isNaN(sum), wav: btoa(bin) };
        }
        return out;
    },
    /** Smoke test: voyage state for checks. */
    state() {
        const v = G.voyage;
        const now = performance.now();
        return v && {
            time: Math.round(v.time), phase: v.phase, hits: v.hits, hull: Math.round(v.ship.hull), S: +v.S.toFixed(2),
            tourPos: G.tour && G.source ? Math.round(G.source.position(now)) : null, tour: Boolean(G.tour), quietS: v.quietS,
            hitList: G.hitList || [],
            course: v.course ? { phase: v.course.phase, P: +v.course.P.toFixed(2), A: +v.course.A.toFixed(2), gates: `${v.course.gatesOk}/${v.course.gatesTotal}`, leadS: +v.course.leadS.toFixed(2) } : null,
            caption: G.tourCaption,
        };
    },
    /** Smoke test: the bow motion the sound sees, over `secs` of drawn frames at sea state `waves`. */
    bowStats(waves = 0.9, secs = 30) {
        const v = G.voyage;
        v.waves = waves;
        let now = performance.now();
        const vys = [];
        const subs = [];
        const det = new BowSplash();
        let splashes = 0;
        let sum = 0;
        for (let i = 0; i < secs * 30; i++) {
            now += 1000 / 30;
            if (v.phase === 'storm') step(v, 1 / 30, { steer: 0, breathTension: 0.5, tension: 0.5, sync: 0 });
            v.waves = waves;
            G.renderer.draw(v, { steer: 0 }, now);
            const b = G.renderer.bowInfo;
            if (!b) return null;
            if (i < 15) continue; // the sea state was just set at once: let the jump pass
            vys.push(b.vy);
            subs.push(b.sub);
            const k = det.feed(b.vy, now / 1000);
            if (k > 0) { splashes++; sum += k; }
        }
        const q = (a, p) => +a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))].toFixed(2);
        return { waves, vy: [q(vys, 0.02), q(vys, 0.5), q(vys, 0.98)], sub: [q(subs, 0.05), q(subs, 0.5), q(subs, 0.95)], splashesPerMin: +(splashes * 60 / secs).toFixed(1), meanStrength: splashes ? +(sum / splashes).toFixed(2) : 0 };
    },
    /** Smoke picture: look at the ship up close from one side. */
    shipView(name) {
        const views = { rear: [2.5, 3.2, 11, 2.2], side: [13, 2.5, -0.5, 3.2], bow: [7, 3.5, -10, 2.4], top: [6, 12, 7, 1], deck: [1.5, 3.4, 6.5, 1.4] };
        G.renderer.viewOverride = views[name] || null;
        if (G.voyage && views[name]) { G.voyage.hazards = []; G.voyage.cargo = []; G.voyage.ship.x = 0; G.voyage.quietS = 1e9; }
        if (G.voyage) G.renderer.draw(G.voyage, { steer: 0 }, performance.now()); // smoke windows may not run frames
        const c = G.renderer.camera.position;
        return views[name] ? `camera ${c.x.toFixed(1)},${c.y.toFixed(1)},${c.z.toFixed(1)} ship ${G.renderer.ship.position.x.toFixed(1)},${G.renderer.ship.position.z.toFixed(1)}` : false;
    },
    /** Smoke test: a keyboard gust after `ms`. */
    gustIn(ms) {
        setTimeout(() => { G.kb.gust = true; }, ms);
        return true;
    },
    async shutdown() {
        await stopSource();
    },
    /** Smoke test: the sample voyage, check-in skipped after 4 s. */
    async smokeSample() {
        await startSample();
        setTimeout(() => { if (G.checkin && G.screen === 'checkin') G.checkin.start -= checkInMs(); }, 4000);
        return true;
    },
    /**
     * Smoke test of the calibration flow with a fake camera: 3 s of a bad reading first, then
     * gaze (and head) samples that follow the dot. Resolves with the screen after `ms`.
     */
    smokeCalibration(ms = 26000) {
        G.mode = 'camera';
        G.proc = newProcessor(false);
        startCalibration();
        const t0 = performance.now();
        let k = 0;
        const timer = setInterval(() => {
            const t = performance.now();
            const bad = t - t0 < 3000;
            G.proc.ingest({ k: 'valid', t, ok: !bad, name: bad ? 'kChestNotVisible' : 'kOk', hint: bad ? 'Sit back a little.' : '' });
            const target = G.calib ? { L: -1, C: 0, R: 1 }[CALIB_ORDER[Math.min(G.calib.index, 3)]] : 0;
            const n = Math.sin(k++ * 2.7);
            onSample({ k: 'gaze', t, raw: 0.5 + 0.015 * target + 0.004 * n, open: 0.3, head: 0.5 + 0.05 * target + 0.003 * n });
        }, 40);
        return new Promise((resolve) => setTimeout(() => {
            clearInterval(timer);
            resolve({ screen: G.screen, calibration: G.proc.calibration ? { wEye: +G.proc.calibration.wEye.toFixed(1), wHead: +G.proc.calibration.wHead.toFixed(1), noise: +G.proc.calibration.noise.toFixed(3) } : null });
        }, ms));
    },
    /**
     * Smoke run of camera mode with the real SDK on Chromium's fake camera (needs a key; there
     * is no face, so the game stays on the framing screen). Checks that the SDK takes the feed
     * and reports frames per second over the last `seconds`: camera, feed, SDK, game.
     */
    async smokeCamera(seconds = 20, feedMode = 'auto', readBuffer = 0, burnMs = 0, burnEvery = 1) {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        $('optPulse').checked = true;
        SteadyFeed.defaultMode = feedMode;
        if (readBuffer) SdkSource.readBuffer = readBuffer;
        await startCamera();
        if (!G.source) return { started: false, message: $('msg').textContent };
        let frames = 0;
        let on = true;
        const raf = () => {
            frames++;
            // burnMs: a made-up busy page (every `burnEvery`-th frame blocks the page this long).
            if (burnMs && frames % burnEvery === 0) for (const end = performance.now() + burnMs; performance.now() < end; );
            if (on) requestAnimationFrame(raf);
        };
        requestAnimationFrame(raf);
        const names = new Set();
        const watch = setInterval(() => names.add(G.proc && G.proc.valid ? G.proc.valid.name : '?'), 250);
        await sleep(6000); // camera, feed and SDK warm up
        const src = G.source;
        const t0 = performance.now();
        const a = { ...src.feed.stats, ...src.frames };
        const f0 = frames;
        await sleep(seconds * 1000);
        const s = (performance.now() - t0) / 1000;
        const b = { ...src.feed.stats, ...src.frames };
        on = false;
        clearInterval(watch);
        const per = (k) => +((b[k] - a[k]) / s).toFixed(1);
        const c = G.renderer.renderer.domElement;
        const out = {
            started: true,
            screen: G.screen,
            feedMode: src.feed.mode + (src.feed.way ? `/${src.feed.way}` : ''),
            readBuffer: SdkSource.readBuffer,
            camera: per('pictures'),
            feed: per('sent'),
            sdkTaken: per('taken'),
            sdkRefused: per('refused'),
            game: +((frames - f0) / s).toFixed(1),
            scene: `${c.width}x${c.height}`,
            valid: [...names],
            restarts: src.restarts,
            feedFailed: src.feed.failed,
        };
        await stopSource();
        return out;
    },
    /**
     * Smoke bench of the camera feed under the real page load (Chromium's fake camera, no SDK,
     * no key): the voyage draws as in play, the feed runs in `mode` ('auto' | 'canvas'), and a
     * reader takes every feed frame the way the SDK does (draw + full read-back on the page).
     * Resolves with frames per second: camera, feed, reader (mean and worst second), game.
     */
    async feedBench(seconds = 12, mode = 'auto', budget = 0, burnMs = 0) {
        if (budget) G.renderer.setPixelBudget(budget);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: false });
        const feed = new SteadyFeed(stream, { mode });
        const track = feed.stream.getVideoTracks()[0].clone();
        const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
        const canvas = new OffscreenCanvas(1, 1);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const readTimes = [];
        let frames = 0;
        let on = true;
        (async () => {
            while (on) {
                const { value, done } = await reader.read();
                if (done) break;
                if (!value) continue;
                if (canvas.width !== value.codedWidth || canvas.height !== value.codedHeight) {
                    canvas.width = value.codedWidth;
                    canvas.height = value.codedHeight;
                }
                ctx.drawImage(value, 0, 0);
                ctx.getImageData(0, 0, value.codedWidth, value.codedHeight);
                value.close();
                readTimes.push(performance.now());
            }
        })().catch((err) => console.warn('[feed] bench reader failed:', err));
        const raf = () => {
            frames++;
            // burnMs: a made-up busy page (each frame blocks the page this long), as on a slow GPU.
            for (const end = performance.now() + burnMs; performance.now() < end; );
            if (on) requestAnimationFrame(raf);
        };
        requestAnimationFrame(raf);
        await sleep(3000); // camera and feed warm up
        const t0 = performance.now();
        const a = { ...feed.stats };
        const f0 = frames;
        await sleep(seconds * 1000);
        const t1 = performance.now();
        const s = (t1 - t0) / 1000;
        const b = { ...feed.stats };
        const inWindow = readTimes.filter((t) => t >= t0 && t < t1);
        let worst = Infinity;
        for (let w = t0; w + 1000 <= t1; w += 1000) worst = Math.min(worst, inWindow.filter((t) => t >= w && t < w + 1000).length);
        on = false;
        const c = G.renderer.renderer.domElement;
        const out = {
            mode: feed.mode,
            camera: +((b.pictures - a.pictures) / s).toFixed(1),
            feed: +((b.sent - a.sent) / s).toFixed(1),
            read: +(inWindow.length / s).toFixed(1),
            readWorstSecond: worst,
            game: +((frames - f0) / s).toFixed(1),
            scene: `${c.width}x${c.height}`,
            failed: feed.failed,
        };
        try {
            await reader.cancel();
        } catch {
            // already closed
        }
        track.stop();
        feed.stop();
        for (const t of stream.getTracks()) t.stop();
        return out;
    },
    /** Smoke bench: draw `frames` frames of the current voyage, waiting for the GPU each time. */
    bench(frames = 90, budget = 0) {
        if (budget) G.renderer.setPixelBudget(budget);
        const gl = G.renderer.renderer.getContext();
        const px = new Uint8Array(4);
        const times = [];
        const cpu = [];
        let now = performance.now();
        for (let i = 0; i < frames; i++) {
            const t0 = performance.now();
            now += 33;
            G.renderer.draw(G.voyage, { steer: 0, guide: 0.5, chest: 0.5, pulse: 70 }, now);
            cpu.push(performance.now() - t0);
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
            times.push(performance.now() - t0);
        }
        cpu.sort((a, b) => a - b);
        times.sort((a, b) => a - b);
        const c = G.renderer.renderer.domElement;
        return { size: `${c.width}x${c.height}`, dpr: window.devicePixelRatio, cpuMs: +cpu[frames >> 1].toFixed(1), medianMs: +times[frames >> 1].toFixed(1), p90Ms: +times[Math.floor(frames * 0.9)].toFixed(1) };
    },
    /** Smoke test: a keyboard voyage, advanced `seconds` at once so hazards are on screen. */
    smokeVoyage(seconds = 0, tension = 0.5, sync = 0) {
        startKeyboard();
        G.kb.gust = true;
        G.kb.tension = tension;
        G.kb.sync = sync;
        G.kb.syncHold = sync || null;
        const v = G.voyage;
        for (let i = 0; i < seconds * 30 && v.phase !== 'done'; i++) {
            // Breath mode: a made-up breather who follows the path (as in the lighthouse rhythm).
            const shipX = v.course ? v.course.xAt(v.ship.z) / AMP_M : null;
            step(v, 1 / 30, { steer: Math.sin(i / 40), shipX, windDir: Math.sin(i / 90), breathTension: tension, tension, sync });
        }
        G.kb.autoBreath = Boolean(v.course);
        G.renderer.draw(G.voyage, { steer: 0 }, performance.now());
        updateHud();
        return true;
    },
};

init().then(() => { window.__game.ready = true; }).catch((err) => console.error('init failed:', err));
