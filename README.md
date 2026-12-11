# Through the Storm

Steer a small ship through a storm with your **eyes**. Your body sets the weather: calm breathing
calms the wind, a calm pulse (optional) calms the waves. The storm also fades by itself, at a
speed you choose, so every voyage ends in a calm sea.

A game for the DEV.to Presage SmartSpectra SDK Challenge, Round Two. Design: `docs/DESIGN.md`.

Status: work in progress (playable; three.js scene, procedural only: no image, model or sound files).

## Run

```bash
npm install
npm start          # build + open the game
npm test           # unit tests (signals, calm, storm simulation, replay)
npm run smoke      # load the page without a camera and run a keyboard voyage briefly
# picture: npx electron . --smoke --shot=out.png [--shot-at=<s>] [--shot-tension=<0..1>] [--smoke-wait=<ms>] [--smoke-sample]
# sound:   npx electron . --smoke --smoke-menu --smoke-audio=<dir>   (renders 5 scenes to WAV); --smoke-bow (bow splash rate)
```

You need Node.js 20+, a webcam, and a SmartSpectra API key (physiology.presagetech.com). The game
asks for the key on first start and keeps it encrypted on your computer. For development a `.env`
file with `SMARTSPECTRA_API_KEY=` also works.

## Controls

| Mode | Steering | Other |
|---|---|---|
| Camera | look left / right (after a 10 s eye calibration) | eyes closed 1.5 s = pause; look at the centre to sail on |
| Keyboard | arrow keys | `[` / `]` calmer / tenser, `G` gust |
| Guided tour | made-up signals with captions; an autopilot steers after the steering demo | Enter skips the check-in |

Esc pauses, Space continues. M mutes the sound. F9 (camera mode) records a signal sample for the judge replay.

## Layout

```
main.js              Electron main: key storage (safeStorage), logbook, delete data, samples
preload.js           bridge for the page
src/game.js          screens, run flow, frame loop (30 fps cap)
src/sdk-source.js    camera + SmartSpectra session -> samples; restart watchdog
src/steady-feed.js   steady 30 fps camera copy for the SDK
src/processor.js     samples -> steering, tension, gust and pause events
src/gaze.js          iris position between the eye corners, calibration
src/calm.js          breath detector, calm check-in, tension model
src/storm.js         voyage simulation (pure, seeded)
src/replay.js        sample recording and playback
src/audio.js         sound made live with Web Audio (no sound files)
src/render3d.js      three.js scene: Gerstner ocean, cloud sky, ship, hazards, rain, birds
src/render3d-shaders.js  GLSL for ocean, sky, decals, overlay
src/render2d.js      old Canvas 2D renderer (fallback)
samples/tour.json    guided tour (made-up signals); rebuild: node tools/make-tour.js
tools/               tour builder and check, probe evaluation, probe-to-sample (development)
```
