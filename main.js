// main.js — Electron main process for Through the Storm.
//
// - API key: entered once on the consent screen and kept encrypted with Electron safeStorage
//   (userData/key.bin). For development a .env file (SMARTSPECTRA_API_KEY) also works.
// - Logbook: userData/logbook.json (date, mode, settings, result; no body values).
// - Delete my data: removes the logbook (the page clears its own settings).
// - Sample voyage: samples/voyage.json (or a development sample) is read here, because the
//   page is sandboxed. Recording a new sample (developer key F9) writes to userData/recordings.
// - Camera (video only) is granted to our own local page, nothing else.
// - Clean shutdown: the page stops the SDK before the window goes away.
// - `--smoke`: load the page, report renderer errors for 3 s, quit (exit code 1 on errors).

'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, session, ipcMain, safeStorage } = require('electron');
const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

const SMOKE = process.argv.includes('--smoke');
// --shot=<file.png>: with --smoke, save a picture of the page after the keyboard voyage ran.
const SHOT = (process.argv.find((a) => a.startsWith('--shot=')) || '').slice(7);
// --shot-at=<s> (default 25) and --shot-tension=<0..1> (default 0.5): voyage time and body
// tension simulated before the picture (e.g. --shot-at=200 --shot-tension=0 for a calm sea).
// --shot-sync=<0..1>: lighthouse sync held during the smoke voyage.
const argNum = (name, dflt) => {
    const a = process.argv.find((x) => x.startsWith(`--${name}=`));
    const n = a ? Number(a.split('=')[1]) : NaN;
    return Number.isFinite(n) ? n : dflt;
};
const SHOT_AT = argNum('shot-at', 25);
// --smoke-sample: run the sample voyage (replay) instead of the keyboard voyage; picture after ~12 s.
const SMOKE_SAMPLE = process.argv.includes('--smoke-sample');
const SMOKE_WAIT_AFTER_MS = argNum('smoke-wait', 0); // extra wait before the picture
// Smoke runs use their own profile, so they never touch the player's logbook or settings.
if (SMOKE) app.setPath('userData', path.join(require('os').tmpdir(), 'through-the-storm-smoke'));
// --smoke-feed[=canvas]: bench the camera feed (see below); --show: smoke with a visible window,
// so the page draws at its real frame rate.
const SMOKE_FEED = (() => {
    const a = process.argv.find((x) => x === '--smoke-feed' || x.startsWith('--smoke-feed='));
    return a ? a.split('=')[1] || 'auto' : '';
})();
const SMOKE_SHOW = process.argv.includes('--show');
if (SMOKE && SMOKE_FEED) {
    // The feed bench never opens the real camera: Chromium's test pattern at --cam-fps (20).
    app.commandLine.appendSwitch('use-fake-device-for-media-stream', `fps=${argNum('cam-fps', 20)}`);
    app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
const SHOT_TENSION = argNum('shot-tension', 0.5);
const SHOT_SYNC = argNum('shot-sync', 0); // 0..1 simulated lighthouse sync (held for the picture)
const SMOKE_WAIT_MS = 3000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const QUIT_DELAY_MS = 300;
const LOGBOOK_MAX = 500;
const SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
const SAMPLE_FILES = ['tour.json', 'voyage.json', 'dev-probe.json'];

const userFile = (name) => path.join(app.getPath('userData'), name);

function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function writeAtomic(file, text) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await fs.promises.writeFile(tmp, text, 'utf8');
    await fs.promises.rename(tmp, file);
}

// ---- API key ---------------------------------------------------------------------------------

function envKey() {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        try {
            process.loadEnvFile(envPath);
        } catch (err) {
            console.warn('[main] could not read .env:', err.message);
        }
    }
    return (process.env.SMARTSPECTRA_API_KEY || '').trim();
}

function storedKey() {
    try {
        const buf = fs.readFileSync(userFile('key.bin'));
        return safeStorage.decryptString(buf).trim();
    } catch {
        return '';
    }
}

async function saveKey(key) {
    if (typeof key !== 'string' || !/^[\w.-]{8,200}$/.test(key.trim())) throw new Error('that does not look like an API key');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('encrypted storage is not available on this computer');
    const file = userFile('key.bin');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, safeStorage.encryptString(key.trim()));
}

async function forgetKey() {
    await fs.promises.rm(userFile('key.bin'), { force: true });
}

// ---- logbook -------------------------------------------------------------------------------

async function loadLogbook() {
    try {
        const parsed = JSON.parse(await fs.promises.readFile(userFile('logbook.json'), 'utf8'));
        return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[main] could not read the logbook:', err.message);
        return [];
    }
}

async function addLogbookEntry(entry) {
    if (!entry || typeof entry !== 'object') throw new Error('bad logbook entry');
    const entries = await loadLogbook();
    entries.push(entry);
    const kept = entries.slice(-LOGBOOK_MAX);
    await writeAtomic(userFile('logbook.json'), JSON.stringify({ version: 1, entries: kept }, null, 2) + '\n');
    return { path: userFile('logbook.json'), entries: kept };
}

// ---- samples -------------------------------------------------------------------------------

async function loadSample() {
    for (const name of SAMPLE_FILES) {
        const file = path.join(__dirname, 'samples', name);
        try {
            const stat = await fs.promises.stat(file);
            if (stat.size > SAMPLE_MAX_BYTES) continue;
            return { name, json: JSON.parse(await fs.promises.readFile(file, 'utf8')) };
        } catch {
            // try the next one
        }
    }
    return null;
}

async function saveRecording(json) {
    const text = JSON.stringify(json);
    if (text.length > SAMPLE_MAX_BYTES) throw new Error('recording too large');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = path.join(app.getPath('userData'), 'recordings', `voyage-${stamp}.json`);
    await writeAtomic(file, text);
    return { path: file };
}

// ---- IPC -----------------------------------------------------------------------------------

function trusted(event) {
    const frame = event.senderFrame;
    const url = (frame && frame.url) || (event.sender && event.sender.getURL()) || '';
    return url.startsWith('file://');
}

function handle(channel, fn) {
    ipcMain.handle(channel, (event, ...args) => {
        if (!trusted(event)) throw new Error(`${channel} refused`);
        return fn(...args);
    });
}

function bindIpc() {
    handle('key:get', () => storedKey() || envKey());
    handle('key:set', (key) => saveKey(key));
    handle('key:forget', () => forgetKey());
    handle('logbook:load', async () => ({ path: userFile('logbook.json'), entries: await loadLogbook() }));
    handle('logbook:add', (entry) => addLogbookEntry(entry));
    handle('data:delete', async () => {
        await fs.promises.rm(userFile('logbook.json'), { force: true });
        await fs.promises.rm(userFile('session.log'), { force: true });
        await fs.promises.rm(path.join(app.getPath('userData'), 'recordings'), { recursive: true, force: true });
        return true;
    });
    handle('sample:load', () => loadSample());
    handle('sample:save', (json) => saveRecording(json));
    ipcMain.on('app:quit', (event) => {
        if (!trusted(event)) return;
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) win.close();
    });
}

// ---- technical session log -----------------------------------------------------------------
// userData/session.log, replaced at each start: camera speed, SDK restarts, calibration quality,
// graphics steps, warnings and errors. Only lines the game tags for it; no body values.

const LOG_TAGS = /^\[(sdk|calibration|perf|feed|valid|smartspectra)/;
const LOG_MAX_BYTES = 2 * 1024 * 1024;

function startSessionLog(win) {
    const file = userFile('session.log');
    let size = 0;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `Through the Storm session ${new Date().toISOString()} (electron ${process.versions.electron})\n`);
    } catch {
        return;
    }
    win.webContents.on('console-message', (e) => {
        const { level, message } = e;
        const isProblem = level === 'error' || level === 'warning' || level === 2 || level === 3;
        if (!isProblem && !LOG_TAGS.test(message)) return;
        if (/Electron Security Warning/.test(message)) return;
        const line = `${new Date().toISOString().slice(11, 23)} ${isProblem ? level + ' ' : ''}${message}\n`;
        size += line.length;
        if (size > LOG_MAX_BYTES) return;
        fs.appendFile(file, line, () => {});
    });
}

// ---- window --------------------------------------------------------------------------------

async function shutdownPage(win) {
    const wc = win.webContents;
    if (win.isDestroyed() || wc.isDestroyed() || wc.isCrashed()) return;
    try {
        await withTimeout(wc.executeJavaScript('window.__game ? window.__game.shutdown() : null'), SHUTDOWN_TIMEOUT_MS, 'page shutdown');
    } catch (err) {
        console.warn('[main] clean shutdown failed, closing anyway:', err.message || err);
    }
}

function createWindow() {
    const win = new BrowserWindow({
        width: argNum('win-w', 1400),
        height: argNum('win-h', 860),
        minWidth: 1000,
        minHeight: 620,
        title: 'Through the Storm',
        backgroundColor: '#0a1520',
        show: !SMOKE || SMOKE_SHOW,
        webPreferences: {
            preload: require.resolve('@smartspectra/node-sdk/preload'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
        },
    });
    bindSmartSpectraIpc(win);
    startSessionLog(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.setMenuBarVisibility(false);

    let closing = false;
    win.on('close', (event) => {
        event.preventDefault();
        if (closing) return;
        closing = true;
        shutdownPage(win).finally(() => {
            if (!win.isDestroyed()) win.destroy();
        });
    });

    if (SMOKE) {
        let errors = 0;
        win.webContents.on('console-message', (e) => {
            const { level, message } = e;
            const isError = level === 'error' || level === 3;
            if (isError) errors++;
            if (isError || level === 'warning' || level === 2) console.log(`[renderer ${isError ? 'error' : 'warning'}] ${message}`);
        });
        win.webContents.on('render-process-gone', (_e, details) => {
            errors++;
            console.log('[smoke] renderer gone:', details && details.reason);
        });
        win.webContents.on('did-finish-load', () => {
            setTimeout(async () => {
                let ready = false;
                try {
                    ready = await win.webContents.executeJavaScript('Boolean(window.__game && window.__game.ready)');
                    // Exercise the keyboard voyage for a moment: the loop and the renderer run.
                    if (process.argv.includes('--smoke-calib')) {
                        const r = await win.webContents.executeJavaScript(`window.__game.smokeCalibration(${argNum('calib-ms', 26000)})`);
                        console.log(`[smoke] calibration: ${JSON.stringify(r)}`);
                    } else if (process.argv.includes('--smoke-menu')) {
                        // stay on the start screen (picture of the menu)
                    } else if (SMOKE_SAMPLE) await win.webContents.executeJavaScript('window.__game.smokeSample()');
                    else await win.webContents.executeJavaScript(`window.__game.smokeVoyage(${SHOT ? SHOT_AT : 0}, ${SHOT_TENSION}, ${SHOT_SYNC})`);
                } catch (err) {
                    console.log('[smoke] page check failed:', err.message || err);
                }
                // --ship-view=<side|rear|bow|deck|top>: a close picture of the ship (no hazards around).
                const shipView = (process.argv.find((x) => x.startsWith('--ship-view=')) || '').split('=')[1];
                if (shipView) {
                    const ok = await win.webContents.executeJavaScript(`window.__game.shipView(${JSON.stringify(shipView)})`).catch((e) => String(e));
                    console.log(`[smoke] ship view ${shipView}: ${ok}`);
                }
                const waitMs = (SMOKE_SAMPLE ? 12000 : 2500) + SMOKE_WAIT_AFTER_MS;
                // --shot-gust: a keyboard gust 350 ms before the picture (gust feedback check).
                if (process.argv.includes('--shot-gust')) {
                    win.webContents.executeJavaScript(`window.__game.gustIn(${Math.max(0, waitMs - 350)})`).catch(() => {});
                }
                await new Promise((r) => setTimeout(r, waitMs));
                // --smoke-feed[=auto|canvas]: camera feed bench with Chromium's fake camera, e.g.
                // electron . --smoke --show --smoke-feed --cam-fps=20   (no real camera, no SDK, no key)
                // --smoke-feed=sdk or sdk-canvas: camera mode with the real SDK (key from .env) on
                // the fake camera, worker feed or page-timer feed.
                if (SMOKE_FEED.startsWith('sdk')) {
                    try {
                        const f = await win.webContents.executeJavaScript(`window.__game.smokeCamera(${argNum('feed-s', 20)}, ${JSON.stringify(SMOKE_FEED === 'sdk-canvas' ? 'canvas' : 'auto')}, ${argNum('read-buffer', 0)}, ${argNum('burn-ms', 0)}, ${argNum('burn-every', 1)})`);
                        console.log(`[smoke] camera: ${JSON.stringify(f)}`);
                    } catch (err) {
                        console.log('[smoke] camera run failed:', err.message || err);
                    }
                } else if (SMOKE_FEED) {
                    try {
                        const f = await win.webContents.executeJavaScript(`window.__game.feedBench(${argNum('feed-s', 12)}, ${JSON.stringify(SMOKE_FEED)}, ${argNum('budget', 0)}, ${argNum('burn-ms', 0)})`);
                        console.log(`[smoke] feed: ${JSON.stringify(f)}`);
                    } catch (err) {
                        console.log('[smoke] feed bench failed:', err.message || err);
                    }
                }
                if (process.argv.includes('--bench')) {
                    try {
                        const b = await win.webContents.executeJavaScript(`window.__game.bench(90, ${argNum('budget', 0)})`);
                        console.log(`[smoke] bench: ${JSON.stringify(b)}`);
                    } catch (err) {
                        console.log('[smoke] bench failed:', err.message || err);
                    }
                }
                const audioOut = (process.argv.find((a) => a.startsWith('--smoke-audio=')) || '').split('=')[1];
                if (audioOut) {
                    try {
                        const r = await win.webContents.executeJavaScript('window.__game.audioRender()');
                        fs.mkdirSync(audioOut, { recursive: true });
                        for (const [name, s] of Object.entries(r)) {
                            fs.writeFileSync(path.join(audioOut, `${name}.wav`), Buffer.from(s.wav, 'base64'));
                            console.log(`[smoke] audio ${name}: rms ${s.rms}, peak ${s.peak}${s.nan ? ', NaN!' : ''}`);
                        }
                    } catch (err) {
                        console.log('[smoke] audio failed:', err.message || err);
                    }
                }
                if (process.argv.includes('--smoke-bow')) {
                    for (const w of [0.15, 0.5, 0.9]) {
                        const b = await win.webContents.executeJavaScript(`window.__game.bowStats(${w}, 30)`).catch((e) => String(e));
                        console.log(`[smoke] bow: ${JSON.stringify(b)}`);
                    }
                }
                if (process.argv.includes('--smoke-state')) {
                    const st = await win.webContents.executeJavaScript('window.__game.state()').catch((e) => String(e));
                    console.log(`[smoke] state: ${JSON.stringify(st)}`);
                }
                if (SHOT) {
                    try {
                        const img = await win.webContents.capturePage();
                        fs.writeFileSync(SHOT, img.toPNG());
                        console.log(`[smoke] picture saved: ${SHOT} (${img.getSize().width}x${img.getSize().height})`);
                    } catch (err) {
                        console.log('[smoke] picture failed:', err.message || err);
                    }
                }
                if (!ready) errors++;
                console.log(`[smoke] page ready: ${ready}, renderer errors: ${errors}`);
                process.exitCode = errors ? 1 : 0;
                win.close();
            }, SMOKE_WAIT_MS);
        });
    }

    win.loadFile(path.join(__dirname, 'index.html'), { query: { smoke: SMOKE ? '1' : '0' } });
}

app.whenReady().then(() => {
    session.defaultSession.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'preload.js') });
    bindIpc();
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
        const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
        const mediaTypes = (details && details.mediaTypes) || [];
        const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
        // Smoke runs get no camera, but for the feed bench (it runs with Chromium's fake camera).
        callback((!SMOKE || Boolean(SMOKE_FEED)) && permission === 'media' && cameraOnly && url.startsWith('file://'));
    });
    createWindow();
});

app.on('window-all-closed', () => {
    setTimeout(() => app.quit(), QUIT_DELAY_MS);
});
