// audio.js — procedural Web-Audio module, extracted VERBATIM from game.js (ADR 001 module
// split, 2026-07-21). Behavior-identical; the split is a maintainability cut, not a rewrite.
// game.js imports the audio API this module exports (see the export at the bottom); this
// module reads shared game state/helpers via the imports below.
//
// Deps: `state`/`car` + pure constants from game-logic.js; game.js-owned helpers
// (carY, cruiseTune, nearestCop, clamp01) via a circular import that resolves
// natively — every dep is read at CALL time (inside the functions), never at module-init.
// (The eased crosswind moved into `state.windEased`, so the wind bed reads it off the
// game-logic import like every other sim value — one less live binding on the circle.)
import { state, car, MIN_SPEED, frFrac, frLerp } from './game-logic.js';
import { carY, cruiseTune, nearestCop, clamp01, musicEnabled, sfxEnabled, musicVolume, sfxVolume } from './game.js';

// ============================================================================
// Procedural audio (Web Audio) — engine, rumble, screech + jingles
// ============================================================================
// Ported verbatim from the pre-migration game.js (ADR 005). initAudio() is
// idempotent and called on first user gesture; updateAudio() runs in the
// playing tick. Jingles fire on checkpoints, pickups, race-end, purchases.

let audioCtx = null;
let engineOsc1 = null;
let engineOsc2 = null;
let engineOsc3 = null;   // chorus partner for osc1 (see initAudio / updateAudio)
let engineGain = null;
let engineFilter = null;
let rumbleNode = null;
let rumbleGain = null;
let rumbleFilter = null;
let screechGain = null;
let screechFilter = null;
// THE SCRAPE (2026-08-24) — a sustained contact-grind bed. `full`/`gate` are the SIM's rubTune values;
// the sim hands over a normalised state.rubFx so what you HEAR is the same curve the grind tax BILLS.
const scrapeTune = { on: true, maxGain: 0.075, hz: 900, hzSpeed: 700, q: 2.4, hiHz: 3100, hiQ: 5, hiMix: 0.45, ease: 0.3, panScale: 1 };
let scrapeGain = null, scrapeFilter = null, scrapeHiFilter = null, scrapePan = null;
let windGain = null;
let windFilter = null;
let oceanFilter = null, oceanGain = null; // faint seaside wave-bed for the meditation cruise
// Cop siren — AMERICAN electronic siren: a CONTINUOUS bright saw tone (through a bandpass) whose pitch sweeps
// up/down over ~520–1480 Hz (the piercing Federal-Signal range). The sweep RATE alternates on a timer — slow
// WAIL (wailHz, for slowDur s) then fast YELP (yelpHz, for fastDur s), repeating — eased so the mode change revs
// in. Never gated, so it can't cut out. LEVEL tracks proximity, PAN tracks the cop's side. Built once in initAudio,
// kept silent (gain 0) until updateAudio raises it. Mirrors the engine/rumble "always-running, gain-gated" voices.
let sirenOsc = null, sirenOsc2 = null, sirenLFO = null, sirenLFOGain = null, sirenFilter = null, sirenPan = null, sirenGain = null;
let sirenEcho = null, sirenEchoFb = null, sirenEchoMix = null; // slap-back echo (street presence)

// Rival + traffic ENGINE voices — a small PROXIMITY POOL (prototype). Only the nearest few cars get an audible
// engine, reusing the siren's spatial rig: prox² distance falloff, eased pan to the car's side, pitch from its
// speed + a per-car detune, Doppler on the closing rate. ~2-3 voices ever sound → cheap AND no drone/mud. The
// value is the PASS: a car whooshing by, panned + Doppler-dropping.
//
// ⚑ DEFAULT-ON AGAIN 2026-08-24, after fixing the two things that made it "an inaudible prototype".
// The old note blamed voice COUNT and CPU. Both were wrong, and the record is worth keeping straight:
//   · CPU was never the cost — ~14 nodes, off-thread, browsers run 100+ oscillators. What the audit
//     actually measured (CLEANUP-AUDIT P1) was GC: a fresh {} per rival AND per traffic car across the
//     whole 64-deep sim ring, then a sort, EVERY frame. That is fixed below by a zero-allocation
//     nearest-N insertion over car REFERENCES, run at pickHz rather than per frame.
//   · ⭐ AND THE REAL REASON IT WAS INAUDIBLE: pool slot `i` was handed candidate `i` from a list
//     re-sorted every frame, so any change of rank SWAPPED cars between voices — pan and pitch snapped
//     mid-flight. A pass is exactly when ranks churn (an overtaking car crosses 2nd→1st→2nd), so the
//     one voice that should have been following the passing car kept being handed to a different one.
//     The Doppler was correct all along and could essentially never be heard. Voices are now bound to a
//     CAR and keep it for as long as it stays in earshot — the pass is the whole point of the feature.
const rivalEngineTune = { on: true, voices: 3, range: 130, maxGain: 0.06, base: 34, speedHz: 118, doppler: 0.06, dopplerRef: 220, detune: 5, panScale: 85, panCurve: 0.55, includeTraffic: true, pickEvery: 0.1 }; // range/panScale in SCREEN PX (gap = |carY − car.y|); panScale ≈ one lane → hard-panned to that side, panCurve<1 pushes it further to the near speaker; pickEvery = seconds between re-selections (the HELD car is still tracked every frame — only the choosing is throttled)
let _rivalEngines = null;          // [{ osc, filter, pan, gain, car, det, slow, prevGap, prevT }] — built in initAudio
// Nearest-N selection scratch. Preallocated and overwritten in place: these hold CAR REFERENCES, never
// per-frame objects, which is the whole GC fix. Sized once to rivalEngineTune.voices in initAudio.
const _reBest = [], _reBestGap = [];
let _rePickT = 1e9;                // seconds since the last re-selection (starts huge → pick on frame 1)
const _reLatOf = (o) => (o.carX !== undefined ? o.carX : o.x);   // rivals carry carX, civilians carry x
// Insertion into the fixed top-N. Out-of-earshot cars are rejected before they can displace anything, so
// a quiet road costs one compare per car and nothing else.
function _reConsider(o, cyR, range, n) {
    const gap = Math.abs(cyR - o.y);
    if (gap > range) return;
    for (let i = 0; i < n; i++) {
        if (gap < _reBestGap[i]) {
            for (let j = n - 1; j > i; j--) { _reBest[j] = _reBest[j - 1]; _reBestGap[j] = _reBestGap[j - 1]; }
            _reBest[i] = o; _reBestGap[i] = gap; return;
        }
    }
}
let _sirenPrevGap = 0, _sirenPrevT = 0; // previous gap + time, for the closing-rate (Doppler) estimate
let _sirenCop = null, _sirenClose = 0;  // ADR 195: the cop the estimate belongs to (reset on a swap) + the EASED closing rate
let _sirenPitch = 0;                    // ADR 195: the last glide target, so an unchanged pitch schedules nothing
// ADR 195: GLIDE both siren oscillators toward a pitch (the audio thread eases it between frames) instead of stepping
// .value once a frame. A sub-0.1 Hz change is skipped, so a held pitch doesn't queue an automation event every frame.
function _sirenGlide(hz) {
    if (Math.abs(hz - _sirenPitch) < 0.1) return;
    _sirenPitch = hz;
    const now = audioCtx.currentTime;
    sirenOsc.frequency.setTargetAtTime(hz, now, sirenTune.glideSec);
    if (sirenOsc2) sirenOsc2.frequency.setTargetAtTime(hz, now, sirenTune.glideSec);
}
let _sirenSnap = false; // set by killSiren(0): the NEXT updateAudio frame assigns the gain outright instead of easing toward it (see the smoothing line + killSiren)
let _dispatchUntil = 0; // audioCtx time until which the dispatch-cue/kill envelope owns sirenGain (updateAudio's smoothing yields)
// PURE-TONE siren voicing (no noise bed — removed by design): q/filterHz now shape a gentle LOWPASS
// (body, not squeeze); detune = cents between the twin oscillators (the beat is a natural chorus);
// echoSec/echoFb/echoMix = the slap-back that gives it street presence instead of a dry beep.
// selfMax / selfFloor / selfFilterHz are YOUR OWN siren in THE LAW — see the block in updateAudio for
// why it is a different voicing rather than the same one turned down.
const sirenTune = { range: 620, max: 0.20, base: 1000, sweep: 480, wailHz: 0.2, yelpHz: 2.6, slowDur: 7, fastDur: 2.5, q: 0.7, filterHz: 2200, detune: 7, echoSec: 0.16, echoFb: 0.30, echoMix: 0.25, panScale: 320, doppler: 0.05, closeEase: 6, glideSec: 0.06, smooth: 0.12,
                    selfMax: 0.075, selfFloor: 0.55, selfFilterHz: 720 };
// SFX voicing dials, live-pokeable via __pixi.sfxTune (mirrors how sirenTune is tuned by ear).
// cueLP  — one-shot voicing cutoff. High enough to keep every cue's fundamental and its first few
//          harmonics; low enough to take the glassy top off a raw square.
// cueEcho* — the slap-back. Shorter and much drier than the siren's (0.16/0.30/0.25): a siren is
//          outdoors at distance, a pickup chime is right in front of you.
// engDetune — cents between the engine's twin sawtooths. The siren's chorus trick: one oscillator
//          is a tone, two a few cents apart beat against each other and read as a MACHINE.
const sfxTune = { cueLP: 5200, cueEchoSec: 0.085, cueEchoFb: 0.16, cueEchoMix: 0.13, engDetune: 11, engSubMix: 0.22 };
// Level match for the pink-noise swap. Pink puts its energy low, so feeding it through each bed's
// existing filter does NOT preserve that bed's loudness — it depends entirely on where the filter
// sits. Rendered offline through the real filters, the same gains measured:
//     rumble (lowpass 220Hz)  +5.89 dB      wind (bandpass 440)  −3.69 dB
//     ocean  (bandpass 500)   −4.40 dB
// i.e. straight swapping the buffer would have made off-road driving nearly twice as loud while
// making the wind and surf beds disappear — a mix change disguised as a texture change. These
// trims are the measured inverses, so the pink swap changes the CHARACTER of these beds and not
// their level. Re-measure them if any bed's filter frequency moves.
const BED_TRIM = { rumble: 0.507, wind: 1.53, ocean: 1.66 };

// ── ADR 103: THE SOUND PASS — six voices, each behind its own opt-in URL flag (#80) ─────────────────
// Off (no query) is today's sound, untouched: a new voice is built LAZILY the first time its switch is
// on, so a flag-off session creates no extra nodes. The `on` fields are live — soundboard.html flips
// them for its OLD / NEW comparison.
const _aqs = (() => { try { return new URLSearchParams(location.search); } catch (e) { return null; } })();
const _qflag = (name) => !!(_aqs && _aqs.get(name) === '1');
const _qflagOn = (name) => !(_aqs && _aqs.get(name) === '0');   // a FOLDED voice: on unless ?name=0
// Per-frame inputs the sim doesn't hand audio. game.js writes them beside the updateAudio call, and only
// while the voice that reads them is on. edge < 0 = not supplied (the ground voice falls back to onGrass).
const audioIn = { tier: 0, top: 0, edge: -1, kind: 'grass', wet: 0, rain: 0, loose: 0 };   // rain: ADR 182's rain bed (0–3, 0 in snow) · loose: ADR 299, 0 = dry hard road, 1 = wet, snowy or unpaved

// ── ADR 191: PARK SILENT VOICES (default since 2026-11-04, ?audiopark=0 off, #139) ─────────────────────────────────────────────────
// A gain of 0 silences a voice but does not stop it: every oscillator, noise loop, filter and shaper above it is
// still rendered every sample, and ~40 of them run all race. The browser renders only what reaches the speakers,
// so a sustained voice whose gain is 0 is DISCONNECTED from where it feeds and reconnected the moment it rises.
// Under `eps` (−80 dB) the gain snaps to 0 — an eased fade never actually gets there. `busy` keeps a voice
// connected while an envelope (not the per-frame code) owns its gain: a disconnected node's param isn't rendered,
// so a ramp scheduled on it would never be heard rising. Parked at the finest gain with its own source behind it.
// ⚠ NEVER TRUST A PARKED PARAM'S READ-BACK. Some Chrome builds report `.value` from the audio thread's last render,
// and a disconnected node is never rendered — so it reads 0 forever, the voice never reconnects, and the per-frame
// easing (`g.value += (target − g.value) × k`) never climbs. Each parked gain's `.value` is shadowed: reads return
// the last value WRITTEN (`lvl`). Only a `busy` gain, whose envelope moves it off-script, reads the real param while
// connected. (Found on the owner's phone 2026-11-03: no passing cars under the flag.)
const parkTune = { on: _qflagOn('audiopark'), eps: 1e-4 };   // FOLDED 2026-11-04 (owner: it helped on the phone); ?audiopark=0 = every voice stays connected
const _parked = [];                       // { g: GainNode, to: AudioNode | AudioParam, on, busy, lvl }
let _parkedN = 0;                         // debug: how many are parked right now
const _paramValue = Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
function _park(g, to, busy) {
    if (!parkTune.on) return g;
    const p = { g, to, on: true, busy: busy || null, lvl: _paramValue.get.call(g.gain) };
    Object.defineProperty(g.gain, 'value', {
        configurable: true,
        get() { return p.busy && p.on ? _paramValue.get.call(this) : p.lvl; },
        set(v) { p.lvl = v; _paramValue.set.call(this, v); },
    });
    _parked.push(p);
    return g;
}
function _parkTick() {
    if (!parkTune.on) return;
    let n = 0;
    for (const p of _parked) {
        const v = p.g.gain.value;
        if (v >= parkTune.eps || (p.busy && p.busy())) { if (!p.on) { p.g.connect(p.to); p.on = true; } continue; }
        if (v !== 0) p.g.gain.value = 0;
        if (p.on) { p.g.disconnect(p.to); p.on = false; }
        n++;
    }
    _parkedN = n;
}
const parkInfo = () => ({ on: parkTune.on, parked: _parkedN, voices: _parked.length });

// ── #139 fix 2: A BIGGER OUTPUT BUFFER (default 'playback' since 2026-11-04, ?audiolat=0 off) ──────────────────────────────────────────────────
// With no hint the context asks for 'interactive' — the smallest buffer the device allows, so the render thread has
// the least slack before a late block becomes a dropout. ?audiolat=1 asks for 'playback' (the largest the platform
// picks); ?audiolat=0.06 asks for that many SECONDS. Costs that much extra delay on every effect. Read once, at
// context creation — a hint can't be changed afterwards. latencyInfo() reports what the device actually granted.
function _latencyOpts() {
    const q = _aqs && _aqs.get('audiolat');
    if (q === '0') return undefined;                        // FOLDED 2026-11-04 (owner: it helped): no query = 'playback'; ?audiolat=0 = the browser's default ('interactive')
    if (!q) return { latencyHint: 'playback' };
    const sec = parseFloat(q);
    return { latencyHint: q === '1' ? 'playback' : (sec > 0 ? sec : 'playback') };
}
const latencyInfo = () => audioCtx && ({
    hint: (_latencyOpts() || { latencyHint: 'interactive' }).latencyHint,
    baseMs: +(1000 * (audioCtx.baseLatency || 0)).toFixed(1),
    outputMs: +(1000 * (audioCtx.outputLatency || 0)).toFixed(1),
    rate: audioCtx.sampleRate,
});
// wailHz = SLOW pitch-sweep rate, yelpHz = FAST; the rate alternates wailHz for slowDur seconds, then yelpHz for fastDur, repeating.

// --- Music + master SFX bus + per-channel mute -------------------------------
// Two independent, persisted toggles live in the gear/PAUSE menu: MUSIC and
// SOUND (SFX). "SFX" = the procedural engine/rumble/screech/wind voices plus the
// one-shot jingles, all routed through `sfxBus` so a single gain mutes them.
// Music is a single HTMLAudioElement that lives OUTSIDE the AudioContext, so it keeps playing across
// title/shop/race (the ctx stays RUNNING outside 'playing'; the race voices are hushed instead — see hushSustained).
// Normal modes play the DRIVING tracks in a random shuffle (advance on 'ended', reshuffle on wrap);
// Road Trip plays the dedicated MEDITATION track on loop. Both gate on the MUSIC setting. (*.mp3 is
// gitignored — local/licensed assets; scripts/release.ps1 bundles them into the build zip.)
let sfxBus = null;                       // master gain for all SFX; created in initAudio
// SFX VOICING (was ?newsfx, folded to default). The siren rebuild (a01f828) found three things that
// turned a thin electronic beep into something that sounds like it's on a street: twin DETUNED
// voices instead of one, a gentle LOWPASS instead of a narrow filter (a narrow one strips the
// fundamental = the tinny read), and a short slap-back ECHO for presence. Every other voice in this
// file predated that lesson — the one-shots were raw oscillators with no tone shaping and no space
// at all, and the noise beds were flat white. Those same three fixes now apply across them.
let cueBus = null, cueLP = null, cueEcho = null, cueEchoFb = null, cueEchoMix = null; // one-shot voicing chain
let _pinkBuf = null;                     // pink (1/f) noise, for the beds that model real-world roar
let _whiteBuf = null;                    // the white noise the transient voices use (set in initAudio)
let musicEl = null, _musicStarted = false;
// sfxEnabled / musicEnabled are owned by game.js (it toggles them in Settings) and imported above;
// the countdown-tick tracker _lastTickSec lives in game.js too (its HUD countdown).
const MUSIC_VOLUME = 0.33; // sits under the SFX bus (gain 1.0); the tracks are mastered hot, so this keeps music below the procedural SFX
// The element's LEVEL = the mastering constant × the player's MUSIC knob (game.js, 0–1; the settings panel's
// slider, 2026-09-02). Read at RUNTIME only — game.js's binding is in TDZ while this module evaluates.
const musicLevel = () => MUSIC_VOLUME * musicVolume;
// Driving tracks — shuffled across race/shop/title. The meditation track is RESERVED for Road Trip.
const MUSIC_SHUFFLE = [
    'alex_kizenkov-rock-drive-143344.mp3',
    'gvidon-night-street-racing-15290.mp3',
    'magpiemusic-rhythm-upbeat-drive-rock-178420.mp3',
    'mfcc-action-racing-speed-music-120441.mp3',
    'pumpupthemind-quantum-drive-237230.mp3',
];
const MUSIC_MEDITATION = 'grand_project-deep-meditation-192828.mp3'; // Road Trip — the meditation cruise (looped)
const MUSIC_SHOPPING = 'poradovskyi-beauty-shopping-music-511959.mp3'; // the between-races calm: finish tally + shop (looped)
const _isCalmTrack = (src) => src === MUSIC_MEDITATION || src === MUSIC_SHOPPING; // the two non-driving tracks; both loop and neither belongs in the shuffle
let _shuffle = [], _shuffleI = 0;        // a Fisher–Yates permutation of MUSIC_SHUFFLE indices + cursor
function _reshuffle() {
    _shuffle = MUSIC_SHUFFLE.map((_, i) => i);
    for (let i = _shuffle.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = _shuffle[i]; _shuffle[i] = _shuffle[j]; _shuffle[j] = t; }
    _shuffleI = 0;
}
function _shuffleSrc() { if (!_shuffle.length) _reshuffle(); return MUSIC_SHUFFLE[_shuffle[_shuffleI]]; }
// ── Scene-driven soundtrack ───────────────────────────────────────────────────────────────────
// The music follows the SCENE, not just the mode: a race runs a driving track off the shuffle, and the
// CALM screens between races — the finish tally and the shop — run the meditation loop. The handover is
// a slow crossfade, so the race song bleeds away as you cross the line and the shop is always calm.
// Road Trip keeps meditation throughout (it always did). Driven by updateMusic(dt) off the MAIN tick
// rather than updateAudio (which is 'playing'-only) — a fade started at the finish line has to keep
// running through the tally, the shop, and back out to the next green light.
const musicTune = { fadeOut: 2.2, fadeIn: 1.8 };  // seconds — "slow", but not so slow the shop opens in silence
const _calmScene = () => state.gameState === 'raceEnd' || state.gameState === 'shop';
let _musicVolTarget = MUSIC_VOLUME;   // volume the fade is heading for (0 while fading out for a swap)
let _musicFadeRate = 0;               // volume units per second; 0 = holding
let _musicPendingSrc = null;          // swap to this once the fade-out bottoms out
// The track this scene wants. Road Trip keeps the MEDITATION cruise it's named for; the between-race calm
// (finish tally + shop) gets the SHOPPING track — you're spending money, not meditating; racing takes the
// shuffle cursor.
function _calmSrc() { return state.cruise ? MUSIC_MEDITATION : MUSIC_SHOPPING; }
function _desiredSrc() { return (state.cruise || _calmScene()) ? _calmSrc() : _shuffleSrc(); }
// Per-frame music driver: pick the scene's track, crossfade to it, hold. Safe pre-init and when music is off.
function updateMusic(dt) {
    if (!musicEl || !musicWanted()) return;
    if (musicEl.paused && musicEl._src) musicEl.play().catch(() => {}); // safety net: nothing else force-resumes playback now that the scene boundaries don't call applyMusicEnabled
    if (_musicPendingSrc === null) {                                 // (never re-decide mid-handover — that would re-roll the shuffle every frame)
        const cur = musicEl._src;
        let want = null;
        if (state.cruise || _calmScene()) { const c = _calmSrc(); if (cur !== c) want = c; }  // → the scene's calm track (meditation in Road Trip, shopping between races)
        else if (_isCalmTrack(cur)) { _shuffleI++; if (_shuffleI >= _shuffle.length) _reshuffle(); want = _shuffleSrc(); } // back to racing: roll to the NEXT song so every race opens on a fresh one (without this you'd restart the same track's intro every race)
        if (want) {                                                  // scene changed the answer → begin the handover
            _musicPendingSrc = want;
            _musicVolTarget = 0;
            _musicFadeRate = MUSIC_VOLUME / Math.max(0.05, musicTune.fadeOut);
        }
    }
    if (_musicFadeRate > 0) {                                        // drive the ramp
        const v = musicEl.volume;
        musicEl.volume = v > _musicVolTarget ? Math.max(_musicVolTarget, v - _musicFadeRate * dt)
                                             : Math.min(_musicVolTarget, v + _musicFadeRate * dt);
        if (musicEl.volume === _musicVolTarget) _musicFadeRate = 0;
    }
    if (_musicPendingSrc && musicEl.volume <= 0.0001) {              // faded to nothing → swap, then bring it up
        _loadTrack(_musicPendingSrc); _musicPendingSrc = null;
        musicEl.play().catch(() => {});
        _musicVolTarget = musicLevel();                              // the fade-in lands on the player's level
        _musicFadeRate = MUSIC_VOLUME / Math.max(0.05, musicTune.fadeIn);
    }
}

// Music is wanted whenever the setting is ON — the TRACK differs by mode (Road Trip swaps to meditation).
function musicWanted() { return musicEnabled; }
// Point musicEl at `src`, but ONLY if it changed, so toggling music (or re-applying the same mode) resumes
// the current track instead of restarting it. Meditation loops; shuffle tracks don't (their 'ended' advances).
function _loadTrack(src) {
    if (!musicEl || musicEl._src === src) return;
    musicEl._src = src;
    musicEl.src = src;
    musicEl.loop = _isCalmTrack(src);   // meditation + shopping both loop (you can sit in either for a while); the shuffle tracks hand off on 'ended'
}
// Start music. Idempotent; called from the first user gesture (via initAudio) so play() is allowed by
// the autoplay policy.
function startMusic() {
    if (_musicStarted) return;
    _musicStarted = true;
    try {
        _reshuffle();
        musicEl = new Audio();
        musicEl.volume = musicLevel();
        musicEl.addEventListener('error', () => {}); // missing/blocked file → stay silent, never throw
        musicEl.addEventListener('ended', () => {    // a shuffle track finished → advance to the next
            if (_isCalmTrack(musicEl._src) || !musicWanted()) return; // the calm tracks loop (never 'ended') and must never hand off to the shuffle; paused → nothing
            _shuffleI++; if (_shuffleI >= _shuffle.length) _reshuffle();
            const next = _shuffleSrc();
            musicEl._src = next; musicEl.src = next; musicEl.loop = false; // assign always so a repeat replays from the top
            musicEl.play().catch(() => {});
        });
        _loadTrack(_desiredSrc());
        if (musicWanted()) musicEl.play().catch(() => {});
    } catch (e) {}
}
// MUSIC play/pause + track switch — driven by the setting toggle AND by entering/leaving Road Trip (see
// startNextRace/resetGame, which call this so the meditation↔shuffle swap lands at the mode boundary).
function applyMusicEnabled() {
    if (!musicEl) { if (musicWanted()) startMusic(); return; }
    if (musicWanted()) {
        // A deliberate toggle/mode change lands the scene's track at FULL volume immediately — no fade to
        // sit through — and clears any handover in flight so updateMusic doesn't finish a stale one.
        _musicPendingSrc = null; _musicFadeRate = 0; _musicVolTarget = musicLevel(); musicEl.volume = musicLevel();
        _loadTrack(_desiredSrc()); musicEl.play().catch(() => {});
    }
    else musicEl.pause();
}
// The MUSIC knob (settings, 2026-09-02): move the element to the new level without disturbing a handover
// in flight — a fade-out keeps going (its fade-in reads musicLevel() when it starts), a fade-in is
// re-targeted, a holding track just moves. Crossing 0 is the old on/off toggle.
function applyMusicVolume() {
    if (!musicEl) { if (musicWanted()) startMusic(); return; }
    if (!musicWanted()) { musicEl.pause(); return; }
    if (musicEl.paused) { applyMusicEnabled(); return; }          // 0 → up: resume the scene's track at the new level
    if (_musicPendingSrc) return;
    _musicVolTarget = musicLevel();
    if (_musicFadeRate <= 0) musicEl.volume = musicLevel();
}
// Live SOUND/SFX level — one gain scales the whole SFX bus (0 = the old MUTE).
function applySfxEnabled() {
    if (sfxBus) sfxBus.gain.value = sfxEnabled ? sfxVolume : 0;
}
const sfxBusGain = () => (sfxBus ? +sfxBus.gain.value.toFixed(3) : null);   // debug readout

// ── FAST-FORWARD PITCH ────────────────────────────────────────────────────────────────────────────────
// The race-end FFWD runs the remaining race at several times speed, and it has to SOUND like it: reality
// sped up, not the same audio over a faster picture. Rather than scale the ~36 places a frequency gets
// written, ride the OscillatorNode `detune` param — it is additive, in cents, and sits on top of whatever
// the tone logic sets, so engine, siren, rival engines and every one-shot jingle all shift together with
// no changes to the tone code at all. Noise beds (rumble/screech/wind/ocean) have no pitch, so they take
// the equivalent `playbackRate` scale instead, and the music element pitches up with preservesPitch off.
// Every oscillator and noise source is created through the two factories below so nothing can miss it.
// ⚠ A voice that keeps a chorus offset in `detune` passes it as `baseCents` — the fast-forward ADDS to
// it. It used to overwrite it: after the first race-end FFWD the engine's −11 ¢ chorus partner and the
// siren's +7 ¢ twin sat in unison for the rest of the session (found by ADR 103's engine work).
// A noise source's own rate (the ground voice's grain speed) lives on `_rate` the same way.
let _ffwdMul = 1;                         // 1 = normal; >1 = sped up
const _liveOsc = new Set();               // oscillators currently sounding (auto-pruned on ended)
const _liveNoise = new Set();
const _centsOf = (mul) => 1200 * Math.log2(mul);
function _mkOsc(baseCents = 0) {
    const o = audioCtx.createOscillator();   // ⚠ the REAL constructor — never _mkOsc() (that is this function)
    o._det = baseCents;
    o.detune.value = baseCents + _centsOf(_ffwdMul);
    _liveOsc.add(o);
    o.addEventListener('ended', () => _liveOsc.delete(o));
    return o;
}
function _mkNoise() {
    const b = audioCtx.createBufferSource(); // ⚠ the REAL constructor — never _mkNoise()
    b._rate = 1;
    b.playbackRate.value = _ffwdMul;
    _liveNoise.add(b);
    b.addEventListener('ended', () => _liveNoise.delete(b));
    return b;
}
// `mul` is the sim's speed multiplier — the SAME number the race-end FFWD steps the world by, so picture
// and sound stay one thing. Safe to call every frame; it no-ops unless the value actually changed.
function setAudioFfwd(mul) {
    mul = Math.max(0.25, Math.min(4, mul || 1));
    if (mul === _ffwdMul) return;
    _ffwdMul = mul;
    const cents = _centsOf(mul);
    for (const o of _liveOsc) { try { o.detune.value = (o._det || 0) + cents; } catch (e) { _liveOsc.delete(o); } }
    for (const b of _liveNoise) { try { b.playbackRate.value = (b._rate || 1) * mul; } catch (e) { _liveNoise.delete(b); } }
    if (musicEl) { try { musicEl.preservesPitch = false; musicEl.mozPreservesPitch = false; musicEl.webkitPreservesPitch = false; musicEl.playbackRate = mul; } catch (e) {} }
}

function initAudio() {
    // Idempotent first-gesture setup. Creates the AudioContext on first call
    // (and unlocks it, since we're inside a user gesture by contract). On
    // subsequent calls this is a no-op — it does NOT auto-resume a suspended
    // context. Resuming when leaving the shop/title/gameOver back into 'playing'
    // is the caller's responsibility (see resumeAudioForPlay).
    if (audioCtx) return;
    audioCtx = new AudioContext(_latencyOpts());

    // Master SFX bus — every procedural voice and one-shot jingle connects here
    // (not straight to destination) so the SOUND toggle mutes them all with one gain.
    sfxBus = audioCtx.createGain();
    sfxBus.gain.value = sfxEnabled ? sfxVolume : 0;   // the SFX knob's level (settings)
    sfxBus.connect(audioCtx.destination);

    // One-shot VOICING chain — the siren's recipe, applied to the musical cues.
    // A raw square or sawtooth carries harmonics all the way up; that edge is what makes these
    // read as cheap beeps rather than instruments. A gentle lowpass (NOT a narrow one — the same
    // mistake that made the old siren tinny) rounds the top off while leaving the fundamental
    // untouched. The slap-back that follows is short and quiet: enough to put the cue in a room,
    // far too short to smear a 22 ms blip.
    cueLP = audioCtx.createBiquadFilter();
    cueLP.type = 'lowpass'; cueLP.frequency.value = sfxTune.cueLP; cueLP.Q.value = 0.7;
    cueBus = audioCtx.createGain(); cueBus.gain.value = 1;
    cueEcho = audioCtx.createDelay(0.5); cueEcho.delayTime.value = sfxTune.cueEchoSec;
    cueEchoFb = audioCtx.createGain(); cueEchoFb.gain.value = sfxTune.cueEchoFb;
    cueEchoMix = audioCtx.createGain(); cueEchoMix.gain.value = sfxTune.cueEchoMix;
    cueBus.connect(cueLP);
    cueLP.connect(sfxBus);                                        // dry
    cueLP.connect(cueEcho);                                       // wet send, post-voicing
    cueEcho.connect(cueEchoFb); cueEchoFb.connect(cueEcho);       // feedback → trailing repeats
    cueEcho.connect(cueEchoMix); cueEchoMix.connect(sfxBus);

    engineOsc1 = _mkOsc();
    engineOsc1.type = "sawtooth";
    engineOsc1.frequency.value = 35;

    engineOsc2 = _mkOsc();
    engineOsc2.type = "triangle";
    engineOsc2.frequency.value = 70;

    const osc2Gain = audioCtx.createGain();
    osc2Gain.gain.value = 0.3;

    engineFilter = audioCtx.createBiquadFilter();
    engineFilter.type = "lowpass";
    engineFilter.frequency.value = 200;
    engineFilter.Q.value = 2;

    engineGain = audioCtx.createGain();
    engineGain.gain.value = 0;

    engineOsc1.connect(engineFilter);
    engineOsc2.connect(osc2Gain);
    osc2Gain.connect(engineFilter);
    engineFilter.connect(engineGain);
    engineGain.connect(sfxBus);

    engineOsc1.start();
    engineOsc2.start();

    // A THIRD sawtooth tracking osc1 a few cents flat. Two oscillators slightly apart
    // beat against each other, and that beating is most of what separates "a tone at engine pitch"
    // from "an engine": a real one is many cylinders that never agree exactly. Same trick that
    // thickened the siren (sirenTune.detune), at engine scale. It must be driven by the same
    // per-frame frequency assignment osc1 gets in updateAudio — otherwise it sits at a fixed 35 Hz
    // and drones under the revs instead of tracking them.
    engineOsc3 = _mkOsc(-sfxTune.engDetune);   // the chorus offset rides as base detune, so the fast-forward adds to it
    engineOsc3.type = 'sawtooth';
    engineOsc3.frequency.value = 35;
    const o3g = audioCtx.createGain(); o3g.gain.value = sfxTune.engSubMix;
    engineOsc3.connect(o3g); o3g.connect(engineFilter);
    engineOsc3.start();

    const bufSize = audioCtx.sampleRate * 2;
    const noiseBuf = audioCtx.createBuffer(1, bufSize, audioCtx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < bufSize; i++) data[i] = Math.random() * 2 - 1;
    _whiteBuf = noiseBuf;   // shared with ADR 103's voices (their bursts, scrub and grit)

    // PINK (1/f) noise for the ambience beds. White noise has equal energy per Hz,
    // which puts most of its energy in the top octaves — that's the hiss you hear in the wind and
    // surf beds. Nothing in the physical world this game models is white: road roar, wind and surf
    // all fall off with frequency. Pink falls 3 dB/octave and is the standard stand-in for them.
    // Paul Kellet's economical filter. The TRANSIENT voices (screech, bump crunch) stay WHITE on
    // purpose — a tyre chirp and an impact are broadband events, and pinking them just makes them dull.
    //
    // The 0.11 trim is NOT a level match — see BED_TRIM below. Swapping the source moves each bed's
    // post-filter level by a different amount, because each bed filters a different part of the
    // spectrum and pink redistributes exactly that.
    _pinkBuf = audioCtx.createBuffer(1, bufSize, audioCtx.sampleRate);
    const p = _pinkBuf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < bufSize; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        p[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
    }
    const bedBuf = _pinkBuf;   // the sustained ambience beds (rumble / wind / ocean); the transient voices keep noiseBuf
    rumbleNode = _mkNoise();
    rumbleNode.buffer = bedBuf;
    rumbleNode.loop = true;

    rumbleFilter = audioCtx.createBiquadFilter();
    rumbleFilter.type = "lowpass";
    rumbleFilter.frequency.value = 80;
    rumbleFilter.Q.value = 1;

    rumbleGain = audioCtx.createGain();
    rumbleGain.gain.value = 0;

    rumbleNode.connect(rumbleFilter);
    rumbleFilter.connect(rumbleGain);
    rumbleGain.connect(sfxBus);
    rumbleNode.start();

    const screechSource = _mkNoise();
    screechSource.buffer = noiseBuf;
    screechSource.loop = true;

    screechFilter = audioCtx.createBiquadFilter();
    screechFilter.type = "bandpass";
    screechFilter.frequency.value = 2500;
    screechFilter.Q.value = 3;

    screechGain = audioCtx.createGain();
    screechGain.gain.value = 0;

    screechSource.connect(screechFilter);
    screechFilter.connect(screechGain);
    screechGain.connect(sfxBus);
    screechSource.start();

    // ── THE SCRAPE — the sustained voice a grind never had ──────────────────────────────────────────
    // Every impact voice in this file is a TRANSIENT keyed on a fresh contact and a closing speed, and
    // both of those are ~0 exactly when you are leaning on somebody (the resolver cancels the closing
    // component every frame a contact persists). So panel-on-panel grinding — now a real mechanic in
    // THE LAW — made no sound at all. Two bands, because one reads as wind rather than metal: a low
    // body groan and a bright edge on top, both bandpassed noise, both panned to the side the contact
    // is on. Sim writes state.rubFx / state.rubSide, audio reads them — never the reverse.
    scrapePan = audioCtx.createStereoPanner();
    scrapeGain = audioCtx.createGain(); scrapeGain.gain.value = 0;
    scrapeFilter = audioCtx.createBiquadFilter(); scrapeFilter.type = 'bandpass'; scrapeFilter.frequency.value = scrapeTune.hz; scrapeFilter.Q.value = scrapeTune.q;
    const scrapeSrc = _mkNoise(); scrapeSrc.buffer = noiseBuf; scrapeSrc.loop = true;
    scrapeSrc.connect(scrapeFilter); scrapeFilter.connect(scrapePan);
    scrapeHiFilter = audioCtx.createBiquadFilter(); scrapeHiFilter.type = 'bandpass'; scrapeHiFilter.frequency.value = scrapeTune.hiHz; scrapeHiFilter.Q.value = scrapeTune.hiQ;
    const scrapeHiSrc = _mkNoise(); scrapeHiSrc.buffer = noiseBuf; scrapeHiSrc.loop = true;
    const scrapeHiGain = audioCtx.createGain(); scrapeHiGain.gain.value = scrapeTune.hiMix;
    scrapeHiSrc.connect(scrapeHiFilter); scrapeHiFilter.connect(scrapeHiGain); scrapeHiGain.connect(scrapePan);
    scrapePan.connect(scrapeGain); scrapeGain.connect(sfxBus);
    scrapeSrc.start(); scrapeHiSrc.start();

    // Wind — looping noise through a bandpass: a low howl whose level + pitch track the
    // eased crosswind (updateAudio). Only audible when wind is present (precip/sand).
    const windSource = _mkNoise();
    windSource.buffer = bedBuf;
    windSource.loop = true;
    windFilter = audioCtx.createBiquadFilter();
    windFilter.type = "bandpass";
    windFilter.frequency.value = 500;
    windFilter.Q.value = 0.6;
    windGain = audioCtx.createGain();
    windGain.gain.value = 0;
    windSource.connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(sfxBus);
    windSource.start();

    // Seaside bed — looping noise through a low bandpass with a slow swell: a very faint surf under the
    // meditation cruise. Gain-gated to 0; updateAudio raises it (with a wave LFO) only when cruising.
    const oceanSource = _mkNoise();
    oceanSource.buffer = bedBuf; oceanSource.loop = true;
    oceanFilter = audioCtx.createBiquadFilter();
    oceanFilter.type = 'bandpass'; oceanFilter.frequency.value = 380; oceanFilter.Q.value = 0.5;
    oceanGain = audioCtx.createGain(); oceanGain.gain.value = 0;
    oceanSource.connect(oceanFilter); oceanFilter.connect(oceanGain); oceanGain.connect(sfxBus);
    oceanSource.start();

    // Cop siren — PURE TONE, higher fidelity (no noise bed, by design): TWO triangle oscillators a few
    // cents apart — the slow beat between them is a natural chorus that thickens the tone — FM-swept
    // TOGETHER by the wail/yelp LFO (the undulation pattern, unchanged), voiced through a gentle LOWPASS
    // (the old narrow bandpass squeezed out the fundamental = the tinny read), with a short slap-back
    // ECHO for street presence. Echo taps PRE-pan, so it pans + proximity-fades with the tone.
    sirenOsc = _mkOsc();
    sirenOsc.type = 'triangle';                       // odd-harmonic, soft-edged — electronic but not buzzy
    sirenOsc.frequency.value = sirenTune.base;
    sirenOsc2 = _mkOsc(sirenTune.detune);             // a few cents sharp — the pair beats gently (chorus without a chorus unit)
    sirenOsc2.type = 'triangle';
    sirenOsc2.frequency.value = sirenTune.base;
    sirenLFO = _mkOsc();
    sirenLFO.type = 'sine';                           // sine → smooth rise/fall; its RATE alternates slow wail ↔ fast yelp (updateAudio)
    sirenLFO.frequency.value = sirenTune.wailHz;      // start slow
    sirenLFOGain = audioCtx.createGain();
    sirenLFOGain.gain.value = sirenTune.sweep;       // Hz of pitch sweep added on top of the base
    sirenLFO.connect(sirenLFOGain);
    sirenLFOGain.connect(sirenOsc.frequency);        // FM both → the pair wails as one voice
    sirenLFOGain.connect(sirenOsc2.frequency);
    sirenFilter = audioCtx.createBiquadFilter();
    sirenFilter.type = 'lowpass';
    sirenFilter.frequency.value = sirenTune.filterHz;
    sirenFilter.Q.value = sirenTune.q;
    sirenPan = audioCtx.createStereoPanner();
    sirenGain = audioCtx.createGain();
    sirenGain.gain.value = 0;
    sirenOsc.connect(sirenFilter);
    sirenOsc2.connect(sirenFilter);
    sirenFilter.connect(sirenPan);
    // Slap-back echo — filter → delay (with feedback) → wet mix → pan. Short single-slap urban bounce.
    sirenEcho = audioCtx.createDelay(0.6);
    sirenEcho.delayTime.value = sirenTune.echoSec;
    sirenEchoFb = audioCtx.createGain(); sirenEchoFb.gain.value = sirenTune.echoFb;
    sirenEchoMix = audioCtx.createGain(); sirenEchoMix.gain.value = sirenTune.echoMix;
    sirenFilter.connect(sirenEcho);
    sirenEcho.connect(sirenEchoFb); sirenEchoFb.connect(sirenEcho);   // feedback loop → trailing repeats
    sirenEcho.connect(sirenEchoMix); sirenEchoMix.connect(sirenPan);
    sirenPan.connect(sirenGain);
    sirenGain.connect(sfxBus);
    sirenOsc.start();
    sirenOsc2.start();
    sirenLFO.start();

    // Rival/traffic engine pool (prototype): engine timbre (sawtooth → lowpass) on the siren's spatial rig.
    // Each voice is dormant (gain 0) until updateAudio assigns it a nearby car.
    _rivalEngines = [];
    for (let i = 0; i < rivalEngineTune.voices; i++) {
        const osc = _mkOsc(); osc.type = 'sawtooth'; osc.frequency.value = rivalEngineTune.base;
        const filter = audioCtx.createBiquadFilter(); filter.type = 'lowpass'; filter.frequency.value = 400; filter.Q.value = 3;
        const pan = audioCtx.createStereoPanner();
        const gain = audioCtx.createGain(); gain.gain.value = 0;
        osc.connect(filter); filter.connect(pan); pan.connect(gain); gain.connect(sfxBus);
        osc.start();
        _rivalEngines.push({ osc, filter, pan, gain, car: null, det: 0, slow: false, prevGap: 0, prevT: 0 });
        _reBest.push(null); _reBestGap.push(Infinity);   // selection scratch, sized once alongside the pool
        _park(gain, sfxBus);                             // ADR 191 — the voice's ext (chorus, sub, whoosh) sits above this gain too
    }
    for (const g of [engineGain, rumbleGain, screechGain, scrapeGain, windGain, oceanGain]) _park(g, sfxBus);   // ADR 191
    _park(sirenGain, sfxBus, () => audioCtx.currentTime < _dispatchUntil);   // the dispatch cue / kill fade owns it until then

    _loadTires();      // ADR 299
    audioCtx.resume(); // first-gesture unlock
    startMusic();      // kick off the looping track on this same first gesture
}

// Resume the AudioContext if it was suspended. Used when entering 'playing'.
// Separate from initAudio() so clicks in the shop / title / mode-picker don't
// inadvertently resume the audio chain — they shouldn't be audible.
// Silence every SUSTAINED voice (engine, rumble, screech, the seaside bed, the rival-engine pool) while
// leaving the context RUNNING, so discrete one-shots — the tally's counter beeps, jingles — still sound.
// updateAudio only ticks in 'playing', so on a race-end screen these gains would otherwise FREEZE at
// whatever they held and drone under the panel forever; that drone is the only reason the DNF path used
// to suspend the whole context, which also muted the salvage tally it was counting out. The siren has its
// own killSiren (a scheduled fade, not a gain poke). Cheap + idempotent — safe to call every frame.
function hushSustained() {
    if (!audioCtx) return;
    if (engineGain) engineGain.gain.value = 0;
    if (rumbleGain) rumbleGain.gain.value = 0;
    if (screechGain) screechGain.gain.value = 0;
    if (scrapeGain) scrapeGain.gain.value = 0;
    if (oceanGain) oceanGain.gain.value = 0;
    if (_ev) _ev.out.gain.value = 0;   // ADR 103's voices — the engine, the ground (its layers, so nothing eases back in from a stale level)
    _hushGround();
    if (_burnV) { _burnV.env = 0; _burnV.out.gain.value = 0; }   // ADR 182 (rain + draft are weather: hushWeather)
    _hushTires();   // ADR 299
    if (_rivalEngines) for (const v of _rivalEngines) if (v && v.gain) { v.gain.gain.value = 0; v.car = null; }   // drop the held car too, or a voice resumes on a car from the last race
    hushWeather();
}
// The GRADUAL twin of hushSustained — the finish watch's drive-off fade. Same list of voices, scaled by
// `f` per frame instead of zeroed, so a clean finish can keep its engine as the car pulls away.
//
// ⚠ IT EXISTS SO THE LIST LIVES IN ONE PLACE. stepFinishWatch used to poke engineGain / rumbleGain /
// screechGain directly, and silently missed everything else hushSustained knows about — so the
// passing-car voice pool, the grind bed and the seaside bed FROZE at their last gain (a looping source
// at a frozen non-zero gain just keeps sounding) and droned under the money tally for as long as the
// player sat on it. MEASURED 2026-08-30: three voices holding .0075 / .0414 / .002 — against
// rivalEngineTune.maxGain 0.06, so the loudest was two thirds of full — unchanged for 10 s+ and cleared
// only by the hushSustained() that runs when RESULTS is finally pressed. That is the "engine noise
// persists between races" report. Any voice added to hushSustained must be added here too.
//
// Snaps to silence under `eps`: an exponential fade never actually reaches zero, and updateAudio is not
// running to finish the job — so without the snap a residual gain would ride out of the race.
function fadeSustained(f) {
    if (!audioCtx) return;
    const eps = 1e-4;
    const fade = (node) => { if (!node) return; const v = node.gain.value * f; node.gain.value = v < eps ? 0 : v; };
    fade(engineGain); fade(rumbleGain); fade(screechGain); fade(scrapeGain); fade(oceanGain);
    if (_ev) fade(_ev.out); if (_gv) fade(_gv.out);   // ADR 103's voices
    if (_rainV) fade(_rainV.out); if (_draftV) fade(_draftV.out); if (_burnV) { _burnV.env *= f; fade(_burnV.out); }   // ADR 182's
    if (_tireV) fade(_tireV.out);   // ADR 299
    if (_rivalEngines) for (const v of _rivalEngines) if (v && v.gain) {
        const nv = v.gain.gain.value * f;
        if (nv < eps) { v.gain.gain.value = 0; v.car = null; } else v.gain.gain.value = nv;   // …and release the car once it's silent, exactly as hushSustained does
    }
    _parkTick();   // ADR 191
}
// Silence the WEATHER bed on its own. Every sustained voice here is a looping source whose gain is driven
// ONLY inside updateAudio() — and updateAudio is called only in the 'playing' branch of the tick. So the
// instant the race ends, each gain FREEZES at whatever it last held instead of decaying, and a looping
// source at a frozen non-zero gain simply keeps sounding: the crosswind howled straight through the results
// screen. (hushSustained covers the DNF path, but a clean finish deliberately keeps the engine alive for the
// drive-off, so weather needs its own switch that doesn't take the engine with it.)
function hushWeather() {
    if (!audioCtx) return;
    if (windGain) windGain.gain.value = 0;
    if (_rainV) _rainV.out.gain.value = 0;   // ADR 182
    if (_draftV) _draftV.out.gain.value = 0;
    _parkTick();   // ADR 191 (hushSustained ends here too)
}
function resumeAudioForPlay(tier) {
    if (orderToneTune.on && audioCtx) _orderPrep(tier);   // ADR 298: this race's engine, built here and not in its first frame
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}

// ---------------------------------------------------------------------------
// Background-audio gate — never play sound the player isn't looking at.
// When the page is hidden (tab switch, minimise, phone locked / app backgrounded),
// loses focus (e.g. tapping out of the game to the rest of an itch.io page), or is
// being navigated away from, we PAUSE everything: audioCtx.suspend() silences the
// whole Web-Audio graph in one call (engine, rumble, screech, wind, ocean, siren,
// jingles) and musicEl.pause() stops the music track. On return we resume ONLY what
// we paused (tracked by the two flags), so a context that was already suspended on
// purpose — the score / game-over screen — stays silent, and music only restarts if
// the player still has it enabled.
//
// Caveat: a cross-origin embed (itch.io) can't detect being SCROLLED out of view in
// the parent page while the tab stays visible. visibilitychange/blur/pagehide below
// catch the common cases (backgrounding, tab-switch, focus-loss, navigation); the
// blur hook is what handles "I left the game for the rest of the itch page".
let _audioPausedByVis = false, _musicPausedByVis = false;
function pauseAudioForBackground() {
    if (audioCtx && audioCtx.state === 'running') { audioCtx.suspend(); _audioPausedByVis = true; }
    if (musicEl && !musicEl.paused) { musicEl.pause(); _musicPausedByVis = true; }
}
function resumeAudioFromBackground() {
    if (document.hidden) return; // a focus event can arrive before visibility settles — don't resume while still hidden
    if (_audioPausedByVis) { _audioPausedByVis = false; if (audioCtx) audioCtx.resume().catch(() => {}); }
    if (_musicPausedByVis) { _musicPausedByVis = false; if (musicEl && musicWanted()) musicEl.play().catch(() => {}); }
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseAudioForBackground(); else resumeAudioFromBackground(); });
window.addEventListener('blur', pauseAudioForBackground);
window.addEventListener('focus', resumeAudioFromBackground);
window.addEventListener('pagehide', pauseAudioForBackground);
window.addEventListener('pageshow', resumeAudioFromBackground);

// Every one-shot in the game — jingles, blips, ticks, the medal fanfare — is built from this.
//
// JINGLE_ATTACK is not cosmetic. The original envelope opened with setValueAtTime(vol), i.e. it
// gated each oscillator from silence to full amplitude inside ONE sample. Rendered offline, the
// onset step measured equal to the note's own volume (the fanfare's medal-slam jumped 0.551 in a
// single sample) — that discontinuity is a click on the front of every note in the game. A 3 ms
// ramp from near-zero drops the same measurement to 0.019, a 29× reduction, and is far too short
// to soften any of these cues: the shortest note here is the 22 ms UI click, and the ramp is
// clamped to half a note's duration so it can never eat one.
const JINGLE_ATTACK = 0.003;
// uiCue = this is CHROME (a button press), not a game sound. It bypasses the title gate below,
// which exists to keep the attract DEMO's pickup jingles quiet — a gate on the scene, not on the
// widget, so it was silencing the title's own buttons as collateral.
function playJingle(notes, dest, uiCue) {
    if (!audioCtx) return;
    if (!uiCue && state.gameState === 'title') return; // the title demo's pickups stay silent (ctx may be running after a first-gesture initAudio)
    const now = audioCtx.currentTime;
    const out = dest || sfxBus;
    for (const n of notes) {
        const osc = _mkOsc();
        const g = audioCtx.createGain();
        osc.type = n.type || "sine";
        osc.frequency.value = n.freq;
        const vol = n.vol || 0.12;
        const atk = Math.min(n.atk ?? JINGLE_ATTACK, n.dur * 0.5);
        g.gain.setValueAtTime(0.0001, now + n.t);              // exponentialRamp can't start from a true 0
        g.gain.linearRampToValueAtTime(vol, now + n.t + atk);
        g.gain.exponentialRampToValueAtTime(0.001, now + n.t + n.dur);
        osc.connect(g);
        g.connect(out);
        osc.start(now + n.t);
        osc.stop(now + n.t + n.dur + 0.05);
    }
}
// The musical cues — the ones that want to sound like they happen somewhere rather than inside the
// speaker. Routed through the voicing chain; the utility blips go straight to the bus instead.
// The utility blips (UI click, countdown tick, tally ticks) deliberately do NOT use this: a
// slap-back on a button press reads as latency, not space.
function playCue(notes) { playJingle(notes, cueBus); }

// A soft low pad tone (a calm low fifth) under each on-screen cruise phrase — the words "meet" a tone.
function cruiseTone() {
    playCue([
        { freq: 110.00, t: 0, dur: 2.4, vol: 0.06, type: 'sine' },
        { freq: 164.81, t: 0.05, dur: 2.2, vol: 0.04, type: 'sine' },
    ]);
}
// Road Trip, once the engine has faded (past cruiseTune.engStart+engFadeT ≈ 68s): pickups drop their bright
// jingle and just meet the calm low word-tone instead, keeping the meditative hush. Use `cruiseHushed() ? cruiseTone() : jingleX()`.
function cruiseHushed() { return state.cruise && state.raceElapsed >= cruiseTune.engStart + cruiseTune.engFadeT; }

function jingleCheckpoint() {
    playCue([
        { freq: 523, t: 0, dur: 0.12 },
        { freq: 659, t: 0.1, dur: 0.12 },
        { freq: 784, t: 0.2, dur: 0.12 },
        { freq: 1047, t: 0.3, dur: 0.4, vol: 0.15 },
    ]);
}

function jingleGas() {
    playCue([
        { freq: 392, t: 0, dur: 0.08, type: "triangle" },
        { freq: 523, t: 0.07, dur: 0.12, type: "triangle" },
        { freq: 659, t: 0.14, dur: 0.15, type: "triangle" },
    ]);
}

function jingleRepair() {
    playCue([
        { freq: 880, t: 0, dur: 0.08, type: "square", vol: 0.06 },
        { freq: 1175, t: 0.08, dur: 0.12, type: "square", vol: 0.06 },
        { freq: 1397, t: 0.16, dur: 0.18, type: "square", vol: 0.08 },
    ]);
}

function jingleRaceEnd() {
    playCue([
        { freq: 523, t: 0, dur: 0.15 },
        { freq: 659, t: 0.12, dur: 0.15 },
        { freq: 784, t: 0.24, dur: 0.15 },
        { freq: 1047, t: 0.36, dur: 0.5, vol: 0.18 },
        { freq: 1319, t: 0.55, dur: 0.6, vol: 0.15 },
    ]);
}

function jinglePurchase() {
    playCue([
        { freq: 880, t: 0, dur: 0.1, type: "triangle", vol: 0.1 },
        { freq: 1175, t: 0.08, dur: 0.15, type: "triangle", vol: 0.1 },
    ]);
}

// Season-complete FANFARE — a rising MAJOR arpeggio that lights the stage, a medal-slam
// hit (~t0.85, syncs with the plaque stamp), then a triumphant climax chord (~t2.4, as the
// score reel lands). Scaled by medal tier: gold gets a sparkle top note + the loudest
// climax; bronze resolves short; a no-medal finish still gets an upbeat "you did it" rise —
// never minor, never a downer. Fired ONCE from enterGameOver (see the audio-suspend gate in
// updateGameOver that keeps the ctx alive while this plays).
function playMedalFanfare(tier) {
    if (tier === 'none') {
        playCue([
            { freq: 392.00, t: 0.15, dur: 0.20, vol: 0.42, type: 'triangle' },
            { freq: 523.25, t: 0.34, dur: 0.20, vol: 0.42, type: 'triangle' },
            { freq: 659.25, t: 0.53, dur: 0.36, vol: 0.48, type: 'triangle' },
        ]);
        return;
    }
    const n = [
        { freq: 523.25, t: 0.12, dur: 0.12, vol: 0.50, type: 'square' },
        { freq: 392.00, t: 0.28, dur: 0.16, vol: 0.50, type: 'triangle' },
        { freq: 493.88, t: 0.46, dur: 0.16, vol: 0.50, type: 'triangle' },
        { freq: 587.33, t: 0.64, dur: 0.16, vol: 0.50, type: 'triangle' },
        { freq: 783.99, t: 0.85, dur: 0.28, vol: 0.58, type: 'square' }, // medal-slam hit
    ];
    if (tier === 'bronze') {
        n.push({ freq: 523.25, t: 1.20, dur: 0.50, vol: 0.50, type: 'triangle' }); // short warm resolve
    } else {
        // Climax chord — THREE notes sounding at once, plus the gold sparkle overlapping them. Their
        // volumes are per-oscillator, but what reaches the destination is the SUM, and at the old
        // 0.60 each that sum rendered to a peak of 1.543 — 82 samples hard-clipped by the output
        // stage, on the single most celebratory sound in the game. These levels are set so the
        // chord lands just under unity (measured peak ≈0.95) and stays the loudest cue in the game
        // without distorting. Anything added to this chord has to be re-measured, not eyeballed.
        const cv = tier === 'gold' ? 0.38 : 0.29;                        // climax chord (trophy moment)
        n.push({ freq: 523.25, t: 2.40, dur: 0.60, vol: cv, type: 'triangle' });
        n.push({ freq: 659.25, t: 2.40, dur: 0.60, vol: cv, type: 'triangle' });
        n.push({ freq: 783.99, t: 2.40, dur: 0.60, vol: cv, type: 'triangle' });
        if (tier === 'gold') n.push({ freq: 1046.50, t: 2.55, dur: 0.50, vol: 0.33, type: 'square' }); // sparkle top
    }
    playCue(n);
}
// Tiny celebration blips: row-lock ticks (board cascade) + score-reel ticks. Scheduled on
// sfxBus inside the no-suspend fanfare window, so they ride the same live audio clock.
function goTick(freq, vol, type) { playJingle([{ freq, t: 0, dur: 0.05, vol, type: type || 'square' }]); }
// Tactile UI click for menu buttons — a short two-part "tock" (press blip + release blip).
// Flagged uiCue: a button must feel the same on every screen it appears on (title, shop, settings,
// game-over), so it is exempt from the title scene gate.
function sfxClick() { playJingle([{ freq: 360, t: 0, dur: 0.022, vol: 0.10, type: 'square' }, { freq: 560, t: 0.02, dur: 0.03, vol: 0.055, type: 'square' }], null, true); }
// Countdown tick — one short beep per second in the last 10s; higher + harder in the final 3.
function sfxTick(sec) {
    const urgent = sec <= 3;
    playJingle([{ freq: urgent ? 1500 : 1020, t: 0, dur: urgent ? 0.09 : 0.05, type: "square", vol: urgent ? 0.11 : 0.07 }]);
}

// Race-end TALLY counter — a soft blip per counted increment as a bonus row fills. Pitch rises with the
// row's progress so you HEAR the number climbing, not just a metronome. Deliberately shorter + quieter
// than sfxTick: this fires many times in a row and must never nag.
function sfxTallyTick(frac) {
    playJingle([{ freq: 620 + 380 * clamp01(frac || 0), t: 0, dur: 0.028, type: 'square', vol: 0.045 }]);
}
// A tally row LANDS — a small two-note confirm that closes the run of ticks it follows.
function sfxTallyRow() {
    playCue([
        { freq: 880,  t: 0,     dur: 0.05, type: 'square',   vol: 0.07 },
        { freq: 1320, t: 0.045, dur: 0.09, type: 'triangle', vol: 0.06 },
    ]);
}
// THE PLACE CUE (ADR 091, #71) — your place changed. A GAIN is a short rising two-note tick whose pitch climbs with
// the place you now hold, so you hear roughly where you are without looking (last place sits at the scale's root,
// 1st at its top) and taking 1st adds an octave shimmer. A LOSS is the same ladder falling, softer and rounder: it
// tells you about a pass from behind you can't see, without sounding like an alarm. Both sit well under the
// checkpoint chime. `place` 1 = 1st; `field` = cars in the race including you.
const PLACE_CUE_STEPS = [0, 2, 4, 7, 9, 12, 14, 16];   // major pentatonic, semitones up from the root
function sfxPlace(dir, place, field) {
    const rung = Math.max(0, Math.min(PLACE_CUE_STEPS.length - 1, (field | 0) - (place | 0)));
    const f = 392 * Math.pow(2, PLACE_CUE_STEPS[rung] / 12);   // G4 at the back of the field
    const low = f * Math.pow(2, -3 / 12);                        // a minor third under it
    if (dir > 0) {
        const notes = [
            { freq: low, t: 0,     dur: 0.06, type: 'triangle', vol: 0.055 },
            { freq: f,   t: 0.055, dur: 0.12, type: 'triangle', vol: 0.065 },
        ];
        if (place === 1) notes.push({ freq: f * 2, t: 0.1, dur: 0.22, type: 'sine', vol: 0.03 });
        playCue(notes);
    } else {
        playCue([
            { freq: f * Math.pow(2, 3 / 12), t: 0,    dur: 0.08, type: 'sine', vol: 0.035 },
            { freq: f,                       t: 0.07, dur: 0.14, type: 'sine', vol: 0.03 },
        ]);
    }
}
// Cash-register "ca-ching" on a money pickup — a short bright "ca" then a ringing "ching".
function jingleCash() {
    playCue([
        { freq: 988,  t: 0,    dur: 0.06, type: "square",   vol: 0.07 }, // ca
        { freq: 1480, t: 0.05, dur: 0.30, type: "triangle", vol: 0.11 }, // ching
        { freq: 1976, t: 0.06, dur: 0.30, type: "sine",     vol: 0.05 }, // shimmer
    ]);
}

// Car-bump impact: a low body THUD + a short noise CRUNCH (+ a metallic ring on hard
// hits), all scaled by `severity` (0 = gentle tap → 1 = full-speed slam). Synthesized,
// not a sample. Called on first contact when you rear-end traffic.
// ⚑ PANNED AND FLAVOURED (2026-08-24). Two things were missing and both were audible as "limited":
//   · every stage connected straight to sfxBus, so a hit on your left sounded identical to one on
//     your right — the siren and the passing-car voices had a full spatial rig and impacts had none.
//   · the sim has always known `lateralHit`, and handed it to the visuals (playerSideSwipe) and to
//     the damage model (SIDE_HIT_FRAC) — but to the audio only as a QUIETER version of the same
//     sound. A swipe is not a soft rear-end: less mass behind it, and it rasps instead of cracking.
// `side` is −1 left … +1 right (0 = unknown/centre); `lateral` picks the swipe voicing.
const bumpSfxTune = { pan: 0.8, sideThud: 0.45, sideLen: 2.2, sideBright: 1.35, sideRingAt: 0.22 };
let _bumpNoiseBuf = null;
function sfxBump(severity, side = 0, lateral = false) {
    if (!audioCtx) return;
    const sev = clamp01(severity);
    if (crashTune.on) { _crashBump(sev, side, lateral); return; }   // ADR 103 part 5
    const now = audioCtx.currentTime;
    // ONE panner for the whole hit, so thud, crunch and ring stay together in the stereo field —
    // three separately-placed voices would smear a single impact across the image.
    const hitPan = audioCtx.createStereoPanner();
    hitPan.pan.value = Math.max(-1, Math.min(1, side * bumpSfxTune.pan));
    hitPan.connect(sfxBus);
    const out = hitPan;

    // 1. Body thud — a sine that drops in pitch and dies fast (the mass). A swipe carries far less
    //    of it: there is no mass behind a car brushing your flank, and leaving it full is what made
    //    every side clip read as a soft rear-end.
    const thud = _mkOsc();
    const tg = audioCtx.createGain();
    thud.type = "sine";
    thud.frequency.setValueAtTime(150 + 90 * sev, now);
    thud.frequency.exponentialRampToValueAtTime(45, now + 0.12);
    tg.gain.setValueAtTime((0.12 + 0.5 * sev) * (lateral ? bumpSfxTune.sideThud : 1), now);
    tg.gain.exponentialRampToValueAtTime(0.001, now + 0.14 + 0.06 * sev);
    thud.connect(tg); tg.connect(out);
    thud.start(now); thud.stop(now + 0.25);

    // 2. Noise crunch — short low-passed white-noise burst (the contact); brighter when harder.
    if (!_bumpNoiseBuf) {
        const n = audioCtx.sampleRate * 0.3 | 0;
        _bumpNoiseBuf = audioCtx.createBuffer(1, n, audioCtx.sampleRate);
        const d = _bumpNoiseBuf.getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    const noise = _mkNoise();
    noise.buffer = _bumpNoiseBuf;
    const nf = audioCtx.createBiquadFilter();
    nf.type = "lowpass";
    //    …and a swipe RASPS where a square hit CRACKS: brighter, and stretched a couple of times
    //    longer, because the contact is dragging along the panel rather than stopping dead on it.
    nf.frequency.value = (700 + 2500 * sev) * (lateral ? bumpSfxTune.sideBright : 1);
    const ng = audioCtx.createGain();
    const ndur = (0.05 + 0.1 * sev) * (lateral ? bumpSfxTune.sideLen : 1);
    ng.gain.setValueAtTime(0.10 + 0.35 * sev, now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + ndur);
    noise.connect(nf); nf.connect(ng); ng.connect(out);
    noise.start(now); noise.stop(now + ndur + 0.05);

    // 3. Metallic ring — two short dissonant partials. A swipe reaches it far sooner: panel-on-panel
    //    is metal on metal at almost any speed, where a square thud needs real force to ring.
    const ringAt = lateral ? bumpSfxTune.sideRingAt : 0.35;
    if (sev > ringAt) {
        const ringVol = 0.07 * (sev - ringAt) / Math.max(0.01, 1 - ringAt);
        for (const f of [620, 940]) {
            const o = _mkOsc();
            const g = audioCtx.createGain();
            o.type = "triangle"; o.frequency.value = f;
            g.gain.setValueAtTime(ringVol, now + 0.01);
            g.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
            o.connect(g); g.connect(out);
            o.start(now + 0.01); o.stop(now + 0.25);
        }
    }
}

// THUNDER (ADR 087, #64) — the owner: "after lightning, add thunder, low and subtle". The pink noise the beds use,
// through two low-passes (a steep 24 dB slope: rumble, never hiss), under a slow envelope of a few ROLLING swells and a
// long tail. No crack, nothing high. `delay` stands for distance: the later it lands after the flash, the quieter and
// duller it is. Built by thunderVoice() on ANY context, so the offline harness renders the exact voice the game plays.
// ⚠ "LOW" MUST STILL BE AUDIBLE ON A PHONE (owner, 2026-10-01: "even on level 3, the files seemed to be silent"). The
// first cut low-passed at 150 Hz, 24 dB: every bit of it sat below where laptop and phone speakers reproduce anything
// (~150-200 Hz), at -21 dBFS. The weight now lives at 150-500 Hz (cut, with a gentler second pole at cut × lp2), and
// a high-pass drops the sub-bass no small speaker can play, which only spent headroom.
// `vol` is per RAIN LEVEL (owner, 2026-10-01: "level 1 1.1, level 2 1.2 and level 3 1.3"), before the distance fade.
// Lightning strikes only at levels 2-3 today, so level 1's entry waits for a level-1 strike.
const thunderTune = { vol: [0, 1.1, 1.2, 1.3], cut: 400, lp2: 1.8, hp: 70, dur: 3.6, rolls: 4, pan: 0.35 };
function thunderVoice(ctx, out, buf, t0, { level = 3, delay = 1.5, rnd = Math.random, mkSrc = () => ctx.createBufferSource() } = {}) {
    const far = clamp01((delay - 0.1) / 2.9);                                  // 0 = overhead (0.1 s, the hardest rain) … 1 = far (3.0 s)
    const vol = (thunderTune.vol[Math.max(0, Math.min(3, level | 0))] || 0) * (1 - 0.45 * far);
    const cut = thunderTune.cut * (1 - 0.35 * far);
    const dur = thunderTune.dur * (0.85 + 0.3 * rnd());
    const src = mkSrc();
    src.buffer = buf; src.loop = true;
    const lp1 = ctx.createBiquadFilter(), lp2 = ctx.createBiquadFilter(), hp = ctx.createBiquadFilter();
    lp1.type = lp2.type = 'lowpass'; lp1.frequency.value = cut; lp2.frequency.value = cut * thunderTune.lp2; lp1.Q.value = lp2.Q.value = 0.7;
    hp.type = 'highpass'; hp.frequency.value = Math.max(10, thunderTune.hp); hp.Q.value = 0.7;
    const g = ctx.createGain(), pan = ctx.createStereoPanner();
    pan.pan.value = (rnd() * 2 - 1) * thunderTune.pan;
    // The envelope: a soft onset (no click), then `rolls` swells that each fade a little lower, then the long tail.
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol * 0.55, t0 + 0.25);
    let t = t0 + 0.25;
    const span = dur * 0.55 / thunderTune.rolls;
    for (let i = 0; i < thunderTune.rolls; i++) {
        const peak = vol * (0.7 + 0.3 * rnd()) * (1 - i / (thunderTune.rolls + 1.5));
        t += span * (0.5 + 0.5 * rnd()); g.gain.linearRampToValueAtTime(peak, t);
        t += span * (0.4 + 0.4 * rnd()); g.gain.linearRampToValueAtTime(peak * (0.45 + 0.2 * rnd()), t);
    }
    g.gain.linearRampToValueAtTime(0, t0 + dur);
    src.connect(hp); hp.connect(lp1); lp1.connect(lp2); lp2.connect(g); g.connect(pan); pan.connect(out);
    src.start(t0, rnd() * Math.max(0, buf.duration - 0.1));                   // a different stretch of noise every time
    src.stop(t0 + dur + 0.05);
    return { dur, vol, cut };
}
function sfxThunder(level = 3, delay = 1.5) {
    if (!audioCtx || !_pinkBuf) return;
    thunderVoice(audioCtx, sfxBus, _pinkBuf, audioCtx.currentTime + Math.max(0, delay), { level, delay, mkSrc: _mkNoise });
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════
// ADR 103 — THE SOUND PASS (#80). Six voices, each behind its own flag (see the block near BED_TRIM).
// Levels are matched to the voice each replaces by measuring the SFX bus (soundboard.html's meter), not by
// eye; anything new that stacks on a hit or a chord gets re-measured, because the danger is always the sum.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════
const _clamp01 = (x) => Math.max(0, Math.min(1, x));
const _sstep = (a, b, x) => { const u = _clamp01((x - a) / (b - a)); return u * u * (3 - 2 * u); };
function _gain(v, to) { const g = audioCtx.createGain(); g.gain.value = v; if (to) g.connect(to); return g; }
function _filt(type, f, q, to) { const b = audioCtx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; if (to) b.connect(to); return b; }
// A looping bed. Each starts at a random point in the buffer: two beds reading the same buffer in step
// would comb-filter against each other.
function _loopSrc(buf, to) { const s = _mkNoise(); s.buffer = buf; s.loop = true; s.connect(to); s.start(0, Math.random() * buf.duration * 0.9); return s; }
// Low-passed white noise is a slow random wobble, but its level falls with the cutoff (RMS ∝ √fc). This is
// the gain that turns it back into a ±`depth` swing, so a depth means the same thing at any cutoff.
const _lfoNorm = (fc, depth) => depth / (0.577 * Math.sqrt(fc / (audioCtx.sampleRate / 2)));
// One short noise burst — a pop, a backfire, a crackle grain, a bit of debris. `pk` is roughly the peak it
// lands at: a narrow band of white noise is quiet, so the gain is scaled by the band's share of the spectrum.
function _burst(out, t, dur, pk, bp, q, pan) {
    const s = _mkNoise(); s.buffer = _whiteBuf;
    const f = _filt('bandpass', bp, q);
    const g = audioCtx.createGain();
    const vol = pk / Math.max(0.05, 2.2 * Math.sqrt(Math.min(1, bp / q / (audioCtx.sampleRate / 2))));
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.0015);
    g.gain.exponentialRampToValueAtTime(vol * 0.001, t + dur);
    s.connect(f); f.connect(g);
    if (pan) { const p = audioCtx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan)); g.connect(p); p.connect(out); } else g.connect(out);
    s.start(t, Math.random() * Math.max(0, _whiteBuf.duration - dur - 0.1)); s.stop(t + dur + 0.05);
}
// A falling sine — the weight under a pop, a bump in the ground.
function _thump(out, t, f0, f1, dur, vol) {
    const o = _mkOsc(); o.type = 'sine';
    o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.8);
    const g = audioCtx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.004); g.gain.exponentialRampToValueAtTime(vol * 0.001, t + dur);
    o.connect(g); g.connect(out); o.start(t); o.stop(t + dur + 0.05);
}

// ── 1. THE ENGINE, FROM A DRIVETRAIN (default since 2026-11-03, ?enginevoice=0 = the old) ─────────────────────────────────────────────────────
// The old voice is a pitch line from road speed. This one runs an audio-side gearbox (the sim has none and
// doesn't need one): road speed through the gear ratios is RPM, RPM × cylinders / 120 is the FIRING
// frequency — the pitch you actually hear from an engine — and throttle is LOAD. Nothing here writes sim
// state; it only listens to speed, throttle, damage, the tier and the freeRev / peelSpin the sim already
// hands the audio.
//   gears  — the fraction of the tier's top speed at which each gear reaches the redline
//   harm   — the exhaust pulse's harmonics (sine terms of a PeriodicWave): more upper terms = more rasp
//   half   — the half-order "lope": uneven firing; a cross-plane V8's burble is mostly this
//   roar   — intake/exhaust noise under load · drive — how hard the tone saturates · lp — [closed, open] cutoff
//   pops   — overrun crackle on a lift · whine — a supercharger, geared to the crank
// `overrun` scales the crackle on a lift: 0 since the owner heard it as "a weird clicking noise when decelerating" (2026-11-03).
// `misfire` gates damage's misfire dips and backfires: off since the owner asked the same day to "remove the clicks".
const engineVoiceTune = { on: _qflagOn('enginevoice'), overrun: 0, misfire: false, level: 0.07, shiftUp: 0.93, shiftDown: 0.42, cut: 0.11, rpmEase: 14, popEvery: 1.2, chorus: 1.0055, pop: 0.22, knock: 2.8,   // knock 4 → 2.8 (−3 dB): "a bit more subtle", owner 2026-11-03
                          oversample: _qflag('shaper1x') ? 'none' : '2x' };   // #139 fix 3: ?shaper1x=1 drops the shaper's 2× oversampling (about half its cost; the aliasing it guards is mostly above what a phone speaker plays). Live.
const ENGINE_TIERS = [
    { name: 'D · four',  cyl: 4, idle: 950,  red: 7600, gears: [0.24, 0.42, 0.61, 0.80, 1.02],
      harm: [1, 0.75, 0.62, 0.55, 0.42, 0.36, 0.26, 0.2, 0.15, 0.11, 0.08, 0.06], half: 0.10, crank: 0.05, roar: 1.0, drive: 2.4, lp: [520, 2600], pops: 0.6, whine: 0 },
    { name: 'C · six',   cyl: 6, idle: 850,  red: 7200, gears: [0.22, 0.38, 0.55, 0.72, 0.88, 1.03],
      harm: [1, 0.55, 0.42, 0.3, 0.22, 0.16, 0.11, 0.08, 0.05], half: 0.06, crank: 0.04, roar: 0.8, drive: 1.8, lp: [480, 2300], pops: 0.5, whine: 0 },
    { name: 'B · V8',    cyl: 8, idle: 750,  red: 6800, gears: [0.22, 0.38, 0.55, 0.72, 0.88, 1.03],
      harm: [1, 0.85, 0.5, 0.45, 0.3, 0.25, 0.16, 0.12, 0.08], half: 0.42, crank: 0.12, roar: 1.0, drive: 2.8, lp: [420, 2400], pops: 1.0, whine: 0 },
    { name: 'A · race',  cyl: 8, idle: 1100, red: 8800, gears: [0.20, 0.35, 0.50, 0.65, 0.80, 1.03],
      harm: [1, 0.8, 0.7, 0.6, 0.5, 0.42, 0.34, 0.27, 0.2, 0.15, 0.1, 0.07], half: 0.22, crank: 0.06, roar: 1.2, drive: 3.2, lp: [600, 3400], pops: 1.2, whine: 0.05 },
];
// ── ADR 298: THE TONE MEASURED FROM RECORDINGS (default since 2026-12-17, ?realengine=0 = ADR 103's tone, #312) ─────────────────────────────────
// Each table is the level of every half-order of the crank (0.5, 1, 1.5 … 64) at 8 rev steps, off and on the throttle,
// measured offline from CC0 recordings: numbers, not audio (ADR 298 names the sources). It replaces only the TONE: the gearbox,
// load, level, damage, shift cut and pit wobble are ADR 103's and serve both. The numbers are polished (Amendment 2): phases
// searched for the least roughness, the beating notes between the firing ones turned down, the firing notes lifted up high.
// tools/sound/engine/ builds them: change them there, never here.
//   rpm: the rev steps · noise: [off, on] dB under the tone, and its band in Hz
//   trim: [off, on] dB per rev step, what makes the table as loud as ADR 103's engine in dBA
//   data: base64 of 2 loads × 8 steps × 128 levels, 0.4 dB a step down from `peak`, then 128 phases in 1/256 turns
// Read once: the flag picks which nodes get built.
const orderToneTune = { on: _qflagOn('realengine') };
const ORDER_HALVES = 128, ORDER_STEPS = 8;
const ORDER_TONES = [   // by engine tier, as ENGINE_TIERS
    { name: 'Escort Mk3', rpm: [855, 1175, 1614, 2218, 3047, 4187, 5753, 7904], peak: 23.7, noise: [-15, -19, 540],
      trim: [[-28.8, -27.6, -25.3, -22.0, -20.2, -18.6, -17.4, -16.5], [-17.7, -17.6, -17.0, -15.9, -15.1, -13.2, -12.1, -10.9]],
      data: 'TEM+AC4kMhdJREYhOz08IDw2QTBJSU5MVVpgUWBdX1VgYGNSYmRqXmtscFxxbW9hdHF3ZHh8emd8fHhqfHx+bH5+gnGCgIRxhISEcoiKjHmMkI5/kZKUgZKYloSWm5qHmJiYiJianIibnp6MnqCei56gno2goKCNoKCik6WkpJNGPTgCMi9FJE5CQBs5RU45V1JZQVpXW1JhZmxXbWptXG5ucVlucndkd3h8ZHx6fGyAfoJwhoqKdoyKiHmMjI58kI6SgpKSlIKUlJSCmJqciJyeno2eoKKPnqSikaKmppOlpKWTpaaok6aqqpiqrKqYrK6sm66urpyvr7Cis7KyokI2RQVAOEEZTU1UOlxibTxlY2ZCc3F2WnJyfVl8dHZifn6EbIKMjnuMjI52kYiKfpSSloSanJ6JoJ6ei56anIyenp6NoKCgkKClnoueoKaUqqyum6yysJ+wuLKbs7i2o7Kus5+ytrigs7ayoLa2s5+ztrahtra2o7q2tqW6uLqkOTc1IkYrRjFmaG4vUWJiQ2tsc05qZGZccICIcoR+hnOGjJJwio6Ufo6SnIablpiInpuch6KmoJGmqKKRsLCymrKvs520srKYsLCyl7Kzs5WztrKktrO6n7K4uKO8vL6ivb28qLy8vKm9vMCqvsDEqsDAvae6vLyiuLrArMLExq0wNlAQRVJiQWtlbUR0c3hYfnB8W4CAinGSkZF6mJubg5aSkXmRlJiEpqKihaWoqpCopq6Tqq+wkq6qqJWopqiPqqislqqqrpSwrK6Ytri6n7a4uJ66uLyguLy8pLq+vKK8vbyiurq8oLrAwKa+wr2iwMLApsLCwqnExMSuxMTCri5ISRlgVmpJdHh8TXp+gmKMiI5tko6UfZicooGgnqKFoKCgh6amqo+qrqyOrKiqkq+ssJKytrKYtrCskrO0tJu4rrietrK4m7i0tpu2vb6iusC6pMK8xKfAxsamxMbGrMbGwqvGxManyMrKrczMzK7MzsqszMzIrszKyrLQzM64KD9PJ19abj5+eoBNfoaMYJCIkGWRjpR6m6ClfqSeoICgoKJ8nqKoiKiqrIisqqqOrqywkLCzs5S0s7CUs7KzlbSzuJq2triauri4mry9wJ6+wMCkwMLEpcDGxKfEx8apxMTEqcTExqjExsaqxMbCqMLEwqfCwsCmwMDCq8LCwKk5QWEqbGZ4S4yKjlmKkpZnnJaebpyYm3qeoqiAqqaoh6ioqoSmqq+Orq+yjrKwsJS0sriYury8nL28up68uryevbzAo768vqK+vbyhwMDCpMDCwKfAwMKnvcLApr7CwKi+vb6ovsDCqsLGxq/GyMawx8rIs8rKyrbMzM690tDQv21JQAE3LzQUQzZCIEQzOB5GOUY5VkxYR2RYXUtlVWFQaWBjUmteY1dwYWheeGtzY3xtdWR8dnhngHh8bYB8gG+EgoRxhoKGc4qKjHqOjI5/lJSUhJaYloSbm5yInJyeiZ6goI2ioqSPoqKkkKKippOkpKaUpqiol6qoqpmsrK6baEQ5BDw7RyJJNTwaQzxKOGJVX0xoW2ZNb2RpUXNjb1d3bnJZeWxwXnxudGeEeIBuiHqCcYqEiHaOiIx+koySgZaUloOYlJiEm5uci56eno+kpaSTpqamkqioqpWqqqyWqqysmq6vsJuvsLCdsLCyoLKytqO2tramuLi6qLy8vapgPDsITERGGkI5TTNdUls/bF9pT3NmclJ7cHVWfmx4XYJ4fGKEeHxrinqCdZSGkH2YipKAmJKWhZyWmomemJ6LoJ6gjKKeooylpKaSqKiomK+wsJyys7KctLS2n7a4uKC4uLiiuLq6obi4uKG2trqiuLi6o7q6uqW8urymvb3AqFU3MRNKOUApWExZN1hZY0J1am9SfG53V354fGGIeoRpiIaKcI6EinaWio5+npKahKCSmIWgmpyJpZ6ij6iiqJGqqKqPqqqqka+srJSwsK6Xsq+ymra0spe0trSas7a4nLa4uJ26uLydvLy6oby8vaK9vLyhvr3ApcC9wKfExMSoYUdeEklTZzNrZm1Eenl8T4h8hFyUiJFtm5SYe5yYoH+ioqaEqKKihK+orIyyr66StrCylrqytpO6tLiavLq+nsC9wJ3AvsKexsbGosbGxKnHxsqpzsrKqsbK0KnKzMqnzM7MrdDQ0qvOztKvyNDQr8rO0K7S1NSu1NTQr9DQ1rNMUVIcZ2FxQHVrekWCdIBVlIaSbJuMnnCklJxxpJKkeq+iqoCwnKJ9rpqggbCiqoa0oqyFs6yyirqwtpG6sriSvLi6krq2upC9uryWvry8mcTExJ3GxsScx8fKn8rKzKHMzs6mztDQps7O0KjOztCpztDUrNLU0q/U1Niy19jYtU5BQy1mZ2U4dmZ0ToR+hGWajpR2oJaYd6ilonysoJx3opucb6Wion6sqKiHuLCzibaysI24trCNtLiyjba8uI64uriQvL68l7zCwpvCx8SfxMzHocbKx6LKysqkyszMpMrKzKXKzsynysrKp8jIyqnKxsamyMjIp8fGxqbHxMalWUdiK3RwekeGeopXkoiRXqWYom6omqRprKCkbK6eqHOwpqp2sKKme7KiqIK4rLOIvK60i7y2uI7AuLyTwLq+lcK+wJjCvcCZwsLCnsTCwqHGxsSjxsbEocTExqLExMSiwsTGp8bIyqvIysquysrOs8zM0LbQ0tK71NTWvtjY2sIr4u5XNmz0+Yn4MCOg0+njdFznMuJ4R06H5Eb7lC3d9k91UUbNfugZgGRpVx48TtVttfHqDnD13u535VzwXiPKB8YYYFutsmF5tZJjgw5u8K0U3VuQccLrpGQx7A7k0uVyzsdUkXKS2uV9d9a/xGPqV76RbxtsLwPTKDUohYXgMw==' },
    { name: 'six, Escort exhaust', rpm: [765, 1060, 1468, 2034, 2817, 3902, 5406, 7488], peak: 22.44, noise: [-15, -19, 540],
      trim: [[-29.3, -27.9, -25.1, -22.7, -20.2, -18.6, -17.6, -15.3], [-20.6, -20.2, -19.2, -18.1, -16.2, -13.7, -12.2, -11.2]],
      data: 'Vz48NzQAMTIsQUUiS0tBQj0ZNzlCR0w1VFVPV1hAWFdUWVlQXF9iZ2hVaWlmaGlaamtqbGxXamxtcHNic3NzdndieHh1d3dpenx5fn5ugIGEg4R0hoaGhIR3h4iGiIl6iouKjY2AjY6Nj49/kJCPj5CAkpSVl5eGl5eZmZmLmppONjMxNQM+QjdDQRtCREJLTjFQU1hZXD5eX1hfYEJgYF5jY1Rnam1xcllzc29xcl9zdHN2dmB1dnh8fW5+gICDhG+FhoOFhniJioiMjXyPkJOSk4KUlJORkYSUlJKUlYWWlpWYmIqYmJeZmYmZmZmYmYmbnZ6goZChoqSjpJalpkUsLzJAEUI9LTtEKVpdWV5cNllaYGJkQWhpYmlpRmpqZ2tsWnBzdnp8Y35+e35+bICCgYSEboOEhoqLe4yNjZCRfJGRjpCQgZOUkpaWhJiYm5qbip2dnZubjZ6fnqCgkKGioaSklKSko6WlkqSko6KikKSmpqiolaioqaipmKmpQSo1R0sQPkZFWV86aWtma2o+aGlvcXNKdXZweHhVent4fX9tg4aKjpB2kZGOkJB8kZKRk5N8kZKUmJmHmpucn6CJoaGfoaGQpKWjp6eTqKiqqamUqqmopqaUqKimqKiUqKmoqquYqqqpq6yXrKysq6yXrrCxs7Sds7O1tLShtbY4K0VGQhlXXFJiZz1zdXF1dERyc3l8f1eDhX+Gh2OIiYaKi3eOkZSYmXyampiam4Wdnp2goIWenp+io4yio6OlpoqlpaKjpI6mp6WpqpKrrK+ur5awsK+trZevsK6wsJiwsa+yspyxsbCyspqysrGxsZq0tba4uJ63uLm5uaS6uis1PD9VJFtfV2hsPHd6dXt7THt9g4WIX4qLhYuMY4yNi5CRepWYnJ+gfp+empubgJucmp2dfJucnqGjiaOkpKeoiKiopaamjqipp6qrkKysr66vlK+vrqysla+vra+vlrCxr7Kzm7KzsrS0mrW0tLO0mra4uLq7n7q6vLu8o7y9LThBWWAoZ2phcnhJhYmFiopXh4iNj5Jll5iSmZlql5aSlpZ4mZueoqR+paWho6ODpKSjpaWBo6OlqKmMqaqqrK2Lra2qrKySr7CusrOVtLW4t7iauLi4tbWbt7i2uLiduLm3urqhubm4ubmfubm4t7eeubq6vLyiurq7urqjuro7M1hhay1xdW+Ch1eTlZCUlWCUlpqbnGicnJWcnGydnZqen4Cho6apq4OrqqepqYqqqqmsrIiqq62wspSys7O1tpS2tbK0tJu2t7S4uJ25uby6up+6ubi1tJ61tbK0s5yzs7Gzs5+ys7K0taC2tra2tqK6u72/wKrAwMLCw7LExXhaQj43Ajk6N0RGIEdGND07GD5AOEVKM1xeUl5fSWRkWGNkS2prX2ZmT21uXmtsVXFyaW5vV3JzZ21uXHZ2aHBxZH1/c3x8a4KCdX5+boOEfoKDc4iJg4eIeouMh4yNfY+QjpCQgJKSj5OTgpWWlZeXiJiZmJiZjJ2en5+fkKCgcFI6ODgFRkpCR0IYPj81R00wV1pPWFo8ZmhaZWdMbW5hbm5QdXVqcXFTd3hodHVae3tzeHhffX1yeHlngoN1fX9xio2Biot6kZGEjY19kpONkZGClpeRlZWImJmTmJmJm5uZm5uLnJ2ZnZ2Ln5+eoKCRoqKioqOWqKmqqqqbrKxlSDQ4QhJJRDc+RCZUVkpYWjRfYFZgYj5vcmNucE92dml1dlR9fXN5elyBgnOAgWaHiICFhmyKin+FhnSOj4GJinyVl4uUlIKamo2VlYOam5SYmYeen5meno+iop6jo5GlpqOmppOoqKSnp5KpqaipqZaqqaipqZitrq6trpqurmFFOk1MEEVNUFxfN2NkWGZoPW5wZW9wR3x/cn1+XYWHe4eIZ5CRhoyNb5SVhZKSdZiYj5SVeJmZjZOTfpydkJiaiKWnnKSljqurnqamj6qqo6enj6urpampk6urpqqrkqytqqytkq6uqq6vk7CxsLKymbS0s7O0nbi5urm6oLu7WUdLTEQaXmNdZWg6bm9jcHFCeHpveX1Vio2BjI1slJWIlJVwm5yRl5d0nZ6PnJ57pKScoaKApqWZnp6BpaWXn5+EqqufqKiIra2gqamKrq6orK2OsbKssLCTs7Ous7OUtbWytLSVtbWytbWVt7e2uLiaubm4uLmdvb6/vr6gwMBMUUJFVyViZ2JrbTlydGh2eUuBg3mDhluSlIeRkmqYmo6anG+io5ienXCiopKennGiopmennKjo5ednnimp5mhooCsrqKqq4WwsKKqqoavr6isrYmxsquvr46ys66zs4+1tbO1tZG2t7O3t5K5urm6u5i8vLu7vJvAwcLBwZ/Cwk1TRl5hKG5xa3R3Rn+DdoWHU42Og4yPXJ2gk56ea6KilJ+fZ6WlmqChaqeomKWlcaqqoaamc6qpnaOjeKusnqWmf7Gzp6+whrW2qbGxiba3sLS1jLm6s7e4kbq6tbq6k7y8ubu7lry8uLy8lr29vL29nL69vLy8nb/AwL+/oL+/W01cZmwtd3x4g4ZSjI6BjpFWmZuPl5haoqOWoKFnp6mcp6hsra2hp6dvra2dqap2r6+nrKx6sbClq6uAs7Smra6Iubqut7ePvLyutraSurqzt7aUurqztraXt7extrWXtraztLSXtbWytreaubq5u7ykvr6+vr+rxMXHxsexyMkydzl3XAtBIWAD6ICghz1gEn94EwAOvQ/cgd1tIiSnevddEEgUAV6Zi+12cUMrMR0XVEd1lQKAzX/0q24tGQ8mNVdmkBtitie7RPLNlHIx/jFaTH+6RX3NZwuZIBksvtLCMR0giflPnFcwimIMRvm6DRoCZ8FapyhWrwt5nIIuuw==' },
    { name: 'S63 AMG', rpm: [675, 944, 1321, 1847, 2584, 3614, 5056, 7072], peak: 14.83, noise: [-17, -20, 700],
      trim: [[-21.5, -19.9, -16.9, -14.9, -12.3, -10.7, -9.2, -8.5], [-13.6, -12.2, -11.3, -10.2, -8.3, -6.4, -6.3, -3.6]],
      data: 'k3FUTjY2Nh0iHCYhIR8mHiglLCMnLSomLzEyLzQ7OT0+P0JHSk5ORE5QT09SUlJHU1dYV1ZWWUNWV1hXWl1eRV9jYmJmZmdKaGpqbGxsalducXFybnFuVHR0cHRydnRadnh4enZ4dl52enZ4cnR0WHp2cXh0dnpcdHJ2dnZ4eFqKZ0tDMi4mACEaLygmKy0nMTA7KTU8PjJHTE5KUVtSTFlUVlpcXFtHW1xZT11fWktjaGdnZ2pwUWxwbnBwcXRUcXRybnR2dFZ0dnRxcmxwWnB0dHRscGxUdHhwcm52dlZ2enh6dnZ4YXp8dnx4dHhefn54gHyAhGd+foB8gIKAZ31bPzUjICQQGSUxLDAxPTVKR1FKUFVTQFhaVVJaWl1KX2NgZ2dubFRncGpucHBwWXJwcHJucXFWbnBscHBsbFZwcHBwcXBwUHJwcXRxcWxednh4fHR4cFx2eHZ6dnx2XXiAeIB2fnhjdH58gHx6gF2AgniGgICEZoJ+foKCiIRic1YzMSQiLA8pMz4+SEtXSVtTU09XWk1AYmdnanFucFh0dHJ4cHJwWXJwcmhsbmxWZ3B2dHBydFR0cHJ2dnZ2Xnh4eHh2enpaeHh4fHZ4dmJ8gHp+fHp6YYB8fnx8hIJlhISIioaKhm+IjIyKiIiIaZCKhJKGkJByioiKkI6OknBlUC0zIys0JTtDUlJSUlcwWmBqZGZ0cE1ucHFnaHRoVmNjZ2pxcHBQbnRwcG5wdFdxeHZ2dnR4WnJ2cXZ0enZYdnx4en58fF6AgICAeoCAZIiCgoaAgoBiioiAhISKim2IjoqMjI6MdZKUjpSOkpJwmJiWnJSann6amJqcmpycflIvJS4nN0U1UU1ZWl1eZ0tuanBkY2ZmQGxnZ2Zqbm5Rbmpsbm50cE9xcW5xcHJxVnJ6enh6eHxcenp6eHqAgl5+fn58gISEYoKEhIaKiIhvho6QjoyQjGuQkpCWlJSUcpSWmpqUmJZ5mpyYmpSYmHqcmJicmp6ce5yaoKCioKV+TjEoOTZPVC9ZYGxjZmJjPl5ibGJmbmpLbnBsbHB0cFNwcXB4eHp6V3p0dnZ6dnZefHqCfHqChmR+hoaCioSObYiOioqKiJBkjJKQjoyQjnWOkpKUkJSQbpSQkpaUlpZ1lp6cnp6gnHuinJicmJyigaqloKKgpKyFpqWorKqwqIk3NTZPRlBdNWBeZmBgYGdCamZuY2ZsakZwcXJwdHp2WHZ0dnp8gIBegIKCgoSEhGiGioqIiIiMaoiKioqMjpBujpCQjpKSlG+UlpSWlpaWfJicnJ6anJp8oKKeoqCkpIWlqqiqqKqoj6yvrK6qrK6OtLCutLC0uJi0sra4uLq6m4dwTkYvLikkIxobHBkdKSQwIiklKS0sJCspKi4zNDc4PUVDRU1HTkdQT0lSUlJOQ1ZRUVVSVFdBVVdWWVthXkliYmRgYmZuTmdqbHJxbnJVbnF2bm5xdllxenp6eHZ6Ynh+gHh+enpdenqAeHx6eGB2enp4dn52XnaAenp8gHphfWVDOikkGBUfHB8hHiMwKzgrMjA2PD01QkBESU1OT0VSWFRUWlNZRVlZU1taXVpFZGJiZmRmbE9qbGpubnRxWnRxcm5wcnhYcXJyeHZydFducnZubnB0V252dnZ0cnhfdnp+dnx4el18eoB6fnx8ZHp+fn58hHxkfoaCgoSIgmlyWjkzGhwYGSElJycmLj89TENLTFFUVj1TUVFSV1laQl5mZGRsZ25TbmxicG5salNwbGxubmpxU2xubm5wdHFXcHBubHBxeFFwdHR6eHR4WXJ4enZweHpddH6Afnh8gGZ2hIB6hICAY4J6iH6EhIBpfoCEgoCIgGmCiIaGio6KZ2dNLyQYHR4gKywyOj5GVUZgUlhTWF5dPWBgYmZqbGxSbnRwbnRscVZwbGZsampmT25qamxsbHFTbnFwcXJ4dlt4dnZxdHZ+WnZ4eIB+enxceHx+eHh6gGB8hISEgoKGaoSKjIaMiIppjIqQio6Mim+Kjo6OipKMb46WkpKUmJJ0WUwnKSUiJjBBQUhPSU5YQ2labGhscXBPbGpnamhsZk9obGxsbmRwU3JuanRwcGxScHFucXJwcVNwbnBxcnp2Wnh8fHx6foJhen6CiIaEgmB+goaAgICIYIaKjIiIhIxsjJKUjpCQkHCWlJqUnJiUeJSclpiSnpp4mqSemqComIRLNCUuJS49O01MT1JYXnBOdmhsZ2psZkJjYGNqamxuUXJ0bHB4cHRXdHZwcXJ6cFJ8dnR6dnx+V3qAen6AhoJhhoSCgoCGjmOIioqSlI6Sao6SlJCSlph1kpqcnJyYnnmenqScoJqedZ6eopygoKB8nqKioJ6mnn2grqamqq6sh0MyIDEsSkYpW15mZmZqbEt0ZGZkbHRwRmxqZ3BycHBMbHp4cXx6gFl8enh+fHx8VISAgIKEhohgipCMkIyUkm6UjpKIjJCabpCUlJqYlJptlJqekpaWnneaoKWgoKKig6Kqr6WsrKqBqqqwqK6sqoywr7CysLawjbS5trm6uLaWLjcySkJKUz5jYF5dWmBsSXRmbGdscG5DbmxucXR2dlB4fnp6gnyCXoSEfoaGhoJgioaGioiIjGSKjoqOjpSSbpSSlJCSlpxwlpiaoJ6coHiaoKKcnqClf6CoqqqopqyMqrC0rLKvsI2ysriytra0l7S4uLi0vbiaucK9vcDEwKJ+SZFRRJr5uopknKTPKZwSCXj2Zu6HLDCWXzkg/NS0+WtGHH+sbUNa6bFese9lMFcXyj5QmOqD1K1ENKzj34LQm80VPUO4vibY36l9vsW27KvNNGme/flF1vG8lTEdjDgqWGlDQ0Pe0hWkDjuM068XlN+hUBHeaQjvWiAdCdR4ng==' },
    { name: 'flat-plane V8, S63 exhaust', rpm: [990, 1360, 1869, 2568, 3528, 4848, 6661, 9152], peak: 20.96, noise: [-18, -24, 540],
      trim: [[-21.7, -20.4, -17.8, -15.4, -13.7, -13.7, -12.8, -11.8], [-13.7, -13.4, -12.8, -11.9, -10.6, -9.8, -10.0, -10.3]],
      data: 'bE5FKURBOAA5OTscQURIIVFWVzdZXF03YF9jU2ltbkZvb29dbWxtR25ub2xzdHZfenx/gYaJimuLi4uKioqKcoqKi4yLi4puh4aHjYqMjHaLi4uPjY2Nc42OjZKMjI15j5CRl5KTlH6VlpacmJmZg5qamZ+XlpeEmZqaoJqamoVmSEAlNz4+CEFDRidOUlgzZ21vT3Bxb0BsaWxacHR2SXp8fm6AgYJahISFgIWFhm6IiYqKjpCPb46OjYyLiolyiouLjYyNjHGLi42UkZSUf5SUlZqYmZl+mZmYnZeXmISampuhnJ2dh56en6WgoaGLoqOiqKCfoI6io6OqpKSkkF4+OBk7REYRS09VO2RpbkF2eXhWdnZ2RHh5fW2FiIlci4uLeoqJiF6GhYWAhISFbYeIi4yRk5R0lZWVlJSTk3uUlJWWlpaVeZSTlZuZm5uEm5ucoZ+goIShoaGloKChjKSlpqyoqamRqqussa2urpWvsK+1raytl6+wsLawsLCYUjcrGz9JThxcYmdJbG5wPHqBg2SGhoZRg4GDcIWGhleFhoZ1hoeHXYiJiYSJiotxjY6QkZWYmHaYmJiXl5eXfJiZmpybnJx8m5udpKGkpIqkpKWqqKmpiqmpqa2oqKmQrK2utLCxsZaztLW7t7i5nrq7usG5uLmhvL29w729vaRDJS0gRlZhKGdnaEpzeX9KiYyLaIaEgUt9fH9uhYiJWYuMjHuLi4tdi4uMh42Nj3GRk5aXnJ+geqChoKCfn5+AoKGho6Oko4Gjo6Wsqq2tkK6vsLWztbWTtra2urW1tpq4ubrAu7u8nr29vsO/wMGiwcLBx7++v6TBwsLJwsLDpkMsOC9dbW0pcHd+YIWGh06KjIxsjIyLUomHinmPkZJdlJWWhZeYmWaampqWm5udeZ+gpKWqra6Er7CwsbGxso+zs7S2tba2j7S0try6u7ybvLy9wsDBwZzBwcHGwcDBo8TFxszHyMmpysvM0s7Pz6/R0dDXz87QtNLT09rU1NW4LCw+PmJqcTJ8fHtYe36CSYqOjmyMjIpNiYiMfJOWl1uZmpqJm5ucZp6goZ2jpKV/qKmsrbG0tIe1tbS0tLO0jrW1tri3uLiOt7a5v73AwJ/BwcPIxsfIo8nJyc7JycqtzM7O1dDR0rTU1NXb2NnZvNvb2+HZ2drB3N3e5d7f38YuNlRDa3x+NXl5fV6DhYlKkJSVdZeXllOTkpaGnqGjaaepqZiqqqpzqqurp6ysrYewsrS1ur2+kr/AwMDAwMGewsPExsbHx6PGxsjPzdDQtNHS09jW2Ni42dra39ra28Pe3+Dm4uPky+Xm5+3p6uvT7O3s8+vq7Nnw8fL69PX24o1vXipNQjsBP0JCG0VGRx5MT1E1VFdcNmVoaVFoaG1EdXh3YHRxdFB5fHxtfX2BWYeKiXuHhohkjZCPhI2LjWyQkpGJjYuMbY6PjYmHhYdvjY+NjYeEiHSRlZOTkZCSe5aYlpiTkZN+l5mYnJeWl4KbnZygmpqbiJ2enaSdnZ6JhmhYJkA+QQhIS00mUVNXMGJmaE1rbG4+cnJxWG9vdEeAhoZxhoaJY4+RkYKQj5BolJaUhI6MjWmRkpCFjYuMbJCSkYmOjY9wkpSSj46Mj3iWmZeXkpCUgJygnp6cmpyFoKKgoZ2bnYegoqGkn56fiqOlpKmjoqOQpqenraenqJN+X1EaQ0VJEVJXWzlna209cXJxU3BxdEJ9gYJrg4OIWZCUk3yPjY5mkZKRgY6Mj2eTlpSGkY+SbZeZmI2VlJZzmpyakpeWl3WanJqXlZOWe5yfnZ6Zl5uDo6impqSjpouqrKusqKaojqyurbCrqqySsLGxta+ur5iys7O5srKzmHJYRBxISlAdYmpuR29vbzl1en1igYKET4iJiG6EgoVUi4+OeIyLjmWTlpWGlJOVaZmbmYuWlJZsmp2bkZmYmnGeoJ+YnZyed6Kkop+enJ99pqmnp6KgpIWssK+urKutjLK0s7Wwr7GRtbe2urW1t5e7vb3BvLu8n7/AwMbAwMChZEZGIE5WYyhtb29Jdnp+R4SFhGaBf4BJgoSEbIODiFORlZR9kZCSYpaYl4mXlpllnqCfkZybnmuipaSZoaCicKaop5+ko6V2qqyqp6elqICws7GyrqywjLi8u7u5uLqSvsC+wLu5u5a/wL/Dvb2+mMLEw8jCwcKexMXFy8XFxqBjTFAvZm1vKXeAhF6Hh4ZKhYWFaYaHiUyOj492jYyQU5menYicnJ9lpKaml6WkpmirrayeqqmrcrG0tKqysrR+uLq5sre2t4K7vLq3trS3ib3Avr+5t7uRxMjHxsTDxZjKzMrMx8bInczOzdHMy82l0dPS19HR0q7V1tbc1tbXs01MVj5qanMygoSBV35/gUKFh4dqhoaIQI6QkXmRkZVLnqKhi6Cgo2KprKyera2vbLS2taaxsLJytrm4rbW0tnq6vLuzube5gL2/vbu6uLuMwsXDxMC+wpjLz87OzMvOpNLV09XQz9Gs1dfX2tXV17Tb3dzh3Nvcvt/g4Ofh4eLDTlZrQ3N8gDV/gYNchoaHPoqNjnKQkZNCmJqag5ucoVissbCbr66wbrW3tqe1tbd0vL69r7q4u37Bw8O4wcDDjMjKycLHxsiYzM7NysnHy6XS1tTV0M7Ss9vg39/d3N+/4+bk5uLg4sbn6ejs5+bozuzu7vPt7e7Z8vT1/Pb3+OPZNRJzVi6YIi6GlFGQ4jD5QowK2RatbCttOPLVqydF3QQIo3xo1vyo8e+OkZAZKfIoVe+qI8wyvQYjx4RaHg4E/2Q/IOJJe9Bi5XgUaqD/7eaX9B/eK4esSlaklJX/wgu/MMK7cQHy5bpzz72uHsIuVKITS4OoZ9k6OAWpSDQYAw==' },
];
let _orderWaves = null;   // { tier, waves: [off[8], on[8]], trim: the same in gain } — one tier at a time: a wave holds a set of band-limited tables
// 16 waves are too dear for a race frame (about 25 ms on the laptop), so the race set-up calls this through resumeAudioForPlay.
function _orderPrep(tier) {
    tier = Math.max(0, Math.min(ORDER_TONES.length - 1, tier | 0));
    if (_orderWaves && _orderWaves.tier === tier) return _orderWaves;
    const T = ORDER_TONES[tier], b = Uint8Array.from(atob(T.data), ch => ch.charCodeAt(0)), phase = b.subarray(2 * ORDER_STEPS * ORDER_HALVES);
    const waves = [[], []];
    for (let l = 0; l < 2; l++) for (let n = 0; n < ORDER_STEPS; n++) {
        const re = new Float32Array(ORDER_HALVES + 1), im = new Float32Array(ORDER_HALVES + 1);
        for (let k = 0; k < ORDER_HALVES; k++) {
            const a = Math.pow(10, (T.peak - b[(l * ORDER_STEPS + n) * ORDER_HALVES + k] * 0.4) / 20), ph = phase[k] / 256 * 2 * Math.PI;
            re[k + 1] = a * Math.cos(ph); im[k + 1] = -a * Math.sin(ph);
        }
        waves[l].push(audioCtx.createPeriodicWave(re, im, { disableNormalization: true }));   // the levels ARE the table
    }
    return (_orderWaves = { tier, waves, trim: T.trim.map(a => a.map(db => Math.pow(10, db / 20))) });
}
function _buildOrderTone(v) {
    const o = v.order = { osc: [], gain: [], gAir: null, airBp: null, step: [-1, -1], load: 0, drift: 0, driftTo: 0, driftT: 0 };
    v.mis = _gain(1, v.lp); v.health = _gain(1, v.mis);                       // the same two gains the damage code rides
    // ⚠ Four oscillators in step: [load × 2 + (rev step & 1)]. Never _park one of these gains. A disconnected oscillator stops
    // counting and would come back out of phase with the rest, and the blend would cancel. v.out parks the four together.
    for (let i = 0; i < 4; i++) { o.gain[i] = _gain(0, v.health); o.osc[i] = _mkOsc(); o.osc[i].frequency.value = 8; o.osc[i].connect(o.gain[i]); }
    const t0 = audioCtx.currentTime + 0.02; for (const q of o.osc) q.start(t0);
    o.gAir = _gain(0, v.health); o.airBp = _filt('bandpass', 600, 0.6, o.gAir); _loopSrc(_pinkBuf, o.airBp);
    _engineHealthNodes(v);
    _park(v.out, sfxBus);
    return v;
}
function _driveOrderTone(v, rpm, loadNow, dt) {
    const o = v.order, T = ORDER_TONES[v.tier], W = _orderPrep(v.tier), R = T.rpm, last = ORDER_STEPS - 1;
    const x = Math.max(0, Math.min(last - 1e-4, Math.log(rpm / R[0]) / Math.log(R[last] / R[0]) * last)), n = x | 0, w = x - n;
    const low = _clamp01(1 - rpm / (R[last] * 0.4));
    const load = (o.load += (loadNow - o.load) * frLerp(7, dt));              // the tone turns more slowly than the gearbox cuts: a shift is a swell, not a switch
    o.driftT -= dt; if (o.driftT <= 0) { o.driftT = 0.35 + Math.random() * 0.5; o.driftTo = Math.random() * 2 - 1; }
    o.drift += (o.driftTo - o.drift) * frLerp(3, dt);                         // the revs wander slowly, more at idle: any faster is a flutter. Here and not on detune (audio-rate pitch costs as much again)
    const f = Math.max(1, rpm * (1 + o.drift * (0.0012 + 0.005 * low)) / 120);  // one period = one cycle = two crank turns
    let air = 0;
    for (let s = 0; s < 2; s++) {                                             // s: this slot holds the even rev step, or the odd one
        const step = (n & 1) === s ? n : n + 1, share = step === n ? 1 - w : w;
        for (let l = 0; l < 2; l++) {
            const i = l * 2 + s, g = share * (l ? load : 1 - load) * W.trim[l][step];
            if (o.step[s] !== step) o.osc[i].setPeriodicWave(W.waves[l][step]);   // a slot changes step as its share passes 0
            o.osc[i].frequency.value = f; o.gain[i].gain.value = g;
            air += g * Math.pow(10, T.noise[l] / 20);
        }
        o.step[s] = step;
    }
    o.airBp.frequency.value = Math.max(250, Math.min(3000, T.noise[2] * (0.6 + 0.8 * rpm / R[last])));
    o.gAir.gain.value = air * 10;                                             // ×10 brings the banded pink noise to the loudness of a table
}
let _ev = null;
function _tanhCurve(k) { const n = 1024, c = new Float32Array(n), d = Math.tanh(k); for (let i = 0; i < n; i++) c[i] = Math.tanh(k * (i / (n - 1) * 2 - 1)) / d; return c; }
function _buildEngineVoice() {
    const v = { tier: -1, gear: 0, rpm: 900, load: 0, cutT: 0, blipT: 0, prevThr: 0, popCD: 0, misT: 0.5, life: 1, waves: [], curves: [] };
    v.out = _gain(0, sfxBus);
    v.lp = _filt('lowpass', 800, 0.9, v.out);
    if (orderToneTune.on) return _buildOrderTone(v);   // ADR 298
    v.post = _gain(0.5, v.lp);
    v.shaper = audioCtx.createWaveShaper(); v.shaper.oversample = engineVoiceTune.oversample; v.shaper.connect(v.post);
    v.pre = _gain(0.4, v.shaper);
    v.mis = _gain(1, v.pre);                 // misfire dips are scheduled on this gain
    v.health = _gain(1, v.mis);              // rough running: low-passed noise rides this gain (AM)
    v.sum = _gain(1, v.health);
    v.main = _mkOsc();  v.gMain = _gain(1, v.sum);     v.main.connect(v.gMain);
    v.main2 = _mkOsc(); v.gMain2 = _gain(0.55, v.sum); v.main2.connect(v.gMain2);   // the chorus partner, a few cents up by frequency (not detune — the fast-forward owns that)
    v.half = _mkOsc();  v.half.type = 'triangle'; v.gHalf = _gain(0, v.sum); v.half.connect(v.gHalf);
    v.crank = _mkOsc(); v.crank.type = 'sine';    v.gCrank = _gain(0, v.sum); v.crank.connect(v.gCrank);
    v.roarBp = _filt('bandpass', 600, 1.0); v.gRoar = _gain(0, v.sum); v.roarBp.connect(v.gRoar); _loopSrc(_pinkBuf, v.roarBp);
    _engineHealthNodes(v);
    v.whine = _mkOsc(); v.whine.type = 'sine'; v.gWhine = _gain(0, v.out); v.whine.connect(v.gWhine);
    for (const o of [v.main, v.main2, v.half, v.crank, v.whine]) o.start();
    _park(v.out, sfxBus); _park(v.gHalf, v.sum); _park(v.gRoar, v.sum); _park(v.gWhine, v.out);   // ADR 191
    return v;
}
// What damage adds, on either tone (ADR 103's or ADR 298's): rough running, and the rod knock, a square at half crank speed
// through a narrow, high band that rings as a metallic tick-tick.
function _engineHealthNodes(v) {
    v.roughLp = _filt('lowpass', 40, 0.7); v.gRough = _gain(0, v.health.gain); v.roughLp.connect(v.gRough); _loopSrc(_whiteBuf, v.roughLp);
    v.knock = _mkOsc(); v.knock.type = 'square'; v.knockBp = _filt('bandpass', 2600, 14); v.gKnock = _gain(0, v.out); v.knock.connect(v.knockBp); v.knockBp.connect(v.gKnock);
    v.knock.start();
    _park(v.gRough, v.health.gain); _park(v.gKnock, v.out);   // ADR 191
}
function _engineTier(v, tier) {
    if (v.order) { v.tier = tier; v.order.step[0] = v.order.step[1] = -1; return; }   // ADR 298: its waves come from _orderPrep
    const T = ENGINE_TIERS[tier];
    if (!v.waves[tier]) {
        const n = T.harm.length + 1, re = new Float32Array(n), im = new Float32Array(n);
        for (let i = 1; i < n; i++) im[i] = T.harm[i - 1];
        v.waves[tier] = audioCtx.createPeriodicWave(re, im);
        v.curves[tier] = _tanhCurve(T.drive);
    }
    v.main.setPeriodicWave(v.waves[tier]); v.main2.setPeriodicWave(v.waves[tier]);
    v.shaper.curve = v.curves[tier];
    v.tier = tier;
}
// The crackle when you lift at high revs — unburnt fuel lighting in the exhaust. A damaged engine does it more.
function _engineOverrun(T, now) {
    const n = Math.round((1 + Math.random() * 3) * T.pops * engineVoiceTune.overrun * (1 + _clamp01(state.damage || 0)));
    for (let i = 0; i < n; i++) _burst(sfxBus, now + 0.05 + Math.random() * 0.75, 0.012 + Math.random() * 0.03, engineVoiceTune.pop * (0.4 + 0.6 * Math.random()), 350 + Math.random() * 1300, 0.6 + Math.random());
}
function _driveEngineVoice(dt, c) {
    const v = _ev || (_ev = _buildEngineVoice());
    const tune = engineVoiceTune;
    if (v.shaper && v.shaper.oversample !== tune.oversample) v.shaper.oversample = tune.oversample;   // #139 fix 3, live from __pixi.soundPass.engine
    const tier = Math.max(0, Math.min(ENGINE_TIERS.length - 1, audioIn.tier | 0));
    if (tier !== v.tier) { _engineTier(v, tier); v.gear = 0; }
    const T = ENGINE_TIERS[tier], G = T.gears, nG = G.length;
    const now = audioCtx.currentTime;
    const top = audioIn.top > 0 ? audioIn.top : c.maxSpeed;
    const vN = Math.max(0, state.speed || 0) / top;
    const thr = _clamp01(state.throttle || 0);
    const fr = _clamp01(state.freeRev || 0);
    const spin = _clamp01(state.peelSpin || 0);
    const oog = state.outOfGasTime || 0;
    const dead = oog > 0 || !!state.wrecked;
    // ── the gearbox: one shift a frame at most, with hysteresis so it never hunts ──
    const rpmIn = (g) => T.red * vN / G[g];
    if (v.cutT > 0) v.cutT -= dt;
    if (v.blipT > 0) v.blipT -= dt;
    if (v.popCD > 0) v.popCD -= dt;
    let g = Math.min(v.gear, nG - 1);
    if (g < nG - 1 && rpmIn(g) > T.red * tune.shiftUp && (thr > 0.15 || rpmIn(g) > T.red)) {
        g++; v.cutT = thr > 0.3 ? tune.cut : 0;                                       // the upshift: drive is cut for a beat
        if (thr > 0.7 && T.pops >= 1 && Math.random() < 0.5) _burst(sfxBus, now + 0.02, 0.025, v.order ? tune.pop * 0.4 : tune.pop, 900, 0.8);   // …and a big engine cracks on it, softer over ADR 298's smoother tone
    } else if (g > 0 && rpmIn(g) < T.red * tune.shiftDown && rpmIn(g - 1) < T.red * 0.9) {
        g--; if (thr < 0.2) v.blipT = 0.12;                                            // a rev-matching blip on the way down
    }
    v.gear = g;
    let target = Math.max(T.idle, rpmIn(g));
    if (g === 0) { const slip = 1 - _clamp01(rpmIn(0) / (0.5 * T.red)); target = Math.max(target, T.idle + thr * slip * (0.5 * T.red - T.idle)); }   // the clutch slips at launch
    target += spin * 0.45 * T.red;                                                    // a burnout: the wheels spin, the revs flare
    if (v.blipT > 0) target += 0.15 * T.red;
    target += (T.red * 0.97 - target) * fr;                                           // off a cliff: nothing to push against, straight to the limiter
    if (dead) target = 0;
    target = Math.min(T.red * 1.03, target);
    v.rpm += (target - v.rpm) * frLerp(dead ? 2.5 : tune.rpmEase, dt);
    const rpm = Math.max(1, v.rpm), rpmN = rpm / T.red;
    // ── load: throttle is how hard the engine is working ──
    const loadT = dead ? 0 : v.cutT > 0 ? 0.05 : Math.max(thr, fr, spin);
    v.load += (loadT - v.load) * frLerp(18, dt);
    const load = v.load;
    if (!dead && v.popCD <= 0 && v.prevThr > 0.55 && thr < 0.15 && rpmN > 0.55) { _engineOverrun(T, now); v.popCD = tune.popEvery; }
    v.prevThr = thr;
    // ── the tone ──
    const f = Math.max(6, rpm * T.cyl / 120);
    v.knock.frequency.value = rpm / 120;
    let lp = 16000;                                                                   // ADR 298's tables already hold their filter; this one is for the pit
    if (v.order) _driveOrderTone(v, rpm, load, dt);
    else {
        v.main.frequency.value = f; v.main2.frequency.value = f * tune.chorus;
        v.half.frequency.value = f / 2; v.crank.frequency.value = rpm / 60;
        v.whine.frequency.value = f * 5.3;
        v.gHalf.gain.value = T.half * (0.5 + 0.9 * (1 - rpmN));                          // the lope shows most at low revs
        v.gCrank.gain.value = T.crank;
        v.roarBp.frequency.value = Math.max(180, Math.min(2600, f * 3.5));
        v.gRoar.gain.value = T.roar * (0.2 + 0.8 * load) * (0.3 + 0.7 * rpmN);
        v.gWhine.gain.value = T.whine * rpmN * rpmN * (0.4 + 0.6 * load);
        v.pre.gain.value = 0.3 + 0.35 * load;                                             // more drive under load: harder, not just louder
        lp = T.lp[0] + (T.lp[1] - T.lp[0]) * rpmN * (0.45 + 0.55 * load);
    }
    if (state.pitRepairActive) lp = Math.min(lp, 250 + 50 * Math.sin((state.pitRepairTimer || 0) * 4));   // the pit wobble, as the old voice does it
    v.lp.frequency.value = lp;
    // ── health: rough from 20%, misfiring from 45%, knocking from 65%, stalled when wrecked ──
    const dmg = _clamp01(state.damage || 0);
    const fc = Math.max(10, Math.min(160, f * 0.5));
    v.roughLp.frequency.value = fc;
    v.gRough.gain.value = _lfoNorm(fc, 0.35 * _sstep(0.2, 0.9, dmg));
    if (tune.misfire && dmg > 0.45 && !dead) {
        v.misT -= dt;
        if (v.misT <= 0) {
            const rate = (dmg - 0.45) / 0.55 * 4.5 * (0.4 + 0.6 * load);              // misfires a second, at worst ~4.5
            v.misT = -Math.log(1 - Math.random()) / Math.max(0.2, rate);
            const hold = 0.025 + Math.random() * 0.06, m = v.mis.gain;
            m.cancelScheduledValues(now); m.setValueAtTime(1, now);
            m.linearRampToValueAtTime(0.1, now + 0.006); m.setValueAtTime(0.1, now + 0.006 + hold); m.linearRampToValueAtTime(1, now + 0.03 + hold);
            if (Math.random() < 0.35 * dmg) _burst(sfxBus, now + 0.01 + hold, 0.03, tune.pop * 1.3, 500 + Math.random() * 500, 0.7);   // a backfire
        }
    }
    v.gKnock.gain.value = dead ? 0 : _sstep(0.62, 0.95, dmg) * tune.knock * (0.5 + 0.5 * load);
    // ── life: out of gas (the old voice's gasp, then a fade), wrecked (a stall), the Road Trip fade ──
    let flick = 1;
    if (state.wrecked) v.life *= Math.pow(0.92, 60 * dt);
    else if (oog > 0) {
        if (oog < 1.5) { const ph = oog * 18; flick = Math.max(0, Math.sin(ph) * Math.sin(ph * 1.7) * Math.sin(ph * 0.9) * 1.5 + 0.2); }
        else v.life *= Math.pow(0.9, 60 * dt);
    } else v.life += (1 - v.life) * frLerp(8, dt);
    // Level, matched to the old voice in dBA (the ear's weighting — the old note lived at 35–155 Hz, where its
    // RMS overstates it): louder with road speed as the old one was, and a lift costs ~8 dB, not silence.
    let level = tune.level * (0.7 + 0.3 * load) * (0.65 + 0.35 * rpmN) * (0.5 + 0.5 * Math.min(1, vN)) * v.life * flick;
    if (state.cruise) level *= Math.max(0, 1 - Math.max(0, state.raceElapsed - cruiseTune.engStart) / cruiseTune.engFadeT);
    v.out.gain.value = level;
}

// ── 2. THE GROUND HAS A SURFACE AND A DEPTH (default since 2026-11-03, ?groundvoice=0 = the old) ─────────────────────────────────────────────
// body — the low roar · grit — a granular texture (a buffer of sparse grains whose RATE follows speed:
// crunch, hiss, squeak) · swish — the vegetation · slosh — water in the mud · thump — the ground isn't flat.
// The zones are the off-road model's (grassTune edgeFree 10 / softDepth 70 / clamp 180). `pitch` scales every band
// and the thumps: 0.8 since the owner's verdict (2026-11-03, "shift the pitch down a bit so it's not so jarring").
const groundVoiceTune = { on: _qflagOn('groundvoice'), level: 0.095, free: 10, soft: 70, wall: 180, thump: 0.9, pitch: 0.8, still: 0.015, rolling: 0.07,
                          lp: _qflagOn('groundlp') ? 3500 : 0 };   // a lowpass on the whole voice: the top was "too crackly" (owner 2026-11-03, #139) — the grit grains and swish band sat at 2–4 kHz. 2000 was "too hard"; 3500 splits it. 0 = open (?groundlp=0). Live.
const GROUND_KINDS = {
    grass:  { body: 1.0,  bodyLp: 240, grit: 0.35, gritBp: 1700, gritQ: 1.0, gritRate: 1.0, swish: 0.55, swishBp: 2600, thump: 0.6 },
    mud:    { body: 1.1,  bodyLp: 190, grit: 0.20, gritBp: 700,  gritQ: 1.6, gritRate: 0.6, swish: 0.20, swishBp: 1400, thump: 0.5, slosh: 0.25 },
    sand:   { body: 0.75, bodyLp: 330, grit: 0.55, gritBp: 4200, gritQ: 0.8, gritRate: 1.8, swish: 0.15, swishBp: 5200, thump: 0.3 },
    gravel: { body: 0.8,  bodyLp: 300, grit: 1.0,  gritBp: 2600, gritQ: 1.3, gritRate: 1.4, swish: 0,    swishBp: 3000, thump: 0.9 },
    snow:   { body: 0.75, bodyLp: 170, grit: 0.6,  gritBp: 1100, gritQ: 2.2, gritRate: 0.8, swish: 0.25, swishBp: 1800, thump: 0.25 },
};
let _gv = null, _gritBuf = null;
function _gritBuffer() {
    if (_gritBuf) return _gritBuf;
    const sr = audioCtx.sampleRate, n = sr * 2 | 0;
    _gritBuf = audioCtx.createBuffer(1, n, sr);
    const d = _gritBuf.getChannelData(0);
    for (let i = 0; i < n;) {
        i += (sr / 90 * (0.2 + Math.random() * 1.6)) | 0;                           // ~90 grains a second at rate 1
        const amp = 0.25 + 0.75 * Math.random(), len = (sr * (0.0008 + 0.0035 * Math.random())) | 0;
        for (let k = 0; k < len && i + k < n; k++) d[i + k] += amp * Math.exp(-k / (len * 0.3)) * (Math.random() * 2 - 1);
    }
    return _gritBuf;
}
function _buildGroundVoice() {
    const v = {};
    v.top = _filt('lowpass', groundVoiceTune.lp || audioCtx.sampleRate / 2, 0.7, sfxBus);   // the top cut (groundVoiceTune.lp)
    v.out = _gain(0, v.top);
    v.bodyLp = _filt('lowpass', 240, 0.8);   v.gBody = _gain(0, v.out);  v.bodyLp.connect(v.gBody);  _loopSrc(_pinkBuf, v.bodyLp);
    v.gritBp = _filt('bandpass', 1700, 1);   v.gGrit = _gain(0, v.out);  v.gritBp.connect(v.gGrit);  v.grit = _loopSrc(_gritBuffer(), v.gritBp);
    v.swishBp = _filt('bandpass', 2600, 0.9); v.gSwish = _gain(0, v.out); v.swishBp.connect(v.gSwish); _loopSrc(_pinkBuf, v.swishBp);
    v.gWater = _gain(0, v.out); v.waterAm = _gain(1, v.gWater);                       // water: a band of noise, burbling
    v.waterBp = _filt('bandpass', 850, 0.8, v.waterAm); _loopSrc(_whiteBuf, v.waterBp);
    v.burbleLp = _filt('lowpass', 7, 0.7); v.gBurble = _gain(_lfoNorm(7, 0.6), v.waterAm.gain); v.burbleLp.connect(v.gBurble); _loopSrc(_whiteBuf, v.burbleLp);
    for (const g of [v.gBody, v.gGrit, v.gSwish, v.gWater]) _park(g, v.out);   // ADR 191 — v.out stays up: the bump thumps land on it
    return v;
}
function _hushGround() { if (_gv) for (const g of [_gv.gBody, _gv.gGrit, _gv.gSwish, _gv.gWater]) g.gain.value = 0; }
function _driveGroundVoice(dt, c) {
    const v = _gv || (_gv = _buildGroundVoice());
    const tune = groundVoiceTune, K = GROUND_KINDS[audioIn.kind] || GROUND_KINDS.grass;
    const edge = audioIn.edge >= 0 ? audioIn.edge : (state.onGrass ? tune.free + 20 : 0);
    const sT = _clamp01(Math.max(0, state.speed || 0) / c.maxSpeed);
    let zone = 0, body = 0;
    if (edge > 0) {
        if (edge <= tune.free) { zone = 1; body = 0.55; }                              // a tyre on the edge: mostly texture, and loud enough to warn
        else if (edge <= tune.soft) { zone = 2; body = 1; }                            // trampling: the full bed
        else { zone = 3; body = 1.15 + 0.35 * _clamp01((edge - tune.soft) / (tune.wall - tune.soft)); }   // the wall: heavier
    }
    // The ground speaks only while the car ROLLS (owner, 2026-11-03): stopped or creeping, nothing — `moving` fades every
    // band in between `still` and `rolling` (fractions of top speed), so a car parked on the grass is silent.
    const moving = _sstep(tune.still, tune.rolling, sT);
    const mv = (0.25 + 0.75 * sT) * moving, k = frFrac(0.3, dt);
    const ease = (gn, tgt) => { gn.gain.value += (tgt - gn.gain.value) * k; };
    ease(v.gBody, zone ? K.body * body * mv : 0);
    ease(v.gGrit, zone ? K.grit * mv : 0);
    ease(v.gSwish, zone ? K.swish * body * sT : 0);
    const water = Math.max(_clamp01(Math.max(0, state.waterDepth || 0) / 30), zone >= 2 ? (K.slosh || 0) : 0);
    ease(v.gWater, water * (0.3 + 0.7 * sT) * 0.5 * moving);
    const P = tune.pitch;
    v.bodyLp.frequency.value = K.bodyLp * (0.8 + 0.6 * sT) * P;
    v.gritBp.frequency.value = K.gritBp * P; v.gritBp.Q.value = K.gritQ;
    v.swishBp.frequency.value = K.swishBp * P;
    v.waterBp.frequency.value = 850 * P;
    v.grit._rate = K.gritRate * (0.35 + 1.4 * sT); v.grit.playbackRate.value = v.grit._rate * _ffwdMul;
    v.out.gain.value = tune.level;
    v.top.frequency.value = tune.lp || audioCtx.sampleRate / 2;
    if (zone >= 2 && sT > tune.rolling) {
        const rate = K.thump * (0.4 + 2.6 * sT) * (zone === 3 ? 2 : 1);              // bumps a second
        if (Math.random() < rate * dt) _thump(v.out, audioCtx.currentTime, (60 + Math.random() * 40) * P, 32 * P, 0.09 + Math.random() * 0.06, tune.thump * (0.5 + 0.5 * Math.random()));
    }
}

// ── 4. PASSING CARS WITH A BODY AND AIR (default since 2026-11-03, ?passvoice=0 = the old) ───────────────────────────────────────────────────
// Each pool voice gains a chorus partner, a sub an octave down and a CLASS, with a per-car seed so two cars of
// a class differ; and a WHOOSH — bandpassed noise that peaks at closest approach in proportion to the closing
// speed, which is most of what a pass sounds like. The sticky one-car-per-voice selection is unchanged.
// Owner, 2026-11-03: "a weird tone scraping underneath the gentle doppler". The scrape was the WHOOSH (noise), not the
// tone: muting the tone left only the scrape ("give more of a doppler tone and reduce what it is now"). So the whoosh
// is 0.6 (was 3) and the tone's Doppler bend is `dopMul` × the pool's (±6% → ±12%, about two semitones).
const passTune = { on: _qflagOn('passvoice'), whoosh: 0.6, whRef: 260, chorus: 1.0055, dopMul: 2 };
// Owner, 2026-11-03: rival passes "sound good", traffic and cops "still have the undesired sound". Below ~40 Hz a
// sawtooth stops being a tone and becomes a rattle of separate clicks — civ/cop idled at 25–27 Hz. Their floors now
// sit in tone range (still under a rival at speed), and the cop's sub no longer outweighs its tone.
const PASS_CLASS = {
    rival: { base: 40, speedHz: 140, lp: [420, 1300], sub: 0.35, o2: 0.6 },   // a racer: bright, revs high
    civ:   { base: 58, speedHz: 70,  lp: [300, 700],  sub: 0.4,  o2: 0.4 },   // a commuter: soft, low
    cop:   { base: 52, speedHz: 95,  lp: [340, 950],  sub: 0.5,  o2: 0.6 },   // a cruiser: a lower, heavier note
};
function _passExt(v) {
    const x = {};
    x.o2 = _mkOsc(); x.o2.type = 'sawtooth'; x.g2 = _gain(0, v.filter); x.o2.connect(x.g2);
    x.sub = _mkOsc(); x.sub.type = 'sine'; x.gSub = _gain(0, v.filter); x.sub.connect(x.gSub);
    x.whBp = _filt('bandpass', 700, 0.8); x.gWh = _gain(0, v.pan); x.whBp.connect(x.gWh); _loopSrc(_pinkBuf, x.whBp);
    x.o2.start(); x.sub.start();
    v.ext = x;
}
function _drivePassVoice(v, o, spdT, dop, closing, prox) {
    if (!v.ext) _passExt(v);
    const x = v.ext, C = PASS_CLASS[o.isCop ? 'cop' : v.slow ? 'civ' : 'rival'];
    const seed = 0.9 + 0.22 * ((((o.colorIdx | 0) * 37) % 11) / 10);
    const f = Math.max(20, (C.base * seed + spdT * C.speedHz) * (1 + (dop - 1) * passTune.dopMul));
    v.osc.frequency.value = f; x.o2.frequency.value = f * passTune.chorus; x.sub.frequency.value = f / 2;
    x.g2.gain.value = C.o2; x.gSub.gain.value = C.sub;
    v.filter.frequency.value = C.lp[0] + (C.lp[1] - C.lp[0]) * Math.min(1, spdT);
    const cm = Math.min(1, Math.abs(closing) / passTune.whRef);
    x.whBp.frequency.value = 400 + 1400 * cm;
    x.gWh.gain.value = passTune.whoosh * prox * (0.15 + 0.85 * cm);
}

// ── 5. NO TWO HITS ALIKE (default since 2026-11-03, ?crashvoice=0 = the old) ─────────────────────────────────────────────────────────────────
// The old recipe's shape (thud, crunch, ring — and its side-swipe voicing), with the ring drawn per hit from
// inharmonic panel modes, a low CRUMPLE under hard hits and a DEBRIS tail of scattered clicks around the hit.
const crashTune = { on: _qflagOn('crashvoice'), crumple: 0.16, debris: 0.06 };
function _crashBump(sev, side, lateral) {
    const now = audioCtx.currentTime, r = Math.random, pan = Math.max(-1, Math.min(1, side * bumpSfxTune.pan));
    const hitPan = audioCtx.createStereoPanner(); hitPan.pan.value = pan; hitPan.connect(sfxBus);
    const out = hitPan;
    // 1. Thud — the mass; a little different every time.
    const thud = _mkOsc(), tg = audioCtx.createGain(); thud.type = 'sine';
    thud.frequency.setValueAtTime((150 + 90 * sev) * (0.88 + 0.24 * r()), now);
    thud.frequency.exponentialRampToValueAtTime(45 * (0.85 + 0.3 * r()), now + 0.12);
    tg.gain.setValueAtTime((0.12 + 0.5 * sev) * (lateral ? bumpSfxTune.sideThud : 1) * (0.9 + 0.2 * r()), now);
    tg.gain.exponentialRampToValueAtTime(0.001, now + 0.14 + 0.06 * sev);
    thud.connect(tg); tg.connect(out); thud.start(now); thud.stop(now + 0.25);
    // 2. Crunch — the contact; a swipe rasps longer and brighter, as before.
    const noise = _mkNoise(); noise.buffer = _whiteBuf;
    const nf = _filt('lowpass', (700 + 2500 * sev) * (lateral ? bumpSfxTune.sideBright : 1) * (0.8 + 0.4 * r()), 0.7);
    const ng = audioCtx.createGain(), ndur = (0.05 + 0.1 * sev) * (lateral ? bumpSfxTune.sideLen : 1) * (0.85 + 0.3 * r());
    ng.gain.setValueAtTime((0.10 + 0.35 * sev) * (0.9 + 0.2 * r()), now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + ndur);
    noise.connect(nf); nf.connect(ng); ng.connect(out);
    noise.start(now, r() * (_whiteBuf.duration - 0.5)); noise.stop(now + ndur + 0.05);
    // 3. Ring — inharmonic panel modes from a random base: 2 partials, 3–4 on a hard hit.
    const ringAt = lateral ? bumpSfxTune.sideRingAt : 0.35;
    if (sev > ringAt) {
        const ringVol = 0.07 * (sev - ringAt) / Math.max(0.01, 1 - ringAt);
        const base = 330 + r() * 620, ratios = [1, 1.38 + r() * 0.24, 2.0 + r() * 0.4, 2.7 + r() * 0.6];
        const n = sev > 0.7 ? 3 + (r() < 0.4 ? 1 : 0) : 2, decay = 0.12 + 0.2 * r();
        for (let i = 0; i < n; i++) {
            const o = _mkOsc(), g = audioCtx.createGain(), t0 = now + 0.005 + 0.015 * r();
            o.type = r() < 0.5 ? 'triangle' : 'sine'; o.frequency.value = base * ratios[i];
            g.gain.setValueAtTime(ringVol * (1 - i * 0.22) * (0.8 + 0.4 * r()), t0);
            g.gain.exponentialRampToValueAtTime(0.001, t0 + decay * (1 - i * 0.15));
            o.connect(g); g.connect(out); o.start(t0); o.stop(t0 + decay + 0.05);
        }
    }
    // 4. Crumple — a hard hit folds metal: low noise with a longer tail.
    if (sev > 0.5) {
        const s = _mkNoise(); s.buffer = _pinkBuf;
        const lp = _filt('lowpass', 300 + 200 * r(), 0.7), g = audioCtx.createGain(), d = 0.22 + 0.5 * (sev - 0.5);
        const v = crashTune.crumple * (sev - 0.5) / 0.5;
        g.gain.setValueAtTime(0.0001, now); g.gain.linearRampToValueAtTime(v, now + 0.012); g.gain.exponentialRampToValueAtTime(v * 0.001, now + d);
        s.connect(lp); lp.connect(g); g.connect(out);
        s.start(now, r() * (_pinkBuf.duration - 1)); s.stop(now + d + 0.05);
    }
    // 5. Debris — bits of glass and trim landing around the hit, thinning out.
    if (sev > 0.6) {
        const n = Math.round(3 + 9 * (sev - 0.6) / 0.4);
        for (let i = 0; i < n; i++) {
            const dt0 = 0.05 + r() * 0.45;
            _burst(sfxBus, now + dt0, 0.006 + 0.012 * r(), crashTune.debris * (0.4 + 0.6 * r()) * (1 - dt0 / 0.6), 2500 + r() * 5000, 2 + r() * 4, pan + (r() - 0.5) * 0.6);
        }
    }
}

// ── 6. FIREWORKS POP (default since 2026-11-03, ?popvoice=0 = the old blip) ───────────────────────────────────────────────────────────────────────
// A bang with a thump under it and a crackle tail, panned to where it bursts. Flag off: the old 1046 Hz blip,
// exactly as game.js used to play it — the call simply moved here so the cue has a name.
const popTune = { on: _qflagOn('popvoice'), bang: 0.26, thump: 0.12, crackle: 0.05 };
function sfxFireworkPop(xFrac = 0.5) {
    if (!popTune.on) { goTick(1046, 0.14, 'square'); return; }
    if (!audioCtx || state.gameState === 'title') return;   // the same scene gate goTick's playJingle has
    const now = audioCtx.currentTime, r = Math.random, pan = (_clamp01(xFrac) * 2 - 1) * 0.7, near = 0.75 + 0.5 * r();
    _burst(sfxBus, now, 0.09 + 0.05 * r(), popTune.bang * near, 700 + 900 * near, 0.5, pan);
    _thump(sfxBus, now, 75, 38, 0.16, popTune.thump * near);
    const n = 6 + (r() * 10 | 0);
    for (let i = 0; i < n; i++) _burst(sfxBus, now + 0.12 + r() * 0.6, 0.004 + 0.008 * r(), popTune.crackle * (0.4 + 0.6 * r()), 3000 + r() * 4000, 3, pan + (r() - 0.5) * 0.5);
}

// ── ADR 182: THREE MISSING SOUNDS (default since 2026-11-03; ?rainvoice=0 · ?burnvoice=0 · ?draftvoice=0 = silent) ─────────────────────────
// RAIN — built like the surf bed: soft pink noise through a wide low-mid band with a slow swell, by rain level
// (audioIn.rain 0–3; snow is silent). BURN — a car landed at the bottom of a drop: a low thud, then a rumble of
// fire (low noise and a sparse crackle) that dies away over `decay` s; a splash gets the thud only. DRAFT — the
// crosswind's howl recipe as its own band, louder and a little higher the stronger the tow (state.draftF) × speed.
const rainVoiceTune = { on: _qflagOn('rainvoice'), level: 0.045, bp: 900, q: 0.4, swell: 0.3, swellHz: 0.11 };
const burnVoiceTune = { on: _qflagOn('burnvoice'), thud: 0.35, level: 0.09, lp: 170, crackle: 0.5, crackleBp: 1300, crackleRate: 0.45, decay: 5, near: 1200 };
const draftVoiceTune = { on: _qflagOn('draftvoice'), level: 0.06, bp: 260, bpTow: 220, q: 1.2 };
let _rainV = null, _burnV = null, _draftV = null;
function _bedVoice(bp, q) { const v = { env: 0 }; v.out = _park(_gain(0, sfxBus), sfxBus); v.bp = _filt('bandpass', bp, q, v.out); _loopSrc(_pinkBuf, v.bp); return v; }   // _park: ADR 191
function _buildBurn() {
    const v = { env: 0 }, T = burnVoiceTune;
    v.out = _gain(0, sfxBus);
    v.lp = _filt('lowpass', T.lp, 0.7, v.out); _loopSrc(_pinkBuf, v.lp);
    v.gCr = _gain(T.crackle, v.out); v.cr = _filt('bandpass', T.crackleBp, 1.2, v.gCr);
    const g = _loopSrc(_gritBuffer(), v.cr); g.playbackRate.value = T.crackleRate;
    _park(v.out, sfxBus);   // ADR 191
    return v;
}
// `d` = how far from you it landed (0 = your own car). Called from the sim-fx drain, never from a stepper.
function sfxBoom(d = 0, water = false) {
    const T = burnVoiceTune;
    if (!T.on || !audioCtx || state.gameState === 'title') return;
    const a = _clamp01(1 - d / T.near);
    if (a <= 0.02) return;
    const now = audioCtx.currentTime;
    _thump(sfxBus, now, 70, 28, 0.6, T.thud * a);
    _burst(sfxBus, now, 0.25, T.thud * 0.5 * a, water ? 900 : 500, 0.6, 0);
    if (water) return;
    const v = _burnV || (_burnV = _buildBurn());
    v.env = Math.max(v.env, a);
}
function _driveMissingVoices(dt, sT) {
    if (rainVoiceTune.on) {
        const T = rainVoiceTune, v = _rainV || (_rainV = _bedVoice(T.bp, T.q)), r = _clamp01((audioIn.rain || 0) / 3);
        const sw = 1 - T.swell * (0.5 + 0.5 * Math.sin(audioCtx.currentTime * 2 * Math.PI * T.swellHz));
        v.out.gain.value += (T.level * Math.sqrt(r) * sw - v.out.gain.value) * frFrac(0.05, dt);
    }
    if (_burnV) {
        _burnV.env *= Math.exp(-3 * dt / burnVoiceTune.decay);   // ~5% left after `decay` s
        if (_burnV.env < 1e-3) _burnV.env = 0;
        _burnV.out.gain.value = burnVoiceTune.level * _burnV.env;
    }
    if (draftVoiceTune.on) {
        const T = draftVoiceTune, v = _draftV || (_draftV = _bedVoice(T.bp, T.q)), f = _clamp01(state.draftF || 0);
        v.out.gain.value += (T.level * f * sT - v.out.gain.value) * frFrac(0.15, dt);
        v.bp.frequency.value = T.bp + T.bpTow * f;
    }
}

// ── ADR 299: TIRES THAT FOLLOW THE GRIP (default since 2026-12-17, ?tiresound=0 = the old squeal, #313) ──────────────────────────────────────────────────────
// The one sound effect that plays recordings: tires.mp3, five pieces of CC0 clips, cut by tools/sound/tires/build.py (change them
// there, never here). Which one you hear, and how loud, is what the player's body says the tires are doing: the share of grip
// spent (_gripUse) and the slide past it (_skid, the number the tire marks read), a locked axle, a launch spin, a shunt.
//   loose: rubber squeals on dry, hard road only. On a wet, snowy or unpaved one the recordings give way to the old rough noise,
//   at the same level for the same slide, so the grip is still there to hear.
// Off, or until the file has arrived, the squeal is the old one, untouched.
const tireVoiceTune = { on: _qflagOn('tiresound'), level: 0.112,   // as loud as the old squeal at its fullest, in dBA
                        pitch: Math.max(0.5, Math.min(1.5, (+(_aqs && _aqs.get('tirepitch')) || 100) / 100)),   // ?tirepitch=85 = 15% lower
                        top: 190, mps: 21, pxM: 27 };   // the race scaled to the clips' cars: `top` speed as `mps` metres a second, `pxM` px of slide to the metre
// Seconds into tires.mp3: [start, length]. Printed by build.py.
const TIRE_CUTS = { corner: [0.22, 9.05], spin: [9.54, 2.05], skid: [11.86, 0.64], lock: [12.65, 1.88], chirp: [14.63, 0.73] };
const _TIRE_WIN = new Float32Array(24).map((_, i) => Math.sin(Math.PI * i / 23));   // overlapped by half these sum to an even level
let _tireV = null, _tireAsked = false;
function _loadTires() {
    if (_tireAsked || !tireVoiceTune.on) return;
    _tireAsked = true;
    fetch('tires.mp3').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then(b => audioCtx.decodeAudioData(b)).then(buf => { _tireV = _buildTires(buf); })
        .catch(e => console.warn('tires.mp3 did not load, so the old squeal plays:', e.message));
}
function _buildTires(buf) {
    const v = { buf, g: {}, s: {}, l: { corner: 0, spin: 0, skid: 0, lock: 0 }, cut: 1300, rate: 1, quiet: 1, held: 0, next: 0, until: 0 };   // l: the levels, kept here because a parked gain can't be read back (ADR 191)
    v.out = _gain(0, sfxBus);
    v.lp = _filt('lowpass', v.cut, 0.4, v.out);
    for (const k in v.l) v.g[k] = _gain(0, v.lp);
    v.gChirp = _gain(0, v.lp);
    for (const k of ['corner', 'spin', 'skid']) {
        const [at, len] = TIRE_CUTS[k], s = v.s[k] = _mkNoise();
        s.buffer = buf; s.loop = true; s.loopStart = at; s.loopEnd = at + len;
        _tireRate(s, tireVoiceTune.pitch); s.connect(v.g[k]); s.start(0, at + Math.random() * len);
    }
    _park(v.out, sfxBus);   // ADR 191
    return v;
}
function _tireRate(s, r) { s._rate = r; s.playbackRate.value = r * _ffwdMul; }
// One piece of a clip, swelling in and out.
function _tireShot(v, at, from, dur, to) {
    const s = _mkNoise(), g = audioCtx.createGain(), r = tireVoiceTune.pitch;
    s.buffer = v.buf; _tireRate(s, r);
    g.gain.value = 0; g.gain.setValueCurveAtTime(_TIRE_WIN, at, dur);
    s.connect(g); g.connect(to); s.start(at, from); s.stop(at + dur);
}
function _tireEase(v, k, to, up, down, dt) {
    let l = v.l[k]; l += (to - l) * frFrac(to > l ? up : down, dt);
    v.l[k] = v.g[k].gain.value = l < 1e-5 ? 0 : l;
}
function _hushTires() {
    const v = _tireV; if (!v) return;
    for (const k in v.l) v.l[k] = v.g[k].gain.value = 0;
    v.gChirp.gain.value = 0; v.out.gain.value = 0; v.quiet = 1; v.until = 0;
}
function _driveTires(dt) {
    const v = _tireV, T = tireVoiceTune, now = audioCtx.currentTime;
    const ms = _clamp01((state.speed || 0) / T.top) * T.mps, hit = state.skidFx || 0;
    const pedal = state.braking || 0, spin = state.peelSpin > 0.03 ? state.peelSpin : 0;
    // Braking (owner, 2026-12-17: squeal when braking). A pedal all the way down is locked wheels, until the car has stopped: the sim's own
    // lock-up (peelLock) fades with speed, and the squeal went with it. Short of that the tires squeal by how hard it is pressed.
    const lock = Math.max(_sstep(0.03, 0.35, state.peelLock || 0), _sstep(0.9, 1, pedal) * _sstep(0.3, 1.5, ms));
    const brake = _sstep(0.35, 0.9, pedal) * _sstep(0.5, 2.5, ms);
    // How far the rubber is sliding sideways, m/s: the last of the grip creeps a little, past it the body's own number, levelling off.
    const edge = Math.max(_sstep(0.75, 1, state._gripUse || 0), _sstep(0.15, 0.6, state.brakingAmount || 0)) * _sstep(1.5, 6.5, ms);
    const slide = 0.4 * edge + 5.5 * (1 - Math.exp(-(state._skid || 0) / T.pxM / 4.5)) + 3 * hit;
    const big = Math.max(_sstep(0.4, 2.7, slide), lock * _sstep(0.1, 1.2, ms), 0.75 * brake, Math.min(1, spin * 1.6), Math.min(1, hit * 1.1));
    // The edge of grip is a quiet scrub; what is loud is sliding. A spin is heard on the verge too: a street start launches from it.
    const heard = (0.22 * edge + 0.78 * Math.pow(big, 0.75)) * (state.onGrass && !spin ? 0.1 : 1) * _sstep(0.03, 0.6, ms + 5 * spin) * (1 - _clamp01(state.freeRev || 0));
    const loose = _clamp01(audioIn.loose || 0), F = T.level * heard * Math.sqrt(1 - loose);   // the two sounds cross at equal power, so a damp road has no dip

    _tireEase(v, 'corner', spin ? 0 : F * (1 - lock), 0.34, 0.13, dt);
    _tireEase(v, 'spin', spin ? F : 0, 0.43, 0.13, dt);
    _tireEase(v, 'skid', F * lock * _sstep(5, 14, ms) * 0.25, 0.43, 0.15, dt);   // the hiss of a fast skid, kept well under the squeal
    _tireEase(v, 'lock', F * lock, 0.43, 0.15, dt);
    v.rate += (1.05 - 0.12 * big - v.rate) * frFrac(0.1, dt); _tireRate(v.s.corner, T.pitch * v.rate);   // a bigger slide is a little lower, never higher
    const open = lock > 0.1 || spin ? 1 : Math.pow(big, 1.5);                                              // a tire only just working is a dull sound
    v.cut += (1300 + 9000 * open - v.cut) * frFrac(0.19, dt); v.lp.frequency.value = v.cut;

    // The bite as a slide starts, once per slide.
    const sliding = big > 0.25 && lock < 0.5 && !spin;
    if (sliding && v.quiet > 0.5 && F > 0.2 * T.level) { v.gChirp.gain.value = F * 0.8; _tireShot(v, now + 0.01, TIRE_CUTS.chirp[0], 0.7, v.gChirp); v.until = now + 0.75; }
    v.quiet = sliding ? 0 : v.quiet + dt;
    // Wheels locked: the handbrake take, in pieces 0.16 s long laid over each other by half. Its first bite, then straight to where the
    // squeal has come clear (0.55 s in) and along from there by the car's speed, to the stop.
    v.held = lock > 0.1 ? v.held + dt : 0;
    if (lock > 0.1 && ms > 0.2 && F > 0) {
        if (v.next < now) v.next = now + 0.005;
        const at = TIRE_CUTS.lock[0] + (v.held < 0.1 ? 0 : 0.55 + _clamp01(1 - ms / T.mps) * (TIRE_CUTS.lock[1] - 0.8));
        for (; v.next < now + 0.12; v.next += 0.08) _tireShot(v, v.next, at + Math.random() * 0.04, 0.16, v.g.lock);
    }
    const l = v.l; v.out.gain.value = l.corner + l.spin + l.skid + l.lock > 1e-4 || now < v.until ? 1 : 0;
    return 0.85 * heard * Math.sqrt(loose);   // the old noise's share; 0.85 matches its full level to the recordings'
}

function updateAudio(dt = 1 / 60) {
    if (!audioCtx) return;
    const c = car();
    let t = Math.max(0, (state.speed - MIN_SPEED) / (c.maxSpeed - MIN_SPEED));
    // ⚑ FREE-REVVING. `state.freeRev` (0..1) is raised by the sim when the car's wheels are not on
    // anything — currently a fall off a cliff or a bridge. Unloaded wheels give the throttle nothing
    // to push against, so the engine runs away to the limiter regardless of how fast the car happens
    // to be travelling. Without this the note tracked road speed and a car sailing off a cliff under
    // full throttle sounded like it had lifted off. Sim writes it, audio reads it — never the reverse.
    t = t + (1 - t) * Math.max(0, Math.min(1, state.freeRev || 0));
    if (engineVoiceTune.on) { engineGain.gain.value = 0; _driveEngineVoice(dt, c); }   // ADR 103 part 1
    else {
        if (_ev) _ev.out.gain.value = 0;
        const baseFreq = 35 + t * 120;
        engineOsc1.frequency.value = baseFreq;
        engineOsc2.frequency.value = baseFreq * 2;
        if (engineOsc3) engineOsc3.frequency.value = baseFreq;   // chorus partner tracks osc1 (its detune rides on top, in cents)
        engineFilter.frequency.value = 200 + t * 500;
        // Engine gain: smooth while gas > 0; sputter for ~1.5s after empty,
        // then exponentially decay to silent. The product of three out-of-
        // phase sines gives an irregular gasping pattern (vs a pure sine
        // wave which would sound like a slow tremolo).
        const baseGain = 0.04 + t * 0.06;
        const sputter = state.outOfGasTime;
        if (sputter > 0) {
            const SPUTTER_DURATION = 1.5;
            if (sputter < SPUTTER_DURATION) {
                const phase = sputter * 18;
                const flicker = Math.sin(phase) * Math.sin(phase * 1.7) * Math.sin(phase * 0.9);
                engineGain.gain.value = baseGain * Math.max(0, flicker * 1.5 + 0.2);
            } else {
                engineGain.gain.value *= Math.pow(0.9, 60 * dt); // tail-out to 0 (per-60fps-frame factor composed over dt)
            }
        } else {
            engineGain.gain.value = baseGain;
        }
        // Meditation cruise: fade the engine note to silence over engStart..engStart+engFadeT (announced on screen).
        if (state.cruise) engineGain.gain.value *= Math.max(0, 1 - Math.max(0, state.raceElapsed - cruiseTune.engStart) / cruiseTune.engFadeT);
    }

    if (groundVoiceTune.on) { rumbleGain.gain.value = 0; _driveGroundVoice(dt, c); }   // ADR 103 part 2
    else {
        if (_gv) _hushGround();
        const rumbleTarget = state.onGrass ? (0.15 + t * 0.25) * BED_TRIM.rumble : 0;   // BED_TRIM level-matches the pink swap — see its header
        rumbleGain.gain.value += (rumbleTarget - rumbleGain.gain.value) * frFrac(0.3, dt);
        rumbleFilter.frequency.value = 100 + t * 120;
    }

    _driveMissingVoices(dt, _clamp01(Math.max(0, state.speed || 0) / c.maxSpeed));   // ADR 182
    // Tyre squeal — a low, rough RUBBER-SKID (the warble gives it grit, not a high whine). Fires
    // on hard braking OR a hard FAST turn (cornering load past the grip limit = state.slip);
    // gentle or slow turns make ~no slip, so only the BIG slides squeal.
    // …and a CONTACT SKID squeals too (state.skidFx, set in triggerImpactFx and decayed in stepCar): a
    // hard shunt scrabbles the tyres exactly like a lost-grip corner does, but produces neither cornering
    // slip nor braking, so the game's most violent moment used to be its quietest.
    // ADR 299: with the recordings in, this noise is only what a loose road sounds like, and the tires say how much of it.
    {
        const skid = Math.max(0, (state.slip - 0.14) / 0.25);
        const squeal = _tireV ? _driveTires(dt) : Math.min(1, Math.max(state.brakingAmount, skid, (state.skidFx || 0) * 1.1));
        const screechTarget = squeal * 0.17;
        screechGain.gain.value += (screechTarget - screechGain.gain.value) * frFrac(0.3, dt);
        screechFilter.frequency.value = 520 + squeal * 540 + Math.sin(audioCtx.currentTime * 16) * 80; // low, warbling rubber skid
        screechFilter.Q.value = 3.2;
    }
    // THE SCRAPE — level and brightness ride the rub the sim is already billing damage for, so the
    // sound and the mechanic can never drift apart. Panned to the side the contact is on.
    if (scrapeGain) {
        const rubN = scrapeTune.on ? Math.max(0, Math.min(1, state.rubFx || 0)) : 0;
        scrapeGain.gain.value += (rubN * rubN * scrapeTune.maxGain - scrapeGain.gain.value) * frFrac(scrapeTune.ease, dt);
        if (rubN > 0) {
            scrapeFilter.frequency.value = scrapeTune.hz + t * scrapeTune.hzSpeed;   // faster grind, brighter metal
            scrapeHiFilter.frequency.value = scrapeTune.hiHz + t * scrapeTune.hzSpeed;
            const sp = Math.max(-1, Math.min(1, (state.rubSide || 0) * scrapeTune.panScale));
            scrapePan.pan.value += (sp - scrapePan.pan.value) * frFrac(0.25, dt);
        }
    }

    // Wind howl — a quiet LOW band-passed rumble below the skid (tracks the eased crosswind; 0 unless precip/sand).
    if (windGain) {
        const windMag = Math.min(1, Math.abs(state.windEased) / 3);
        windGain.gain.value += (windMag * 0.04 * BED_TRIM.wind - windGain.gain.value) * frFrac(0.1, dt);
        windFilter.frequency.value = 200 + windMag * 240;
    }

    // Seaside bed — a faint surf that swells slowly, only in the meditation cruise.
    if (oceanGain) {
        const sw = Math.sin(audioCtx.currentTime * 0.5); // ~12.5s wave swell
        const oTarget = state.cruise ? cruiseTune.ocean * (0.55 + 0.45 * sw) * BED_TRIM.ocean : 0;
        oceanGain.gain.value += (oTarget - oceanGain.gain.value) * frFrac(0.04, dt);
        oceanFilter.frequency.value = 350 + 150 * Math.sin(audioCtx.currentTime * 0.5 + 1);
    }

    if (state.pitRepairActive) {
        engineFilter.frequency.value = Math.min(engineFilter.frequency.value, 250 + 50 * Math.sin(state.pitRepairTimer * 4));
    }

    // Cop siren — a CONTINUOUS tone (never gated, so it can't cut out) that gets LOUDER the closer the cop is.
    // Keyed on the race-distance gap (not on-screen visibility) so you hear it approach before you see it. The
    // pitch sweeps up/down, and its RATE alternates slow WAIL ↔ fast YELP on a timer. Pans to the cop's side;
    // pitch-bends slightly with the closing rate (Doppler).
    if (sirenGain) {
    // ── YOUR OWN SIREN (THE LAW) ────────────────────────────────────────────────────────────────────
    // In a rivals race a siren is an EVENT: someone is coming for you, it arrives and it leaves. In THE
    // LAW it is on for most of a pursuit and pursuits are most of the shift, so the same voice at the
    // same level would be wallpaper inside a minute — the kind of sound players mute.
    // Two things fix that, and neither is an arbitrary "law is quieter" number:
    //   · YOU HEAR IT FROM INSIDE THE CAR. The wail is on your own roof, not out on the road: much lower,
    //     heavily lowpassed (body, not brightness), centred, and no Doppler — it travels with you. That
    //     is physically true, and it makes your siren and a pursuing cop's read as different objects.
    //   · IT BREATHES WITH THE CHASE. Level tracks how close you are to your quarry, so pressing them is
    //     urgent and dropping back settles. A constant sound stops being heard; a sound that ANSWERS the
    //     road keeps meaning. It never falls silent while armed (selfFloor) — it is your siren, it is on.
        const selfSiren = !!(state.law && state.sirenOn);
        const cop = selfSiren ? null : nearestCop(false); // rival-cop (look demo) OR the nearest pursuit chaser
        let target = 0, filtHz = sirenTune.filterHz;
        if (selfSiren) {
            let gap = Infinity;                                   // …to the quarry: the one thing the level should answer to
            if (state.rivals) for (const rv of state.rivals) {
                if (!(rv.fleeing || rv.lawTarget) || rv.dnf) continue;
                const g = Math.abs(rv.distance - state.distance);
                if (g < gap) gap = g;
            }
            const prox = gap === Infinity ? 0 : Math.max(0, 1 - gap / sirenTune.range);
            target = sirenTune.selfMax * (sirenTune.selfFloor + (1 - sirenTune.selfFloor) * prox * prox);
            filtHz = sirenTune.selfFilterHz;                      // muffled: you are inside the car it is mounted on
            sirenPan.pan.value += (0 - sirenPan.pan.value) * frFrac(0.1, dt);   // centred — it is on YOUR roof
            const _cyc = sirenTune.slowDur + sirenTune.fastDur;
            const _rateTgt = (audioCtx.currentTime % _cyc) < sirenTune.slowDur ? sirenTune.wailHz : sirenTune.yelpHz;
            sirenLFO.frequency.value += (_rateTgt - sirenLFO.frequency.value) * frFrac(0.25, dt);
            _sirenGlide(sirenTune.base);                           // no Doppler: it moves with you
            _sirenCop = null;                                      // the cop path starts its estimate fresh on the way back
        }
        if (cop) {
            const gap = Math.abs(cop.distance - state.distance);              // distance units (≈ on-screen px / SCROLL_MULTIPLIER)
            const prox = Math.max(0, 1 - gap / sirenTune.range);             // 1 right on you → 0 at/beyond range
            target = prox * prox * sirenTune.max;                            // squared falloff — stays quiet until it's genuinely close
            const panT = Math.max(-1, Math.min(1, (cop.carX - state.carX) / sirenTune.panScale));
            sirenPan.pan.value += (panT - sirenPan.pan.value) * frFrac(0.1, dt); // ease the pan toward the cop's side
            // Alternate the pitch-sweep RATE slow↔fast on a timer: slowDur of WAIL (slow rise/fall) then fastDur of
            // YELP (fast rise/fall), repeating. Eased so the mode change revs in smoothly. Continuous tone → never cuts out.
            const _cyc = sirenTune.slowDur + sirenTune.fastDur;
            const _rateTgt = (audioCtx.currentTime % _cyc) < sirenTune.slowDur ? sirenTune.wailHz : sirenTune.yelpHz;
            sirenLFO.frequency.value += (_rateTgt - sirenLFO.frequency.value) * frFrac(0.25, dt);
            // ADR 195: the closing rate is timed on the FRAME dt (the clock the gap moves on; the audio clock advances in
            // buffer chunks, so a phone saw 0 s one frame and two buffers the next), EASED, and restarted when the
            // nearest cop changes (a swap is a jump in gap, not a closing rate). The pitch GLIDES, never steps.
            const now = audioCtx.currentTime;
            if (cop !== _sirenCop || now - _sirenPrevT > 0.5) { _sirenCop = cop; _sirenClose = 0; }
            else if (dt > 0) _sirenClose += ((_sirenPrevGap - gap) / dt - _sirenClose) * frLerp(sirenTune.closeEase, dt); // >0 while the gap is shrinking
            _sirenGlide(sirenTune.base * (1 + Math.max(-1, Math.min(1, _sirenClose / 400)) * sirenTune.doppler)); // the pair bends together (detune rides on top, in cents)
            _sirenPrevGap = gap; _sirenPrevT = now;
        }
        if (sirenLFOGain.gain.value !== sirenTune.sweep) sirenLFOGain.gain.value = sirenTune.sweep;                  // live sweep DEPTH (Hz added on top of base)
        if (sirenFilter.Q.value !== sirenTune.q) sirenFilter.Q.value = sirenTune.q;                                 // live lowpass resonance
        sirenFilter.frequency.value += (filtHz - sirenFilter.frequency.value) * frFrac(0.2, dt);                    // live lowpass cutoff (body vs brightness) — EASED, because THE LAW swaps it for the muffled in-car voicing
        if (sirenOsc2 && sirenOsc2._det !== sirenTune.detune) { sirenOsc2._det = sirenTune.detune; sirenOsc2.detune.value = sirenTune.detune + _centsOf(_ffwdMul); }    // live chorus width (cents between the pair), on top of any fast-forward
        if (sirenEcho && sirenEcho.delayTime.value !== sirenTune.echoSec) sirenEcho.delayTime.value = sirenTune.echoSec; // live slap-back timing
        if (sirenEchoFb && sirenEchoFb.gain.value !== sirenTune.echoFb) sirenEchoFb.gain.value = sirenTune.echoFb;   // live echo tail length
        if (sirenEchoMix && sirenEchoMix.gain.value !== sirenTune.echoMix) sirenEchoMix.gain.value = sirenTune.echoMix; // live echo loudness
        if (audioCtx.currentTime >= _dispatchUntil) {
            // Normally ease in/out so the siren never clicks. But after a hard reset (killSiren(0) at the
            // green light) the previous value is STALE — easing from it is exactly the leftover-siren blip
            // on a fresh grid — so the first frame assigns the true target outright.
            if (_sirenSnap) { sirenGain.gain.value = target; _sirenSnap = false; }
            else sirenGain.gain.value += (target - sirenGain.gain.value) * frFrac(sirenTune.smooth, dt); // smooth in/out — no clicks (yields to a scheduled dispatch-cue envelope)
        }
    }

    // Rival + traffic ENGINE voices — each voice OWNS a nearby car and follows it: pitch from its speed,
    // prox² gain, pan to its side, Doppler on the closing rate. Inactive → fade every voice to silence.
    if (_rivalEngines) {
        const active = rivalEngineTune.on && (state.gameState === 'playing' || state.raceWatching);
        if (!active) {
            for (const v of _rivalEngines) { v.gain.gain.value += (0 - v.gain.gain.value) * frFrac(0.2, dt); v.car = null; }
        } else {
            const cyR = carY(), now = audioCtx.currentTime, n = _rivalEngines.length, range = rivalEngineTune.range;
            // ── 1. RE-SELECT, at pickEvery rather than every frame ──────────────────────────────────
            // Only the CHOOSING is throttled. Whatever a voice already holds is still driven every frame
            // below, so pitch, pan and Doppler stay smooth — it is the set membership that moves slowly.
            _rePickT += dt;
            if (_rePickT >= rivalEngineTune.pickEvery) {
                _rePickT = 0;
                for (let i = 0; i < n; i++) { _reBest[i] = null; _reBestGap[i] = Infinity; }
                if (state.rivals) for (const rv of state.rivals) if (rv.live && !rv.dnf) _reConsider(rv, cyR, range, n);
                if (rivalEngineTune.includeTraffic && state.traffic) for (const tc of state.traffic) if (!tc.exited) _reConsider(tc, cyR, range, n);
                // ── 2. STICKY ASSIGNMENT — bind a voice to a CAR, not to a rank ─────────────────────
                // A voice keeps its car for as long as that car is still one of the nearest N. Rank may
                // churn freely underneath (which is exactly what a pass does) without moving any voice.
                for (const v of _rivalEngines) {
                    if (!v.car) continue;
                    let held = false;
                    for (let i = 0; i < n; i++) if (_reBest[i] === v.car) { _reBest[i] = null; held = true; break; }  // claimed — take it off the free list
                    if (!held) v.car = null;                                                                          // fell out of earshot / out of the nearest N
                }
                for (const v of _rivalEngines) {   // free voices take what is left, nearest first
                    if (v.car) continue;
                    for (let i = 0; i < n; i++) {
                        const o = _reBest[i];
                        if (!o) continue;
                        v.car = o; _reBest[i] = null;
                        v.det = (o.colorIdx !== undefined ? (o.colorIdx | 0) - 3 : 3);   // per-car detune so two cars never beat against each other
                        v.slow = (o.carX === undefined);                                  // a civilian sits a little lower than a racer
                        v.prevGap = Math.abs(cyR - o.y); v.prevT = now;                   // seed the Doppler so a fresh voice never bends on its first frame
                        break;
                    }
                }
            }
            // ── 3. DRIVE whatever each voice holds, every frame ─────────────────────────────────────
            for (const v of _rivalEngines) {
                const o = v.car;
                if (!o || o.dnf || o.exited || o.live === false) {
                    if (o) v.car = null;
                    v.gain.gain.value += (0 - v.gain.gain.value) * frFrac(0.2, dt); v.prevT = now; continue;
                }
                const gap = Math.abs(cyR - o.y);
                const prox = Math.max(0, 1 - gap / range);
                v.gain.gain.value += (prox * prox * rivalEngineTune.maxGain - v.gain.gain.value) * frFrac(0.25, dt);
                const spdT = Math.max(0, (o.speed - MIN_SPEED) / (c.maxSpeed - MIN_SPEED));
                let freq = rivalEngineTune.base + spdT * rivalEngineTune.speedHz + v.det * rivalEngineTune.detune - (v.slow ? 8 : 0);
                const dtA = now - v.prevT;                                             // Doppler: pitch bends with the closing rate
                let closing = 0, dop = 1;
                if (dtA > 0 && dtA < 0.5) { closing = (v.prevGap - gap) / dtA; dop = 1 + Math.max(-1, Math.min(1, closing / rivalEngineTune.dopplerRef)) * rivalEngineTune.doppler; } // closing in px/s
                freq *= dop;
                if (passTune.on) _drivePassVoice(v, o, spdT, dop, closing, prox);      // ADR 103 part 4 — sets its own pitch and filter
                else {
                    if (v.ext) { v.ext.g2.gain.value = 0; v.ext.gSub.gain.value = 0; v.ext.gWh.gain.value = 0; }
                    v.osc.frequency.value = Math.max(20, freq);
                    v.filter.frequency.value = 300 + spdT * 480;
                }
                const rawPan = Math.max(-1, Math.min(1, (_reLatOf(o) - state.carX) / rivalEngineTune.panScale));
                const panT = Math.sign(rawPan) * Math.pow(Math.abs(rawPan), rivalEngineTune.panCurve); // push toward the near speaker — a car on the left reads as LEFT, not vaguely centre
                v.pan.pan.value += (panT - v.pan.pan.value) * frFrac(0.22, dt);        // ease the pan to the car's side (a touch snappier)
                v.prevGap = gap; v.prevT = now;
            }
        }
    }
    _parkTick();   // ADR 191
}

// Dispatch cue (?copswell): a short scripted TWO-YELP siren burst fired ~2.5s before a swell cop
// spawns — the police are TELEGRAPHED, never RNG punishment. Rides the existing siren rig (yelp-rate
// LFO + a gain envelope on sirenGain) and YIELDS if a live proximity siren already owns the voice.
// Safe pre-init (no audioCtx → silent no-op); the sfxBus master gain handles the settings mute.
function dispatchCue() {
    if (!audioCtx || !sirenGain) return;
    if (sirenGain.gain.value > 0.02) return;                        // a real siren is already audible — don't stomp it
    const now = audioCtx.currentTime;
    sirenLFO.frequency.setValueAtTime(sirenTune.yelpHz * 1.6, now); // urgent yelp rate for the burst (a nearby cop's own wail/yelp cycle re-takes the rate later)
    const g = sirenGain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(sirenTune.max * 0.55, now + 0.12);    // snap up — "unit responding"
    g.setValueAtTime(sirenTune.max * 0.55, now + 0.55);             // hold ≈ two yelp cycles
    g.linearRampToValueAtTime(0, now + 1.1);                        // and gone — dispatched, not arriving yet
    _dispatchUntil = now + 1.15;                                    // updateAudio's per-frame smoothing yields to the envelope
}

// Stop the siren. Called at EVERY race end (triggerRaceEnd / enterGameOver) with the default fade —
// updateAudio only runs in the playing tick, so without this the siren's gain FREEZES at its last
// value and blares through the finish tally. Safe pre-init; the fade envelope owns the gain briefly.
//
// fade = 0 is a HARD, instant silence used at race START (startNextRace). The fade path alone wasn't
// enough: its ramp lives in the audio thread and only advances while the context is running, so a race
// that ended with the tab backgrounded / the context suspended (or any exit that outran the 0.35s ramp)
// left a NON-ZERO gain parked on the param. The next race then resumed updateAudio's slow exponential
// smoothing (sirenTune.smooth 0.12) from that value — an audible blip of siren before it decayed, with
// no cop anywhere near. Zeroing at the start makes it deterministic instead of a timing race.
function killSiren(fade = 0.35) {
    if (!audioCtx || !sirenGain) return;
    const now = audioCtx.currentTime;
    const g = sirenGain.gain;
    g.cancelScheduledValues(now);                                   // drop any in-flight fade / dispatch-cue envelope
    if (fade > 0) {
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0, now + fade);
        _dispatchUntil = now + fade + 0.05;                         // keep the per-frame smoothing off the ramp
    } else {
        g.setValueAtTime(0, now);
        g.value = 0;                                                // intrinsic value too — nothing left for updateAudio to smooth DOWN from
        _dispatchUntil = 0;                                         // and don't leave the smoothing yielded into the new race
        _sirenSnap = true;                                          // …and make the next frame ASSIGN the gain: a suspended context (backgrounded tab) freezes the param's computed value, so the zero above may not be observable and updateAudio would ease down from the stale one — audibly
    }
    _sirenPrevGap = 0; _sirenPrevT = 0; _sirenCop = null; _sirenClose = 0;                       // drop the Doppler history — a stale gap/time pair would bend the first frames of the next chase
}

// ── Public API (imported by game.js; game.js-owned deps imported at the top) ─────────────────
// What the passing-car pool is doing RIGHT NOW, per voice. The point of the readout is the `car` column:
// a voice must keep the SAME name across a whole pass — churn there is the bug this pool was rewritten to
// fix, and it is invisible by ear until it is already annoying. `hz` shows the Doppler bend live.
const scrapeLevel = () => (scrapeGain ? scrapeGain.gain.value : 0);   // debug: the live grind-bed level
// soundboard.html's meter and A/B: tap the whole SFX bus, and silence both engines (the board plays the
// engine only when asked, but updateAudio always sounds it).
function tapBus(node) { if (sfxBus && node) sfxBus.connect(node); }
function engineSilence() { if (engineGain) engineGain.gain.value = 0; if (_ev) _ev.out.gain.value = 0; }
// ADR 103: what the new engine is doing right now — tier, gear, rpm, load, life.
function engineVoiceInfo() { return _ev ? { tier: ENGINE_TIERS[_ev.tier] ? ENGINE_TIERS[_ev.tier].name : null, gear: _ev.gear + 1, rpm: Math.round(_ev.rpm), load: +_ev.load.toFixed(2), life: +_ev.life.toFixed(2), out: +_ev.out.gain.value.toFixed(4) } : null; }
function voiceInfo() {
    if (!_rivalEngines) return null;
    return _rivalEngines.map(v => ({
        car: v.car ? (v.car.name || (v.car.carX !== undefined ? 'rival' : 'traffic')) : null,
        gain: +v.gain.gain.value.toFixed(4), hz: +v.osc.frequency.value.toFixed(1),
        pan: +v.pan.pan.value.toFixed(2), gap: Math.round(v.prevGap),
    }));
}
export {
    initAudio, updateAudio, updateMusic, musicWanted, resumeAudioForPlay, hushSustained, fadeSustained, hushWeather,
    voiceInfo,
    playJingle, jingleCheckpoint, jingleGas, jingleCash, jinglePurchase, jingleRepair, jingleRaceEnd, playMedalFanfare,
    goTick, sfxTick, sfxTallyTick, sfxTallyRow, sfxPlace, sfxBump, sfxClick, sfxThunder, thunderVoice, thunderTune, cruiseTone, cruiseHushed, dispatchCue, killSiren,
    applyMusicEnabled, applySfxEnabled, applyMusicVolume, sfxBusGain, setAudioFfwd,
    audioCtx, musicEl, _musicStarted, _shuffle, _shuffleI, MUSIC_SHUFFLE,
    engineGain, rumbleGain, screechGain, oceanGain, sirenGain, sirenOsc, sirenLFO, sirenPan,
    rivalEngineTune, sirenTune, sfxTune, scrapeTune, bumpSfxTune, scrapeLevel,
    audioIn, engineVoiceTune, groundVoiceTune, passTune, crashTune, popTune, ENGINE_TIERS, GROUND_KINDS,   // ADR 103
    rainVoiceTune, burnVoiceTune, draftVoiceTune, sfxBoom,   // ADR 182
    tireVoiceTune,   // ADR 299
    sfxFireworkPop, engineVoiceInfo, tapBus, engineSilence,
    parkTune, parkInfo, latencyInfo,   // ADR 191 + #139 fix 2
};
