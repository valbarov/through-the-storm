# Through the Storm

[![test](https://github.com/valbarov/through-the-storm/actions/workflows/test.yml/badge.svg)](https://github.com/valbarov/through-the-storm/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Calm the storm by calming yourself.** Steer a small sailing ship through a storm with your
**breath**: breathe in and it sails right, breathe out and it sails left. Sail through the gaps
in the rocks: they come further apart, so you must breathe slower to pass them, deeper at first,
then lighter, until your breathing is calm and the storm breaks up. Your **eyes turn the wind** to
blow wreckage off the path, and a calm pulse (optional) calms the waves. Prefer the eyes? Eye
steering is a setting. The storm also ends by itself, so every voyage ends in a calm sea.

Built for the DEV.to Presage SmartSpectra SDK Challenge (Round Two) with the
[Presage SmartSpectra SDK](https://physiology.presagetech.com), Electron and three.js.

![Guided tour: the ship in the storm, a caption, and the signals panel with breathing and pulse](docs/images/tour.jpg)

| The storm | The calm sea at the end |
|---|---|
| ![Storm with rocks and lost cargo](docs/images/storm.jpg) | ![Calm sea with the lighthouse, birds and the sun](docs/images/calm.jpg) |

## How it plays

**Breath mode (default)**

| Your body (from the camera) | In the game |
|---|---|
| Breathing in / out | The ship sails right / left |
| Breathing slower (to reach the gaps in the rocks, between a red and a green light) | The gaps come further apart, wider, then closer to the middle (lighter breaths); calm breathing breaks the storm up |
| Where you look (left / centre / right) | The wind direction: it blows floating wreckage off the path |
| Pulse (only if you opt in) | Wave height and the red lamp on the mast |
| Eyes closed for 1.5 s | Pause |

Setting "show the path as a light on the water" (off by default) makes it easier.

**Eye mode (setting "Steer the ship with: Eyes")**

| Your body (from the camera) | In the game |
|---|---|
| Where you look (eyes, and head if you like) | The ship steers left and right |
| Breathing: slow and even | The wind drops |
| A sharp breath | A gust pushes the ship sideways |
| Pulse (only if you opt in) | Wave height and the red lamp on the mast |
| Breathing in step with the lighthouse | The storm calms faster and a calm lane opens |
| Eyes closed for 1.5 s | Pause |

- **The goal is the calm**, not the score. Most of the score is for how soon you calmed the storm.
- Keep clear of rocks, debris and lightning. Hits cost hull and points.
- **Lost cargo** (yellow crates) gives a small bonus. It is a side task.
- Before the voyage: a short eye calibration (look at three dots) and a check-in that sets your
  own baseline: 10 s of normal breathing, and in breath mode two breaths with a ring (it finds
  which way your chest trace goes and how late it comes).
- All the sound is made live (rain, wind, sea, the bow cutting the waves, thunder). There are no
  sound, image or model files.

## Quick start

### Download and play (Windows 10 or 11, x64; nothing to install)

1. Download **Through-the-Storm-0.1.0-win-x64-portable.exe** from the
   [latest release](https://github.com/valbarov/through-the-storm/releases/latest).
2. Double-click it. The file is not code-signed, so Windows may show "Windows protected your PC":
   choose **More info**, then **Run anyway**.
3. A picture of the ship shows while the game unpacks (about 30 seconds). Then the start screen
   opens. **Guided tour (no camera)** and **Play with keyboard only** need no key and no camera.

For a faster start, download the `.zip` from the same page, extract it, and run
`Through the Storm.exe` in the folder. For camera play you need a **webcam** and a **SmartSpectra
API key** (from [physiology.presagetech.com](https://physiology.presagetech.com)); paste the key
on the start screen.

### From source

You need **Windows 10 or 11 (x64)**, **Node.js 24 or newer**, and for camera play a **webcam** and
a **SmartSpectra API key**.

```bash
git clone https://github.com/valbarov/through-the-storm.git
cd through-the-storm
npm install
npm start
```

On the start screen choose one of:

- **Guided tour (no camera)**: a 3-minute tour with captions that shows every feature of the
  steering mode chosen in Settings (breath by default). It uses made-up signals, so it needs no
  camera and no API key. Enter skips the check-in.
- **Play with keyboard only**: no camera, no key.
- **Sail with the camera**: paste your API key once; it is kept encrypted on your computer
  (Electron `safeStorage`). For development, a `.env` file with `SMARTSPECTRA_API_KEY=` also
  works (see `.env.example`).

Tips for camera play: sit about an arm's length from the camera with your face and chest in view,
in even light. The eye calibration is kept until you close the game; restart the game to
calibrate again.

## Controls

| Mode | Steering | Other keys |
|---|---|---|
| Camera, breath mode | breathe in / out (eyes turn the wind) | close your eyes 1.5 s to pause; look at the middle to sail on |
| Keyboard, breath mode | hold Space or Up = breathe in | ← → turn the wind |
| Camera, eye mode | look left / right | close your eyes 1.5 s to pause; look at the middle to sail on |
| Keyboard, eye mode | arrow keys | `[` / `]` calmer / tenser, `G` gust, hold `B` = in step with the lighthouse |
| Guided tour | a made-up player steers (breath mode: its breathing is made live; eye mode: an autopilot after the steering demo) | Enter skips the check-in |

All modes: **Esc** pauses (Esc again: back to the menu), **Space** continues, **M** mutes the
sound, **Enter** skips the ending. F9 (camera mode, for development) records a signal sample.

## Settings

On the start screen: use my pulse, the lighthouse breathing guide, SDK telemetry (off by default,
this session only). Under **Settings**: storm length (2 / 4 / 6 min), calm help, steering
sensitivity, steer with eyes and head or eyes only, sound (off / low / normal / high), show the
camera and signals panel, **hide my face** (the panel and the set-up screen show only the face
points the SDK sends, not the camera picture: good for screen recordings), reduced motion.

## Privacy and safety

- The camera starts only when you press **Sail with the camera**, and runs only during set-up and
  the voyage.
- **No video is saved or sent by this game.** Signal values stay in memory and are dropped when
  the voyage ends. The face points for "hide my face" are only drawn, never stored or recorded.
- The SDK contacts Presage servers, for example to check the API key. SDK telemetry is off unless
  you tick the box. See Presage's
  [telemetry and privacy page](https://smartspectra.presagetech.com/docs/telemetry-and-privacy).
- Saved on your computer only: the logbook (date, settings, time, hits, score; no body values),
  the settings, and a short technical log of the last session (no body values).
  **Delete my data** on the start screen removes them. **Forget API key** removes the key.
- This is a game, **not a medical device**. The numbers are estimates and say nothing about your
  health. Breathe normally at any time; if you feel dizzy or unwell, stop and rest.

## Development

```bash
npm test           # unit tests: signals, gaze, calm, course, storm, replay, tours, sound mix, camera feed
npm run build      # bundle src/ into dist/game.bundle.js (npm start does this too)
npm run smoke      # open the game without a camera and run a short keyboard voyage
npm run dist       # Windows packages in release/: a one-file .exe and a .zip (electron-builder)
```

Smoke options (`npx electron . --smoke ...`):

| Option | What it does |
|---|---|
| `--shot=out.png [--shot-at=<s>] [--shot-tension=<0..1>] [--shot-sync=<0..1>] [--smoke-wait=<ms>]` | take a picture of a keyboard voyage |
| `--smoke-sample` | run the guided tour |
| `--smoke-menu` | stay on the start screen |
| `--ship-view=side\|rear\|bow\|deck\|top` | close picture of the ship (with `--shot`) |
| `--smoke-audio=<dir>` | render 5 sound scenes to WAV files and print their loudness |
| `--smoke-bow` | print the bow motion and bow splash rate at three sea states |
| `--bench` | time 90 frames of the 3D scene |
| `--show --smoke-feed[=canvas] [--cam-fps=20] [--burn-ms=<ms>]` | bench the camera feed on Chromium's test camera (no real camera, no SDK, no key) |
| `--show --smoke-feed=sdk [--burn-ms=<ms> --burn-every=<n>]` | camera mode with the real SDK on the test camera (needs a key in `.env`): frames per second the SDK took |

Smoke runs use a temporary profile, so they do not touch your logbook or key.
The breath-mode guided tour is made live by `src/breath-tour.js`. The eye-mode tour is built by
`node tools/make-tour.js` (writes `samples/tour.json`); `node tools/check-tour.js` runs it
through the real signal processor and storm.

The full design, the measured numbers from the probes and the playtest changes are in
[docs/DESIGN.md](docs/DESIGN.md).

### Layout

```
main.js              Electron main: key storage (safeStorage), logbook, delete data, samples, smoke runs
preload.js           bridge for the page
index.html           start screen, calibration, HUD, pause, logbook
src/game.js          screens, run flow, frame loop
src/sdk-source.js    camera + SmartSpectra session -> samples; restart watchdog
src/steady-feed.js   steady 30 fps camera copy for the SDK (made in a worker)
src/processor.js     samples -> steering, tension, gust and pause events
src/gaze.js          iris position between the eye corners, calibration
src/calm.js          breath detector, calm check-in, tension model, lighthouse guide
src/storm.js         voyage simulation (pure, seeded): storm, hazards, cargo, score
src/course.js        breath mode: the breathing path, its rock gates and pace (pure)
src/replay.js        sample recording and playback (eye-mode guided tour)
src/breath-tour.js   breath-mode guided tour: a made-up player made live
src/audio.js         sound made live with Web Audio
src/face-dots.js     "hide my face": draws the SDK face points instead of the camera picture
src/render3d.js      three.js scene: ocean, sky, ship, hazards, rain, birds, lighthouse
src/render3d-*.js    GLSL shaders and lightning
src/render2d.js      Canvas 2D fallback renderer
samples/tour.json    guided tour (made-up signals)
tools/               tour builder and checks, probe evaluation (development)
test/                node:test unit tests
docs/                design notes and README pictures
```

## License

The code in this repository is under the [MIT License](LICENSE).

It uses, but does not include:

- **Presage SmartSpectra SDK** (`@smartspectra/node-sdk`): proprietary, installed from npm and
  used under [Presage's Terms of Service](https://physiology.presagetech.com/tos). You need your
  own API key. The MIT License of this repository does not cover the SDK.
- [three.js](https://threejs.org), [Electron](https://www.electronjs.org) and
  [esbuild](https://esbuild.github.io), all under the MIT License.

"Presage" and "SmartSpectra" are names of Presage Technologies. This project is not made or
endorsed by them.
