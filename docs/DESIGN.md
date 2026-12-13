# Through the Storm — design

A game for the DEV.to Presage SmartSpectra SDK Challenge, Round Two
(submissions due 2026-12-27, 11:59 PM PST; target category: **Best Game or Interactive Experience**).

You steer a small ship through a severe storm. You steer with your **eyes**. Your **body sets
the weather**: calm breathing calms the wind, a calm pulse calms the waves. The storm also fades
**by itself**, at a speed the player chooses, so every run ends. When it is gone, the sea is calm,
the sun comes out, birds fly, and the ship sails over the horizon.

Core rule, in one line: **the calmer you are, the sooner and the gentler the storm ends.**

## Rules for this project

- **New project.** New repo, new code. The November entry (Breathless Reef) may not be reused.
  Lessons from it are fine; no files are copied from it.
- **One deep idea.** Few signals, each with a clear job. No expression buttons.
- **Holding your breath never helps.** No mechanic rewards it (see Safety).
- **Measure first, build second.** Days 1-2 test the risky signals and decide go or no-go.
  The numbers go into the article.

## Breath mode (default since 2026-12-11, user decision)

Playtests: steering with the eyes was not comfortable. Now the default control is the breath;
eye steering stays as a setting ("Steer the ship with: Eyes").

- **Breath steers.** Breathing in moves the ship right, breathing out moves it left. Ship x =
  chest level x 9 m: `ChestPosition` (src/calm.js) gives 0 in the middle of the breath (middle =
  (min + max) / 2 over the last 12 s, so posture drift does not move the ship) and +/-1 at the
  top / bottom of a normal check-in breath. Holding the breath keeps the ship straight.
- **The rocks are the guide** (user, same day: "let the obstacles force the breath, the user
  should change the breath pace to avoid them"). The path (src/course.js) is a breathing curve,
  40% in, 60% out, that is NOT drawn by default (setting "show the path as a light", off). At
  every turn a gate of low rocks leaves a gap (clear water +/-3.8 m), marked by a red beacon
  (inside) and a green one (outside). As the path slows, the gaps come further apart, so the
  player must breathe slower to pass them. Passed gate rocks are hidden (camera view).
  Warmup: 1 breath at the player's own pace with practice gates (outer walls only, not counted). Slow phase: each good breath (both gaps)
  makes the next 12% longer, up to 10 s (6/min); depth asked = pace ratio, max 1.5 (never more
  air per minute than at the start, so no over-breathing); inner and outer walls. Light phase: at
  6/min each good breath asks 0.1 less depth, down to 0.5; only the outer wall (a lighter breath
  is fine). Calm: 2 good breaths at 0.5 depth; the storm breaks up in 10 s.
- **It never pushes.** 2 missed breaths in a row step back by the main cause: too shallow or too
  deep in the slow phase -> less depth asked (the pace stays); out of step -> the pace goes back;
  too deep in the light phase -> less light.
- **Delay.** The probe showed the chest trace half-way up ~1.2-1.4 s after a cue (person + SDK).
  The check-in ends with 2 cued breaths (ring: in 2.5 s, out 2.5 s); `detectSign` finds the
  trace direction (flips it if upside down) and the delay. With the path hint on, the
  lighthouse is a rhythm cue that runs that much ahead of the path; with it off (default) the
  lamp shows the player's own breath and the player learns to lead the ship. In play, at each turn the ship's track is fitted to the path
  shifted in time, and the lead moves half way to the best shift (+/-0.8 s search, 0..1.6 s).
- **Eyes turn the wind** (left / centre / right after the same calibration). The wind does not
  move the ship; it blows floating wreckage, which drifts in on the path ahead, off the path.
- **Storm:** the storm length is now a time limit; the path's progress pulls the storm down
  (S <= 1 - 0.85 x progress), calm breaks it up. No rogue waves (removed in both modes, user:
  "remove giant waves"; the sea is also lower: amplitude 0.12 + 1.05 x waves^1.15 m, was 1.75); lightning strikes only far off
  the path; hits do not slow the ship (the path is laid in time at 9 m/s).
- Pulse (opt-in) still sets the waves. Cargo floats on the path. Logbook: breaths through the
  gaps (a game result, no body values).
- Keyboard: hold Space (or Up) = breathe in; arrows turn the wind.
- Missed-gap notes compare the breathing rate with the path's: "Breathe slower: the gaps are
  further apart" / "A little faster" / too shallow / too deep.
- Model check (made-up breather in tests/simulation): following the path's rhythm from 15/min,
  calm at ~3 min with no rock hits; a learned lead of 1.2 s when 0.3 s was assumed; a player who
  never breathes deeper still reaches calm (the depth asked comes down). Not yet played with a
  real camera.
- **Guided tour follows the setting.** Breath mode: `src/breath-tour.js`, a made-up player whose
  signals are made live (so they can answer the adaptive course) and go through the real
  processor, course and storm. Check-in at 15/min, the two ring breaths 0.7 s late; in the
  voyage it reaches each gap, breathes too fast for one breath after ~30 s (a scripted miss with
  its note), looks left / right to blow wreckage away, pulse 74 -> 62. Captions are queued by
  what happens (start, gaps, slower and deeper, wreckage, the miss, pulse, light, calm, ending).
  `test/breath-tour.test.js` runs it without the page: sign +1, delay 700 ms, depth 1, rate 15;
  calm in ~3 min, 42/44 gaps (the 2 misses are the scripted breath). Eye mode still plays
  `samples/tour.json`; the recorded sample stays eye mode.

## Signals

| Signal (SmartSpectra) | Game use | Time scale |
|---|---|---|
| Face landmarks: iris vs eye corners | **Steering** (horizontal gaze only) | instant |
| Face landmarks: eye openness (EAR) | Ignore gaze while the eyes are closed; eyes closed 1.5 s = pause | instant |
| Breathing trace (chest) | **Gusts**: a sharp, fast breath in makes a gust that pushes the ship sideways | each breath |
| Breathing rate | **Wind strength** (vs your own calm baseline) | 15 s average |
| Pulse (opt-in) | **Wave height** (vs your own calm baseline) | 25 s average, only when the SDK marks it stable |
| Talking | Breathing and pulse effects freeze (neutral) while you talk; a hint says "quiet helps the sea" | instant |
| Validation status | Shown as a plain hint; affected effects freeze (neutral), never punish | instant |

Not used: single blinks as triggers, expressions, HRV, head pose.

### Gaze steering

- Gaze value per eye: iris centre position between the two eye corners, from 0 (one corner) to
  1 (the other). Landmarks are the 478-point MediaPipe layout with iris (points 468-477 are the
  irises). Corners: 33/133 and 362/263. Average both eyes; drop an eye whose EAR says "closed".
- **Calibration** (about 10 s, before the calm check-in): look at dots at 25%, 50% and 75% of
  the screen width, about 2.5 s each. This maps raw gaze to -1..1. (Playtest 2026-12-10: dots at
  the screen edges made the player lose sight of the ship; full steering now sits in the middle
  half of the screen.)
- Steering: the ship turns toward where you look. Dead zone 0.2, full turn at 0.85, smoothing
  about 120 ms, sensitivity in settings. Iris centre = mean of the 5 iris points (steadier).
  Ship side speed 14 m/s with a 0.25 s response (sharp).
- **Look where you want to go.** If you stare at a rock, you steer into it. You look at the gap.
  This is the skill of the game (sailors and riders know it), and the help screen says so.
- HUD sits at the **top centre** and the signals panel at the **bottom centre**, so reading them
  does not steer the ship (only left/right gaze steers).
- Gaze is ignored while the eyes are closed or the landmarks are not valid; the ship then holds
  its course.
- **Fallback** if the day-1 test fails: small head tilt (roll) for steering, and vital-sign
  effects freeze during strong head moves. Keyboard always works (arrow keys).

### Calm check-in

30 s on the deck at the harbour, before sailing. The game records the player's **breathing rate
baseline** and, if pulse is on, the **pulse baseline** (median of stable readings). If the pulse
is not stable within 45 s, the run uses breathing only and says so. The baseline is the player's
own: a fast breather is not punished for being a fast breather.

**The baseline learns downwards** (added 2026-12-10, after "what if the player is already
calm?"). If the player starts tense, the check-in would make "tense" count as calm. So during
the voyage, when breathing is slower than the baseline (and steady, CV < 0.25) or the pulse is
lower, the baseline moves towards it with a 60 s time constant. It never moves up, never goes
below 70% (breathing) / 85% (pulse) of the check-in value, and does not learn from breathing
while the player follows the lighthouse guide (sync > 0.3), because guided slow breathing is not
their natural calm.

### Tension value

`tension` 0..1 says how far the body is above its own calm baseline right now:

- `breathTension`: breathing rate above baseline (0 at or below baseline, 1 at +6 breaths/min),
  plus how uneven the breath intervals are.
- `pulseTension` (pulse on and stable): 0 at or below baseline, 1 at +15 bpm.
- `tension = max(breathTension, pulseTension)` with pulse; `breathTension` without pulse.
- Talking, invalid readings, or no breath seen for more than 12 s: tension holds its last value
  and slowly moves to 0.5 (neutral). It never drops to 0 because the signal is missing.

### Lighthouse guide (calm as a skill)

A player who is already calm reads tension 0 at once and had nothing left to do. The guide gives
calm an active goal. A lighthouse stands on the horizon ahead (it moves with the camera, so it is
never reached). Its lamp brightens for 4 s (breathe in) and fades for 6 s (breathe out): 6
breaths per minute. A HUD box under the top bar repeats it: lamp, "breathe in / breathe out", and
an "in step" bar.

- `sync` 0..1: best Pearson correlation between the chest trace and the guide over the last 20 s,
  at a lag of -0.1..+0.2 of the period (people lead the light a little, the SDK is a little late),
  mapped 0.35 -> 0 and 0.7 -> 1, smoothed (3 s). Starts counting 10 s into the voyage. Invalid
  reading or talking: sync falls to 0.
- Effect at full sync: the storm fades faster (extra `calmBonus * sync`), wind is cut by half,
  half as many new hazards, and a band of warm light ("calm lane") shines on the water ahead.
- Logbook: time in step (sync > 0.5). This is a game result, not a body value.
- Checked on the probe recordings (inhale on a cue every 6 s, real chest trace): in step r median
  0.73 (min 0.56); controls (guide in anti-phase, guide at another pace) median <= 0.29.
  `tools/eval-sync.js`. Not yet checked at the 10 s guide pace with a real player.
- Keyboard mode: hold B to simulate breathing in step.

### Body markers in the scene (added 2026-12-10, user request)

- **Lighthouse lamp = your breath**: brightness follows the chest trace (0 = out, 1 = in,
  scaled to the last 15 s, smoothed 250 ms). The wide halo around it shows the guide's pace, so
  in step the two pulse together. The lighthouse stays dead ahead in the storm (looking at it
  must not steer) and slides aside in the ending so the ship sails past it.
- **Pulse lamp on the ship** (cabin roof, red): one blink per beat at the measured pulse
  rate. It is the rate, not the real beat times (the SDK gives a rate). Shown only with pulse on.
- **The end breathes with you**: from S = 0.15 the sea level starts to follow the chest (up to
  +/-0.9 m in the ending), and the sun rises a little (about 3 degrees) and brightens on the
  inhale, then sinks and softens on the exhale (with its glint on the water and the exposure).
- Keyboard mode simulates both (12 breaths/min, or the guide while B is held; pulse 60..100 from
  the simulated tension).

### Playtest 2 fixes (2026-12-10)

- **"Camera is slow", then the camera lost.** The SDK reads every camera frame back from the GPU
  in the game page. The full-size three.js scene took ~31 ms per frame on the Intel integrated GPU
  (2467x1545), so those reads waited, the SDK reported kFrameRateTooLow and stalled. Now the scene
  is drawn at most 1.2 M pixels (6-14 ms) and stretched; on kFrameRateTooLow the game steps down
  to 0.8 M, then 0.5 M, for the session, but only when the feed itself sends < 27 frames/s (page
  busy; rule changed in playtest 5, see below). Pause title says "The camera is too slow" for
  that code.
- **Playtest 3 log** (session.log): the camera itself gave 19.8 pictures/s indoors. A feed change
  (forward pictures as they come, fill only gaps) gave the SDK ~24 fps -> kFrameRateTooLow all
  the time; reverted to the fixed 30 fps feed. Calibration got 0 samples (validation flipping
  kChestNotVisible / kFrameRateTooLow), ran out 3 times and returned to the menu silently. Now a
  dot waits for 25 good samples (max 12 s), bad-reading time does not count, the hint is shown,
  and a failure says why.
- **Eye steering hard.** Over the middle half of the screen the iris moves only ~0.015 of the eye
  width, close to the noise. Steering now fuses eyes and head turn (nose between the face sides),
  each calibrated on its own and weighted by 1/noise^2 from the calibration samples; a still head
  leaves the eyes in charge. Setting: "Steer with eyes and head" (on). Calibration dots 3 s each.
- **Check-in too long.** 15 s instead of 30 s. A breathing or pulse baseline the check-in missed
  is taken from the first readings in the voyage (pulse: median of 3 stable readings).
- `session.log` in the app data folder: camera/feed/game rates every 10 s, validation changes,
  SDK restarts, calibration noise, graphics steps. No body values. Deleted with the data.

### Playtest 5 fix (2026-12-12): "The camera is too slow" while recording a video

- Log: camera 16-19 pictures/s (dim room), game 25-27 fps, feed only 23-27 frames/s, the SDK
  flipping between kOk and kFrameRateTooLow (its limit is about 25/s); the game paused again
  and again. The feed ran on a page timer, so every late page frame cost a feed frame, and the
  SDK's own reader on the page lost more. The step-down rule called it "camera side" and did
  nothing.
- **Feed in a worker** (`src/steady-feed.js`): a Worker reads the camera track and writes 30
  frames/s on its own clock. It also copies each picture to plain RGBA memory, so the SDK's
  reader on the page has no GPU read-back to do. The page-timer feed stays as the fallback.
- **Room for waiting frames** (`src/sdk-source.js`): the SDK's reader gets a buffer of 4 frames
  (the browser default is 1), so a busy moment on the page delays frames and does not lose them.
- **Step-down rule**: with a steady feed, kFrameRateTooLow means the page is busy: 1.2 M ->
  0.8 M -> 0.5 M pixels. Only a camera that stops for a while counts as "camera side".
- Checks with the real SDK on Chromium's test camera at 20 fps (no face, framing screen;
  `npm run build; npx electron . --smoke --show --smoke-feed=sdk`, or `=sdk-canvas` for the old
  feed; `--burn-ms=60 --burn-every=10` makes a busy page). Frames/s the SDK took:

  | page | page-timer feed | worker feed |
  | --- | --- | --- |
  | normal | 27.1 | 30.0 |
  | busy (60 ms block every 10th frame) | 19.4, 1 SDK restart | 29.9, no restart |

  A page that is busy all the time (20 ms block in every frame) still starves the reader
  (about 16/s); the step-down rule is for that case. The log line now shows "SDK took N/s".

- The lighthouse showed your breath in the lamp and the guide in the halo; the player could not
  tell which to follow (playtest 4). Now with the guide on, the whole lighthouse is the guide;
  your breath is the line on the breathing chart, with the guide drawn behind it as a dashed line.
  With the guide off, the lamp shows your breath (the original marker idea).
- The "breathe in / out" and "in step" box under the top bar was removed (playtest 4: excessive). The guide is shown by the lighthouse only.
- **Playtest 4: steering reversed.** Log: head kept still (head calibration failed), eye span at
  the 25/75% dots 0.008 of the eye width (first try below the 0.01 minimum, second try "same
  side"), third try passed with mixed noise 0.61, i.e. the direction was a coin toss. Now the
  dots sit at 10/50/90% (big, sure signal), steering still turns fully at 25/75% (gain =
  dotSpread 0.4 / zone 0.25), a calibration with noise > 0.35 is retried with "turn your head a
  little", and after 3 tries the best one under 0.6 is used with a warning.

### Hide my face (2026-12-11, user request)

For a demo video without showing the player: setting "Hide my face" (off by default). The
signals panel and the framing screen show the live SDK face landmarks (478 points, irises in
yellow) on a dark box instead of the camera picture, with "SmartSpectra face points · N/s" and
"camera picture hidden"; "no face points" after 700 ms without new points. It also proves the
SDK is live. The points come from `SdkSource` through `onLandmarks` (newest only, memory only),
not as samples, so F9 recordings never contain them. `src/face-dots.js`, `test/face-dots.test.js`.

### End banner (2026-12-11, user request)

When the storm ends, a banner shows over the calm sea for the 10 s ending. Calm reached (breath
mode: the path's calm; eye mode: the storm ended clearly sooner than by itself):
"Congratulations! You are calm and focused now." A storm that only ran out its time: "The storm
has passed. Well done for staying with it." (No health claim: it speaks about the game.)

### Ending view (playtest 4)

- The ship used to dip by a fake earth curve while the camera looked down at it: on a flat sea
  that looked like a dive. Now the camera stays, sinks to 3.2 m and looks level at the horizon;
  the ship speeds up to 75 m/s (about 550 m in the 10 s ending), glides on the water (far waves
  flattened), shrinks onto the line where the sea meets the sky and fades into the haze
  between 300 and 540 m.

### Cause and effect on screen

- HUD: **Wind** and **Waves** bars show the sea now; their colour shows how much the body adds
  (green = calm breathing / pulse, orange = tense).
- Signals panel: "→ wind: calm / steady / rising" under the breathing trace, "→ waves: ..." under
  the pulse. A gust leaves an orange "gust" mark on the breathing trace at the sharp breath.
- A gust: white streaks sweep across the screen in the push direction, and a note "Sharp breath →
  a gust pushes the ship!" (short "Gust!" after the first 3).
- Notes when a cause crosses a level (up at 0.55, down at 0.25, 8 s cool-down): "Faster breathing →
  the wind rises", "Pulse up → bigger, more rogue waves", "In step with the lighthouse → a calm
  lane opens", and the calm versions.
- Check-in is 10 s (was 15 s; 30 s at first). Values it misses are learned in the voyage (fillBaseline).

### Lightning look

`src/render3d-bolt.js`: a jagged main channel (midpoint displacement) with 4-7 forked branches
and sub-branches, drawn as camera-facing ribbons (white-hot core + blue-violet glow, additive,
not fogged). Timing: stepped leader creeps down (70 ms), return stroke, two re-strikes on the
main channel (~0.12 s and ~0.26 s), afterglow; plus a cloud-base glow, a point light and a
softer sky flash (so the bolt stays brighter than the sky). Reduced motion dims all of it.

### Waves are a danger, not only a look

`swell` = pulseTension (or breathTension without pulse), smoothed 2 s. Rogue waves: weight x0.5
(calm) .. x2 (tense), half width 6 .. 12 m (9 at 0.5). A calm pulse makes the sea safer.

## Storm model

Two separate values:

1. **Storm progress** `S` from 1 (full storm) down to 0 (calm sea). It **only goes down**.
   - `dS/dt = -(1 / stormLength) * (1 + calmBonus * (1 - tension) + calmBonus * sync)`
     (`sync`: see "Lighthouse guide" below)
   - `stormLength` is the player's setting (below). `calmBonus` is 1 by default: a fully calm
     player ends the storm in half the set time; a tense player ends it in the full set time.
     Tension never adds storm back.
2. **Roughness right now**, from `S` and the body:
   - wind = `S * (0.6 + 0.4 * breathTension)`
   - waves = `S * (0.6 + 0.4 * pulseTension)` (breathing value when pulse is off)
   - gust size from a sharp breath = `S * gustStrength`

So even a calm player meets a real storm at the start, and a tense player still gets home.

### Settings (menu)

| Setting | Values | Default |
|---|---|---|
| Storm length (how fast it fades by itself) | Short 2 min / Normal 4 min / Long 6 min / Custom 1-10 min | Normal |
| Calm help (how much your calm speeds it up) | Off / Normal (x2 max) / Strong (x3 max) | Normal |
| Use pulse | On / Off (also asked on the consent screen) | Off until the player opts in |
| Lighthouse breathing guide | On / Off: a lighthouse light pulses at 6 breaths/min, as a gentle guide | On |
| Gaze sensitivity | Low / Medium / High | Medium |
| Steering | Eyes / Head tilt / Keyboard | Eyes |
| Sound | On / Off | On |

## Hazards

They come toward the ship. Their number and speed fall with `S`, so the end of the voyage is
quiet. Telegraphed, never instant.

| Hazard | Warning | Hit |
|---|---|---|
| Rogue wave | A dark line on the horizon, 3 s ahead; covers part of the width | Ship spins, loses speed |
| Rocks | Visible from far, white foam around them | Hull damage |
| Floating debris | Drifts across the path with the wind | Small hull damage |
| Lightning | A spot on the water glows for 1.5 s, then the strike | Hull damage, short white flash (reduced-motion setting dims it) |

No sharks and no reefs: they would make the game look like Breathless Reef.

**No game over.** Hits cost score and make the ship slower. The storm still ends, and the
ending still plays. A hurt ship just reaches the horizon later.

## Run flow

1. Consent screen (camera, pulse opt-in, telemetry off by default, "Play with keyboard only").
2. Gaze calibration (10 s).
3. Calm check-in on deck (30 s).
4. The storm. HUD: storm meter (S), hull, time, "calm in ~m:ss" at the current pace. No new
   hazards once S < 0.15, so the last part is quiet. Signals panel (setting, on by default):
   camera picture, live breathing trace and rate, pulse with a beating heart (if opted in).
5. Ending: the storm meter reaches 0, the water ahead clears, the ship speeds up and sails over
   the horizon into the sun (10 s, Enter skips), then the logbook opens by itself.
6. Logbook card: time to calm, hits, score, storm length setting. Saved locally.

Menu is hands-free: look at an item for 1 s (dwell) to choose, with a filling ring. Keys work too.

## Score

The goal is the calm sea (user, 2026-12-11: "the goal is to calm down while playing"). The
menu, the result screen and the tour say so; the result screen leads with the time to calm.

`score = 1000 + 5 * (seconds sooner than stormLength) + 25 * cargo - hit costs`. No body values
are shown or stored; only the result.

### Lost cargo (added 2026-12-11, user request)

- Yellow crates with a gold glow on the water appear ahead about every 8 s during the storm
  (not on top of a hazard). Sailing into one picks it up: note, HUD count, +25 points, logbook
  column. Something to do with the eyes while the body calms the storm.
- Kept small on purpose: all the cargo of one minute (~8 crates, 195 points) is worth less than
  ending the storm one minute sooner (300 points); a test checks this.
- Own random stream: a seed gives the same hazards with or without cargo. The tour autopilot
  takes a small detour for cargo.

## Sound (added 2026-12-11)

All sound is made live with Web Audio (`src/audio.js`): no sound files, so no licences to check.

| Sound | Follows |
|---|---|
| rain (bright noise) | storm S; gone in the calm |
| wind (moving noise band + a howl), panned with the wind | wind = breathing |
| surf that washes in and out (its filter opens on each wave), no deep floor | waves = pulse |
| rogue-wave roar, panned to its side, louder as it nears | a warning before the wave |
| bow wash: water rushing past the bow, louder and darker while the bow is down in a wave | ship speed, waves; fades as the ship sails off in the ending |
| bow splash: thud + spray + falling drops each time the bow slams into a wave (at most every 2.2 s) | the 3D ship's real bow motion (drop speed over 2.2 m/s); ~14-16/min in rough seas, none in calm |
| gull chirps (the quiet chord was removed 2026-12-11: a steady tone, "monotonous") | the last calm part and the ending |
| thunder (crack + rolling rumble), electric crackle before a strike | lightning |
| hull thump / wood crack / splash | hits |
| two-note chime | cargo picked up |
| whoosh sweeping across | a gust (sharp breath) |

- No heartbeat sound on purpose (it can raise tension).
- No steady low rumble or steady tone. The first mix had a constant guide tone (196/294/392 Hz)
  and a deep sea rumble (most energy under 150 Hz); the user heard them as a monotonous ship
  engine. The guide now has no sound at all (bell cues were tried, then removed at the user's
  request) and the sea/wind noise has its low end cut. Storm energy at 150-300 Hz went from 36%
  to 3%.
- Settings: Sound Off / Low / Normal / High (saved); M mutes during play. Pause ducks to 30%.
  The audio starts on the first click or key; smoke runs stay silent.
- Mix check without ears: `--smoke-audio=<dir>` renders four scenes offline (storm, calming,
  calm sea, menu, and a bow-only scene) to WAV files and prints loudness. `--smoke-bow` prints
  the bow drop speeds and splashes per minute seen in the 3D scene at three sea states. RMS 2026-12-11 (after the engine fix): storm 0.14, calming 0.07,
  calm sea 0.05, menu 0.04; peaks under 0.96 (limiter). Thunder, gust, chime and hits stand
  0.03-0.08 above the storm bed.

## Ship model (added 2026-12-11)

The toy boat (box cabin, flat sail) was replaced by a 7 m cruising sloop, still all procedural
(`src/render3d.js`, no model or image files):

- Hull lofted from stations: sheer rising to the bow, raked stem and transom, fine entry, full
  sections; keel fin and rudder. Paint from a canvas texture keyed on height and on distance below
  the sheer: antifouling, navy boot stripe, white topsides (visible in the dark storm), navy cove
  stripe. The transom carries the name "STEADY" (seen from the game camera behind the ship).
- Teak deck (canvas planks), toe rail, coachroof with windows and ports, hatch, sprayhood,
  cockpit coamings, wheel that turns with the steering, stanchions, lifelines and bow pulpit.
- Rig: mast with spreaders, forestay, backstay, cap shrouds and lowers; mainsail with roach,
  seams and battens on the boom; a jib on the forestay sheeted to leeward. Both fill with the wind.
- Motion: the hull samples the sea under bow, stern and both sides and follows with springs
  (lags, overshoots a little), and heels to leeward with the wind. Bow splashes (sound) come from
  this motion; thresholds were re-measured (`--smoke-bow`: ~14/min at waves 0.5, ~16 at 0.9).
- `--ship-view=side|rear|bow|deck|top` takes close pictures of the ship in smoke runs.
- About 8k triangles in total, small next to the ocean.

## Replay mode (for judges)

### Guided tour (default sample, added 2026-12-11)

- "Guided tour (no camera)" on the start screen plays `samples/tour.json`, built by
  `tools/make-tour.js` from a script: **made-up signals, no real person** (so it can be
  published). Labelled GUIDED TOUR; the camera box says "made-up signals, no camera".
- Captions at the top say what the made-up player does (the cause); the game's own notes,
  bars and markers show the effect. Order: check-in → look left / right (no hazards for the
  first 20 s) → faster breathing (wind) → two sharp breaths (gusts) → slow breathing (wind
  drops) → pulse up (waves, rogue waves, mast lamp) → the lighthouse guide is explained →
  breathing in step (calm lane, faster calm) → calm-sea ending (sea and sun with the chest).
- After the steering demo an **autopilot** (`storm.autopilot`, tour only, said in a caption)
  steers around the random hazards, so the tour is about the weather, not about crashes.
- Tour settings for that run only: long storm, normal calm help, guide on, signals panel on.
  At the voyage start the file jumps to its voyage part (also when Enter skipped the check-in),
  so the made-up breathing stays in step with the guide.
- `test/tour.test.js` runs the tour through the real processor and storm model
  (`tools/check-tour.js`) and checks each feature's moment: baseline 12/min and 70 bpm, steer
  both ways, exactly 2 gusts (55 s, 61 s), wind up then down, waves up, sync only in the guide
  part, calm sea at about 180 s. Autopilot hits over 30 seeds: 0-3, mostly 0-1.

### Recorded sample

- If there is no tour file, "Try the sample voyage" plays a recording. It needs no camera and no API key.
- It plays a recorded file of **derived signal values only** (gaze -1..1, eye openness, chest
  trace, breathing rate, pulse, talking, validation codes, with timestamps). No video and no raw
  landmarks.
- The file passes through the same code path as the live SDK (`signals.js` takes either source).
- Labelled on screen as **SAMPLE RECORDING** for the whole run.
- One sample file, recorded by the author, is in the repo. Recording is a developer option, off
  by default.

## Safety and claims

- Holding the breath never lowers tension: no breath for 12 s moves tension toward neutral and
  shows "breathe normally".
- The signals panel shows breathing rate and pulse as live estimates (user request, playtest
  2026-12-10), never stored, with a setting to hide it. No health claims, no diagnosis, no
  "stress score".
- Consent and Help say: all signals are estimates; stop and breathe normally if you feel dizzy
  or unwell.
- Reduced-motion setting: smaller camera roll, dimmer lightning.

## Consent and data handling

- Consent screen before the camera starts. Pulse is a **separate opt-in**.
- Camera runs only during calibration, check-in and the voyage; off in menus and the logbook.
- No video saved or uploaded. Signal values live in memory only.
- SDK telemetry off by default (opt-in checkbox, per session), with a link to Presage's
  telemetry and privacy page. The SDK talks to Presage servers (for example, the key check).
- Stored locally: logbook (date, settings, time, hits, score) and settings. A **Delete my data**
  button clears both.
- API key: entered once and kept with Electron `safeStorage`, not in a plain file.

## Stack

Electron + `@smartspectra/node-sdk` (renderer) + three.js, low-poly, no image or sound files
(WebAudio made at run time). esbuild bundle. Windows installer and portable build
(electron-builder); macOS and Linux if time allows.

```
main.js              Electron main: key storage, camera permission, logbook file, delete-data
preload.js           bridge: logbook load/save/delete, key get/set
index.html           consent, canvas, HUD, menu, logbook
src/game.js          state machine and loop (30 fps cap; the SDK shares the render thread)
src/signals.js       one module owns the SDK or the replay file -> controls + events
src/gaze.js          iris-to-gaze, calibration map, smoothing (pure, tested)
src/calm.js          baselines, tension, breath and gust detection (pure, tested)
src/storm.js         storm progress, roughness, hazards, ship physics (pure, seeded, tested)
src/render.js        three.js scene: sea, sky, rain, lightning, ship, ending
src/audio.js         wind, rain, waves, gulls, calm music
src/replay.js        recorder (dev option) and player
test/                node tests for gaze, calm, storm, replay
samples/voyage.json  the judge sample
```

## Known SDK facts (from Round 1 testing)

- A camera gap of about 2 s stops the session silently: watchdog restarts it with back-off.
- Low light drops the laptop camera to about 20 fps and the SDK fails: the game owns the
  stream and feeds the SDK 30 fps through a frame pacer.
- Landmarks pause while validation is not Ok: steering holds course, the hint shows why.
- The SDK frame loop shares the render thread: cap the game at 30 fps.

## Day 1-2 tests (go or no-go)

A small probe app, kept out of the final repo, records numbers for the article:

| Test | Pass |
|---|---|
| Gaze: 30 trials looking at left / centre / right targets on a laptop screen | 90% correct zone, delay under 600 ms |
| Pulse: time to a stable reading while steering with the eyes | stable within 60 s in 4 of 5 sessions |
| Breathing trace while steering with the eyes | inhale detection as good as when still |
| Sharp-breath (gust) detection: 20 sharp vs 20 normal breaths | 85% correct |

If gaze fails: switch the default to head tilt and say so in the article. If pulse fails: it
becomes an optional extra, breathing carries the game.

### Probe results, 2026-12-10 (one person, laptop webcam, SDK 3.5.0; probe at work\storm-probe)

| Test | Result | Verdict |
|---|---|---|
| Gaze, 30 trials | 30/30 correct zone; delay median 543 ms (488 ms unsmoothed), p90 705 ms | **pass** |
| Gaze while measuring pulse / while breathing on cue | 18/18 and 29/29 correct; delay median 609-642 ms smoothed, 476-578 ms unsmoothed | pass (lower the 150 ms smoothing a little) |
| Pulse, cold session start, still / eyes moving | first reading at 12 s and already stable, both; 90-100% stable after | pass, 1 run each (criterion asks 4 of 5) |
| Breathing rate, cold start | first value ~12 s, stable at ~31 s | ok for a 30 s check-in |
| Inhale on cue, still / eyes moving | 12/12 and 12/12 | **pass** (eyes moving does not hurt) |
| Sharp vs normal breath (6 + 6, quick runs) | still: AUC 1.0, 75% at the fixed k = 1.5; eyes moving: AUC 0.92, 50% at k = 1.5 | promising, fixed threshold fails |
| Calibration span | iris moves ~3-4% of eye width toward each screen edge | small but clean |

Lessons:

- **Chest out of frame stops everything.** In the first runs the SDK reported `kChestNotVisible`
  ~94% of the time (posture change); landmarks, pulse and breathing all paused, so eye steering
  stops too. The game needs a framing check before sailing and a "sit back" pause during play.
- **Gust threshold must be relative to the player's own normal inhales**, not to the rest-phase
  slope (the rest scale differed 2x between runs). Sharp/normal ratio of medians was 2.1x (still)
  and 1.7x (eyes moving): start with "inhale peak slope > 1.5x the median of the last 8 inhales".
- SDK timestamps are Unix-epoch microseconds, not the frame timestamps the app sends.
- Still to do: full-length runs (12 + 12 breaths, 90 s pulse) and 4 more pulse cold starts.

## Plan (2026-12-11 to 2026-12-27)

| Dates | Work |
|---|---|
| Dec 11-12 | Probe app and the tests above; go or no-go |
| Dec 13-15 | signals.js (SDK + replay), gaze.js, calm.js, calibration and check-in screens |
| Dec 16-19 | storm.js, render.js, hazards, ship physics |
| Dec 20-21 | Ending scene, audio, menu with dwell, settings, logbook |
| Dec 22 | Tuning with a real face; record the sample voyage |
| Dec 23-24 | Tests, installer, README, consent text |
| Dec 25-26 | Demo video and article |
| Dec 27 | Submit (buffer day) |

## Article (outline)

Hook: a short story about a real moment that needed calm. Then: what it is, demo video, the
signal table, the measured numbers from day 1-2, what failed and what changed, consent and data
handling, prize category (Game: how signals shape play and what makes it fun).

## Open questions

- Final name ("Through the Storm" is the working name).
- three.js or Canvas 2D (three.js chosen for sky and sea changes; Canvas 2D if the time is short).
- Whether to include an Agent Session section in the article.
