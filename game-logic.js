// Pure logic + shared constants for Pavement Pursuit.
//
// Imported by game.js (the renderer). Nothing in here touches Pixi or any
// rendering API — pure data, pure helpers, and pure simulation functions that
// mutate shared state. (The sim/render split's three phases have SHIPPED; the
// "eventually, see Phase 1b" this used to promise is done — see ADR 047 and
// scripts/test-sim-render-split.mjs, which gates the boundary.)
// Kept separate from game.js so the "no renderer here" boundary stays clean
// and so this file remains a quick way to inspect the game's tuning numbers
// without scrolling past ~26k lines of Pixi code.

// ---------- Viewport ----------------------------------------------------

// Same formula as the original game.js, with fallbacks so the module loads
// cleanly in embeds/iframes where window dims aren't ready yet.
// #280 — A PHONE IS SIZED FOR THE SHAPE ITS SESSION IS LAID OUT FOR, NOT THE WAY IT IS HELD AT LOAD. The shape is the
// player's saved choice (ADR 245; game.js's LAND_PHONE reads the same key and the same `?orient=`), and a switch reloads
// while the phone may still be the other way round: UPRIGHT chosen with the window still sideways got the short sideways
// column for the session (a black band under the picture once turned), SIDEWAYS chosen upright got the tall one. So when
// the saved shape and the held window disagree, the size is the screen's, turned to the saved shape. Null = no saved
// shape, not a phone, or the automatic rule is off (`?wings=`, `?oneview=0`): the window as held.
const _laidOut = (() => {
    try {
        if (typeof window === 'undefined' || typeof screen === 'undefined') return null;
        if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) return null;
        const q = new URLSearchParams(location.search);
        if (q.has('wings') || q.get('oneview') === '0') return null;
        const o = q.get('orient') === 'side' || q.get('orient') === 'up' ? q.get('orient') : localStorage.getItem('pavement_pursuit_orient');
        if (o !== 'side' && o !== 'up') return null;
        const side = o === 'side';
        if ((window.innerWidth > window.innerHeight) === side) return null;   // held the way it is laid out: the window's own size
        const a = Math.min(screen.width, screen.height), b = Math.max(screen.width, screen.height);
        return a > 0 ? (side ? { w: b, h: a } : { w: a, h: b }) : null;
    } catch (e) { return null; }
})();
const _winW = (_laidOut && _laidOut.w) || (typeof window !== 'undefined' && window.innerWidth) || (typeof document !== 'undefined' && document.documentElement.clientWidth) || (typeof screen !== 'undefined' && screen.width) || 540;
// ADR 264 (#269) — AN UPRIGHT PHONE IS SIZED FOR THE FULLSCREEN WINDOW ITS FIRST TAP MAKES. The page loads with the
// browser's bars showing (A51: 360×666) and the first tap takes fullscreen (360×800); sized from the window at load, the
// column ended 134 CSS px above the screen's bottom for the whole session — a black band under the picture, the controls
// on it. So where that tap will come (a real coarse pointer, fullscreen allowed and not yet taken, an upright window as
// wide as the screen and 60–100 % of its height) the height is the screen's. Before the tap the fit contains the taller
// column (side gutters on the title). Anything else keeps the window's height. `?fsfit=0` = as before, for one build.
const _fsH = (() => {
    try {
        if (typeof window === 'undefined' || typeof document === 'undefined' || typeof screen === 'undefined') return 0;
        const q = new URLSearchParams(location.search);
        if (q.get('fsfit') === '0' || q.get('rotate') === '0') return 0;   // ?rotate=0: no first-tap fullscreen is asked
        if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) return 0;
        if (!document.fullscreenEnabled || document.fullscreenElement) return 0;
        const w = window.innerWidth, h = window.innerHeight;
        if (!(w > 0 && h > 0) || w >= h) return 0;
        const sw = Math.min(screen.width, screen.height), sh = Math.max(screen.width, screen.height);   // iOS reports the upright pair whichever way it is held
        return Math.abs(sw - w) <= 2 && sh > h && h >= sh * 0.6 ? sh : 0;
    } catch (e) { return 0; }
})();
const _winH = (_laidOut && _laidOut.h) || _fsH || (typeof window !== 'undefined' && window.innerHeight) ||(typeof document !== 'undefined' && document.documentElement.clientHeight) || (typeof screen !== 'undefined' && screen.height) || 960;
const _aspect = Math.min(_winW / _winH, 0.7);
export const WIDTH = 540;
// MAX_HEIGHT — the CEILING for the play-column height: the tallest playfield we ever fill to (≈ aspect
// 0.34, covering extreme-tall portrait phones). HEIGHT (below) is the LIVE column height, clamped to
// this. The road ring buffer + renderer row loop are sized off MAX_HEIGHT (not the live HEIGHT) so the
// ring NEVER resizes when HEIGHT flexes — a mid-run ring resize would corrupt the in-progress road
// (roadHead wraps % MAX_GAME_ROWS). Walking only the drawn row count (ceil(HEIGHT/zoom) ≤ MAX_GAME_ROWS)
// keeps rendering correct; surplus rows are generated/scrolled but never drawn. (Responsive viewport.)
export const MAX_HEIGHT = 1600;
// Screen aspect (w/h) at/below which the layout is treated as PORTRAIT: fill the whole screen and reserve
// the HUD by positioning (top bar offsets the road down + crops harmless rear-view; side dock overlays the
// grass margin). Above it = LANDSCAPE: contain + side-bars by design. Mirrors game.js's dock pick.
export const HUD_TOP_ASPECT = 0.9;
// Live play-column height = the full screen aspect (portrait fills; landscape caps at 0.7 aspect → side
// bars by design), UNCAPPED from the old flat 1200 so a tall phone fills top-to-bottom with road — the
// extra height shows road BEHIND the lookahead-anchored car, not ahead (candidate X). HEIGHT is DOCK-
// INDEPENDENT: fitViewport reserves the HUD band by positioning the column, never by changing HEIGHT, so
// flipping the dock live needs only a re-fit (no relayout). See docs/responsive-viewport-design.md.
// (HEIGHT itself is defined below CAR_Y_SLOW — ADR 246 Amendment 1 adds a term that reads it.)
export const ZOOM_MIN_SCALE = 0.7;
// RENDER_ROWS = the most rows the RENDERER can ever draw (ring sized for the most-zoomed-out view).
// Render-bound things (mesh vertex prealloc, the announcement prefill threshold) key off THIS, not the
// enlarged ring below — the visible window is always ≤ RENDER_ROWS regardless of sim headroom.
export const RENDER_ROWS = Math.ceil(MAX_HEIGHT / ZOOM_MIN_SCALE);
// Extra ring rows BEHIND the render window: a fully-simulated off-screen band so traffic you overtake
// keeps driving (lane changes, tailgating, collisions) far behind you — and more cars are simulated at
// once. These rows are NEVER rendered (the renderer walks only the visible count) and NEVER shift
// wy/checkpoints (rowCounter is pinned to the visible count in resetRoadState), so this is pure
// simulation headroom. ~+RENDER_ROWS ≈ doubles the retained road to ~0.24 mi. Road/ghosts unaffected
// (far-behind cars are off-screen and can't touch the player). See stepTraffic's ring-fill cap.
export const SIM_RING_EXTRA = RENDER_ROWS;
export const MAX_GAME_ROWS = RENDER_ROWS + SIM_RING_EXTRA;
export const isMobile = (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('mobile'));

// ---------- Speed, road, physics tuning ---------------------------------

export const MIN_SPEED = 10;
// Car screen-Y, anchored to a CONSTANT lookahead (rows of road AHEAD of the car), measured from the
// TOP of the play column. One car length = 56 px (BASE_CAR.h). This used to scale with HEIGHT
// (HEIGHT*0.72 mobile / HEIGHT-35 desktop), which handed tall phones a bigger view of what's coming —
// an unfair edge. Now every screen shape sees the SAME road ahead; a taller screen's extra height
// falls BEHIND the car (receding road), not in front. The slow→fast drift (car eases up the screen
// at speed) is a fixed px delta instead of a HEIGHT fraction. carY() divides by the
// live zoom, so these are the on-screen positions at zoom = 1. (Stage 2a — responsive viewport.)
// ADR 088 (#65, 2026-10-01): the LOW point came up one car length (728 → 672, the owner: "bring it up about a
// carlength from its lowest position and it rises to the same level"); the high point stays, so the rise is 84 px.
// Still one constant for every screen shape — the lookahead stays device-fair.
export const CAR_Y_SLOW = 672;   // 12 car lengths of road ahead at cruising speed (12 * 56)
export const CAR_Y_FAST = 588;   // ~10.5 ahead at top speed (car drifts up; dynamic zoom adds the rest back)
// ⭐ ADR 246 Amendment 1 — TOUCH CONTROLS IN REAL UNITS. A phone's CSS px is the platform's density-independent unit
// (Android dp = 1/160 in, iOS pt ≈ 1/163 in), so a size held in CSS px is held in millimetres on any phone. The band the
// touch controls sit in is CTL_BAND_MM tall at SIZE 100% (176 CSS px — the owner's 360×800 size, exactly as tuned).
export const CSS_PX_PER_MM = 160 / 25.4;
export const CTL_BAND_MM = 27.94;
// Logical height of the portrait TOP HUD band (game.js's hudTune.band) and the rear view kept below the car — the two
// column-px reserves around the road that the fit (and HEIGHT's deck term below) must leave room for.
export const TOP_BAND = 144;
export const CAR_BOTTOM_MARGIN = 60; // logical rear-view kept below the car so a SHORT portrait never crops it off-screen
// THE DECK TERM. On a short upright touch screen the band's room under the car is too small at the width fit, so the fit
// narrows the column to make it (game.js fitViewport) — and a column only as tall as the window's aspect then ends above
// the screen's bottom edge, leaving the band hanging below the road (360×640: 104 rows short). So there HEIGHT is at
// least the rows from the column's top to the screen's bottom at that fit. Every extra row falls BEHIND the car — the
// road ahead (CAR_Y_SLOW) is untouched. Sized for the SIZE saved at load: grown later in the session past what the column
// covers, the road ends above the screen's bottom again until the next load (a layout is chosen once per session).
function _deckRows() {
    if (!isMobile || _winW / _winH > HUD_TOP_ASPECT) return 0;
    let size = 1;
    try { const v = parseInt(localStorage.getItem('pavement_pursuit_padsize'), 10); if (Number.isFinite(v)) size = Math.max(0.5, Math.min(1.5, v / 100)); } catch (e) { /* no storage: SIZE 100% */ }
    const bandCss = CTL_BAND_MM * CSS_PX_PER_MM * size;
    // The top dash is sized from the screen's width, not the column's fit (ADR 246 step 4: one dash size) — so it takes
    // TOP_BAND × (width fit) CSS px off the top and the column fits in what is left (game.js fitViewport).
    const kW = _winW / WIDTH, topCss = TOP_BAND * kW;
    const k = Math.min(kW, (_winH - bandCss - topCss) / (CAR_Y_SLOW + CAR_BOTTOM_MARGIN));
    return k > 0 ? Math.ceil((_winH - topCss) / k) : 0;
}
export const HEIGHT = Math.min(MAX_HEIGHT, Math.max(Math.round(540 / _aspect), _deckRows()));
// ── THE WORLDCAM PIN (ADR 047) ────────────────────────────────────────────────────────────────
// SIM_CAR_ROW — the car's world row, a CONSTANT. Under the worldcam model the sim samples the road
// here regardless of speed, zoom or screen shape; the camera (game.js applyZoom) frames it wherever
// camScreenY() wants on screen. Replaces carY() = camScreenY()/zoom, whose sampled row slid 485→840
// across the speed sweep and differed 249 rows between two players at the same speed on different
// zoom settings (the checkpoint-envelope bug's root).
// Derivation of the floor: the window can show camScreenY()/zoom rows ABOVE the car, worst case
// CAR_Y_SLOW / ZOOM_MIN_SCALE = 672 / 0.7 = 960 (1040 before ADR 088) — and that case is SUSTAINED, not transient (the
// Road-Trip cruise breathes the zoom to the 0.7 floor at any speed). 1152 clears it with ~192 rows
// of spawn concealment above the deepest view. Ceiling check: the deepest visible bottom is
// SIM_CAR_ROW + (MAX_HEIGHT − CAR_Y_FAST)/ZOOM_MIN_SCALE ≈ 2598 < MAX_GAME_ROWS 4572, leaving
// ~2000 rows of behind-the-car sim band.
// ADR 239 (a trial, `?carrow=N`): the pin deeper in the SAME ring, so rows behind the car become rows ahead of it — for a
// pitched camera (ADR 237) that looks further than a top-down screen. Capped so the deepest row any screen draws
// (SIM_VIS_MAX below) stays inside the ring. Absent, this is the constant 1152 it always was.
const _carRowQ = typeof location !== 'undefined' ? parseInt(new URLSearchParams(location.search).get('carrow') || '', 10) : NaN;
export const SIM_CAR_ROW = Number.isFinite(_carRowQ)
    ? Math.max(1152, Math.min(MAX_GAME_ROWS - Math.ceil((MAX_HEIGHT - CAR_Y_FAST) / ZOOM_MIN_SCALE) - 8 - 64, _carRowQ)) : 1152;
// SIM_VIS_MAX — one past the deepest row ANY device/zoom can ever render (the ceiling check above
// + the sub-row pad game.js walks with). Two jobs: (1) the camera-independent "could this be on a
// screen" bound (_rivalGasHealth's incident window — conservative on purpose: a rival inside it
// never takes invisible proxy damage); (2) the ring-prefill top wy (resetRoadState) — every row a
// window can reach pre-fills with wy ≥ 0, so the dozen plain-`wy % period` marking painters never
// see a negative phase, BY CONSTRUCTION rather than by auditing them all. Any constant here makes
// race starts identical across devices (they never were — the old prefill anchored to HEIGHT).
export const SIM_VIS_MAX = SIM_CAR_ROW + Math.ceil((MAX_HEIGHT - CAR_Y_FAST) / ZOOM_MIN_SCALE) + 8; // = 2606 (8 = game.js SUBROW_PAD)
export const LANE_WIDTH = 72.6; // 60.5 × 1.2 — widened 20% (2026-06-09) to give cars more room per lane so one car can't straddle two lanes. Everything else (road width via patternHw, lane markings, traffic lane slots, bot/grid spacing) derives from this and scales automatically.
// Collision hitbox inset (px per side): the AABB used for ALL car↔car collisions is
// this much SMALLER than the sprite on every edge, so glancing corner/edge touches
// barely register and a center-riding car no longer spans into both adjacent lanes.
export const CAR_HIT_INSET = 4;
// Lateral (left/right) hitbox inset, kept separate from the longitudinal one above. Trims each car's
// side hitbox in by this much PER SIDE. The bitmap car BODY is ~26 logical px wide, but the sprite box
// is the nominal 36 and the side mirrors span ~30–33 (they're meant to overhang), so 5 → lateral
// collision width = 36 − 2·5 = 26 ≈ the body: two cars touch when their bodies do and the mirrors clip
// for free. 0 = box reaches the full sprite edge. AI lane-spacing uses full width (sideClear/dodgeClear),
// not this inset, so tightening it forgives close passes without changing how the AI spaces itself.
export const CAR_HIT_INSET_X = 5;
export const INTENSITY_DRIFT = 0.003;
export const INTENSITY_DECAY = 0.998;
export const GRASS_DECEL = 300;       // failsafe-wall decel (only deep off-path now)
export const DAMAGE_RATE = 0.3;
// Two-zone grass model (depth = pixels the car edge is past the road boundary):
//   • Trample zone (0 → softDepth): lose traction + can't accelerate, but only a
//     gentle tire-reduced speed bleed and NO body damage — keep your momentum.
//   • Failsafe zone (softDepth → wall): GRASS_DECEL ramps in to the full slam.
// softDepth = GRASS_SOFT_DEPTH + GRASS_TIRE_DEPTH × tires, so off-road tires push
// the slowdown deeper (max tires ≈ trample the whole band losing minimal speed).
export const GRASS_SOFT_DEPTH = 70;   // base trample-zone depth (px)
export const GRASS_TIRE_DEPTH = 35;   // extra trample depth per off-road-tire level
export const GRASS_DMG_DEPTH = 90;    // body-damage onset depth (tires-independent; armor mitigates)
export const GRASS_EDGE_FREE = 10;    // edge band (px): a tire can kiss the grass free of the SPEED penalty (traction loss + failsafe decel key off depth past this band) — but a small flat body-damage nick (grassTune.dmgEdge) applies from ANY contact, so it's not damage-free. Lets you dip a wheel off to pass at low speed with only a rumble + light scuff.
export const GRASS_SOFT_DRAG = 25;    // gentle on-grass speed bleed (game-units/s, tire-reduced)
// Derivation: BASE_CAR.h = 56 px is anchored to ~4.60 m (Subaru WRX STI body
// length, representative of a small rally car). That gives 12.174 px/m.
// Forward velocity (px/s) = speed * SCROLL_MULTIPLIER, so mph = speed *
// SCROLL_MULTIPLIER / 12.174 * 2.23694 = speed * 0.5514. Updating from the
// original 0.699 (which was set by feel, not derived). Top-speed numbers will
// be rebalanced in a follow-up. (2026-05-29)
export const SPEED_TO_MPH = 0.5514;
export const SCROLL_MULTIPLIER = 3;
// PIXELS_PER_MILE divides the `distance` accumulator (which gains `speed * dt`
// each tick) to produce the odometer reading. For self-consistency with the
// speedometer (60 mph = 1 mile per minute), this must equal 3600 / SPEED_TO_MPH.
// With SPEED_TO_MPH = 0.5514 that's 6530 — i.e. one *real* mile of forward
// travel accumulates 6530 distance-units. Decoupled from FINISH_INTERVAL on
// 2026-05-29 (was 25000 / aliased; the original Kaplay game inadvertently used
// the same number for two different unit systems).
export const PIXELS_PER_MILE = 6530;
// Race definition in player-facing units (real miles), then derived down to the
// scroll-pixel value the checkpoint detector compares against.
//   RACE_MILES                — total race distance, tune freely.
//   CHECKPOINTS_PER_RACE      — how many checkpoints to divide it into.
//   CHECKPOINT_MILES          — per-checkpoint distance (derived).
//   FINISH_INTERVAL           — derived scroll-pixel count between checkpoints.
// One real mile = PIXELS_PER_MILE × SCROLL_MULTIPLIER scroll-pixels (since
// `wy` advances at `speed * SCROLL_MULTIPLIER * dt` and `distance` advances at
// `speed * dt`). At 3 miles total, 3 checkpoints → checkpoint 1/2/3 land on
// odometer 1.00 / 2.00 / 3.00, and at the 88 mph cap each takes ≈40 s — comfortable
// 50 s margin on the 90 s starting clock.
export const RACE_MILES = 3.0;
export const CHECKPOINTS_PER_RACE = 3;
// Season: a game is AT MOST this many races; finishing race 10 completes the
// season, any failure ends it early with points banked. Per-race points are
// LINEAR in rivals beaten — one point per opponent you finish ahead of — plus a
// +1 bonus for sweeping the WHOLE field (a win). A clean sweep of N rivals pays
// N+1, so a perfect season is RACES_PER_GAME * (N+1): 40 at 3 rivals (unchanged),
// 50/60/70 at 4/5/6. Solo practice (0 rivals) scores nothing. See racePoints.
export const RACES_PER_GAME = 10;
export function racePoints(beaten, rivalCount) {
    if (rivalCount <= 0) return 0;                  // solo practice — no opponents to score off
    return beaten >= rivalCount ? rivalCount + 1    // swept the field (won) → +1 win bonus
                                : beaten;           // otherwise one point per rival beaten
}
export function seasonMaxPoints(rivalCount) { return rivalCount <= 0 ? 0 : RACES_PER_GAME * (rivalCount + 1); }
export const CHECKPOINT_MILES = RACE_MILES / CHECKPOINTS_PER_RACE;
export const FINISH_INTERVAL = Math.round(CHECKPOINT_MILES * PIXELS_PER_MILE * SCROLL_MULTIPLIER);
export const FINISH_ROWS = 30;
export const CHECKER_SZ = 8;
export const CP_ROWS = 20;
export const CP_STRIPE_SZ = 4;
// Checkpoint-time budget (initial + per-checkpoint bonus) now lives in game.js `timeTune`,
// read live so it's tunable mid-run — see its comment there for the current slack rationale.
export const GAS_DRAIN = 0.012;
// Out-of-gas coast deceleration. 6 ≈ 3.3 mph/sec, comparable to rolling
// resistance + drag on flat ground. From top speed (160 game-units) to 0
// takes ~27s, so the player has a real coast-and-pray window before
// game-over fires at 0 mph (was 60 = ~33 mph/sec, felt like braking).
export const COAST_DECEL = 6;
export const GAS_REFILL = 0.25;
export const GAS_CAN_SIZE = 28;
export const GAS_SPAWN_MIN = 10000;
export const GAS_SPAWN_MAX = 22000;
export const WRENCH_REPAIR = 1.0;
export const WRENCH_SIZE = 28;
export const WRENCH_SPAWN_MIN = 8000;
export const WRENCH_SPAWN_MAX = 18000;
export const CASH_SIZE = 24;
export const CASH_VALUES = [15, 20, 25, 30];   // a pile is worth one of these, an equal chance each (ADR 203, owner 2026-12-17)
export const CASH_SPAWN_MIN = 4000;
export const CASH_SPAWN_MAX = 10000;
export const PIT_WIDTH = 50;
export const PIT_RAMP = Math.round(HEIGHT * 1.8);
export const PIT_BAY = 150;
export const PIT_HEIGHT = PIT_RAMP * 2 + PIT_BAY;
export const PIT_SPAWN_MIN = PIT_HEIGHT + 8000;
export const PIT_SPAWN_MAX = PIT_HEIGHT + 18000;
export const PIT_MIN_ROAD_HW = LANE_WIDTH;
export const PIT_SHOULDER = 4;
export const GAS_STOP_SPAWN_MIN = PIT_HEIGHT + 8000;
export const GAS_STOP_SPAWN_MAX = PIT_HEIGHT + 18000;
export const TIRE_MARK_INTERVAL = 5;
export const TIRE_MARK_MAX = 200;
// Joystick — between the original (50/8) and the over-large 90/20 try.
// 70px gives thumb room without overwhelming the screen; 15px deadzone is
// generous enough that a resting thumb doesn't drift the wheel.
export const JOY_RADIUS = 70;
export const JOY_DEAD = 15;

// Steering & physics tuning (ADRs 011, 014, 019)
export const COUNTER_STEER_BOOST = 1.6;
export const BRAKE_INSTAB_TURN = 0.4;
export const BRAKE_INSTAB_GRIP = 0.5;
export const BRAKE_INSTAB_THRESHOLD = 0.05;
export const BRAKE_HEADING_AMP = 2;
export const BRAKE_HEADING_NOISE = 0.8;
export const BRAKE_RATE_NORM = 150;
export const BRAKE_INSTAB_OFFSET = 60;
export const BRAKE_INSTAB_SCALE = 100;
export const TURN_SPEED_BASE = 2.5;
export const TURN_SPEED_SCALE = 1.0;
export const DMG_TURN_PENALTY = 0.5;
// Heading decay — pulls the steering angle back toward 0 over time when the
// player isn't actively holding it. The user has iterated several times asking
// for less auto-centering; these values are the latest pass:
//   - BASE: 0.01 → 0.7 (2026-06-09, anti-fishtail). At 0.01 the heading was a
//     near-pure INTEGRATOR: releasing the wheel left the car holding its angle
//     for ~100s (τ = 1/BASE), so every turn had to be cancelled with an
//     equal-and-opposite counter-steer. Nulling an unseen integrator by eye =
//     overshoot = the "fishtail" wag. At 0.7 the heading eases back toward
//     straight (τ ≈ 1.4s) when you're NOT holding into the turn. This is gated,
//     NOT a flat auto-center: the steerAlign factor below (×0.03 when steering
//     INTO the heading) means a held turn is still not fought, and releaseRamp
//     keeps a quick tap riding for ~1s before it eases straight — so the
//     "tap-and-ride" feel survives, but counter-steer / coast now self-recover
//     instead of demanding a perfectly balanced opposite tap.
//   - SLOW: 0.8  → 0.15 (only meaningful at near-stopped speeds for recovery)
//   - ANGLE: 0.1 → 0.02 (extreme-angle pull mostly gone)
//   - HOLD_DURATION: 0.5 → 3.0s (after releasing the key, decay starts at 0
//     and ramps to full over 3s instead of 0.5s, so a quick tap-and-release
//     leaves a sustained heading angle you can ride into a long turn)
// Live-sweepable in-game via ?debug → STEER row (game.js `steerTune.decayBase`).
export const HEADING_DECAY_BASE = 0.7;
export const HEADING_DECAY_SLOW = 0.15;
export const HEADING_DECAY_ANGLE = 0.02;
export const HEADING_DECAY_SLOW_THRESH = 0.15;
export const HEADING_ANGLE_CLAMP = 1.5;
export const HEADING_HOLD_DURATION = 3.0;
export const MAX_ROT_RATE = 4.0;
export const LATERAL_BASE = 150;
export const LATERAL_SPEED_SCALE = 1.4;
export const ROAD_CLAMP_MARGIN = 180; // failsafe wall — how far past the road edge you can roam (was 80; widened so off-road tires can trample a lot of grass)
export const OVERSPEED_DECEL = 80;
// Effective wheelbase for the bicycle steering model. Yaw rate is
// (state.speed / WHEELBASE) × tan(wheelAngle). Larger = sluggish; smaller =
// twitchy. At 80, full-lock at top speed yaws ~95°/sec — fast enough to
// commit to a hard turn but slow enough that the player can manage it.
export const WHEELBASE = 80;

// ---------- Upgrades ----------------------------------------------------

export const CASH_PER_SECOND = 2;

// ⭐ ADR 301 — THE SHOP'S MONEY, where the gate can read it (scripts/test-level4-price.mjs). The rule it guards: a
// perfect season buys one or two level 4s, three at the very most, never the set. game.js prices and pays from these same numbers.
export const PART_LADDER = [50, 100, 150];   // levels 1 to 3 of every part (ADR 166)
export const LEVEL4_PRICE = 600;             // a level 4 in the five-part shop (ADR 300)
export const LEVEL4_PRICE_MERGED = 1500;     // ADR 301: a level 4 in the four-part shop: a perfect season buys two, three at the very most
export const SHOP_PARTS = ['grip', 'accel', 'armor', 'fuel'];   // ADR 301: the four parts, Handling folded into Tires (`grip`)
// ADR 128's FOLD (measured on #119): under the window a race pays by place only — the time bonus is gone — so the pot and
// the shares carry what each place used to earn in time bonus, keeping income matched to the garage for the whole field.
export const PURSE_FOLD = { base: 135, perRace: 29, shares: [1.0, 0.61, 0.46, 0.36, 0.28, 0.21, 0.15] };
export const PURSE_DIFF_MULT = { easy: 0.9, medium: 1.0, hard: 1.2 };   // danger pay: scales the whole pot
export const TIP_CAP_FRAC = 0.3;             // ADR 203: a race's fan tips stop at this share of its winner's purse
// The most a season can put in the shop: every race but the last won (the last pays after the last visit), the fan tips
// at their cap in every race, every pile on the road taken at the average spacing and worth `pile` each (the most a
// pile can be, unless told), and no bills. A bound from the constants, not a measured season.
/** @param {'easy'|'medium'|'hard'} diff */
export function bestSeasonCash(diff, pile = Math.max(...CASH_VALUES)) {
    const piles = FINISH_INTERVAL * CHECKPOINTS_PER_RACE / ((CASH_SPAWN_MIN + CASH_SPAWN_MAX) / 2);
    let sum = 0;
    for (let r = 1; r < SEASON_RACES; r++) {
        const win = Math.round((PURSE_FOLD.base + PURSE_FOLD.perRace * (r - 1)) * PURSE_DIFF_MULT[diff] * PURSE_FOLD.shares[0]);
        sum += win + Math.max(4, Math.round(TIP_CAP_FRAC * win)) + piles * pile;
    }
    return Math.round(sum);
}

export function freshUpgrades() { return { armor: 0, fuel: 0, grip: 0, handling: 0, accel: 0, turbo: 0 }; } // ACCEL is a real shop line again in every mode (see UPGRADE_KEYS_LOCAL / _specAccelMul); only `turbo` is still inert, kept for save-compat. grip=Tires, handling=turn-in

// ---------- Control modes (mobile) --------------------------------------

// Order = the settings CONTROLS tab's grid order (the one place a control is picked, ADR 073), the mobile DEFAULT
// (THUMB CONTROL) leading. AUTO-GO was REMOVED 2026-09-01
// (owner call) and THUMB CONTROL — the JOYPAD plus redesigned as a rounded square — took its slot.
// BUTTONS was REMOVED 2026-09-13 (owner call, ADR 057) and CONTROL DISK — a control drawn as a physical
// object rather than as furniture — took its slot. The DISK was ABANDONED 2026-09-18 (owner: "too similar
// to other controls", ADR 068) and STEERING WHEEL took its slot.
//
// ⭐ FIVE ENTRIES OVER FOUR CONTROLS (ADR 058, 2026-09-14) — the roster is judged on EASE and VISIBILITY,
// and a menu is against both. WHEEL, JOYPAD and THUMB FLUSH were cut: `joypad`/`flush`/`disk`/`thumb` all
// shared ONE padGeom solve and ONE readMobileInput branch, so four of the eight cards were the same
// control under different legends — a player who bounced off one and tried another sampled it again and
// learned nothing. What is left differs in INPUT MODEL, not in picture:
//   thumb   — the absolute two-axis pad
//   rim     — a WHEEL THAT MOVES: polar about a hub far below the screen, the rim turns to the thumb and
//             lifts for gas / drops for brake, resting in neutral (ADR 068)
//   hybrid  — the only mode whose gas is a separate target you can hold, uncoupled from steering
//   onehand — the only RELATIVE control: it arrives wherever the thumb lands, so it is never out of reach
//   arc     — polar too, but a FIXED rim with drawn zones, and touching it is already gas
// The thumb/disk pair ADR 058 held as a temporary exception is resolved: the disk went (ADR 068).
export const CONTROL_MODES = [
    { id: 'thumb',   name: 'THUMB CONTROL' },
    { id: 'rim',     name: 'STEERING WHEEL' },
    { id: 'hybrid',  name: 'JOYSTICK + BUTTONS' },
    // FLOATING STICK (was 1-HAND; owner 2026-09-19): the industry name for a stick that appears wherever the thumb
    // lands, the opposite of JOYSTICK + BUTTONS' fixed one. The id stays 'onehand', so saved picks don't move.
    { id: 'onehand', name: 'FLOATING STICK' },
    { id: 'arc',     name: 'ARC WHEEL' },
];
// Retired ids → their replacement. 'tilt' (deviceorientation steering) was CUT 2026-07-28 and ARC WHEEL
// took its slot; 'auto' (AUTO-GO: auto-throttle + tap-to-steer pads) was CUT 2026-09-01 and THUMB CONTROL
// took its slot; 'split' (half-screen steer / half-screen pedals) was CUT the same day and THUMB FLUSH took
// its slot; 'buttons' (the D-pad + pedal buttons) was CUT 2026-09-13 and CONTROL DISK took its slot;
// 'disk' was CUT 2026-09-18 and STEERING WHEEL took its slot (ADR 068).
// A saved pick is a deliberate choice, so it lands on the replacement rather than silently
// reverting to the default — the same rule the zoom ladder's ZOOM_LEGACY follows. Anyone who dislikes the
// landing spot is one tap from the title's CONTROLS button (the settings CONTROLS tab, ADR 073); being dumped
// somewhere unannounced is the worse failure.
// ⚠ Two migrations change the SHAPE of the input, not just the picture: buttons → disk (the D-pad's steer
// was digital ±1) and disk → rim (a pad whose centre was neutral becomes a wheel you push up for gas). In
// both, the new mode was asked for AS the old one's replacement, so it is the honest landing spot.
//
// ⚠⚠ EVERY VALUE HERE MUST BE A LIVE MODE ID, AND THAT IS NOT SELF-ENFORCING. loadControlMode maps
// through this table ONCE and then validates against CONTROL_MODES — so a value naming a mode that has
// since been deleted fails the check, returns null, and dumps the player at the DEFAULT: precisely the
// outcome this table exists to prevent, arrived at silently. `split` pointed at `flush`, and ADR 058
// deleted `flush`; re-pointing it at `disk` was part of that cut, and ADR 068 deleting `disk` re-pointed
// every value naming it at `rim`. Check this table whenever a mode is retired — a CHAIN can rot too.
const CONTROL_LEGACY = {
    tilt: 'arc',        // TILT cut 2026-07-28 — ARC WHEEL took its slot
    auto: 'thumb',      // AUTO-GO cut 2026-09-01 — THUMB CONTROL took its slot
    split: 'rim',       // SPLIT cut 2026-09-01 → THUMB FLUSH → DISK (ADR 058) → STEERING WHEEL (ADR 068)
    buttons: 'rim',     // BUTTONS cut 2026-09-13 (ADR 057) → CONTROL DISK → STEERING WHEEL (ADR 068)
    disk: 'rim',        // CONTROL DISK cut 2026-09-18 (ADR 068) — STEERING WHEEL took its slot
    // ADR 058, 2026-09-14 — each lands on the survivor closest to what the player actually chose:
    joypad: 'thumb',    // bit-identical input; THUMB CONTROL *is* JOYPAD redesigned
    flush: 'rim',       // → DISK (identical siting), which ADR 068 cut in turn → STEERING WHEEL
    wheel: 'hybrid',    // same drag-to-steer axis AND the same gas/brake buttons — ARC shares neither
};
export function loadControlMode() {
    let m = null;
    try { m = localStorage.getItem('pavement_pursuit_control_mode'); } catch (e) {}
    if (m && CONTROL_LEGACY[m]) m = CONTROL_LEGACY[m];
    return CONTROL_MODES.some((cm) => cm.id === m) ? m : null;
}
export function saveControlMode(m) {
    try { localStorage.setItem('pavement_pursuit_control_mode', m); } catch (e) {}
}
// ⭐ EACH CONTROL'S OWN LAYOUT ROWS (ADR 069). Owner: "on any control choosing screen we also need to be
// able to pick variants of only that control type". A row is shown only for the control that is picked,
// on every screen that picks one. `def` is always TODAY's layout, so nothing moves until a player chooses.
// WHERE a control sits is not here: POSITION is ONE setting for every control and the HUD's sides (game.js
// ctlPos, owner 2026-09-19). What is left is JOYSTICK + BUTTONS' own shape — which thumb steers (STICK SIDE)
// and WIDE (today's: stick and pedals each in their own half of the band) or COMPACT (the two side by side,
// placed by POSITION). The other controls have no rows of their own; FLOATING STICK lands under the thumb.
export const CONTROL_VARIANT_ROWS = {
    stick: { label: 'STICK SIDE', def: 'left',   opts: [{ v: 'left', s: 'LEFT' }, { v: 'right', s: 'RIGHT' }] },
    layout: { label: 'LAYOUT',    def: 'wide',   opts: [{ v: 'wide', s: 'WIDE' }, { v: 'compact', s: 'COMPACT' }] },
};
export const CONTROL_VARIANTS = { thumb: [], rim: [], arc: [], hybrid: ['stick', 'layout'], onehand: [] };
// ONE saved map for every control, e.g. { thumb: { pos: 'right' }, hybrid: { stick: 'right' } }, so each
// control keeps its own choice when the player switches away and back. Anything unreadable is an empty map.
export function loadControlVariants() {
    let m = null;
    try { m = JSON.parse(localStorage.getItem('pavement_pursuit_ctlvar') || 'null'); } catch (e) {}
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}
export function saveControlVariants(map) {
    try { localStorage.setItem('pavement_pursuit_ctlvar', JSON.stringify(map)); } catch (e) {}
}
// A control's value for one row: the saved pick when that row still offers it, else the row's default.
// null when the control has no such row.
export function controlVariant(map, mode, rowId) {
    const row = CONTROL_VARIANT_ROWS[rowId];
    if (!row || !(CONTROL_VARIANTS[mode] || []).includes(rowId)) return null;
    const v = map && map[mode] && map[mode][rowId];
    return row.opts.some((o) => o.v === v) ? v : row.def;
}

// Mode-select grid layout lives in game.js (MODE_CARD_* locals); no shared export needed.

// The ADR 025 floating-overlay control geometry (BTN_SIZE/GAP/BOT_Y, the GAS/BRAKE pair, the D-pad
// columns, WHEEL_CX/CY/R) is GONE — it died with its last two users, BUTTONS (ADR 057) and WHEEL
// (ADR 058). Every touch control now lives in the bottom band or stands alone above the screen's edge,
// solved by padGeom / padStickGeom / padArcGeom in game.js and drawn on `padLayer`. MODE_BTN_* stays:
// it is the `?controls` picker button, not a driving control.
export const MODE_BTN_W = 60;
export const MODE_BTN_H = 22;
export const MODE_BTN_X = WIDTH - 14 - MODE_BTN_W;
export const MODE_BTN_Y = 144;

// ---------- Themes & patterns -------------------------------------------

// ---- THE ROAD VOCABULARY (ADR 234, #185) ----------------------------------------------------------------------------
// Every road row has the same header, so the atlases, a census and the junction planner read every table one way. The
// tables: places (ROAD_THEMES, just below), road types (ROAD_ARCHETYPES), surfaces (ROAD_MATERIALS + UNPAVED_SURFACES =
// ROAD_SURFACES), regions (ROAD_REGIONS) and junction kinds (ROAD_JUNCTIONS).
//   id, name — compat lists name other rows by `id`; `name` is what a player or an atlas reads.
//   compat   — the row's own lists of the rows it may sit with: a place's `regions` / `roads` / `surfaces` / `apart`, a
//              road type's `surfaces`, a surface's `next`, a junction kind's `roads`. A list is uniform inside (ADR 173);
//              an object of id → number is a named rate or weight, and its comment says why.
//   meta     — for the atlases; the game never reads it.
//              tier    'A': baked between races. 'B': also read per car each frame. (C, a live map written by cars, is
//                      not allowed: ADR 232.)
//              status  'folded' (in the game by default), 'flagged' (opt-in), 'proposed', 'shelved' or 'cut'
//              adr     the decision to read first
//              cost    the measured cost, and where it was measured (absent: never measured on its own)
//              budget  what it spends of a race's fixed allowances: 'grain' is one of the grain texture's three channels
//                      (roadPlanTune.maxSurf). Absent: none.
/** @typedef {{ tier: 'A' | 'B', status: 'folded' | 'flagged' | 'proposed' | 'shelved' | 'cut', adr: number, cost?: string, budget?: string }} RowMeta */

// A biome row carries its OWN behaviour, so nothing downstream keys on its index or its display
// name. Adding a row must never mean hunting for `=== 1` / `.name === 'Snow'` comparisons.
//   family — the weather/handling FAMILY several biomes may share:
//            'temperate' rolls rain, 'arid' rolls a sandstorm, 'frozen' rolls snow + whiteout.
//   dirt    — 1 = an unpaved surface (markings and asphalt wear are skipped entirely).
//   bareOk  — may this biome run a road with NO paint at all? Reserved for surfaces where
//             drift/dust would have swallowed the paint anyway. (Since the 2026-08-05 amendment
//             a paved road may still FADE to bare mid-race, but only across a long blend zone.)
//   soil / regions / roads / surfaces / apart — the ADR 173 compatibility table (`?newroads=1` only; nothing
//            else reads them): the ground an unpaved road is made of, the regions the place belongs to, the
//            road types and surfaces it allows, and the places (by id) it may not blend straight into.
//   grow    — ADR 220: how readily this place's ground takes a road's edge (× the surface's own `grow`, × the
//             stretch's age). What grows is whatever the ground is: grass, drifted sand, a snow bank.
//   drift   — ADR 220 Amendment 4: 0..1, how much loose SAND this place's ground is (absent = none). Sand drifts over
//             any road, whatever its type, lanes, surface or age — a freeway included (overgrowTune.sandPx).
//   forest  — THIS ROW IS A WOOD. Canopy overhead + its shade below + no shrubs + the grass floor,
//             as one package that arrives and leaves with the biome crossfade like everything else
//             a biome carries. It is a ROW, not a flag on Grassland, for a reason that bit twice: a
//             wood gated on a per-race pin outlived the biome it was pinned to, so a Coastal stretch
//             that had drifted in from Grassland put a treeline and its shade over open water.
export const ROAD_THEMES = [
    { id: 'grassland', name: "Grassland", family: 'temperate', grass: [34, 139, 34], road: [50, 50, 50], shoulder: [62, 58, 50], edge: [100, 98, 90], center: [200, 200, 195], lane: [190, 190, 185], grip: 1.0, dirt: 0, bareOk: 0,
      soil: [104, 82, 56], regions: ['heartland', 'highland', 'dry', 'shore'], roads: ['freeway', 'rural', 'mountain', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'concrete', 'gravel', 'dirt', 'clay'], apart: [], grow: 1.0,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
    // Forest: the same road as Grassland under trees. A touch darker and bluer on the verge — the
    // floor of a wood, not open pasture — and damp under the canopy, so grip sits just under 1.
    { id: 'forest', name: "Forest", family: 'temperate', grass: [30, 118, 36], road: [48, 49, 48], shoulder: [56, 54, 46], edge: [98, 96, 88], center: [198, 198, 193], lane: [188, 188, 183], grip: 0.96, dirt: 0, bareOk: 0, forest: 1,
      soil: [80, 60, 42], regions: ['heartland', 'highland', 'shore'], roads: ['rural', 'mountain', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'gravel', 'dirt'], apart: ['desert'], grow: 1.25,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
    { id: 'desert', name: "Desert", family: 'arid', grass: [190, 165, 110], road: [75, 68, 55], shoulder: [95, 85, 65], edge: [180, 175, 165], center: [180, 175, 165], lane: [170, 165, 155], grip: 0.7, gripNG: 0.97, dirt: 1, bareOk: 1,   // gripNG (ADR 184, ?newgrip=1): dust on the road — the looseness moved to the SURFACE rows
      soil: [170, 122, 80], regions: ['dry', 'shore'], roads: ['freeway', 'rural', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'concrete', 'gravel', 'dirt', 'clay', 'sand'], apart: ['forest'], grow: 0.7, drift: 1,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
    // ⭐ BIOMES ARE PLACE, NEVER TIME OR WEATHER (owner, 2026-08-30: "Autumn should be based on time
    // of year, and snow should be determined by weather (affected by time of year) — any biome could
    // be snowy or autumn, and in some cases both"). Two rows died for this:
    //   · "Snow" became ALPINE — the cold PLACE stayed (family 'frozen' is a CLIMATE: precip turns to
    //     snow earlier in the year here, cover holds hardest — see FREEZE_AT/snowCoverAt), but the
    //     painted year-round white left the palette. This is high country in SUMMER: frost-pale scree
    //     and hardy turf. Winter whitens it through the same snow channel that whitens a pasture.
    //   · "Autumn" (leaf-litter country) was deleted outright — the Autumn SEASON already browns any
    //     biome's verge; a place that is one season forever fights the calendar. Its wet-leaf grip nuance moved to the season row (SEASONS gripMul).
    { id: 'alpine', name: "Alpine", family: 'frozen', grass: [136, 146, 130], road: [45, 48, 52], shoulder: [96, 98, 92], edge: [186, 188, 192], center: [205, 207, 212], lane: [195, 197, 202], grip: 0.88, dirt: 0, bareOk: 0,
      soil: [138, 134, 126], regions: ['highland', 'dry'], roads: ['rural', 'mountain', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'concrete', 'gravel', 'dirt'], apart: ['coastal'], grow: 0.6,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
    // Farmland: worked fields — a paler, drier green-gold than pasture, with dusty pale shoulders.
    // Full grip; this is the flat, fast, open one.
    { id: 'farmland', name: "Farmland", family: 'temperate', grass: [141, 152, 66], road: [52, 51, 49], shoulder: [104, 96, 70], edge: [102, 100, 92], center: [200, 200, 195], lane: [190, 190, 185], grip: 1.0, dirt: 0, bareOk: 0, fields: 1,
      soil: [140, 108, 64], regions: ['heartland', 'highland', 'dry', 'shore'], roads: ['freeway', 'rural', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'gravel', 'dirt', 'clay'], apart: [], grow: 0.8,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
    // Coastal: a road running along a shore. `water` names the colour of the open water and turns on
    // the per-side verge split — the two sides of this road are NOT the same place, which is the one
    // thing no other biome does. Salt-damp asphalt, so grip sits just under Grassland.
    // `waterFrac` is how much of the water side is open water rather than beach.
    // `snowHold` overrides the family default: salt air and a maritime winter mean a shore road
    // gets slush where an inland pasture gets a white field.
    { id: 'coastal', name: "Coastal", family: 'temperate', grass: [214, 200, 158], road: [58, 57, 56], shoulder: [198, 184, 146], edge: [104, 102, 94], center: [200, 200, 195], lane: [190, 190, 185], grip: 0.95, dirt: 0, bareOk: 0,
      water: [46, 106, 132], waterFrac: 0.62, snowHold: 0.4,
      soil: [186, 166, 128], regions: ['heartland', 'shore'], roads: ['freeway', 'rural', 'mountain', 'backroad'], surfaces: ['blacktop', 'aged', 'chipseal', 'concrete', 'gravel', 'sand'], apart: ['alpine'], grow: 0.8, drift: 0.6,
      meta: { tier: 'B', status: 'folded', adr: 46 } },
];
// Family predicates — the ONE place a behaviour maps to a family. Weather, slick and the verge
// all ask these, never an index.
export const isAridFamily = (t) => !!t && t.family === 'arid';
export const isFrozenFamily = (t) => !!t && t.family === 'frozen';
// ── COLD: does precipitation fall (and lie) frozen HERE, NOW? ────────────────────────────────────
// Family × TIME OF YEAR, never family alone (owner, 2026-08-30: snow is weather, affected by season,
// and ANY biome can catch it). The threshold is how deep into winter (SEASONS.winter, 0..1) a place
// has to be before its sky turns to snow: high country freezes from the first cold snap, a pasture
// waits for real winter, a desert only in its dead of night-of-the-year — but they ALL get there.
// A biome row may override with its own `freezeAt`. This predicate is what the flake renderer, the
// snowy slick table, the whiteout and snowCoverAt's accumulation all ask — so "is it snowing" can
// never disagree with "is it sticking".
export const FREEZE_AT = { frozen: 0.10, temperate: 0.55, arid: 0.85 };
export function coldAt(biome, seasonWinter) {
    if (!biome) return false;
    const at = biome.freezeAt != null ? biome.freezeAt : (FREEZE_AT[biome.family] ?? 2);
    return Math.max(0, Math.min(1, seasonWinter || 0)) >= at;
}

// ---- TIME OF YEAR ----------------------------------------------------------
// A season is TIME layered over the biomes, which are PLACE: the same Grassland browns in autumn and
// pales in winter. (The dedicated Autumn biome is GONE — 2026-08-30, see the roster note above: time
// may not be a place.) Season effects apply to the temperate family at strength and are damped
// elsewhere by the consumers.
//   verge      — per-channel offset added to the biome's grass TARGET (the crossfade eases into it,
//                exactly like the walked grassWarm/grassLum — they compose additively)
//   winter     — 0..1 "how much of deep winter is this", the ONE scalar snowCoverAt reads
//   gripMul    — × the biome's road grip (autumn 0.95: wet leaves — the nuance the deleted Autumn
//                BIOME carried; winter grip is weather's job via the snowy slick table, not this)
//   grassAmpMul/grassFineMul — ground-cover texture bias (winter sparse, spring thick)
//   precipMul/hazeMul/sandMul/windMul — weather-roll weights (winter wet+murky, summer dry+dusty)
// EVERY field is a plain number or a numeric array, which is what lets seasonForRace hand back a
// BLENDED row: nothing downstream can tell a lerped season from a table one.
export const SEASONS = [
    { name: 'Spring', verge: [-6, 9, -2], winter: 0.20, gripMul: 1.0, grassAmpMul: 1.12, grassFineMul: 1.03, precipMul: 1.3, hazeMul: 1.0, sandMul: 0.8, windMul: 1.1 },
    { name: 'Summer', verge: [10, 2, -9], winter: 0.00, gripMul: 1.0, grassAmpMul: 1.0, grassFineMul: 1.0, precipMul: 0.6, hazeMul: 0.8, sandMul: 1.25, windMul: 0.9 },
    { name: 'Autumn', verge: [14, -5, -10], winter: 0.15, gripMul: 0.95, grassAmpMul: 0.95, grassFineMul: 0.98, precipMul: 1.1, hazeMul: 1.25, sandMul: 0.9, windMul: 1.35 },
    { name: 'Winter', verge: [7, 7, 12], winter: 1.00, gripMul: 1.0, grassAmpMul: 0.72, grassFineMul: 0.96, precipMul: 1.35, hazeMul: 1.3, sandMul: 0.7, windMul: 1.2 },
];
// THE RACING SEASON IS A CALENDAR YEAR. The ten races walk summer → autumn → winter → spring, and
// the walk is FIXED, not rolled from the seed: an arc the player learns ("race 7 is the snow one")
// beats a per-game dice roll they can only observe. It also gives snow somewhere to live — see
// snowCoverAt, which turns this into settled ground rather than a weather event.
export const SEASON_ORDER = [1, 2, 3, 0];   // indices into SEASONS: Summer, Autumn, Winter, Spring
export const SEASON_RACES = 10;             // the rivals season / LAW career length the arc is sized for
// Where in the year race N sits, as a position along SEASON_ORDER (0 .. SEASON_ORDER.length-1).
// THREE intervals across ten races, not four — the year must not wrap back into summer on race 10.
// Anchors land exactly: race 1 = Summer, 4 = Autumn, 7 = Winter, 10 = Spring.
export function seasonPhase(raceNumber, races = SEASON_RACES) {
    const span = Math.max(2, races | 0) - 1;
    const r = Math.max(1, Math.min(races, raceNumber | 0)); // endless/cruise raceNumber is unbounded — park it at the end of the year, never wrap
    return (SEASON_ORDER.length - 1) * (r - 1) / span;
}
// The season for a race — a BLEND of the two adjacent calendar rows, so no field steps at a
// boundary. `forceIdx` pins a pure season (the Road Lab's picker).
export function seasonForRace(raceNumber, forceIdx = -1, races = SEASON_RACES) {
    if (forceIdx >= 0 && forceIdx < SEASONS.length) return SEASONS[forceIdx];
    const x = seasonPhase(raceNumber, races);
    const i = Math.min(SEASON_ORDER.length - 2, Math.floor(x));
    const a = SEASONS[SEASON_ORDER[i]], b = SEASONS[SEASON_ORDER[i + 1]];
    let f = x - i;
    if (f <= 0) return a;
    if (f >= 1) return b;
    f = f * f * (3 - 2 * f);                 // smoothstep: the race either side of an anchor still reads as that season
    return blendSeason(a, b, f);
}
// Lerp every numeric field of two season rows. Kept separate + exported so the tests can assert
// that a blend of two in-bounds rows is itself in bounds (blending must never invent a value the
// table would have rejected).
export function blendSeason(a, b, f) {
    const mix = (p, q) => p + (q - p) * f;
    return {
        name: f < 0.5 ? a.name : b.name,     // display only — nothing branches on it
        verge: [mix(a.verge[0], b.verge[0]), mix(a.verge[1], b.verge[1]), mix(a.verge[2], b.verge[2])],
        winter: mix(a.winter, b.winter), gripMul: mix(a.gripMul ?? 1, b.gripMul ?? 1),
        grassAmpMul: mix(a.grassAmpMul, b.grassAmpMul), grassFineMul: mix(a.grassFineMul, b.grassFineMul),
        precipMul: mix(a.precipMul, b.precipMul), hazeMul: mix(a.hazeMul, b.hazeMul),
        sandMul: mix(a.sandMul, b.sandMul), windMul: mix(a.windMul, b.windMul),
    };
}
export const THEME_HOLD_MIN = 30000;
export const THEME_HOLD_MAX = 70000;
export const THEME_TRANSITION_RATE = 0.0005;
export const THEME_KEYS = ['grass', 'road', 'shoulder', 'edge', 'center', 'lane'];

// ============================================================================
// Road CONDITIONS — coordination measures (ADR 027). Each output several axes touch has
// ONE writer that combines by cap/floor (never alpha-sum), mirroring the lighting darkness
// `Math.max` (game.js darkTarget). Pure + deterministic → node-tested. Tune live in the Road
// Lab, then bake winners as these defaults.
// ============================================================================
export const SLICK_MAX = 0.5;       // a fully-slick surface removes up to this fraction of grip
export const TRACTION_FLOOR = 0.35; // ...but the coordinated biome×slick surface grip never drops below this (always drivable)

// Slick (0..1) from the LIVE weather levels + biome: rain→wet, snow→packed (slickest), sand→loose.
// Max-combined (coordinated like darkness) so conditions never SUM into an impossible surface.
export function slickFromWeather(precipLevel, sandLevel, snowy) {
    const p = Math.max(0, Math.min(3, precipLevel | 0)), s = Math.max(0, Math.min(3, sandLevel | 0));
    const precipSlick = p === 0 ? 0 : (snowy ? [0, 0.60, 0.80, 1.0] : [0, 0.42, 0.66, 0.85])[p];
    const sandSlick = s === 0 ? 0 : [0, 0.28, 0.42, 0.55][s];
    return Math.max(precipSlick, sandSlick);
}
// Traction MEASURE — the coordinated surface grip = biome grip × the slick factor, FLOORED so the car stays
// controllable however bad the weather. This one value is what the physics AND the lab meter read.
export function traction(biomeGrip, slick) {
    return Math.max(TRACTION_FLOOR, biomeGrip * (1 - Math.max(0, Math.min(1, slick)) * SLICK_MAX));
}
// ADR 184 (?newgrip=1): the same measure with the SURFACE in it — `surfGrip` the row's dry surface grip, `wet` how hard
// slick bites that surface (mud and clay more, damp sand less). surfGrip 1, wet 1 is traction() exactly.
export function tractionSurf(biomeGrip, surfGrip, wet, slick) {
    return traction(biomeGrip * surfGrip, Math.max(0, slick) * wet);
}
// How much of the engine (drive) or the brakes a surface of grip `g` can put down: all of it above `need`, in
// proportion below. ADR 184.
export const lonGrip = (g, need) => Math.min(1, g / need);

// ---- SETTLED SNOW ----------------------------------------------------------------------------
// Snow used to be modelled purely as WEATHER: the verge whitened because flakes were falling, and
// went straight back to bare the moment they stopped. That gets it backwards. Snow on the ground is
// a property of PLACE × TIME OF YEAR that changes over days; snow in the air is a property of this
// afternoon. A snowfield is white in July; a pasture is white only in deep winter; a desert never
// is — and none of that depends on the current precip level.
//
// How well a ground holds snow. Family default (ADR 046: behaviour comes from the row's family,
// never from an index or a display name); a biome row may override with its own `snowHold` when it
// genuinely differs — a salt-damp shore holds less than an inland pasture.
export const SNOW_HOLD = { frozen: 1, temperate: 0.7, arid: 0.25 }; // arid 0 → 0.25 (2026-08-30): "any biome could be snowy" — a desert's dead-of-winter dusting is real, and FREEZE_AT.arid 0.85 already keeps it to the deepest weeks of the year
export const SNOW_FALL_TOP = 0.35;      // how much of the REMAINING headroom a full-blast snowfall adds
export function snowHoldOf(biome) {
    if (!biome) return 0;
    return biome.snowHold != null ? biome.snowHold : (SNOW_HOLD[biome.family] ?? 0);
}
// Settled snow cover, 0..1 — a property of PLACE × TIME OF YEAR × the sky (owner, 2026-08-30: snow
// is weather, affected by season, and any biome can carry it). The seasonal bed is hold × winter —
// a frozen-family place runs an ACCELERATED winter (min(1, 2w): high country whitens from the first
// cold snap and is fully under by half-winter) — and fresh fall then tops up a fraction of what is
// still bare. Ground that cannot hold snow stays near 0 however hard it snows.
// ⚠ THE JULY-WHITE FLOOR IS GONE (SNOW_FLOOR_FROZEN, deleted 2026-08-30). "A snowfield is white in
// July" was the old rationale — but that made snow a property of the PLACE ALONE, which is exactly
// the modelling the owner retired. An alpine summer is scree and hardy turf (the biome's own
// palette); its winter is white because winter puts it there.
// ⚠ The top-up asks coldAt, NOT precipLevel alone. `precipLevel` is precipitation, and in warm air
// it falls as RAIN — reading it raw laid snow on a rainy summer pasture (the original trap). It now
// also accumulates on a deep-winter PASTURE, because there the sky genuinely snows — the gate is
// the shared cold predicate, so lying and falling can never disagree.
export function snowCoverAt(biome, seasonWinter, precipLevel = 0) {
    const hold = snowHoldOf(biome);
    if (hold <= 0) return 0;
    const w = Math.max(0, Math.min(1, seasonWinter || 0));
    const bed = hold * (isFrozenFamily(biome) ? Math.min(1, w * 2) : w);
    const fall = coldAt(biome, w) ? hold * SNOW_FALL_TOP * (Math.max(0, Math.min(3, precipLevel | 0)) / 3) : 0;
    return Math.max(0, Math.min(1, bed + fall * (1 - bed)));
}

// ============================================================================
// WEATHER ARCS — weather that comes and goes, within a race and across races
// ============================================================================
// Weather used to be ONE roll that held for a whole race and was thrown away at the finish line.
// That makes the sky a per-race label rather than something happening to you: it is raining for
// exactly as long as the race lasts, and the next race's sky has no memory of the last one's.
//
// An arc replaces the single roll with a small schedule: a STARTING state plus up to two FRONTS,
// each of which moves the weather to a new state across a span you DRIVE THROUGH. Combined with
// the end-of-race carry (game.js `state.wxCarry`), a season reads as continuous weather — you
// finish in the rain, you start in the rain, and somewhere in the next race it blows over.
//
// FOUR PROPERTIES MAKE THIS SAFE, and each one is load-bearing:
//
//  1. FRONTS ARE FRACTIONS OF THE RACE (`at`/`span` in 0..1), not absolute rows. The race length
//     (`checkpointTarget`) is not known when the roll happens, and fractions mean one arc works
//     for a 3-mile race, an endless run and a law shift alike. The stepper converts to the live
//     position; you reach the rain sooner by driving faster, which is the believable reading.
//  2. THE ROLL DRAWS A FIXED VECTOR. `WX_ARC_DRAWS` numbers come off the stream every time,
//     whatever the outcome — so a wetter seed cannot shift the draw position of everything rolled
//     after it. The old roll took 1..4 draws depending on its own results, which quietly coupled
//     rival names to the weather.
//  3. NOTHING HERE IS RANDOM AFTER THE ROLL. `wxLevelsAt` is a pure function of (arc, f), so the
//     sim can evaluate it every step with zero draws — which is what keeps races reproducible and
//     replays honest (see the rng.fx contract below).
//  4. LEVELS WALK ONE STEP AT A TIME. Rounding a smoothstep means a 0→3 front passes through 1
//     and 2 rather than jumping, so every change `state.slick` sees is a single level and its own
//     ease absorbs it. A front is felt as weather arriving, never as a switch being thrown.
//
// WHAT IS DELIBERATELY *NOT* HERE: the biome. A race always opens in ROAD_THEMES[0] and drifts,
// so at roll time there is no honest answer to "is this a snow race". There does not need to be:
// precip is a LEVEL and the biome decides its FORM at render time (rain in a pasture, snow in a
// snowfield — the existing crossing at updateWeather). Only the two genuinely arid-specific
// things ask about place, and both are handled by the caller: `whiteoutHaze` takes the LIVE
// biome, and blowing sand only ever arrives as a carry from the desert you just left.
export const WX_ARC_DRAWS = 16;      // fixed draw count — see property 2
export const WX_FRONT_SPAN_MIN = 0.09, WX_FRONT_SPAN_MAX = 0.19;  // ≈9–19% of a race (~8–17 s)
export const WX_FRONT_GAP = 0.04;    // clear road between two fronts, so they read as two events

// The precip ladder, unchanged from the pre-arc roll so the FEEL of a wet season is preserved: a
// season weight > 1 stretches the draw PAST the clear band (more storms), it never forces one.
function _wxPrecipFrom(r, mul) {
    const x = r * (mul || 1);
    return x < 0.55 ? 0 : (x < 0.75 ? 1 : (x < 0.9 ? 2 : 3));
}
// Build one internally-coherent weather state. Haze and wind are DERIVED from precip rather than
// rolled independently, because that is what makes a state believable: heavy rain brings some
// murk and some wind, a still clear day occasionally brings murk on its own, and wind with
// nothing in the air to show it is just an invisible sideways shove.
//
// `want` has THREE settings, and the third one matters: `undefined` lets the ladder decide (what a
// STARTING sky does — it may be anything the season makes likely), while `true`/`false` force the
// direction a FRONT is heading. Collapsing that to a boolean made every unforced roll come back
// clear, so no race could ever start wet on its own.
function _wxState(dP, dH, dW, season, want) {
    let p = _wxPrecipFrom(dP, season && season.precipMul);
    // A front that means to bring weather always brings some. Re-map the SAME draw through a
    // decorrelating multiply rather than spending another one — the draw count is fixed, and
    // reusing the number the ladder already rejected would bias every forced front to level 1.
    if (want === true && p === 0) { const q = (dP * 7.3) % 1; p = q < 0.55 ? 1 : (q < 0.87 ? 2 : 3); }
    if (want === false) p = 0;
    let h = 0;
    if (p >= 2 && dH < 0.5 * (season ? season.hazeMul : 1)) h = 1;
    else if (p === 0 && dH < 0.12 * (season ? season.hazeMul : 1)) h = 1; // a still, murky day with no rain at all — autumn's speciality
    let w = 0;
    if (p > 0) { const wr = dW * (season ? season.windMul : 1); w = wr < 0.5 ? 0 : (wr < 0.78 ? 1 : (wr < 0.93 ? 2 : 3)); }
    return { p, h, s: 0, w };
}
const _wxWet = (st) => !!st && (st.p > 0 || st.h > 0 || st.s > 0);
const _wxClamp3 = (v) => Math.max(0, Math.min(3, v | 0));

// SNOW'S WHITEOUT, asked of the LIVE biome instead of decided at roll time. Coordinated by MAX
// with the arc's own haze (the ADR 027 rule: one output, one writer, combined by cap — never
// summed), so drifting into a snowfield mid-race thickens the air and drifting out of it thins
// it again. The old roll answered this from whichever biome the PREVIOUS race happened to end in.
export function whiteoutHaze(precipLevel, snowy) {
    return snowy ? _wxClamp3(precipLevel) : 0;
}

// Roll a race's arc. `rand` is the caller's stream (rng.race), `season` a SEASONS row (or a
// blended one — every field is numeric, which is exactly why a blend can stand in for a row),
// `carry` the previous race's ending state or null, `fronted` false for cruise/endless (which
// keep a single static state — a meditation drive should not be interrupted by a squall).
export function rollWeatherArc(rand, season, carry, raceNumber, fronted = true) {
    const d = new Array(WX_ARC_DRAWS);
    for (let i = 0; i < WX_ARC_DRAWS; i++) d[i] = rand();   // FIXED count, drawn up front — property 2
    const race1 = (raceNumber | 0) <= 1 && !carry;
    // START: continue the sky we finished under, or roll a fresh one. Race 1 of a fresh game opens
    // clear — the first race is where a player learns what normal looks like.
    const start = race1 ? { p: 0, h: 0, s: 0, w: 0 }
        : carry ? { p: _wxClamp3(carry.p), h: _wxClamp3(carry.h), s: _wxClamp3(carry.s), w: _wxClamp3(carry.w) }
            : _wxState(d[1], d[2], d[3], season);   // no `want` — a fresh sky is whatever the season makes likely
    const side = carry && (carry.side === -1 || carry.side === 1) ? carry.side : (d[0] < 0.5 ? -1 : 1);
    const fronts = [];
    if (fronted) {
        // BLOWING SAND is the one axis that cannot be rolled fresh: it belongs to the desert, and a
        // race opens in a pasture. It arrives only as a carry — dust still in the air from the
        // country you just left — and it always gets a front that clears it, in the first half, so
        // the sand you drove out of visibly falls out of the sky behind you.
        const sandy = start.s > 0;
        if (sandy) {
            const at = 0.12 + d[15] * 0.26;
            fronts.push({ at, span: WX_FRONT_SPAN_MIN + d[6] * (WX_FRONT_SPAN_MAX - WX_FRONT_SPAN_MIN),
                to: { p: start.p, h: start.h > 0 ? 1 : 0, s: 0, w: start.w } });
        }
        // A front should CHANGE the sky — an arc whose fronts land on the state already showing is
        // a non-event. So the first one always heads the opposite way from where the race opens
        // (wet opening clears, clear opening turns), and a second front turns it back again.
        const nWant = race1 ? (d[4] < 0.30 ? 1 : 0)        // race 1: usually stays clear, sometimes gets one mild turn late
            : (d[4] < 0.24 ? 0 : d[4] < 0.78 ? 1 : 2);
        let wantWet = !_wxWet(start);
        let after = sandy ? fronts[0].at + fronts[0].span + WX_FRONT_GAP : 0;
        for (let i = 0; i < nWant; i++) {
            const b = 5 + i * 5;                            // per-front draw block: at, span, precip, haze, wind
            const span = WX_FRONT_SPAN_MIN + d[b + 1] * (WX_FRONT_SPAN_MAX - WX_FRONT_SPAN_MIN);
            // Fronts are placed in the room that is left, in order, and never overlap: two weather
            // systems crossfading through each other is not a thing you can read from a car.
            const lo = Math.max(after, race1 ? 0.55 : 0.10);
            const hi = 1 - span - 0.04;
            if (lo > hi) break;
            const at = lo + d[b] * (hi - lo);
            const to = _wxState(d[b + 2], d[b + 3], d[b + 4], season, wantWet);
            if (race1) { to.p = Math.min(1, to.p); to.w = Math.min(1, to.w); } // race 1's weather never gets heavy
            fronts.push({ at, span, to });
            after = at + span + WX_FRONT_GAP;
            wantWet = !wantWet;
        }
    }
    return { start, fronts, side };
}

// The weather at position `f` (0..1 through the race). Pure, allocation-light, zero draws — the
// sim calls it every step. Rounding the smoothstep is what walks levels one at a time (property 4).
export function wxLevelsAt(arc, f) {
    if (!arc) return null;
    const x = Math.max(0, Math.min(1, f || 0));
    let cur = arc.start;
    for (let i = 0; i < arc.fronts.length; i++) {
        const fr = arc.fronts[i];
        if (x <= fr.at) break;                       // not reached yet — the road ahead still holds `cur`
        if (x >= fr.at + fr.span) { cur = fr.to; continue; }   // fully passed through
        let t = (x - fr.at) / fr.span;
        t = t * t * (3 - 2 * t);
        return { p: Math.round(cur.p + (fr.to.p - cur.p) * t), h: Math.round(cur.h + (fr.to.h - cur.h) * t),
                 s: Math.round(cur.s + (fr.to.s - cur.s) * t), w: Math.round(cur.w + (fr.to.w - cur.w) * t) };
    }
    return { p: cur.p, h: cur.h, s: cur.s, w: cur.w };
}

// The slickest this arc can ever get. The race's corners are sized to THIS, not to the weather at
// the line — a race that turns icy at half distance must never have been handed corners that only
// a dry road could hold (the speed-matched-roads contract). Endpoints bound it because
// slickFromWeather is monotonic in both levels and every in-front state lies between two of them.
export function wxArcWorstSlick(arc, snowy) {
    if (!arc) return 0;
    let worst = slickFromWeather(arc.start.p, arc.start.s, snowy);
    for (let i = 0; i < arc.fronts.length; i++) {
        const t = arc.fronts[i].to;
        const v = slickFromWeather(t.p, t.s, snowy);
        if (v > worst) worst = v;
    }
    return worst;
}

// ============================================================================
// ROAD TRIP — THE SUITE (stages)
// ============================================================================
// Past the opening journey (calm → questions → the psychedelic peak → back to earth, all of which
// is a fixed prelude owned by game.js and NOT touched here), the drive stops being over. It becomes
// a suite: one STAGE per DAY, forever.
//
// THE SUN IS THE STAGE CLOCK. A stage opens at midday on ordinary road, swells through the
// afternoon, is at FULL by nightfall and HOLDS all the way through the night, then releases across
// dawn and is gone by mid-morning. That is the whole boundary design: you never see a stage begin,
// you see an afternoon turning strange, and you come out of it with the sunrise. The calm morning
// before the next midday is the seam.
//
// Keying the envelope to the day PHASE rather than to a stage timer is what buys that for free —
// the marks below ARE the lighting's marks, so "at full by nightfall" is true by construction
// instead of by two tables that happen to agree.
// (A sun-vector measure lived here — one direction and length for every shadow, damped by the season
// so a winter sun stayed low. It drove the car shadows and, briefly, a bridge's cast shadow. Both were
// judged from the showcase and REJECTED, so it is deleted rather than left dormant: a coordination
// measure with no consumers is just a second thing to keep in sync. It is in the history if wanted.)

export const DUSK_START = 0.28;     // day → dusk: the stage reaches full here
export const NIGHT_START = 0.40;    // full dark begins (the stage is already at full)
export const DAWN_START = 0.60;     // night → dawn: the stage begins to let go
export const DAY_START = 0.72;      // dawn → day
export const TWILIGHT = 0.12;       // dusk/dawn transition width, both ends
export const STAGE_CLEAR = 0.80;    // …and the release finishes a little past sunrise, not at it
const _sstep = (x) => x * x * (3 - 2 * x);                                 // smoothstep — no corner at either end
// A stage's presence, 0..1, from a day-cycle phase. Fractional part only: the phase counts days.
export function stageEnvelope(phase) {
    const p = phase - Math.floor(phase);
    if (p < DUSK_START) return _sstep(p / DUSK_START);                     // afternoon: the swell
    if (p < DAWN_START) return 1;                                          // dusk + the whole night: full
    if (p < STAGE_CLEAR) return 1 - _sstep((p - DAWN_START) / (STAGE_CLEAR - DAWN_START)); // dawn: the release
    return 0;                                                              // morning: ordinary road (the seam)
}

// THE FINALE'S SECOND ACT. The finale has a shape the other stages don't: it spends the first half of
// its night COMBINING every stage at once — that is just `stageEnvelope` doing its usual job across
// all the channels — and then, deep in the night, it BREAKS, and starts driving values the simulation
// does not allow. This is that second envelope: flat zero through the whole combination, rising from
// FINALE_BREAK to the last of the dark, then let go on the same dawn release as everything else, so
// the morning is ordinary road exactly like every other stage's morning.
// It is deliberately a SEPARATE curve rather than "the top half of the first": the combination has to
// be allowed to sit at full and be looked at for a while before anything starts tearing.
export const FINALE_BREAK = 0.44;   // ~half way through the dark — the combination has had the first half
export function finaleBreak(phase) {
    const p = phase - Math.floor(phase);
    if (p < FINALE_BREAK) return 0;                                        // the combination, undisturbed
    if (p < DAWN_START) return _sstep((p - FINALE_BREAK) / (DAWN_START - FINALE_BREAK)); // the break, escalating into the last of the night
    if (p < STAGE_CLEAR) return 1 - _sstep((p - DAWN_START) / (STAGE_CLEAR - DAWN_START)); // …and down with the sun, like everything else
    return 0;
}

// The stages. `ch` is the CHANNELS this stage pushes, each a 0..1 target reached at full presence;
// game.js owns what a channel does to the world. A stage that pushed nothing would be a day of
// ordinary road, which is the seam's job, so every row must push something.
//   weird  — the psychedelic axis the prelude's peak uses (curve wildness, hue rotation, the trip
//            extremes, the car bend). Every stage gets a FLOOR of it so the whole suite still reads
//            as the same drive; only `letting-go` opens it all the way.
//   wonder — cars are the wrong sizes, small and enormous
//   marks  — the road markings stop obeying their rules, grow, shrink and change in place
//   warp   — the picture itself bends (a displacement field over the whole world)
//   echo   — a ghost of the world, doubled and offset behind itself
//   chaos  — the FINALE's first act: every dial in the game driven in random directions at once
//   beyond — the FINALE's second act: the same dials driven past the values the simulation allows
// `pool` names the phrase pool game.js speaks from while the stage is up.
// `finale: true` marks the capstone — see stagePlan.
// THE ORIGINAL TRIPPY DAY IS THE SUITE'S BASELINE, not one night in five. The thing the mode has
// always been is the road itself turning colour and getting very curvy; the stages are ideas laid ON
// TOP of that, not replacements for it. So every stage carries this much `weird` — the palette blends
// this far toward the hue-rotated spectrum and the curve amplitudes lerp this far up — and its own
// channel is the extra.
// ⚠ It must stay UNDER 0.6, which is where `psy` starts (stepCruiseGenome). Past that every ordinary
// night gets the full psychedelic climax — the car bend, the rainbow markings, the works — and the
// finale stops being the crescendo. Just under is exactly the "a bit trippy, as it originally was"
// the drive is supposed to spend its nights at.
export const STAGE_WEIRD_FLOOR = 0.55;
// EVERY ORDINARY STAGE IS "A BIT" OF ONE THING. The drive opens normal, turns a little strange as the
// day goes, and is ordinary road again by the next morning — the same shape the prelude's trippy day
// has always had, repeated with a different subject each time. Only the finale is grand. So each row
// below owns ONE idea at a moderate strength; piling three channels onto one stage (the first cut put
// the doubling and the bending on top of the markings) makes an ordinary night look like a small
// finale and leaves the real one nowhere to go.
export const CRUISE_STAGES = [
    { key: 'wonder', name: 'wrong sizes', ch: { wonder: 1 }, pool: 'WONDER' },
    { key: 'marks', name: 'the road writes', ch: { marks: 1 }, pool: 'MARKS' },
    { key: 'double', name: 'the world doubles', ch: { echo: 1, warp: 0.5 }, pool: 'DOUBLE' },
    { key: 'trip', name: 'the letting go, again', ch: { weird: 1 }, pool: 'PEAK' },
    // THE FINALE — the night the whole suite has been building toward, and the only stage with two
    // acts. It opens by turning EVERY OTHER STAGE ON AT ONCE, all at full: the wrong sizes and the
    // writing road and the psychedelic peak and the bent, doubled picture, together. Then, half way
    // through the dark, it BREAKS (finaleBreak) and starts driving those same dials past the values
    // the simulation allows at all — many times beyond anything another stage reaches. It comes back
    // down the way every stage does, across dawn, and then the suite starts over.
    // It is NOT in the shuffle: it always plays last, after you have been shown everything else.
    { key: 'finale', name: 'everything at once', finale: true,
      ch: { chaos: 1, weird: 1, marks: 1, wonder: 1, warp: 1, echo: 1 }, pool: 'FINALE' },
];

// Which stage each day runs. A SHUFFLE BAG with a fixed capstone, not a per-day roll: every ordinary
// stage plays once before any plays twice (so a long drive can't hand you the same night three times
// while never showing you one at all), and THE FINALE always closes the bag — it earns its place by
// coming after you have seen everything else, and a shuffled finale would land on night two.
// Refills are re-shuffled and the seam between two bags is fixed up, so a stage never lands
// back-to-back across a refill either. Deterministic from the world seed: same drive, same suite.
export function stagePlan(seed, days, roster = CRUISE_STAGES) {
    const out = [];
    if (!roster.length || days <= 0) return out;
    const shuffled = [], capstones = [];
    roster.forEach((s, i) => (s.finale ? capstones : shuffled).push(i));
    // A roster of nothing but finales still has to produce a plan (and terminate).
    const bagIdx = shuffled.length ? shuffled : capstones, tail = shuffled.length ? capstones : [];
    const n = bagIdx.length;
    for (let pass = 0; out.length < days; pass++) {
        const bag = bagIdx.slice();
        for (let i = n - 1; i > 0; i--) {                 // Fisher-Yates off the hash, one draw per swap
            const j = (hash01(i, seed, 0x57a6e + pass * 0x9e37) * (i + 1)) | 0;
            const t = bag[i]; bag[i] = bag[j]; bag[j] = t;
        }
        // Don't repeat across the refill seam. With a capstone the previous bag ended on the finale,
        // so this only bites on a finale-less roster — but it must still hold there. Swapping with
        // the SECOND slot (not a re-shuffle) terminates and keeps every stage in the bag exactly once.
        if (n > 1 && out.length && bag[0] === out[out.length - 1]) { const t = bag[0]; bag[0] = bag[1]; bag[1] = t; }
        for (const i of bag) { if (out.length >= days) return out; out.push(i); }
        for (const i of tail) { if (out.length >= days) return out; out.push(i); }
    }
    return out;
}

export const ROAD_PATTERNS = [
    { lanes: 2, edge: true, div: { period: 80, duty: 45, w: 2 } },
    { lanes: 3, edge: true, div: { period: 60, duty: 30, w: 2 } },
    { lanes: 2, edge: true, div: null },
    { lanes: 3, edge: true, div: { period: 100, duty: 60, w: 3 } },
    { lanes: 2, edge: false, div: null },
    { lanes: 2, edge: true, div: { period: 40, duty: 25, w: 2 } },
    { lanes: 2, edge: true, div: { period: 16, duty: 4, w: 2 } },
    { lanes: 2, edge: true, div: { period: 80, duty: 35, w: 2, blend: 0.6 } },
    { lanes: 4, edge: true, div: { period: 60, duty: 35, w: 3 } },
    { lanes: 2, edge: true, div: { period: 120, duty: 50, w: 2, blend: 0.15 } },
    { lanes: 3, edge: true, div: { period: 60, duty: 35, w: 3, blend: 0.3 } },
    { lanes: 2, edge: true, div: { period: 80, duty: 45, w: 2, blend: 0.4 } },
];
export const PATTERN_NAMES = [
    "Standard", "Highway", "Rural", "Freeway", "Unmarked", "Urban",
    "Dotted", "Faded", "Bold", "Country", "Race", "Minimal",
];
export const PATTERN_HOLD_MIN = 3000;
export const PATTERN_HOLD_MAX = 8000;

export function patternHw(p) { return Math.max(2, ROAD_PATTERNS[p].lanes) * LANE_WIDTH / 2; } // floor at 2 lanes so passing is always possible

// ---------- Car (geometry + tuning; color is renderer-specific) ---------

// Car body colors (renderers may convert to k.rgb / 0xRRGGBB). Index 0 (blue) is
// the PLAYER's permanent paint — no other car ever wears it, so blue always reads
// as "that's me". Indices 1+ are a rainbow spread (blue omitted) shared by traffic
// and rivals; a full 6-rival field draws one distinct hue each. Renderers bake one
// sprite per entry (see bakeCarTextures), so adding a color here just works.
export const CAR_COLORS = [
    [70, 130, 210],   // 0: Blue   — PLAYER ONLY
    [215, 45, 35],    // 1: Red
    [235, 125, 25],   // 2: Orange
    [240, 205, 45],   // 3: Yellow
    [70, 180, 70],    // 4: Green
    [150, 80, 205],   // 5: Purple
    [225, 75, 155],   // 6: Pink
];
// The same hues as WORDS — index-aligned with CAR_COLORS, so a car's colour is sayable in code, logs and
// conversation ("the yellow car"). This is the CANONICAL INTERNAL HANDLE for a rival: THE CAST's display
// names are placeholders that may be rewritten at any time, but the colour (and its rank) never moves.
// Never key logic on a rival's `name` — key on `rv.slot` (this vocabulary) or `rv.rank`.
export const CAR_COLOR_NAMES = ['blue', 'red', 'orange', 'yellow', 'green', 'purple', 'pink'];

export const BASE_CAR = {
    name: "Car",
    // Steering responsiveness — used by effectiveTurnRate. Was 1.6 + +0.3
    // per "Steering" upgrade level; with that upgrade replaced by Grip,
    // turn rate is now constant at the previously-max-upgraded value so
    // every car feels equally responsive.
    turnRate: 2.5,
    maxAngle: 0.45,
    grip: 6,            // lateral catch-up base; effectiveGrip carries a ×1.9 feel mult (steerTune.gripMul, ADR 028) → ~0.19s track time
    mass: 2.2,
    // PUNCH PASS (2026-08-01). The old numbers (accel 22 / brake 28) were an honest basic
    // compact — and read as limp: the throttle took eight seconds to matter and the brake
    // couldn't shorten a gap. This is a stock-car game, so the car gets a stock car's motor
    // and race pads. Acceleration is TAPERED in game.js against a CLAMPED headroom:
    //   a(v) = c.accel × min(1, pedalTune.taperK × (1 − v / v_max)) × throttle
    // Full force off the line and through the launch zone, then the same asymptotic fade to
    // the cap — punchy where you feel it, still draggy in the last few mph. Measured IN GAME at
    // race 1 (taperK 1.5, undamaged, clean air, empty road): 0–30 mph 1.92 s, 0–60 mph 4.63 s,
    // 0–80 mph 9.17 s. Was 3.03 / 8.28 / 17.25 on the old numbers.
    //   brake 50 → 88–0 mph in 160/50 = 3.2 s, 60–0 in 2.2 s (≈1.26 g — race pads, an anchor).
    //   Measured 80–0 in 2.87 s at a steady 50 units/s of retardation.
    // ⚠ `accel` is SHARED — rivals, chasers and perps all accelerate on `c.accel` (one spec
    //   engine for the whole field), so this quickens them out of corners too. They do NOT get
    //   taperK: that lives in the player's formula alone, and is the player's edge.
    //   `brake` is PLAYER-ONLY (the AI brakes on rivalTune.brake = 120).
    // ⚠ brake is deliberately under BRAKE_INSTAB_OFFSET (60): braking on tarmac can never trip
    //   the heading-instability path by itself. Stacked with grass drag (25) it does exceed it —
    //   standing on the brakes off-road goes loose, which is correct.
    accel: 28,
    brake: 50,
    // maxSpeed 160 → 160 * 0.5514 = 88.22 mph → HUD reads "88 MPH" rounded.
    // Was 340 (≈187 mph) before the 2026-05-29 calibration.
    maxSpeed: 160,
    w: 36, h: 56,
};
export function car() { return BASE_CAR; }
export const WHEEL_OFFSETS = [
    { ox: -BASE_CAR.w / 2, oy: -BASE_CAR.h / 2 + 11 },
    { ox:  BASE_CAR.w / 2, oy: -BASE_CAR.h / 2 + 11 },
    { ox: -BASE_CAR.w / 2, oy:  BASE_CAR.h / 2 - 9 },
    { ox:  BASE_CAR.w / 2, oy:  BASE_CAR.h / 2 - 9 },
];

// ---------- Traffic (same-direction cars; believability prototype) -------
// Other cars share the road, each with its OWN forward speed, so they scroll by
// the RELATIVE speed (player − car) and must recycle off both ends. Sizes reuse
// the car footprint. Tuning values are starting points — eyeball + adjust.
export const TRAFFIC_SIZE_W = BASE_CAR.w;          // 36 — AABB footprint
export const TRAFFIC_SIZE_H = BASE_CAR.h;          // 56
export const TRAFFIC_SPAWN_MIN = 1000;             // scroll-px between spawns (base; tightened by difficulty)
export const TRAFFIC_SPAWN_MAX = 2400;
export const TRAFFIC_SPEED_MIN_FRAC = 0.35;        // tc.speed as a fraction of player maxSpeed
export const TRAFFIC_SPEED_MAX_FRAC = 0.78;        // < ~0.85 so a maxed player still overtakes
export const TRAFFIC_MAX_ACTIVE = 4;               // hard cap on cars on the road at once (kept deliberately sparse)
// Don't spawn where the road is too narrow — i.e. BELOW a 2-lane road. A clean
// 2-lane road's halfwidth is EXACTLY LANE_WIDTH, so gating at LANE_WIDTH made
// edge noise (±2px) flunk ~half of all spawn attempts on 2-lane stretches —
// traffic looked broken-sparse there. 0.92× keeps the intent (no spawns on
// sub-2-lane transitions) while letting nominal 2-lane roads spawn reliably.
export const TRAFFIC_MIN_ROAD_HW = LANE_WIDTH * 0.92;
export const TRAFFIC_DENSITY_CAP = 6;              // difficultyScore past this adds no more cars
export const TRAFFIC_HIT_DAMAGE = 0.35;            // damage of a hard slam (closing ≥ TRAFFIC_HIT_REF_FRAC·maxSpeed); quadratic falloff below, so low-speed taps barely scratch
export const TRAFFIC_HIT_REF_FRAC = 0.6;           // closing speed (fraction of maxSpeed) that counts as a "full" slam — sets the damage curve's reference
export const TRAFFIC_LANE_CD_MIN = 2.5;            // s between a car's lane-change decisions
export const TRAFFIC_LANE_CD_MAX = 6.5;
export const TRAFFIC_BOXED_RETRY_MIN = 0.6;        // s before a BLOCKED car boxed in on both sides re-checks the lanes
export const TRAFFIC_BOXED_RETRY_MAX = 1.2;        //   (short vs the full LANE_CD roll — it pounces when a gap opens)
export const TRAFFIC_PASS_MIN_ADV = 8;             // speed advantage over the car ahead needed before a blocked car pulls out to pass —
                                                   // near-equal speeds would ride side-by-side for ~a minute (rel. px/s = 3×Δspeed),
                                                   // building a two-wide rolling roadblock that walls in everything behind it
export const TRAFFIC_LANE_SAFE = 100;              // y-clearance needed in the target lane before changing
export const TRAFFIC_RANDOM_CHANGE = 0.3;          // chance an unblocked car wanders a lane on a decision
export const TRAFFIC_SIGNAL_TIME = 1.2;            // s the signal blinks BEFORE the car starts crossing
export const TRAFFIC_BLINK_HALF = 0.3;             // blinker on-duration (full blink cycle = 2×)
// How fast a car's rendered x eases toward its target lane position (centerline +
// laneOffset). Snapping x to the curving centerline every frame made cars track the
// road "down to the pixel" — robotic. A short lag (τ ≈ 1/rate ≈ 0.13s) rounds off the
// curve-rigidity AND the per-row round(tc.y) quantization jitter, reading as a driver
// settling into the lane. Kept high enough that the curve trail stays well under a lane
// and the hard road clamp still prevents any wander onto the shoulder. Lower = smoother.

// ---------- Stateless helpers -------------------------------------------

export function filterInPlace(arr, pred) {
    let w = 0;
    for (let r = 0; r < arr.length; r++) {
        if (pred(arr[r])) arr[w++] = arr[r];
    }
    arr.length = w;
}

// Frame-rate-independent smoothing factors. The whole codebase was tuned at
// 60fps with per-frame patterns like `x += (target - x) * Math.min(1, k * dt)`
// and `x += (target - x) * f` — both converge FASTER per wall-second at higher
// frame rates (a 120Hz phone got ~2× tighter chases than the tuned feel; 30fps
// got looser). These helpers compose the tuned per-60fps-frame factor over the
// actual dt, so behavior is identical at exactly 60fps and now CORRECT at
// 30/90/120Hz. (Plain 1−exp(−k·dt) would also be rate-independent, but ~5-10%
// softer than the shipped tuning at the k values in use — this form preserves
// the playtested feel bit-for-bit at 60fps.)
//
// frFrac(f, dt): f = the fraction of remaining distance covered per 1/60s frame
//   (the old `* 0.3`-style constants). Returns the fraction to cover this dt.
export function frFrac(f, dt) { return 1 - Math.pow(1 - f, 60 * dt); }
// frLerp(k, dt): k = per-second chase rate (the old `Math.min(1, k * dt)`-style
//   constants; k/60 is the tuned per-frame fraction). Capped just under 1 so
//   k ≥ 60 (an instant snap at 60fps) stays a near-snap instead of NaN/1^∞.
export function frLerp(k, dt) { return frFrac(Math.min(0.995, k / 60), dt); }

// Number of checkpoints in the current race. Currently constant; later phases
// may make this scale with raceNumber (sprint → marathon ramp).
export function raceLength() { return CHECKPOINTS_PER_RACE; }

export function inRect(t, x, y, w, h) {
    return t.x >= x && t.x < x + w && t.y >= y && t.y < y + h;
}

export function pitWidthAt(distFromTop) {
    if (distFromTop < PIT_RAMP) return PIT_WIDTH * (distFromTop / PIT_RAMP);
    if (distFromTop > PIT_RAMP + PIT_BAY) return PIT_WIDTH * ((PIT_HEIGHT - distFromTop) / PIT_RAMP);
    return PIT_WIDTH;
}

export function pitIsRamp(distFromTop) {
    return distFromTop < PIT_RAMP || distFromTop > PIT_RAMP + PIT_BAY;
}

// THE ONE SERVICE-BAY TEST — the same geometry for the player, every rival and every LAW runner
// (the shared-law rule: one law + a body adapter, never a per-class copy). A car OCCUPIES a bay only
// where its BODY overlaps the lane's footprint AT ITS OWN ROW: the structure's vertical extent, and
// the width `pitWidthAt` gives for that row — full width only in the bay, tapering to nothing at both
// ends, so a car has to drive INTO it. Returns the dft (distance from the structure's top) on overlap,
// or -1. ⚠ A car crosses a stop BOTTOM-to-top (the stop scrolls down past it), so dft runs
// PIT_HEIGHT → 0: the entry ramp is the bottom one. Reading the top as the entry broke rival
// servicing once (#74).
//
// ⚠ OCCUPANCY IS NOT ACTIVATION. Servicing additionally requires `!pitIsRamp(dft)` — the ramps are
// approach and exit, and a car that only clips them has not stopped for anything. Callers apply that
// themselves because the player's HUD occupancy flag (state.onPitStop) deliberately covers the ramps
// too, while the repair/refuel trigger does not.
//
// History, because the naming is what caused the bug: rivals used to ask `_rivalAtStop`, which tested
// the Y-EXTENT ALONE — no lateral term and no ramp term — over a structure that is PIT_HEIGHT (~4
// screens) tall. Every rival refuelled and repaired by merely being level with a stop, anywhere on the
// road. See stepRivals' service block.
export function bayOverlapDft(cx, cy, halfW, halfH, seg, stop, isPit) {
    if (!(cy - halfH < stop.topY + stop.height && cy + halfH > stop.topY)) return -1;
    const dft = Math.max(0, Math.min(PIT_HEIGHT, cy - stop.topY));
    const pw = pitWidthAt(dft);
    const lo = isPit ? seg.right + PIT_SHOULDER : seg.left - PIT_SHOULDER - pw;
    const hi = isPit ? seg.right + PIT_SHOULDER + pw : seg.left - PIT_SHOULDER;
    return (cx + halfW > lo && cx - halfW < hi) ? dft : -1;
}

// ===========================================================================
// Seedable randomness
// ---------------------------------------------------------------------------
// Everything that DEFINES the world a player races through — road shape, item
// spawns, traffic spawn schedule, weather, rivals — draws from one of the
// seeded streams below instead of Math.random(), so a shared seed reproduces
// the same race (the foundation for Ghost Race mode). Streams are independent
// per DOMAIN because their draw counts diverge differently: road draws per row
// (pure distance — fully deterministic), item draws per spawn event (distance-
// driven — deterministic), traffic draws can be skipped by player interaction
// (deterministic schedule, divergent behavior), and race draws happen once per
// race start. One shared stream would let a traffic divergence corrupt the road.
//
// Deliberately NOT seeded (stays Math.random()): per-frame noise (brake wobble,
// traffic lane wander, lightning timing) — frame-rate-dependent draw counts can
// never replay identically — plus cosmetic one-offs (audio noise buffers, grass
// texture sprinkles, debug spawners).
// ===========================================================================

// mulberry32 — tiny fast 32-bit PRNG, returns a () => [0,1) stream.
export function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// xmur3-style string hash → uint32, so word seeds ("banana") work too.
export function hashSeedString(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
        h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
        h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
}

// The live streams. Default to Math.random so anything that fires before the
// first seedWorld() (boot-time resetRoadState) still works.
export const rng = {
    road: Math.random,    // road generator: curvature/noise/sweeps/themes/patterns (per row)
    items: Math.random,   // pickup + pit/gas-stop spawn schedule and placement (per spawn)
    traffic: Math.random, // traffic spawn schedule + per-car stats (lane/speed/color)
    race: Math.random,    // once-per-race setup: weather roll, rival names/skills
    // ⚑ FX IS ITS OWN STREAM, AND THAT IS A DETERMINISM CONTRACT, NOT TIDINESS. Cosmetic draws — camera
    // shake, spark twinkle, lightning timing, confetti — happen once per RENDERED FRAME, and the frame
    // count is a property of the machine, not of the race. While they shared the global stream, a race
    // watched at 144 Hz pulled ~2.4× as many numbers as the same race at 60 Hz, so every subsequent
    // traffic/AI draw came off a different stream position and the two runs silently became different
    // races (measured: end-state 100 rows apart). Anything drawn OUTSIDE the sim-step loop belongs here.
    fx: Math.random,
    offTraffic: Math.random, // ADR 179: the bubbles' civilians around rivals beyond the ring — their own stream, so your traffic never moves
};

// Re-derive all four streams from (masterSeed, raceNumber). Called at each race
// start so a race is reproducible on its own — divergent draw counts in race N
// (e.g. an extra mile driven) can't shift race N+1's world.
export function seedWorld(masterSeed, raceNumber = 1) {
    const base = typeof masterSeed === 'number' ? (masterSeed >>> 0) : hashSeedString(String(masterSeed));
    const raceMix = Math.imul(raceNumber + 1, 0x9E3779B9);
    rng.road    = mulberry32(base ^ raceMix ^ 0x1F123BB5);
    rng.items   = mulberry32(base ^ raceMix ^ 0x6C078965);
    rng.traffic = mulberry32(base ^ raceMix ^ 0xB5297A4D);
    rng.race    = mulberry32(base ^ raceMix ^ 0x68E31DA4);
    // Seeded like the rest so FX is reproducible per race, but on its OWN stream: a viewer whose frame
    // rate differs from the recorder's will pull a different COUNT from this one, and that must not be
    // able to reach the sim's streams. Cosmetic drift is the acceptable cost of an exact simulation.
    rng.fx      = mulberry32(base ^ raceMix ^ 0x2545F491);
    rng.offTraffic = mulberry32(base ^ raceMix ^ 0x7F4A7C15);
}

// rollDist mutates the passed spawn-distance state: { min, max, next }.
// `rand` picks the stream — items by default; traffic passes rng.traffic.
export function rollDist(s, rand = rng.items) { s.next = s.min + rand() * (s.max - s.min); }

// Spawn a pickup (gas can / wrench / cash) at the top of the visible road when
// the spawn-distance counter hits zero. `roadTop` is roadAt(0) — the freshly
// generated row at the head.
export function trySpawnPickup(s, items, size, scrollPx, roadTop) {
    s.next -= scrollPx;
    if (s.next <= 0) {
        const sL = roadTop.left, sR = roadTop.right;
        if (sR - sL > size * 3) {
            items.push({ x: sL + size + rng.items() * (sR - sL - size * 2), y: -size });
        }
        rollDist(s);
    }
}

// Spawn a pit/gas stop with a tall vertical extent above the screen so its ramp
// scrolls into view from the top.
export function trySpawnStop(s, items, scrollPx, roadTop) {
    s.next -= scrollPx;
    if (s.next <= 0) {
        if ((roadTop.right - roadTop.left) / 2 >= PIT_MIN_ROAD_HW) {
            items.push({ topY: -PIT_HEIGHT, height: PIT_HEIGHT, wyStart: roadTop.wy });
        }
        rollDist(s);
    }
}

// Spawn a same-direction traffic car at the road head. `diffScore` tightens the
// spacing as difficulty climbs (capped); `maxSpeed` is the player's top speed —
// cars run a fraction of it so the player generally overtakes. `roadTop` = roadAt(0).
// `maxActive` caps how many cars share the road; defaults to TRAFFIC_MAX_ACTIVE
// but the game passes the player-chosen `state.trafficMax` (0–5) so the start-of-
// game picker can thin or clear traffic. (Rivals are spawned separately.)
// spawnY: the row a car is born on — above the top by default (the traffic you catch up to); the finish watch passes
// the bottom of the ring once its resting camera is slower than any civilian, so cars come up from behind (ADR 147).
// rand: the stream it draws from — the ring's own by default; a rival's bubble passes rng.offTraffic (ADR 179).
export function trySpawnTraffic(s, traffic, scrollPx, roadTop, diffScore, maxSpeed, maxActive = TRAFFIC_MAX_ACTIVE, power = 0, blockers = null, spawnY = -TRAFFIC_SIZE_H, rand = rng.traffic) {
    s.next -= scrollPx;
    if (s.next > 0) return;
    rollDist(s, rand);
    s.next /= (1 + Math.min(TRAFFIC_DENSITY_CAP, diffScore) * 0.18); // denser later, capped
    if (traffic.length >= maxActive) return;
    const hw = (roadTop.right - roadTop.left) / 2;
    if (hw < TRAFFIC_MIN_ROAD_HW) return;
    // Discrete lanes: quantize to lane-width slots so cars sit IN a lane (and hold
    // it for life) instead of scattering across the road at random offsets.
    const lanes = Math.max(2, Math.round(hw * 2 / LANE_WIDTH)); // round, not floor: width = lanes×LANE_WIDTH ± edge noise
    const laneIdx = rand() * lanes | 0;
    const laneOffset = (laneIdx - (lanes - 1) / 2) * LANE_WIDTH;
    const x = roadTop.cx + laneOffset;
    // Anti-stacking: don't drop a car on top of one still queued above the screen.
    for (const tc of traffic) {
        if ((spawnY >= 0 || tc.y < 0) && Math.abs(tc.y - spawnY) < TRAFFIC_SIZE_H * 1.5 &&
            Math.abs(tc.x - x) < TRAFFIC_SIZE_W * 1.5) return;
    }
    // ⚑ …AND NOT ONTO ANY OTHER CAR EITHER (2026-08-29). The loop above only ever knew about TRAFFIC,
    // so a RIVAL, a LAW runner or the player sitting near the top of the screen could have a civilian
    // spawned straight onto it. A car is born at y = -TRAFFIC_SIZE_H — 56 rows ABOVE the drawn top
    // edge — so the victim registered a real contact (sparks, damage, a dead stop) against a body the
    // player could not see: measured 2-4 civilians alive above the top edge at any moment, and caught
    // in the act at screen y -27 against a rival at +35. Owner's report was exactly this: "it seemed
    // to hit something with sparks but I saw nothing there."
    // ⚠ This is the SAME principle the off-screen incident proxy already states a few lines from its
    // own gate — "an on-screen wreck must have a cause the player can see". The spawner was the one
    // place that could manufacture one. Blockers are passed in (rivals, runners, cops, the player)
    // rather than imported, so this stays a pure function.
    if (blockers) for (let i = 0; i < blockers.length; i++) {
        const b = blockers[i];
        if (b && Math.abs(b.y - spawnY) < TRAFFIC_SIZE_H * 1.5 &&
            Math.abs(b.x - x) < TRAFFIC_SIZE_W * 1.5) return;
    }
    const extraFrac = power * Math.max(0, 0.85 - TRAFFIC_SPEED_MAX_FRAC); // car power shifts the band up toward (but never reaching) the player's top speed — overtaking stays possible
    const speed = maxSpeed * (TRAFFIC_SPEED_MIN_FRAC + extraFrac +
        rand() * (TRAFFIC_SPEED_MAX_FRAC - TRAFFIC_SPEED_MIN_FRAC));
    // heading is deliberately UNSET here: stepTraffic §1 initialises it on the car's first frame to the road tangent
    // at its actual spawn row (this pure spawner has no centerline), so a car born on a bend arrives pointing along it.
    traffic.push(mkTrafficCar(x, spawnY, speed, laneOffset,
        1 + (rand() * (CAR_COLORS.length - 1) | 0),                                      // any non-blue rainbow hue (player owns 0)
        TRAFFIC_LANE_CD_MIN + rand() * (TRAFFIC_LANE_CD_MAX - TRAFFIC_LANE_CD_MIN)));    // (colour is rolled before the cooldown, as the literal did)
}
// ADR 296 (#305): a civilian's SIZE by colour slot, filled by game.js (empty under ?carsize=0 = every car is standard).
// The slot fixes the body, so it fixes the size: nothing is drawn from the race's random stream.
export const carSizes = [];
// ONE SHAPE FOR EVERY TRAFFIC CAR (ADR 217, #128). Every traffic car is built here, and every field one can carry is
// declared here, in this order, so all of them share one hidden class. Before, cars came from six literals and grew about
// 35 more fields in whatever order things happened to them: 41 layouts among 43 cars in one race. V8 keeps its fast path
// for a site only up to four layouts; past that every read is a lookup and every number stored is boxed first.
//   - A number field starts at 0 ONLY where no reader can tell 0 from unset (read as `(x || 0)`, tested `> 0` or as a truth
//     value, or always written before it is read). Those stores are then unboxed.
//   - Every other late field starts `undefined`, which reads exactly as a missing field does. The number fields among them
//     (heading, baseSpeed, courtesy, _cxc, _hWant, _tanH, _cornSpd, _followCap, _seekLane, _markGrip, _nmDy, _noseCap) stay
//     boxed until each gets an explicit marker (ADR 217 step two).
//   - NEVER store `undefined` into a field that starts as a number: one such store boxes that field for every car.
//   - A NEW FIELD GOES HERE. Added anywhere else it still works, and quietly brings back a second layout.
export function mkTrafficCar(x, y, speed, laneOffset, colorIdx, laneCD) {
    return {
        x, y, speed, leadSpd: 0, laneOffset, laneTarget: laneOffset, pendingLane: 0, latVel: 0,   // latVel = lateral velocity, the one physical channel (see trafDriveTune)
        colorIdx, sprite: null, contact: false, signal: 0, signalT: 0, blocked: false, laneCD,
        // numbers that start at 0 (see the rule above)
        _slip: 0, _gripUse: 0, _skid: 0, _beta: 0, _markHeld: 0, _markAcc: 0, blockedT: 0, touchT: 0, alarm: 0, alarmDir: 0,
        grassPad: 0, _rubA: 0, _sqzT: 0, _abT: 0, _stuckT: 0, _cornN: 0, _fi: 0,
        // numbers where unset still means something (boxed until step two)
        heading: undefined, baseSpeed: undefined, courtesy: undefined, cruise: undefined, _cxc: undefined, _hWant: undefined, _tanH: undefined,
        _cornSpd: undefined, _followCap: undefined, _seekLane: undefined, _markGrip: undefined, _nmDy: undefined, _noseCap: undefined,
        _noseSide: undefined, _physAng: undefined, _physAngVel: undefined, _isle: undefined,
        // flags and references
        _est: undefined, _bub: undefined, exited: undefined, copYield: undefined, abreastYield: undefined, _ahead: undefined,
        _lampHit: undefined, _fanJoined: undefined, parked: undefined, fan: undefined, _B: undefined, _grass: undefined,
        hazards: undefined, _ss: undefined,   // ADR 225: hazard lights on (a car's own state), and the side street this car is parked across
        _tmLast: undefined, _lookClk: undefined, _lookK: undefined, _markGap: undefined,   // ADR 282 (#287): four that were still added after birth
        sz: carSizes[colorIdx],   // ADR 296: its own length and width (undefined = the standard car)
    };
}

// ===========================================================================
// Shared mutable game state.
// ===========================================================================
// All gameplay-relevant module-local lets that used to live in game.js are now
// fields on this single exported object. The renderer (game.js) imports it and
// reads/writes properties directly. The split keeps "what is the game's state"
// in one place, distinct from the "how do we render it" code.
//
// Initial values are placeholders — reset functions in game.js populate them
// at gameplay reset time (resetRoadState, resetCarState, resetItemsState,
// resetRaceState).
//
// Excluded from this object (these stay in game.js as renderer/input infra):
//   - Pixi display objects (containers, graphics, sprites, text)
//   - Web Audio nodes
//   - Touch / mouse / keyboard plumbing (touchMap, joystick)
//   - controlMode (input policy)

export const state = {
    // ---- Road simulation ----
    gen: null,
    intensity: 0,
    themeColors: null,
    themeTargetIdx: 0,
    themeHold: 0,
    patternIdx: 0,
    patternHold: 0,
    roadHwTarget: 0,
    rowCounter: 0,
    roadHead: 0,
    scrollAccum: 0,
    _lastSnap: null,
    _snapCounter: 0,

    // ---- Race meta ----
    raceNumber: 0,
    checkpointTarget: 0,
    distance: 0,
    totalDistance: 0, // cumulative miles across all races this run (shown at game over)
    seasonWinnings: 0, // cumulative cash EARNED this run — purses + time bonuses + road pickups. Distinct from
                       // state.cash (what's left after the shop); the finale reports this as WINNINGS.
    raceTimer: 0,
    raceElapsed: 0,   // seconds since this race started (counts UP; for rival finish-order + standings)
    countdown: 0,     // race-start light: seconds left of the red→yellow→green hold (sim is frozen while > 0)
    startHold: 0,     // post-GO lane-discipline lockout (s): rivals hold their grid lane instead of diving to centerline (see START_HOLD)
    startHighlight: 0, // race-start "that's you" effect timer (s): pulses the player's box + YOU tag through the countdown, fades after GO
    wrecked: false,    // true once car health hit 0: the car is ablaze and coasting on its own momentum (like out of gas) — the run ends only when it stops or crosses the line
    cpTimeFlash: 999,
    lastCheckpoint: 0,
    checkpointsThisRace: 0,
    totalCheckpoints: 0,
    raceEarnings: 0,
    finalStandings: null, // [{name,isPlayer,place,finished,gapSec,colorIdx}] snapshotted at the finish for the reveal
    playerPlace: 0,       // your finishing position this race (1 = won)
    raceEndDnf: null,     // null on a clean finish; 'TIME UP'/'OUT OF GAS' if you ran out in a rivals race (placed last, season continues)
    lastRacePoints: 0,    // points from the most recent finish (race-end reveal)
    gamePoints: 0,        // season score — accumulates at each triggerRaceEnd, reset in resetGame
    seasonDone: false,    // gameOver variant: true = race 10 finished (season screen), false = failure
    newBest: false,       // one-shot: this game's points beat the stored best for the rivals×traffic combo

    // ---- Car physics ----
    speed: 0,
    carX: 0,
    heading: 0,
    // ---- The reverse gear (ADR 186) ----
    // gear is the TRAVEL DIRECTION, ±1 — never a speed sign. state.speed stays a non-negative
    // MAGNITUDE so every consumer of it (speedT, audio rpm, zoom, HUD, gas drain, damage,
    // spec-engine caps) keeps working untouched; only the down-road projection reads the sign.
    gear: 1,
    // Furthest-forward distance reached this race — the mark the reverse budget is measured back
    // from, so the bound slides with you and oscillating can't creep you backwards indefinitely.
    revFurthest: 0,
    // The steered-wheel angle, eased toward steerInput × maxAngle each frame. Despite the name it is a
    // physics INPUT, not a render value: the bicycle model's yaw rate and the tire-slip demand both read
    // tan(visualWheelAngle) in stepCar, and that easing is what gives the keyboard model its wheel
    // inertia. (updateCarVisuals also reads it, to rotate the front wheels.) Lives here rather than as a
    // module-level let in game.js because a stepper writes it every frame, so a state snapshot that
    // omitted it would resume mid-corner with the wheels straight.
    visualWheelAngle: 0,
    lateralVel: 0,
    driftAmount: 0,
    steerReleaseTimer: 0,
    prevSpeed: 0,
    brakingAmount: 0,
    brakingRate: 0,
    // slip + braking are SET in stepCar but READ every frame by updateAudio (slip →
    // screech gain) and the night taillight glow (braking). They MUST be initialized:
    // the race-start countdown freezes the sim (skips stepCar) while audio/render keep
    // running, and an undefined slip fed a NaN to an AudioParam → the whole tick threw.
    slip: 0,
    // PEDAL TRAVEL, 0..1 (not booleans since the analog-trigger pass — a digital press reads 1).
    // `braking` stays truthy-for-any-travel, so the taillight's `braking ? 1 : 0` still reads as
    // the real-car binary brake lamp; `throttle` is telemetry for the debug HUD / harness.
    braking: 0,
    throttle: 0,
    wheelspin: 0,   // launch-spin 0..1 (full gas from near-stop) — feeds slip/squeal; see stepCar
    brakeInstab: 0, // brake-slam instability 0..1 (telemetry mirror of stepCar's brakeInstability)
    peelSpin: 0,    // ?peel (ADR 056) launch-spin SETTLE ENVELOPE 0..1 — the handling reads this, not the raw wheelspin; pinned 0 with the flag off
    peelLock: 0,    // ?peel (ADR 056) brake lock-up settle envelope 0..1 — same contract
    damage: 0,
    cameraX: 0,
    carUpgrades: null,
    onGrass: false,
    onGrassHard: false, // grass overlap is PAST the free edge band (GRASS_EDGE_FREE) → traction loss + penalties (onGrass alone is just the audio edge)
    // Seconds since the gas tank hit empty. Drives the engine-sputter audio
    // window in updateAudio() and resets to 0 when gas > 0 (refill, etc.).
    outOfGasTime: 0,

    // ---- Items + spawns ----
    gasCans: null,
    wrenches: null,
    cashPiles: null,
    pitStops: null,
    gasStops: null,
    gas: 1,
    cash: 0,
    pitRepairActive: false,
    pitRepairTimer: 0,
    onPitStop: false,
    gasRefillActive: false,
    gasRefillTimer: 0,
    onGasStop: false,
    tireTrails: null,
    tireMarkAccum: 0,
    // ---- Impact feel (collision juice — see spawnSparks / triggerImpactFx / playerSideSwipe) ----
    sparks: null,       // transient debris rects spawned at a hit; rendered + faded in renderSparks
    shakeMag: 0,        // current screen-shake magnitude (px); decays each frame, render-only
    traffic: null,      // [] of same-direction cars (see trySpawnTraffic / stepTraffic)
    trafFeedCD: 0,      // scroll-px until the next traffic top-up (paces stepTraffic's maintain-visible-count feed). Sim state, not a render timer: it decides WHEN cars appear, so a snapshot without it resumes with the spawn cadence re-phased.

    // ---- World seed ----
    // Master seed for the season — every race derives its rng streams from
    // (worldSeed, raceNumber) via seedWorld(). Rolled per season in game.js
    // (rollSeasonSeed); pin it with ?seed=<number|word> for a reproducible run.
    worldSeed: 0,

    // ---- Scene state ----
    gameState: 'title',
    gameOverReason: '',
    driveOff: null,           // ADR 201: your car as a rival-shaped row through the finish watch — NOT in rivals; read via _driveOff() in game.js
    raceEndTimer: 0,
    raceEndPhase: 'driveoff', // 'driveoff' | 'score' (cash tally) | 'placing' (championship); set explicitly in triggerRaceEnd
    raceEndStep: 0,           // tally cascade step: 0 banner → 1 time → 2 gas → 3 health → 4 total (rivals/solo; see updateRaceEnd)
    raceEndStepT: 0,          // seconds elapsed within the current tally step

    mouseClicked: false,
    mouseClickX: -1,
    mouseClickY: -1,
    shopMouseX: -1,
    shopMouseY: -1,
    shopRow: 0,
    shopCol: 0,

    // ---- Race composition (player-chosen at the start of a game, locked for the run) ----
    // rivalCount: number of AI rival racers (1–6, see RIVAL_OPTIONS) you
    // finish ahead of / behind. trafficMax: cap on dumb same-direction traffic cars
    // (0/2/4/5 = NONE/LIGHT/MEDIUM/HEAVY, see TRAFFIC_OPTIONS — NONE is an empty road, #103). Both
    // are set on the title screen, persisted to localStorage, and read live so a testing
    // knob can change them mid-run. See game.js (search "rivalCount"). Defaults below are
    // the FRESH-PLAYER choice — a full 6-car pack + dense traffic, so the default race is
    // the tight competitive field the season balance is designed around; a saved pick overrides.
    rivalCount: 6,
    trafficMax: 4,
    difficulty: 'medium', // opponent-difficulty preset (easy|medium|hard) — scales rival pace/aggression/survivability; MEDIUM == the tuned baseline. Saved per game; see difficultyTune/applyDifficulty in game.js.
    launchRev: null,    // ADR 209: engine revs 0..1 held against the brake, alive from the hold until the launch is past spin speed (null = no such launch)
    controlHold: null,  // ADR 208: seconds the player has been held parked at a street start (null = has control)
    rivals: null,       // [] of rival racers — PERSIST for one whole game (see createRivalField); each carries .upgrades (same 5 as the player) + .seasonPoints earned by placement
    pursuit: false,     // pursuit (cop-chase) mode armed for this run — forces 0 rivals, keeps traffic, spawns cops
    cruise: false,      // cruise (relaxing generative drive) — rides on endless; no fail states, flat calm, evolving genomic road
    chasers: null,      // [] of cop chaser actors in pursuit mode (separate from rivals; see spawnChaser/stepChaser)

    // ---- View ----
    // Zoom level applied to the in-race gameplay layer. Pivots at bottom-center
    // so the car stays anchored near the bottom of the screen while the road
    // ahead shrinks to fit more of itself into view. Title-screen picker writes
    // the id; game.js maps id → scale via ZOOM_LEVELS and persists to
    // localStorage under `pavement_pursuit_zoom`.
    // NOTE this literal is only a pre-boot placeholder — game.js resolves the real
    // opening value (saved pick, else 'dynamic', the folded default).
    zoomLevel: 'default',
};

// Zoom presets. Scales < 1 shrink the gameplay so more road fits on-screen (you trade car-size for
// lookahead). No preset may go BELOW ZOOM_MIN_SCALE (declared near HEIGHT) — that's what MAX_GAME_ROWS
// is sized for, and a wider floor renders a cut-off road. Zoom-IN above 1 is buffer-free.
// DYNAMIC has scale=null — game.js computes the per-frame value from car speed and smooths it — and is
// THE DEFAULT camera (folded 2026-07-26; see the zoomLevel resolver in game.js).
//
// LADDER RETUNED 2026-07-28 (was FIXED 1.0 / WIDE 0.85 / WIDER 0.70). The whole ladder moved a rung
// CLOSER and is now named by DISTANCE, which is what a player actually picks between: WIDER sat at the
// ring-buffer floor and just read as "small car, far away" — nobody chose it. The retired 0.70 slot is
// re-spent at the near end on CLOSE (1.2), so the range is 1.2 → 0.85 instead of 1.0 → 0.70.
// ⚠ IDS ARE FROZEN, LABELS ARE NOT. 'default' still means EXACTLY 1.0 — three sites (the ?ztime=0 A/B,
// the road gallery, the title demo) pin it for a stable 1:1 view — so it keeps its id and merely reads
// MEDIUM on screen, the same trick the old FIXED label used. Retired 'wider' saves migrate in game.js.
// `short` = chip text where a row is tight; the settings ZOOM row measured wide enough for `label`.
export const ZOOM_LEVELS = [
    { id: 'dynamic', label: 'DYNAMIC', short: 'DYN', scale: null },
    { id: 'close',   label: 'CLOSE',   short: 'NEAR', scale: 1.2 },
    { id: 'default', label: 'MEDIUM',  short: 'MED', scale: 1.0 },
    { id: 'wide',    label: 'FAR',     short: 'FAR', scale: 0.85 },
];

// ============================================================================
// Seekable race geometry (ADR 038) — the genome road model (default; the ?curve flag is retired)
// ----------------------------------------------------------------------------
// The road centre + width become PURE functions of wy: a 3-octave noise field
// (long sweeps / undulation / faint texture, straightness-shaped) plus a rolled
// per-race SECTION schedule for lane count + width. Seekable means the generator
// has future knowledge — merge arrows + curve chevrons (ADR 039) can be painted
// BEFORE the event, which the per-row random walk could never know. Everything
// here is deterministic per (seed, difficulty) and allocation-light; game.js
// re-exports fbm for its own cosmetic fields (the paved fringe).
// ============================================================================

// Integer-lattice hash. Kept OUT of vnoise on purpose: as a closure over `seed` it was rebuilt on every
// call, and vnoise runs ~500-950× per frame (traffic centrelines, the mesh fringe, the shoreline painter,
// row generation). V8 usually sinks that allocation once a frame is hot, but interpreter/warmup frames
// and iOS JSC pay it — so don't fold it back inside for tidiness.
function latticeHash(i, seed) {
    let n = (Math.imul(i, 374761393) + Math.imul(seed | 0, 668265263)) >>> 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}
// Seekable 1-D value noise in [0,1): hash the integer lattice, smoothstep between. O(1).
export function vnoise(x, seed) {
    const xi = Math.floor(x), xf = x - xi;
    const a = latticeHash(xi, seed), b = latticeHash(xi + 1, seed), t = xf * xf * (3 - 2 * xf);
    return a + (b - a) * t;
}
// Fractional-Brownian sum, centred at 0, range ~[-1,1].
export function fbm(x, seed, octaves) {
    let v = 0, amp = 1, freq = 1, norm = 0;
    for (let o = 0; o < octaves; o++) {
        v += (vnoise(x * freq, (seed + o * 1013) | 0) - 0.5) * 2 * amp;
        norm += amp; amp *= 0.5; freq *= 2;
    }
    return norm ? v / norm : 0;
}

// (SECTION_TRANS_ROWS deleted 2026-08-18 — nothing read it; the morph pace is ROAD_TRANSITION_RATE's per-row walk, ~300 rows in practice.)
// // width morph window at a section boundary (~ the walk feel: ROAD_TRANSITION_RATE 0.003/row)
const SECTION_MIN_ROWS = 1400;          // shortest section (rolled lengths scale up with the walk's PATTERN_HOLD range)
const SECTION0_MIN_ROWS = 3200;         // the spawn section stays stable well past the visible prefill

// Live-tunable ROAD FEEL — how gently the road's SHAPE and LANE count change over distance.
// Wider windows / longer wavelengths = smoother, more gradual transitions. Exposed as __pixi.roadFeel
// for playtest dialing; these defaults are what node tests and shipping use.
export const roadFeel = {
    transRows: 700,        // lane-width morph window at a section boundary (the old walk feel was ~300 → now gentler)
    sweepWaveMul: 1.4,     // DOMINANT sweep wavelength multiplier — the big bends. Higher = longer, gentler curves over more distance.
    undWaveMul: 0.72,      // medium-undulation wavelength as a fraction of sweepWave (higher = longer, gentler — fewer short bends, more long sweep)
    wiggleWaveMul: 0.32,   // fine-wiggle wavelength fraction (higher = the texture is longer-wavelength too, so it reads as gentle sweep not chatter)
    straightSoften: 0.4,   // shave off the straightBias exponent so the road curves more continuously (gentle sweeps) but KEEPS some straightening between curves (rest + less lateral swing). 0 = as rolled (flat with rare corners); ≥ straightBias = follows the field (never flat, extreme swing)
    startRampRows: 90,     // the race LAUNCHES dead-straight and eases the curve field in over this many rows (SMOOTHERstep — value + slope + CURVATURE all continuous), so the walk starts gradually with no sudden change in bending. 0 = full curvature immediately. See pickLaunchWy: with a flat launch point this ramp has almost nothing left to do.
    startFlatRows: 900,    // LAUNCH WINDOW: pickLaunchWy hunts the field for an entry point that is flat AT the line and stays gentle for this many rows, so the first bend is subtle and arrives slowly. 0 = launch wherever the field happens to be (the old behaviour). See pickLaunchWy.
};

// Per-race roll: curve-field params (difficulty-mapped) + the section chain's seeds
// + a road ARCHETYPE (ADR 039) that coherently correlates lanes, fringe, curve feel,
// marking style, grain and wear — "this road has an identity".
// ds = difficultyScore at race start (1..10 season ramp; ghosts pass their length).
// Curvature amplitude rises and straightness falls across the season; section holds
// shorten (more variety later) — the walk's holdScale, applied at roll time.
// The archetype rolls from an INDEPENDENT stream and then applies MULTIPLIER-ONLY
// transforms, so the base stream's draw count/order is byte-identical to ADR 038 —
// and it's a function of seed only (not ds), so difficulty comparisons at a fixed
// seed compare the same archetype.
// paramSeed (per-GAME, e.g. worldSeed) drives the curve-shape PARAMS + the archetype, so amplitude and
// straightness ramp CLEANLY with ds (race count) — turns get reliably harder, not random race-to-race. The
// fbm FIELD uses `seed` (per-RACE), so each race is still a different specific road at that difficulty.
// paramSeed defaults to seed, so the lab / ghost / node callers are byte-identical.
export function rollRaceGenome(seed, ds, forceArchIdx = -1, paramSeed = seed, surfaceGrip = 1, refFrac = driveFeel.refSpeedFrac) {
    const r = mulberry32(((paramSeed >>> 0) || 1) ^ 0x38d1cc27);
    const g = {
        seed: (seed >>> 0) || 1,        // FIELD fbm seed — per race (the specific bends)
        ds,
        sweepWave: 1250 + r() * 700,                            // rows per long-sweep cycle. TIGHT range on purpose: because every road is normalized to the SAME drivable curvature, a LONGER wavelength holds that curvature longer and swings the road's HEADING far more (a steep top-down diagonal that "exposes the go-forward camera" — sagitta budget caps sharpness, NOT the accumulated angle). Was 1300+1000 (max 2300, ×freeway 1.25 = 2875 → ~24° swings that read as unbelievable); tightened to 1250-1950 (max angle ~17°).
        // Raw amplitude MIX (layer ratios + shape) — seed-varied but NO ds ramp: the sharpest corner is normalized
        // to the speed-matched sagBudget below, so here only the RATIOS + wavelengths shape the road, not its sharpness.
        sweepAmp: 120 * (0.75 + r() * 0.5),                     // dominant sweep share
        undAmp: 45 * (0.6 + r() * 0.8),                         // undulation share (drives peak curvature)
        wiggleAmp: r() * r() * 12,                              // faint texture share
        straightBias: Math.max(0.2, Math.min(1, 0.82 + (r() - 0.5) * 0.2)), // peaky: FLAT flowing straights punctuated by distinct corners (SHAPE, not difficulty)
        holdScale: Math.max(1, 3 - ds * 0.4),                   // early-season sections hold longer (lane-change frequency)
        _secs: null,                                            // section chain, built lazily (deterministic per index)
    };
    const ra = mulberry32((((paramSeed >>> 0) || 1) ^ 0xa51c9e37) >>> 0); // archetype from the per-GAME stream (constant across a game)
    let archIdx = 0, pick = ra();
    for (let i = 0; i < ROAD_ARCHETYPES.length; i++) { pick -= ROAD_ARCHETYPES[i].weight; if (pick <= 0) { archIdx = i; break; } }
    if (forceArchIdx >= 0 && forceArchIdx < ROAD_ARCHETYPES.length) archIdx = forceArchIdx;
    const arch = ROAD_ARCHETYPES[archIdx];
    g.archIdx = archIdx; g.arch = arch;
    g.sweepAmp *= arch.curveMul; g.undAmp *= arch.curveMul;    // archetype biases the layer MIX (shape), not final sharpness
    g.sweepWave *= arch.waveMul;                               // ...wavelength IS an archetype identity (curve frequency)
    g.straightBias = Math.max(0.05, Math.min(1, g.straightBias + arch.biasAdd));
    // SPEED-MATCHED normalization (ADR 040): scale the whole field so the sharpest corner sits in the flowing band
    // of what's DRIVABLE at the EXPECTED top speed for race `ds` (faster car → gentler road).
    // surfaceGrip (the race's rolled traction) shrinks the budget in bad weather.
    const seedVar = ((Math.imul((seed >>> 0) || 1, 0x9e3779b9) >>> 8) & 0xffff) / 0xffff;
    // Normalize the SHARPEST corner to the drive-feel budget: at refSpeedFrac 1.0 that's the FLOW LINE — drivable
    // flat-out at max top speed — so EVERY corner is a full-speed corner (no braking). Lower refSpeedFrac re-adds a brake corner.
    g.sagBudget = sagBudget(ds, surfaceGrip, driveFeel.flowFrac, refFrac) * (0.8 + 0.2 * seedVar); // sharpest corner, per-road intensity (refFrac 1.0 → full-speed flow; <1 → a brake corner)
    g.flowSag = sagBudget(ds, surfaceGrip, driveFeel.flowFrac, 1);             // FLOW LINE — corners below this are drivable flat-out
    // Where the race ENTERS the field (a natural straight — see pickLaunchWy). Safe to pick pre-normalization
    // because the search is scale-invariant. Costs nothing later: applyLaunch reuses it.
    g.launchWy = pickLaunchWy(g);
    // Size the field against the launch row as a REFERENCE pairing, so a genome that is never launched (node
    // tests, the lab, telemetry read straight off a roll) is still sane. applyLaunch re-runs this against the
    // REAL startWy — that is what makes the budget honest. See normalizeToBudget.
    normalizeToBudget(g, g.launchWy);
    g._secs = null; // drop the chain built during the sweep — the real spawn rebuilds it identically (deterministic)
    return g;
}

// ============================================================================
// Speed-matched roads (ADR 040) — the genome sizes its curves to a DRIVABLE sagitta budget from the EXPECTED top
// speed + grip at race N (deterministic proxy = the ace-rival on-schedule curve), so as the car gets faster the
// road OPENS UP into a full-throttle flow. Physics from the slip + lateral-integrator model (game.js stepCar).
// Pure + node-tested (scripts/test-drivability.mjs). Tune FLOW_FRAC / REF_SPEED_FRAC live in the Road Lab.
// ============================================================================
// Live-tunable drive feel (Road Lab). Curves are sized to be DRIVABLE AT FULL SPEED: the sharpest corner is
// normalized to refSpeedFrac × the MAXIMUM top speed (turbo 6 = TOP_SPEED_MAX) at a conservative grip, so a
// full-throttle car flows through every race at any upgrade level — the "full-speed race, little braking" feel.
//   refSpeedFrac  1.0 = sharpest corner drivable FLAT-OUT at top speed (no braking); LOWER re-adds a brake corner
//   flowFrac      safety headroom below that drivable limit (higher = closer to the limit = curvier)
//   gripAssume    grip-upgrade level (0-6) the sizing assumes — HIGHER = more visible curves, but a low-grip car eases
//                 slightly on the sharpest; a maxed car (grip 6) always flows. Too low (~2.5) reads as overly straight.
// Baked per race — re-roll to apply. (Was refSpeedFrac 0.6 = a brake corner sized to the EXPECTED-at-race-N speed,
// which made a fast/maxed car brake hard for early-race corners.)
export const driveFeel = { flowFrac: 0.85, refSpeedFrac: 1.0, gripAssume: 4.0,
    // ---- LIFT CORNERS (difficulty) -------------------------------------------------
    // The flat-out contract stays the BASELINE: the typical corner is still drivable at
    // full throttle at any upgrade level. What difficulty adds is a handful of corners
    // sharper than that — enough that you must come off the gas, never enough that you
    // must brake.
    //
    // It works by sizing the SHARPEST corner to a fraction of top speed while the field's
    // distribution is unchanged, so only the peak few cross the flow line and everything
    // below it still flows. `1 - liftFrac` is roughly how much speed you have to shed:
    // 0.94 is a brief lift, 0.88 is a committed one. Below ~0.85 a lift alone cannot shed
    // it in time and it becomes a brake corner, which is the thing ADR 040 removed on
    // purpose — do not go there without re-reading it.
    //
    // The payoff is legibility: a rival ahead who lifts late slides, and a sliding car now
    // lays rubber (?trails=all). The marks ARE the warning that a hard corner is coming.
    liftFrac: { easy: 1.0, medium: 0.94, hard: 0.88 },
};
// The refSpeedFrac a race should roll at, given its difficulty. The Road Lab's manual
// refSpeedFrac pin wins outright when it has been moved off 1.0, so lab experiments are
// never quietly overridden by the difficulty preset.
export function liftFracFor(difficulty) {
    if (driveFeel.refSpeedFrac !== 1.0) return driveFeel.refSpeedFrac;
    const f = driveFeel.liftFrac[difficulty];
    return f == null ? 1.0 : f;
}
const DRV = { grip: 6, mass: 2.2, maxAngle: 0.45, gripMul: 1.9, minSpeed: 10, baseMax: 160, latBase: 150, latScale: 1.4, scroll: 3 }; // BASE_CAR + stepCar mirror
export const TOP_SPEED_MAX = DRV.baseMax + 15 * 6; // 250 units — the fastest the car can ever go (turbo 6); curves size to THIS so full throttle flows at any race/upgrade level

// Expected on-schedule top speed (units) at race N — the ace-rival development curve (game.js applyRivalDevelopment):
export function expectedTopSpeed(N) { return DRV.baseMax + 15 * Math.min(6, 6 * Math.max(0, N - 1) / 7); } // 160→250 over races 1→8

// Max drivable road curvature (1/px) at speed v (units), grip-upgrade level gUp, surface grip (0..1). Derived from
// θ = min(maxAngle, atan(slipThreshold/speedTX²)); lateral ceiling L = sinθ·(latBase + latScale·v); scroll V = 3v.
// Two gates — lateral-accel (g_eff/mass · L/V²) and slope (L/(V·D)); the smaller is the limit.
export function kDrivable(v, gUp = 0, surfaceGrip = 1) {
    return Math.min(kAccelAt(v, gUp, surfaceGrip), kSlopeGateAt(v, gUp));
}
// ── The two gates, split out (ADR 051) ───────────────────────────────────────────────────────────────
// They answer DIFFERENT questions, and the old engine could not tell them apart because both were
// measured as one sagitta:
//   kAccelAt      — how hard can the car CHANGE direction: the lateral-acceleration limit. A corner.
//   kSlopeGateAt  — how steeply can it TRAVEL: a steady heading, no turning involved at all. A diagonal.
// Conflating them is what kept roads straight. A long sweep asks for almost no acceleration but a lot of
// steady heading; the old combined measure priced it as if it were a corner.
function _drvTheta(v, gUp) {
    const speedTX = (v - DRV.minSpeed) / (DRV.baseMax - DRV.minSpeed);      // (v-10)/150, >1 past the base cap
    return Math.min(DRV.maxAngle, Math.atan((0.2 + 0.05 * gUp) / (speedTX * speedTX)));
}
// The lateral-authority product sin(θ)·(latBase + latScale·v) — the arcade lateral law's ceiling at one
// steering angle. ONE definition for the three planners below (they differ only in which angle they ask about).
const _latAuthority = (ang, v) => Math.sin(ang) * (DRV.latBase + DRV.latScale * v);
export function kAccelAt(v, gUp = 0, surfaceGrip = 1) {
    v = Math.max(DRV.minSpeed + 1, v);
    const L = _latAuthority(_drvTheta(v, gUp), v);
    const V = DRV.scroll * v;
    const gEff = DRV.grip * (1 + 0.25 * gUp) * DRV.gripMul * Math.max(0, surfaceGrip);
    return (gEff / DRV.mass) * L / (V * V);
}
function kSlopeGateAt(v, gUp = 0) {
    v = Math.max(DRV.minSpeed + 1, v);
    const L = _latAuthority(_drvTheta(v, gUp), v);
    return L / (DRV.scroll * v * CHEV_D);
}
// ⚠ RETAINED FOR REFERENCE / TELEMETRY ONLY — the true-plane engine does NOT size roads with this.
// It answers "what heading could a car hold at speed v", which was useful while the road was sized to the
// car; under the absolute budget the road is sized to itself and the car has to deal with it. Kept because
// it is still the honest answer to "why did I run wide here" and the AI's corner model reads speeds.
//
// THE STEADY-HEADING ENVELOPE (ADR 051's F2). The maximum slope dx/dwy a car can HOLD at speed v —
// not turn through, hold. Uses the FULL steering lock, deliberately: sitting on a diagonal is not a slip
// event, it is just a steering angle, so the slip-limited theta above (which governs how hard you may
// TURN) is the wrong limit for it. Falls with speed — ~44° at a crawl, ~16° at 138 mph — which is why big
// headings belong on slow stretches and why maxHeadingDeg is a structural ceiling, not a pace promise.
// latMul scales the authority assumed; it is an OWNER dial (it retunes cornering feel), never a silent fix.
export function slopeMaxAt(v, latMul = 1, capDeg = 50) {
    v = Math.max(DRV.minSpeed + 1, v);
    const L = _latAuthority(DRV.maxAngle, v);   // FULL lock, deliberately — see the header
    return Math.min(Math.tan(capDeg * Math.PI / 180), latMul * L / (DRV.scroll * v));
}
// ADR 093 — THE SAME ENVELOPE AT A CHOSEN LEAN, AND EXACT. The steepest slope dx/dwy a car can ride at speed v with its
// nose at most `hold` rad off straight-up. Under the momentum split the plane speed is exactly scroll·v, so riding a
// road at angle θ takes scroll·v·sin θ of sideways speed; slopeMaxAt above prices it as scroll·v·tan θ, which is 15%
// over at 30° and 31% at 40° (harmless while the 26° lock bound first). Infinity once the lean covers any slope.
export function slopeHoldAt(v, hold) {
    v = Math.max(DRV.minSpeed + 1, v);
    const s = _latAuthority(Math.min(hold, Math.PI / 2), v) / (DRV.scroll * v);   // sin of the steepest road this lean rides
    return s >= 1 ? Infinity : s / Math.sqrt(1 - s * s);
}
// Raw-field slope, matching curveSagAt's frame: measured on raceCenterAt so it is free of cxOffset (a
// constant, cancels) and of rampRows — both of which are computed AFTER normalization from these very
// amplitudes. Do not swap this for roadSlopePure inside the normalizer or the sizing becomes circular.
export function rawSlopeAt(wy, g, D = FRAME_D) {
    return (raceCenterAt(wy + D, g) - raceCenterAt(wy - D, g)) / (2 * D);
}
// Sagitta corrected to TRUE path curvature: κ_true = κ_apparent / (1+m²)^1.5. A sagitta measured straight
// across a sloped road overstates how sharply the road actually bends, so the old measure quietly taxed
// every diagonal for curvature it did not have.
export function curveSagTrueAt(wy, g, D = CHEV_D, mD = FRAME_D) {
    const m = rawSlopeAt(wy, g, mD);
    return curveSagAt(wy, g, D) / Math.pow(1 + m * m, 1.5);
}
// Sagitta budget (px, directly comparable to curveSagAt / chevSag): the sharpest sag the road should reach —
// flowFrac of the drivable limit at refFrac × the MAX top speed (NOT the expected-at-race-N speed) with a
// conservative grip, so the sharpest corner is drivable at full throttle regardless of race or upgrades. surfaceGrip
// (weather traction) still shrinks it so a wet race rolls gentler. CHEV_D²/2 = 2450 converts curvature→sagitta.
// N is retained for signature/telemetry compatibility — it no longer sizes the road (every race is full-speed).
export function sagBudget(N, surfaceGrip = 1, flowFrac = driveFeel.flowFrac, refFrac = driveFeel.refSpeedFrac) {
    return (CHEV_D * CHEV_D / 2) * kDrivable(TOP_SPEED_MAX * refFrac, driveFeel.gripAssume, surfaceGrip) * flowFrac;
}

// The title screen's "endless" attract-mode backdrop is its OWN road — deliberately NOT a race (no difficulty
// ramp, no brake corners) and NOT the meditation cruise (no psychedelia). Normalizing the sharpest corner to the
// FLOW LINE (refFrac 1.0 = drivable flat-out at the reference speed) means the demo car sweeps gently and never
// has to swing hard: no wild turns behind the title UI. A fixed gentle reference tier keeps it independent of race
// count; deterministic per seed (stable per world, fresh per new game). Distinct from `state.endless` in game.js
// (the Long Haul / Road Trip run-mode flag — a legacy name; this is the ONLY thing "endless" should mean visually).
export const TITLE_ROAD_DS = 2; // gentle reference tier → flow line ~3px of sagitta (pleasant sweeps, no braking)
export function rollTitleGenome(seed, paramSeed = seed) {
    return rollRaceGenome(seed, TITLE_ROAD_DS, -1, paramSeed, 1, 1); // refFrac 1.0 = flow-only (calm attract backdrop)
}

// Deterministic variable-length section chain, extended on demand. Each section's
// pattern steps ±1 lane from the previous (the walk's adjacency rule), so lane
// count never jumps. Section 0 is pattern 0 (the walk's spawn pattern) and long,
// honouring the flat/centered spawn contract.
function _pushSection(g) {
    const secs = g._secs;
    const i = secs.length;
    const r = mulberry32((g.seed ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0);
    const prev = secs[i - 1];
    let patternIdx;
    if (i === 0) patternIdx = 0;
    else {
        const curLanes = ROAD_PATTERNS[prev.patternIdx].lanes;
        const arch = g.arch;
        const cands = [], all = [], marked = [];
        for (let p = 0; p < ROAD_PATTERNS.length; p++) {
            if (p === prev.patternIdx || Math.abs(ROAD_PATTERNS[p].lanes - curLanes) > 1) continue;
            all.push(p);
            // Archetype lane range (ADR 039): a freeway stays 3-4 lanes, a backroad stays 2.
            // Falls back to the unfiltered adjacency list when the range excludes everything
            // (e.g. the 2-lane spawn pattern climbing INTO a freeway's 3..4 range).
            if (!arch || (ROAD_PATTERNS[p].lanes >= arch.laneMin && ROAD_PATTERNS[p].lanes <= arch.laneMax)) {
                cands.push(p);
                if (ROAD_PATTERNS[p].div) marked.push(p);          // patterns that carry lane markers
            }
        }
        // Lane markers are the norm: only rarely (~10%) let a section be marker-less (div:null), and only
        // when a marked candidate existed to skip — so almost every road keeps at least a hint of markings.
        const bare = r() < 0.06;
        const pool = (marked.length && !bare) ? marked : (cands.length ? cands : all);
        patternIdx = pool.length ? pool[(r() * pool.length) | 0] : prev.patternIdx;
    }
    const base = (PATTERN_HOLD_MIN + r() * (PATTERN_HOLD_MAX - PATTERN_HOLD_MIN)) * g.holdScale;
    const len = Math.max(i === 0 ? SECTION0_MIN_ROWS : SECTION_MIN_ROWS, Math.round(base));
    secs.push({ i, wyStart: prev ? prev.wyStart + prev.len : 0, len, patternIdx, hw: patternHw(patternIdx), lanes: ROAD_PATTERNS[patternIdx].lanes });
}
export function sectionAt(wy, g) {
    if (!g._secs) { g._secs = []; _pushSection(g); }
    const secs = g._secs;
    while (secs[secs.length - 1].wyStart + secs[secs.length - 1].len <= wy) _pushSection(g);
    // queries are near-monotonic (row generation + a bounded look-ahead) — scan back from the end
    for (let i = secs.length - 1; i > 0; i--) if (secs[i].wyStart <= wy) return secs[i];
    return secs[0];
}
// A stretch's AGE, 0 fresh .. 1 old (ADR 172, #136). One stretch = a genome SECTION in a race, a fixed
// `block` of rows in cruise (g null) — the same keys and the same salt (0x81) the marking painter's
// _blockWear hashes for paint fidelity, so a repave's fresh paint and its smooth asphalt come from one
// number. Smoothstepped across `blend` rows centred on each boundary, where the resurfacing seam sits.
// Pure: the surface painter reads it now, and a car effect can read the identical value later.
export function sectionAgeAt(wy, g, seed, block, blend) {
    let lo, hi, f;
    if (g) {
        const s = sectionAt(wy, g);
        const dStart = wy - s.wyStart, dEnd = s.wyStart + s.len - wy;
        if (s.i > 0 && dStart < blend / 2) { lo = s.i - 1; hi = s.i; f = 0.5 + dStart / blend; }
        else if (dEnd <= blend / 2) { lo = s.i; hi = s.i + 1; f = 0.5 - dEnd / blend; }
        else return 1 - hash01(s.i, seed, 0x81);
    } else {
        const b = Math.floor(wy / block), d = wy - b * block;
        if (d < blend / 2) { lo = b - 1; hi = b; f = 0.5 + d / blend; }
        else if (d > block - blend / 2) { lo = b; hi = b + 1; f = (d - (block - blend / 2)) / blend; }
        else return 1 - hash01(b, seed, 0x81);
    }
    const a = 1 - hash01(lo, seed, 0x81), b2 = 1 - hash01(hi, seed, 0x81), k = f * f * (3 - 2 * f);
    return a + (b2 - a) * k;
}
// Smooth width: sections morph across ~300 rows at each boundary (ROAD_TRANSITION_RATE's walk)
// (laneDividerLayout already derives divider count/fades from this smooth hw).
export function raceHwAt(wy, g) {
    const sec = sectionAt(wy, g);
    const into = wy - sec.wyStart;
    const tr = Math.min(roadFeel.transRows, sec.len); // morph window, never longer than the section itself
    if (sec.i === 0 || into >= tr) return sec.hw;
    const prev = g._secs[sec.i - 1];
    const k = into / tr, sm = k * k * (3 - 2 * k);
    return prev.hw + (sec.hw - prev.hw) * sm;
}
// The stretch's LANE COUNT as a smooth number: it changes across the same window, with the same ease, as the width
// above, so anything keyed on it (ADR 220's fringe) moves with the road as it widens or narrows.
export function raceLanesAt(wy, g) {
    const sec = sectionAt(wy, g);
    const into = wy - sec.wyStart;
    const tr = Math.min(roadFeel.transRows, sec.len);
    if (sec.i === 0 || into >= tr) return sec.lanes;
    const prev = g._secs[sec.i - 1];
    const k = into / tr, sm = k * k * (3 - 2 * k);
    return prev.lanes + (sec.lanes - prev.lanes) * sm;
}
// The raw field at field-row `fy`, damped for a road of half-width `hw`. Split out of raceCenterAt so the
// launch search can evaluate the field at an ARBITRARY entry point using the width the launch window will
// actually have — see pickLaunchWy. Amplitude is damped on wide sections (ADR 016 philosophy, applied via
// the SMOOTH width so no kinks) and small deviations flatten into straights via the power shaping.
function _fieldCentreAt(fy, g, hw) {
    // ⚠ All three octaves are keyed off ONE sweepWave, so lengthening it lengthens the fine texture too.
    // That matters for ADR 051: WANDER and SHARPNESS live in different octaves and are bounded by different
    // limits (heading vs curvature), so the true-plane engine must stretch the sweep WITHOUT stretching the
    // short octaves — otherwise a longer sweep flattens the very corners it is trying to leave room for.
    // The per-genome scales below default to 1, so every legacy road is byte-identical.
    const _uw = g.undWaveScale || 1, _ww = g.wigWaveScale || 1;
    let c = fbm(fy / (g.sweepWave * roadFeel.sweepWaveMul), g.seed, 2) * g.sweepAmp
          + fbm(fy / (g.sweepWave * roadFeel.undWaveMul * _uw), (g.seed ^ 0x9e3779b1) >>> 0, 2) * g.undAmp
          + fbm(fy / (g.sweepWave * roadFeel.wiggleWaveMul * _ww), (g.seed ^ 0x85ebca77) >>> 0, 1) * g.wiggleAmp;
    const damp = Math.min(1, LANE_WIDTH * 0.8 / Math.max(1, hw));
    c *= 0.6 + 0.4 * damp;
    const span = g.sweepAmp + g.undAmp + g.wiggleAmp;
    const n = c / span;
    const shape = 1 + Math.max(0, g.straightBias - roadFeel.straightSoften); // soften the curve ONSET (less flat-then-sudden)
    // ⚠ THE KINK. `sign(n)·|n|^shape` flattens the small stuff, which is what makes straights — but its
    // SECOND derivative is shape·(shape−1)·|n|^(shape−2), and for any shape < 2 that DIVERGES as n → 0.
    // The road therefore takes a curvature spike every time the field crosses its own centreline: measured
    // on a plane-sized road, 16 of the 40 sharpest curvature points sat within 12px of a zero crossing
    // (against a 9.7% base rate) and the worst was 13× the median. On screen it reads as a "kink" where
    // two curves seem to meet — which is exactly what it is, a discontinuity in curvature at the join.
    //
    // The softened form is the same curve everywhere it matters and merely bounded at the origin:
    //     n·(n² + ε²)^((shape−1)/2)   →  n·ε^(shape−1)   as n → 0   (linear, finite curvature)
    //                                 →  sign(n)|n|^shape for |n| ≫ ε (identical to the old shaping)
    // ε = 0 reproduces the old expression bit for bit, so every legacy genome is untouched; planeWiden
    // sets it for true-plane roads.
    const _eps = g.shapeSoft || 0;
    c = _eps > 0 ? n * Math.pow(n * n + _eps * _eps, (shape - 1) * 0.5) * span
                 : Math.sign(n) * Math.pow(Math.abs(n), shape) * span;
    return WIDTH / 2 + c;
}
// Road-centre world-x at wy — the seekable field. `wyPhase` (set by applyLaunch) slides WHERE IN THE FIELD
// the race starts so the opening lands on a natural straight; it shifts only the noise sampling, never the
// width/section schedule (those stay keyed to the true wy, so section 0 is still the flat spawn section and
// the damp above still reflects the road's ACTUAL width at this row).
export function raceCenterAt(wy, g) {
    return _fieldCentreAt(wy + (g.wyPhase || 0), g, raceHwAt(wy, g));
}

// ---- The LAUNCH: enter the field on a straight -----------------------------------------------------
// The race prefills a screen of dead-flat road and then generates the field from `startWy` onward. Whatever
// the field is DOING at that row is what the player meets first — and a field caught mid-bend forced the
// start ramp to "catch up" to it, which cost FAR more curvature than the bend itself. That is the whole
// "starts perfectly straight, then bends sharply" tell: the ramp was the bend.
//
// So don't fight the field, ENTER IT SOMEWHERE ELSE. Scan one full dominant sweep cycle (which always
// contains a straight) for the entry point that is flattest AT the line and stays gentlest across the next
// startFlatRows, and start the race there. The opening bend is then the field's own gradual onset out of a
// straight — subtle, and slow to arrive.
//
// Measured over 1500 rolls (300 seeds × 5 difficulties), before → after, sagitta over the opening 400 rows:
//   avg opening bend            3.05px → 0.90px          worst opening bend       16.18px → 3.55px
//   openings over the flow line 590/1500 → 3/1500        rows to the 1st corner   502 → 1234
//   sagitta the RAMP itself adds (avg) 2.45px → 0.20px   (worst 15.11px → 1.93px)
//
// Pure + deterministic per genome (it reads only the rolled field), and scale-invariant — the sagitta scales
// linearly with amplitude, so the winning entry point is the same before or after the speed-matched
// normalization in rollRaceGenome.
// TWO things make an entry point good, and only one of them is obvious:
//   • gentle AHEAD — no sharp corner inside the launch window (that's the "slow" half of the ask), and
//   • flat AT THE LINE — the field's HEADING σ where we join it. This is the one that bites: the prefill
//     points dead ahead, so the ramp has to swing the road from heading 0 to heading σ within R rows, and
//     that costs curvature ≈ σ/R however the blend is shaped. σ is a HARD CONSTRAINT, not a cost term —
//     traded off softly, the picker would happily accept a steep entry for a flatter window and hand the
//     ramp a bend sharper than anything in the field.
// A near-zero-heading entry always exists (measured min σ ≈ 0.001 across every roll, ~8× under the bar), so
// constrain σ to what the base ramp can absorb inside its sagitta budget and minimise the window sag among
// those. fitRampRows below is the backstop when the field's own corner is what's left.
const LAUNCH_BASE = 4000;        // field row the scan starts from (past the field's own origin, matching the normalization sweep)
const LAUNCH_STEP = 20;          // scan resolution in rows — finer buys nothing; the ramp absorbs the remainder
const LAUNCH_PROBE = 60;         // how often to probe sagitta across the launch window
const LAUNCH_SLOPE_W = 40;       // σ's weight as a tie-breaker once the hard constraint is met
const LAUNCH_SAG_FRAC = 0.35;    // the entry bend must stay under this share of flowSag — the race should not OPEN on a hard corner, whatever the road does later
const LAUNCH_RAMP_MAX = 8;       // never grow the ramp beyond this multiple of startRampRows
// Peak sagitta a smootherstep ramp of R rows adds when joining a heading of σ: max|d²/du²[σ·u·s(u/R)]| =
// 4.62σ/R (the 4.62 is max of 180t⁴−300t³+120t² on [0,1]), and sagitta = CHEV_D²/2 × curvature.
// ⚠ computed lazily — CHEV_D is declared further down this file, so a top-level initializer would TDZ.
const rampSagK = () => (CHEV_D * CHEV_D / 2) * 4.62;
export function pickLaunchWy(g) {
    if (!(roadFeel.startFlatRows > 0)) return LAUNCH_BASE;
    // The launch window is always inside section 0 (≥3200 rows, and startWy is ~1 screen), so the road's
    // half-width there is a constant — evaluate candidates at exactly the width they'll be driven at.
    const hw0 = patternHw(0);
    const f = (fy) => _fieldCentreAt(fy, g, hw0);
    const sag = (fy) => Math.abs((f(fy - CHEV_D) + f(fy + CHEV_D)) * 0.5 - f(fy));
    const slope = (fy) => Math.abs(f(fy + CHEV_D) - f(fy - CHEV_D)) / (2 * CHEV_D);
    const span = Math.max(LAUNCH_STEP, Math.round(g.sweepWave * roadFeel.sweepWaveMul)); // one dominant cycle — guaranteed to hold a straight
    // The steepest heading the base ramp can take on without its own bend exceeding the launch budget.
    const sigMax = roadFeel.startRampRows > 0
        ? Math.max(g.flowSag || 3, 0.1) * LAUNCH_SAG_FRAC * roadFeel.startRampRows / rampSagK() : Infinity;
    let best = LAUNCH_BASE, bestCost = Infinity, flattest = LAUNCH_BASE, flattestSig = Infinity;
    for (let p = 0; p < span; p += LAUNCH_STEP) {
        const fy = LAUNCH_BASE + p;
        const sig = slope(fy);
        if (sig < flattestSig) { flattestSig = sig; flattest = fy; }
        if (sig > sigMax) continue;
        let worst = 0;
        for (let u = 0; u <= roadFeel.startFlatRows; u += LAUNCH_PROBE) { const s = sag(fy + u); if (s > worst) worst = s; }
        const cost = worst + sig * LAUNCH_SLOPE_W;
        if (cost < bestCost) { bestCost = cost; best = fy; }
    }
    // A field that never runs straight (one long continuous sweep) clears nothing — then σ is the only thing
    // that matters, so take the flattest heading available and let fitRampRows lengthen the ramp under it.
    return bestCost < Infinity ? best : flattest;
}
// BACKSTOP: size the ramp so it never SHARPENS the road. sigMax above keeps the entry heading inside what a
// base-length ramp can absorb, but that bound assumes the field runs locally straight out of the line; where
// it doesn't, the ramp can still overshoot. So measure the ramp's OWN contribution — ramped sagitta MINUS the
// field's sagitta at the same row — and grow R until that excess is inside the launch budget. It converges:
// the excess falls as ~1/R.
// ⚠ Measure the EXCESS, never the total. Bounding total sagitta reads the field's own corners as ramp error,
// and since a longer ramp only widens the measurement window, every road with a corner near the line ran the
// ramp straight to its cap (measured: 402/2000 rolls pinned at 8× before this was excess-based).
function _launchSag(wy, g, R) {  // sagitta of the RAMPED road (mirrors roadCenterAt with an explicit R; R=0 → the raw field)
    const at = (w) => {
        const cx = raceCenterAt(w, g) + (g.cxOffset || 0);
        if (!(R > 0)) return cx;
        const t = Math.min(1, Math.max(0, (w - g.startWy) / R));
        return WIDTH / 2 + (cx - WIDTH / 2) * (t * t * t * (t * (t * 6 - 15) + 10));
    };
    return (at(wy - CHEV_D) + at(wy + CHEV_D)) * 0.5 - at(wy);
}
function fitRampRows(g, startWy) {
    const base = roadFeel.startRampRows;
    if (!(base > 0)) return 0;
    const limit = Math.max(0.05, (g.flowSag || 3) * LAUNCH_SAG_FRAC);
    let R = base;
    for (;;) {
        let excess = 0;
        for (let u = -CHEV_D; u <= R + CHEV_D; u += 10) {
            const e = Math.abs(_launchSag(startWy + u, g, R)) - Math.abs(_launchSag(startWy + u, g, 0));
            if (e > excess) excess = e;
        }
        if (excess <= limit || R >= base * LAUNCH_RAMP_MAX) return R;
        R = Math.min(base * LAUNCH_RAMP_MAX, Math.round(R * 1.4));
    }
}
// SPEED-MATCHED normalization (ADR 040) — scale the whole field so its sharpest corner lands exactly ON the
// budget. One measured pass, one multiply: curveSagAt is LINEAR in the amplitudes (the power shaping runs on
// c/span, which is scale-invariant), so this is exact rather than iterative.
//
// ⚠ MEASURE THE PAIRING THE CAR ACTUALLY DRIVES. raceCenterAt damps the field by the road's width AT THAT ROW,
// but wyPhase slides the field against the section schedule: road row startWy+k carries FIELD row launchWy+k
// damped by the WIDTH at startWy+k. Normalize against any other pairing and a corner can land in a narrower
// (less damped → sharper) section than the sweep assumed. Sized against launchWy instead of the real startWy,
// 12% of rolls drove a sharpest corner >10% over budget and 1.2% >25% — worst 1.85× — silently breaking
// the sizing contract. (Historically ADR 040's "every corner drivable flat-out"; that doctrine is RETIRED —
// see ADR 051 — but the re-run is still required, because any sizing must be done against the real startWy.)
//
// Deliberately measures the RAW field, not roadCenterAt: cxOffset cancels out of a sagitta, and the launch ramp
// only ever softens (its excess is capped at 0.35·flowSag by fitRampRows), so the peak is never inside it. That
// keeps this free of cxOffset/rampRows — which are computed AFTER it, from these amplitudes.
export function normalizeToBudget(g, startWy) {
    // ── ADR 051 branch: size against TRUE curvature, and cap STEADY HEADING separately ────────────────
    // Present only when a genome has been widened for the true-plane engine (planeWiden sets slopeMax);
    // otherwise this is the shipped single-multiply path below, untouched, and test-drivability's pins
    // are the proof of that. Two constraints instead of one:
    //   • peak |sagitta_true| ≤ g.sagBudget    — how sharp a corner the road may contain, ABSOLUTELY
    //   • peak |slope|        ≤ g.slopeMax     — how far it may lean, ABSOLUTELY
    // Neither references speed. ⛔ Do not re-derive either from TOP_SPEED_MAX / sagBudget() / a difficulty
    // fraction — that is the retired "every corner drivable flat out" doctrine, and it has crept back in
    // three times. test-drivability asserts the budget is NOT the speed-derived one, precisely to stop it.
    // Iterated, because κ_true is non-linear in amplitude: scaling the amps scales the slope exactly, but
    // the (1+m²)^1.5 correction moves with it, so one pass overshoots. It converges in 2-3 and is pure
    // (no rng draws), keeping the roll deterministic.
    if (g.slopeMax != null) {
        // ⚠ SWEEP THE WHOLE RACE, not the legacy 25000-row window. A 3-checkpoint race is ~59000 rows, so the
        // old window sized less than half of it — measured, the road ran 18.0px against a 16px budget out
        // past row 25000. That under-coverage was survivable while every corner was gentle by construction;
        // with hard corners it is the difference between a designed limit and a suggestion.
        const SPAN = 3 * FINISH_INTERVAL + 2000;   // the full race + a margin for the run-out past the line
        const STEP = 60;                            // coarser than the legacy 40 to pay for the longer span; the fine safety pass below is what actually guarantees the bound
        // TWO CONSTRAINTS, TWO KNOBS. Scaling every octave by one factor cannot satisfy both: the long sweep
        // is what makes the heading, the short octaves are what make the corner, and one multiplier trades
        // them against each other. So the sweep is sized by the HEADING headroom and the short octaves by
        // the CURVATURE headroom. They are coupled (a sweep still bends, a wiggle still leans), which is
        // why this iterates and damps rather than solving once — it converges in a handful of passes and
        // draws no random numbers, so the roll stays deterministic.
        let peakTrue = 0, peakM = 0;
        const _clamp = (x) => Math.max(0.25, Math.min(4, x));
        // ONE scan for both passes below (the iterate loop at STEP, the fine safety pass at stride 12):
        // walk the race span for the peak TRUE sagitta + peak slope, and the scale each budget implies.
        // The two copies had already begun to drift apart only in their stride — keep it that way.
        const _scanPeaks = (stride) => {
            let pT = 0, pM = 0;
            for (let k = 0; k <= SPAN; k += stride) {
                const wy = startWy + k;
                const m = Math.abs(rawSlopeAt(wy, g));
                const st = Math.abs(curveSagTrueAt(wy, g));
                if (m > pM) pM = m;
                if (st > pT) pT = st;
            }
            return { pT, pM, byCurve: pT > 0.02 ? g.sagBudget / pT : 1, bySlope: pM > 1e-4 ? g.slopeMax / pM : 1 };
        };
        for (let it = 0; it < 8; it++) {
            const sc = _scanPeaks(STEP);
            peakTrue = sc.pT; peakM = sc.pM;
            if (Math.abs(sc.byCurve - 1) < 0.01 && Math.abs(sc.bySlope - 1) < 0.01) break;   // both satisfied
            const dSlope = _clamp(Math.pow(sc.bySlope, 0.6)), dCurve = _clamp(Math.pow(sc.byCurve, 0.6)); // damped
            g.sweepAmp *= dSlope;
            g.undAmp *= dCurve; g.wiggleAmp *= dCurve;
        }
        // SAFETY, AND IT IS A FINE PASS ON PURPOSE. The loop above samples every STEP (60) rows because it
        // runs repeatedly; a peak can hide between those samples, and a road that quietly exceeds its own cap
        // is the one thing this function exists to prevent (measured: one seed in six came out 1.2° over).
        // So the guarantee is made ONCE, at 5× the resolution (stride 12), and it can only ever scale DOWN —
        // which means it cannot break the constraint it is not fixing. Cost is one extra sweep per race roll (~2 ms).
        {
            const sc = _scanPeaks(12);
            peakTrue = sc.pT; peakM = sc.pM;
            const fix = Math.min(1, sc.byCurve, sc.bySlope);
            if (fix < 1) {
                g.sweepAmp *= fix; g.undAmp *= fix; g.wiggleAmp *= fix;
                peakTrue *= fix; peakM *= fix;
            }
        }
        g.peakSag = peakTrue;        // the TRUE sharpest corner — what the drivability contract is about
        g.peakSlope = peakM;         // and the steepest steady heading the road asks for
        g._sTab = null; g._cpWy = null; _cxDrop(g);
        return g;
    }
    const sags = [];
    for (let k = 0; k <= 25000; k += 40) sags.push(Math.abs(curveSagAt(startWy + k, g))); // the road actually driven
    let peak = 0; for (const s of sags) if (s > peak) peak = s;
    const scale = peak > 0.02 ? g.sagBudget / peak : 1;                        // a field this flat has no corner to size
    g.sweepAmp *= scale; g.undAmp *= scale; g.wiggleAmp *= scale;
    g._sTab = null; g._cpWy = null; _cxDrop(g);                                            // ADR 051: the field just moved — any tabulated arc length now describes a road that doesn't exist, and the checkpoint positions derived from it are stale with it
    sags.sort((a, b) => a - b);
    g.peakSag = peak * scale;                                                  // the sharpest corner (== sagBudget)
    g.p90Sag = (sags[Math.floor(sags.length * 0.9)] || 0) * scale;             // a typical NOTABLE corner (near/under the flow line)
    return g;
}
// ── ADR 051: WIDEN A ROLLED GENOME FOR THE TRUE-PLANE ENGINE ─────────────────────────────────────────
// The lever is WAVELENGTH, not budget. Measured across 6 seeds at an unchanged sagitta budget:
//     wave×1 (shipped) → 13.1° peak heading, 1.40 road-widths of swing over a 300 m sight line
//     wave×2.5         → 14.3°,              3.27 road-widths          ← default
// i.e. the road wanders 2.3× further while its corners get GENTLER (true sagitta 1.95 of a 2.96 budget),
// because a longer sweep accumulates ANGLE without accumulating CURVATURE. Past ~3× the normalizer's
// 25000-row search stops reliably finding the peak (measured: the sizing goes non-monotonic at 4×), so
// 2-3× is the honest range — do not raise waveMul past 3 without re-sizing that sweep.
//
// A multiplier-only transform, applied AFTER the roll: it draws no random numbers, so the genome stays
// deterministic per (seed, N) and the ADR-039 archetype discipline is preserved.
// ⚠ Must run BEFORE applyLaunch — that is what normalizes, and it reads g.slopeMax to pick the branch.
export const PLANE_HEADING_CEILING = 50;   // ⚠ STRUCTURAL, not a taste setting: past this the centreline stops being a single-valued graph x(wy) and the row ring literally cannot represent the road. The design cap lives in newengineTune.maxHeadingDeg, inside this.

// ---- Per-race SINUOSITY (2026-08-21) ---------------------------------------------------------
// WHY THIS EXISTS. `planeWiden` sets an ABSOLUTE budget and `normalizeToBudget` then SCALES EVERY ROAD
// UNTIL ITS SHARPEST CORNER SITS ON IT. That is what makes the sizing honest — but with one constant
// budget it also made every road the SAME road. Measured over 6 seeds × 4 archetypes at the fixed
// capDeg 37: peak heading came out 36.6° (freeway) · 36.4° (rural) · 38.1° (mountain) · 37.0°
// (backroad) — a 1.8° SPREAD across archetypes whose curveMul ranges 0.7 → 1.35. The normalizer was
// erasing the road character that ROAD_ARCHETYPES exists to create, and every race was a 37° race.
//
// So the BUDGET itself is now the rolled trait, not a constant. Two inputs:
//   • the BAND — a per-RACE roll, so consecutive races differ (this is the variety the archetype
//     cannot supply: it rolls off the per-GAME stream and is constant for a whole season);
//   • arch.curveMul — folded in HERE, where it survives, instead of only into the pre-normalization
//     amplitude mix where the normalizer scales it back out. A freeway season is now genuinely
//     faster than a mountain season.
// Rolls from its OWN stream so the base genome's draw count/order is untouched (same discipline as
// the archetype roll) — a fixed seed still reproduces bit-for-bit.
export const PLANE_SINUOSITY_BANDS = [
    // capDeg drives peak heading almost 1:1 after normalization, and heading is the binding constraint
    // (see planeWiden's note — sagMax alone does nothing once heading binds), so the band IS the pace.
    // Corner-speed reference from newengineTune's measured dial: 20° ≈ 100 mph · 30° ≈ 84 · 40° ≈ 52.
    // RETUNED 2026-08-21 (owner: "the fun of the game is the high-speed traffic weaving, not managing
    // slow corners — sprinkle the hard ones here and there"). Twisty was [35,40]° × a 0.25 weight — a
    // QUARTER of races demanded 52-70 mph corners all race long. Now the worst REGULAR corner sits
    // ~75-88 mph (brake, never crawl), twisty is rarer (0.15), and the true monster survives as a
    // STRUCTURAL rarity instead: mountain's curveMul 1.35 × a top-of-band twisty roll pushes into the
    // PLANE_CAP_ROLL_MAX 44 clamp — ~3% of races (0.22 arch × 0.15 band), the genuine "here and there"
    // event race, and the intended home of the deferred roadside warning sign (docs/BACKLOG.md).
    { id: 'flowing', w: 0.55, capDeg: [14, 20], sagMax: [6, 9] },   // most races: fast, open, a road you carry speed through
    { id: 'mixed',   w: 0.30, capDeg: [22, 27], sagMax: [9, 11] },  // real corners (~87-95 mph), still flowing between them
    { id: 'twisty',  w: 0.15, capDeg: [28, 34], sagMax: [11, 13] }, // the seasoning — corners you genuinely brake for (~75-88 mph), never a crawl
];
export const PLANE_CAP_FLOOR = 8;    // never roll a DEAD-straight road; below this the wander stops reading as a road at all
export const PLANE_CAP_ROLL_MAX = 44; // ⚠ the ROLL's ceiling, deliberately BELOW PLANE_HEADING_CEILING (50). 50 is where the centreline stops being a single-valued graph — a rolled race must never sit ON that structural edge with no margin, and a mountain twisty (40 × curveMul 1.35 = 54) would clamp straight onto it.
export function rollPlaneShape(seed, curveMul = 1, forceId = null) {
    const r = mulberry32((((seed >>> 0) || 1) ^ 0x5be1f0b3) >>> 0); // INDEPENDENT stream — does not disturb the genome's draws
    let pick = r(), band = PLANE_SINUOSITY_BANDS[PLANE_SINUOSITY_BANDS.length - 1];
    for (const b of PLANE_SINUOSITY_BANDS) { pick -= b.w; if (pick <= 0) { band = b; break; } }
    // A pin (__pixi.setPlaneBand — the showcase/lab A/B) replaces only the BAND choice; the weighted
    // draw above still runs so the stream's draw count is identical pinned or rolled, and `t` below
    // still places the race within the band — a pinned band is a family of roads, not one road.
    if (forceId) { const f = PLANE_SINUOSITY_BANDS.find(b => b.id === forceId); if (f) band = f; }
    const t = r();                                                   // position WITHIN the band (one draw, shared by both limits so they stay consistent)
    const lerp = (a, b2) => a + (b2 - a) * t;
    return {
        band: band.id,
        capDeg: Math.max(PLANE_CAP_FLOOR, Math.min(PLANE_CAP_ROLL_MAX, lerp(band.capDeg[0], band.capDeg[1]) * curveMul)),
        sagMax: Math.max(2, lerp(band.sagMax[0], band.sagMax[1]) * curveMul),
    };
}
export function planeWiden(g, { waveMul = 2.5, sagMax = 14, capDeg = 37, shapeSoft = 0.15 } = {}) {
    capDeg = Math.min(capDeg, PLANE_HEADING_CEILING);
    g.sweepWave *= waveMul;
    // Hold the SHORT octaves at their original absolute wavelength while the sweep stretches: the sweep
    // then carries the wander (bounded by heading) and these carry the corner (bounded by curvature), so
    // the two constraints stop fighting over one amplitude. Without this, raising sagMax does nothing —
    // measured: peak sagitta pinned at 7.6px whatever the budget, because the cap that bound was heading.
    g.undWaveScale = 1 / waveMul; g.wigWaveScale = 1 / waveMul;
    g.sagBudget = sagMax;                       // ⚑ ABSOLUTE. Not sagBudget(), not TOP_SPEED_MAX, not flowFrac.
    g.slopeMax = Math.tan(capDeg * Math.PI / 180);
    g.planeAbs = true;                          // marks the genome as absolutely-sized (the lab + probes read it)
    g.shapeSoft = shapeSoft;                    // bound the curvature spike at each centreline crossing (see _fieldCentreAt's KINK note)
    g._sTab = null; g._cpWy = null; _cxDrop(g);
    return g;
}

// Pin a rolled genome to the road row the race launches from: slide the field so its chosen straight lands
// on `startWy`, re-size it to the budget along the road that pins out, re-centre it on the flat prefill, and
// size the ramp that eases out of it. Idempotent (resetRoadState calls it on every reset) — wyPhase is
// recomputed from launchWy and the re-normalization converges to scale 1 once the peak already sits on budget.
export function applyLaunch(g, startWy) {
    if (g.launchWy == null) g.launchWy = pickLaunchWy(g);
    g.wyPhase = g.launchWy - startWy;
    normalizeToBudget(g, startWy);                       // ⚠ BEFORE cxOffset — rescaling MOVES raceCenterAt(startWy)
    g.cxOffset = WIDTH / 2 - raceCenterAt(startWy, g);   // land the field's first row on the centred start (no kink)
    g.startWy = startWy;
    g.rampRows = fitRampRows(g, startWy);                // needs cxOffset + startWy above
    g._sTab = null; g._cpWy = null; _cxDrop(g);                      // ADR 051: cxOffset/rampRows/wyPhase all moved the DRAWN road, and the frame differences roadCenterAt — drop the arc table AND the checkpoint positions derived from it (normalizeToBudget above already dropped them once; this covers the writes made after it)
    return g;
}
// The road centre the game actually DRAWS AND DRIVES at wy: the field, offset onto the flat start, with the
// launch ramp eased in over startRampRows. SMOOTHERstep (6t⁵−15t⁴+10t³) — zero 1st AND 2nd derivative at both
// ends, so not just the road's slope but its CURVATURE is continuous where the prefill meets the field. (A
// plain smoothstep left a curvature JUMP at the ramp's end, s''(1)=−6: the bending snapped on.)
// ⚠ ONE definition on purpose. The generator, the off-ring segment lookup and the analytic centreline all
// call THIS — when the ramp lived inline in the generator, the analytic readers bent over the start straight
// while the generated rows were still flat, and every AI reading the centreline steered a curve the road
// hadn't taken yet.
export function roadCenterAt(wy, g) {
    const T = g._cxTab;
    if (!T) return _roadCentreCalc(wy, g);
    // ADR 274 (?cxtab=1): the centre at a whole or half row of an armed race genome is worked out once and read after that.
    // Half rows because the arc walk's last, partial step has its midpoint on one.
    const i = (wy - T.lo) * 2;
    if (!(i >= 0 && i < T.n && (i | 0) === i)) { if (i >= 0 && i < T.n) cxTabStat.frac++; else cxTabStat.out++; return _roadCentreCalc(wy, g); }
    const F = roadFeel;
    if (F.startRampRows !== T.f0 || F.sweepWaveMul !== T.f1 || F.undWaveMul !== T.f2 || F.wiggleWaveMul !== T.f3 || F.straightSoften !== T.f4 || F.transRows !== T.f5) {
        cxTabStat.stale++; return _roadCentreCalc(wy, g);   // a lab dial moved since the table was armed: its rows describe another road
    }
    const v = T.a[i];
    if (v === v) { cxTabStat.hit++; return v; }
    cxTabStat.fill++;
    return (T.a[i] = _roadCentreCalc(wy, g));
}
export const cxTabStat = { hit: 0, fill: 0, frac: 0, out: 0, stale: 0 };
// Arm the table on a race genome for rows lo..hi (whole numbers; it holds every half row between). Empty until asked; the bake's replay asks for every one.
// The table holds roadCenterAt's own result as a 64-bit float, so a read is the number the function returned.
export function armCentreTable(g, lo, hi) {
    const F = roadFeel, n = (hi - lo) * 2 + 1;
    g._cxTab = { lo, n, a: new Float64Array(n).fill(NaN), f0: F.startRampRows, f1: F.sweepWaveMul, f2: F.undWaveMul, f3: F.wiggleWaveMul, f4: F.straightSoften, f5: F.transRows };
}
// Wherever the arc table is dropped the drawn road has moved, and the centre table's rows are stale with it.
function _cxDrop(g) { if (g._cxTab) g._cxTab.a.fill(NaN); }
function _roadCentreCalc(wy, g) {
    let cx = raceCenterAt(wy, g) + (g.cxOffset || 0);
    const R = Math.max(g.rampRows || 0, roadFeel.startRampRows); // fitRampRows' sizing, but a live dial raise still bites
    if (g.startWy != null && R > 0) {
        const t = Math.min(1, Math.max(0, (wy - g.startWy) / R));
        cx = WIDTH / 2 + (cx - WIDTH / 2) * (t * t * t * (t * (t * 6 - 15) + 10));
    }
    return cx;
}

// ============================================================================
// Road archetypes + surface announcements (ADR 039)
// ----------------------------------------------------------------------------
// An archetype is a per-race identity rolled inside rollRaceGenome: it constrains
// the section chain's lane range and coherently biases fringe wobble, curve feel,
// marking style, grain and wear. Merge arrows + curve chevrons are pure functions
// of (wy, genome) — the seekable field's future knowledge made visible: the road
// announces a lane drop / hard bend BEFORE it arrives. All geometry here is pure,
// allocation-light, and node-tested (scripts/test-road-announce.mjs).
// ============================================================================

export const ROAD_ARCHETYPES = [
    // id / name / meta: the road vocabulary's header (ADR 234, above ROAD_THEMES).
    // weight: roll probability. laneMin/Max: section-chain constraint. fringeBase/Amp: dirt-fringe
    // profile (px; rural = today's 6/4). curveMul/waveMul/biasAdd: multiplier-only transforms of the
    // rolled curve params. mark: applyArchMarkBias targets (dutyT/gapT pulled by `pull`, wear clamped
    // to [wearLo,wearHi], edge/divided/reflect probabilities re-decided). chevSag: sagitta threshold
    // (px over a ±CHEV_D chord) above which chevrons paint. wearMul/grainMul: density/amplitude hints.
    { id: 'freeway',  name: 'Freeway', weight: 0.28, laneMin: 3, laneMax: 4, fringeBase: 1,  fringeAmp: 0.8,
      curveMul: 0.7,  waveMul: 1.0,  biasAdd: 0.12, // was 1.25 — its long sweeps at the drivable-curvature budget swung the heading to a ~24° top-down diagonal (unbelievable in this pinned view). At 1.0 freeway stays gentle-and-fast (curveMul 0.7) without the extreme angle.
      mark: { dutyT: 18, gapT: 26, pull: 0.8,  wearLo: 0.85, wearHi: 1.0,  pEdges: 1.0, pDivided: 0.9, pReflect: 0.85 },
      chevSag: 26, wearMul: 0.35, grainMul: 0.7, overgrow: 1, overgrowMin: 0.5, surfaces: ['blacktop', 'aged', 'concrete'],
      meta: { tier: 'A', status: 'folded', adr: 39 } },
    { id: 'rural',    name: 'Rural road', weight: 0.30, laneMin: 2, laneMax: 3, fringeBase: 6,  fringeAmp: 4,
      curveMul: 1,    waveMul: 1,    biasAdd: 0,
      mark: { dutyT: 12, gapT: 40, pull: 0.5,  wearLo: 0.6,  wearHi: 0.9,  pEdges: 0.9, pDivided: 0.5, pReflect: 0.35 },
      chevSag: 18, wearMul: 1.0,  grainMul: 1.0, overgrow: 4, overgrowMin: 0.4, surfaces: ['blacktop', 'aged', 'chipseal', 'concrete', 'gravel', 'dirt'],
      meta: { tier: 'A', status: 'folded', adr: 39 } },
    { id: 'mountain', name: 'Mountain road', weight: 0.22, laneMin: 2, laneMax: 3, fringeBase: 5,  fringeAmp: 3,
      curveMul: 1.35, waveMul: 0.7,  biasAdd: -0.18,
      mark: { dutyT: 10, gapT: 30, pull: 0.6,  wearLo: 0.7,  wearHi: 0.95, pEdges: 1.0, pDivided: 0.7, pReflect: 0.6 },
      chevSag: 10, wearMul: 0.8,  grainMul: 1.1, overgrow: 4, overgrowMin: 0.4, surfaces: ['blacktop', 'aged', 'chipseal', 'gravel', 'dirt'],
      meta: { tier: 'A', status: 'folded', adr: 39 } },
    { id: 'backroad', name: 'Back road', weight: 0.20, laneMin: 2, laneMax: 2, fringeBase: 12, fringeAmp: 5,
      curveMul: 1.1,  waveMul: 0.85, biasAdd: -0.05,
      mark: { dutyT: 9,  gapT: 70, pull: 0.75, wearLo: 0.35, wearHi: 0.6,  pEdges: 0.4, pDivided: 0.1, pReflect: 0.05 },
      chevSag: 14, wearMul: 1.8,  grainMul: 1.35, overgrow: 12, overgrowMin: 0.55, surfaces: ['aged', 'chipseal', 'gravel', 'dirt', 'clay', 'sand'],
      meta: { tier: 'A', status: 'folded', adr: 39 } },
    // note: backroad never changes lane count (2..2) → produces no merge arrows, by design.
    // surfaces: what this road type may be paved (or not) with under ADR 173 (`?newroads=1` only).
    // overgrow: ADR 220 — px of PAVEMENT the fringe typically lies over at full strength (its
    //           longest tongues go twice as far from the shoulder's outer edge). 1 is grit on a freeway's shoulder,
    //           4 buries the edge line in places, 12 is well into the lane.
    // overgrowMin: the share of that a FRESH stretch of this road type already carries, so the fringe overlaps the road
    //           everywhere and an old stretch only more. (The first cut hung on a stretch's age alone, and a backroad's
    //           first half could roll all fresh — the owner drove seed 4242 and saw none before row 34,000.)
];

// ---- Road MATERIALS (build 26) ---------------------------------------------
// What the road is PAVED WITH — a categorical axis, deliberately not a walked one. The look-walk
// gives a road continuous drift (tint ±7, grain strength); that makes every road subtly its own,
// but it can never make one road read as a DIFFERENT KIND of road. A category can: fresh blacktop,
// sun-bleached asphalt, coarse chip seal and pale concrete slabs are four surfaces you name on
// sight, and each multiplies against everything the walk is already doing.
//
// Rolled from a hash of (worldSeed, raceNumber / MATERIAL_SPAN) — so it HOLDS for a few races
// before changing. A surface that re-rolled every race would read as the world flickering rather
// than as a stretch of highway having an identity.
//
//   tint     — added to the surface colour ON TOP of the walked tint. Deliberately far wider than
//              the walk's own ±7, because this is the axis that has to carry a material read.
//   grainOct — [wavelength px, weight] octaves for the speckle bake; weights sum to 1. The
//              DOMINANT wavelength is what the eye reads as the aggregate's coarseness.
//   mottleMul/grainMul — patchiness and speckle strength, scaled against the walked values.
//   jointRows — 0 for a continuous pour; > 0 lays transverse slab joints at that pitch (concrete).
//   grip/wet  — ADR 184 (?newgrip=1 only): the surface's dry grip, and how hard rain/snow slick bites it (tractionSurf).
//   grow      — ADR 220: how readily the verge takes this surface's edge (fresh blacktop resists, dirt invites).
//   soak      — ADR 232 (default on; ?surfstate=0 leaves it out): how much of the rain slick turns this surface to mud, 0..1. Paved rows leave
//               it out (0). Mud has no memory of its own: it dries exactly as the rain slick does.
//   id / name / meta — the road vocabulary's header (ADR 234, above ROAD_THEMES); the unpaved rows below share it.
export const ROAD_MATERIALS = [
    { id: 'blacktop', grip: 1.0, wet: 1.0, grow: 0.35, name: 'Fresh blacktop', weight: 0.30, tint: [-7, -6, -4],
      grainOct: [[4, 0.50], [8, 0.30], [16, 0.20]], mottleMul: 0.6, grainMul: 0.85, jointRows: 0, next: ['aged', 'concrete', 'chipseal'],
      meta: { tier: 'B', status: 'folded', adr: 46, budget: 'grain' } },
    { id: 'aged', grip: 0.97, wet: 1.05, grow: 1.0, name: 'Aged asphalt', weight: 0.34, tint: [7, 7, 6],
      grainOct: [[4, 0.45], [8, 0.30], [16, 0.25]], mottleMul: 1.0, grainMul: 1.0, jointRows: 0, next: ['blacktop', 'chipseal', 'concrete', 'gravel'],
      meta: { tier: 'B', status: 'folded', adr: 46, budget: 'grain' } },
    { id: 'chipseal', grip: 1.0, wet: 0.9, grow: 0.9, name: 'Chip seal', weight: 0.22, tint: [12, 7, -2],
      grainOct: [[4, 0.60], [8, 0.28], [16, 0.12]], mottleMul: 1.5, grainMul: 1.35, jointRows: 0, next: ['blacktop', 'aged', 'gravel', 'dirt'],
      meta: { tier: 'B', status: 'folded', adr: 46, budget: 'grain' } },
    { id: 'concrete', grip: 0.98, wet: 1.0, grow: 0.6, name: 'Concrete slabs', weight: 0.14, tint: [34, 34, 31],
      grainOct: [[4, 0.35], [8, 0.30], [16, 0.35]], mottleMul: 0.5, grainMul: 0.70, jointRows: 120, next: ['blacktop', 'aged'],
      meta: { tier: 'B', status: 'folded', adr: 46, budget: 'grain' } },
];
export const MATERIAL_SPAN = 4;   // races a material holds for before it may change
// Pure + deterministic per (seed, race): the material for a given race. Its own hash salt, so it
// is independent of every other roll — changing it can never perturb the curve field or the walk.
export function materialAt(worldSeed, raceNumber, forceIdx = -1) {
    if (forceIdx >= 0 && forceIdx < ROAD_MATERIALS.length) return ROAD_MATERIALS[forceIdx];
    const block = Math.floor(Math.max(0, raceNumber | 0) / MATERIAL_SPAN);
    let pick = hash01(block, worldSeed, 0x4d);
    for (let i = 0; i < ROAD_MATERIALS.length; i++) {
        pick -= ROAD_MATERIALS[i].weight;
        if (pick <= 0) return ROAD_MATERIALS[i];
    }
    return ROAD_MATERIALS[ROAD_MATERIALS.length - 1];
}

// ---- THE ROAD PLAN (ADR 173, #137 — `?newroads=1` only) --------------------------------------
// The road chosen TOP-DOWN, each level inside the one above: the GAME picks a region (which places
// it may hold), the RACE picks its opening place and its road type, and the road then CHANGES along
// the race — place and surface — at random rows, each change a long blend. Two owner rules (2026-11-02):
//   · NO SEAMS where avoidable: a change is a smoothstep blend over thousands of rows, never a joint.
//   · AS RANDOM AS POSSIBLE inside LOGICAL combinations: the logic is the compatibility table carried
//     on the rows (a biome's regions / roads / surfaces / apart, an archetype's surfaces, a surface's
//     `next`); inside what that allows every pick is UNIFORM. No believability weights.
// Pure hash01 of (seed, index, salt) — no rng stream is touched, so replays and ghosts are unchanged.
// What it decides is DATA the renderer reads per row (planSurfW / planPlaceAt); it draws nothing.
//
// Unpaved surfaces take the PLACE's soil (`soil` on the biome row), mixed toward their own colour by
// `soilMix` — so the same gravel reads browner in a forest and paler on a coast.
export const UNPAVED_SURFACES = [
    { id: 'gravel', grip: 0.8, wet: 0.9, soak: 0.3, grow: 1.2, name: 'Gravel', unpaved: 1, soilMix: [[126, 121, 112], 0.65], tint: [0, 0, 0],
      grainOct: [[4, 0.55], [8, 0.30], [16, 0.15]], mottleMul: 1.3, grainMul: 1.6, jointRows: 0, next: ['aged', 'chipseal', 'dirt', 'clay', 'sand'],
      meta: { tier: 'B', status: 'folded', adr: 173, budget: 'grain' } },
    { id: 'dirt', grip: 0.82, wet: 1.25, soak: 0.8, grow: 1.3, name: 'Packed dirt', unpaved: 1, soilMix: [[0, 0, 0], 0], tint: [0, 0, 0],
      grainOct: [[4, 0.25], [8, 0.40], [16, 0.35]], mottleMul: 1.8, grainMul: 1.2, jointRows: 0, next: ['chipseal', 'gravel', 'clay', 'sand'],
      meta: { tier: 'B', status: 'folded', adr: 173, budget: 'grain' } },
    { id: 'clay', grip: 0.8, wet: 1.45, soak: 1.0, grow: 1.1, name: 'Clay', unpaved: 1, soilMix: [[150, 92, 60], 0.6], tint: [0, 0, 0],
      grainOct: [[4, 0.30], [8, 0.35], [16, 0.35]], mottleMul: 1.6, grainMul: 0.9, jointRows: 0, next: ['gravel', 'dirt', 'sand'],
      meta: { tier: 'B', status: 'folded', adr: 173, budget: 'grain' } },
    { id: 'sand', grip: 0.7, wet: 0.7, soak: 0.2, grow: 1.25, name: 'Sand track', unpaved: 1, soilMix: [[204, 182, 138], 0.6], tint: [0, 0, 0],
      grainOct: [[4, 0.40], [8, 0.35], [16, 0.25]], mottleMul: 1.2, grainMul: 0.8, jointRows: 0, next: ['gravel', 'dirt', 'clay'],
      meta: { tier: 'B', status: 'folded', adr: 173, budget: 'grain' } },
];
export const ROAD_SURFACES = [...ROAD_MATERIALS, ...UNPAVED_SURFACES];
export const surfaceById = (id) => ROAD_SURFACES.find(s => s.id === id) || ROAD_MATERIALS[0];
export const ROAD_REGIONS = [   // id / name / meta: the road vocabulary's header (ADR 234, above ROAD_THEMES)
    { id: 'heartland', name: 'Heartland',    meta: { tier: 'A', status: 'folded', adr: 173 } },
    { id: 'highland',  name: 'High country', meta: { tier: 'A', status: 'folded', adr: 173 } },
    { id: 'dry',       name: 'Dry country',  meta: { tier: 'A', status: 'folded', adr: 173 } },
    { id: 'shore',     name: 'Shoreline',    meta: { tier: 'A', status: 'folded', adr: 173 } },
];
// Live-tunable through __pixi.roadPlanTune; a change takes hold at the next race.
//   gapMin/gapMax   rows between change points          blendMin/blendMax  rows a change blends over
//   placeEvery      every Nth change point may move the place (places last longer than surfaces)
//   placeStay / surfStay  chance a change point passes with no change (rhythm, not a schedule)
//   maxSurf         distinct surfaces per race — the grain texture has one channel per surface (3: R, G, B)
//   rows            default length the plan is laid over; the game passes the race's own length + run-on, so a
//                   change past the finish can never spend one of the three grain channels
export const roadPlanTune = { gapMin: 4000, gapMax: 16000, blendMin: 1500, blendMax: 4000,
    firstMin: 2500, firstMax: 11500, placeEvery: 2, placeStay: 0.4, surfStay: 0.3, maxSurf: 3, rows: 66000 };
const _uni = (arr, u) => arr[Math.min(arr.length - 1, (u * arr.length) | 0)];
function _planPoints(seed, salt, T, rows) {
    const pts = [];
    let at = T.firstMin + hash01(0, seed, salt) * (T.firstMax - T.firstMin), k = 1;
    while (at < rows) {
        const len = Math.round(T.blendMin + hash01(k, seed, salt + 1) * (T.blendMax - T.blendMin));
        pts.push({ at: Math.round(at), len, k });
        at += len + T.gapMin + hash01(k, seed, salt + 2) * (T.gapMax - T.gapMin);
        k++;
    }
    return pts;
}
// The plan for one race. forceArchIdx (the lab's setArchetype pin) wins, and the opening place is then
// drawn from the places that allow it.
export function rollRoadPlan(worldSeed, raceSeed, forceArchIdx = -1, rows = roadPlanTune.rows, T = roadPlanTune) {
    const ws = (worldSeed >>> 0) || 1, rs = (raceSeed >>> 0) || 1;
    const region = _uni(ROAD_REGIONS, hash01(1, ws, 0xa0));
    const inRegion = [];
    ROAD_THEMES.forEach((t, i) => { if (t.regions && t.regions.includes(region.id)) inRegion.push(i); });
    const allows = (i, archId) => !!ROAD_THEMES[i].roads && ROAD_THEMES[i].roads.includes(archId);
    let archIdx, place;
    if (forceArchIdx >= 0 && forceArchIdx < ROAD_ARCHETYPES.length) {
        archIdx = forceArchIdx;
        const ok = inRegion.filter(i => allows(i, ROAD_ARCHETYPES[archIdx].id));
        place = ok.length ? _uni(ok, hash01(2, rs, 0xa1)) : (inRegion[0] ?? 0);
    } else {
        place = _uni(inRegion, hash01(2, rs, 0xa1));
        const roads = ROAD_THEMES[place].roads;
        archIdx = ROAD_ARCHETYPES.findIndex(a => a.id === _uni(roads, hash01(3, rs, 0xa2)));
    }
    const arch = ROAD_ARCHETYPES[archIdx];
    // PLACES — every placeEvery-th change point may move to a neighbouring legal place.
    const places = [{ at: 0, len: 0, idx: place }];
    for (const p of _planPoints(rs, 0xb0, T, rows)) {
        if (p.k % T.placeEvery) continue;
        if (hash01(p.k, rs, 0xb5) < T.placeStay) continue;
        const cur = ROAD_THEMES[place];
        const cand = inRegion.filter(i => i !== place && allows(i, arch.id)
            && !(cur.apart || []).includes(ROAD_THEMES[i].id) && !(ROAD_THEMES[i].apart || []).includes(cur.id));
        if (!cand.length) continue;
        place = _uni(cand, hash01(p.k, rs, 0xb6));
        places.push({ at: p.at, len: p.len, idx: place });
    }
    const placeAt = (wy) => { let i = places[0].idx; for (const p of places) if (wy >= p.at) i = p.idx; return i; };
    const legal = (pi) => arch.surfaces.filter(id => ROAD_THEMES[pi].surfaces.includes(id));
    // SURFACES — their own change points, plus one at every place change (a place may forbid the
    // surface you are on, and it must blend away WITH the place, not linger into it).
    const pts = _planPoints(rs, 0xc1, T, rows).map(p => ({ ...p, forcedBy: 0 }));
    for (const pl of places.slice(1)) pts.push({ at: pl.at, len: pl.len, k: 1000 + pl.at, forcedBy: 1 });
    pts.sort((a, b) => a.at - b.at);
    let surf = _uni(legal(places[0].idx), hash01(4, rs, 0xc0));
    const set = [surf];
    const spans = [{ at: 0, len: 0, id: surf, ch: 0 }];
    let lastEnd = 0;
    for (const p of pts) {
        if (p.at < lastEnd) continue;                                  // never start a blend inside another
        const ok = legal(placeAt(p.at + p.len));
        const mustGo = !ok.includes(surf);
        if (!mustGo && (p.forcedBy || hash01(p.k, rs, 0xc5) < T.surfStay)) continue;
        const full = set.length >= T.maxSurf;
        const pool = (ids) => ids.filter(id => id !== surf && ok.includes(id) && (!full || set.includes(id)));
        let cand = pool(surfaceById(surf).next || []);
        if (!cand.length) cand = pool(ok);
        if (!cand.length) continue;
        surf = _uni(cand, hash01(p.k, rs, 0xc6));
        if (!set.includes(surf)) set.push(surf);
        spans.push({ at: p.at, len: p.len, id: surf, ch: set.indexOf(surf) });
        lastEnd = p.at + p.len;
    }
    return { region: region.id, regionName: region.name, archIdx, arch: arch.id, places, spans, set,
             unpaved: set.map(id => surfaceById(id).unpaved ? 1 : 0), joint: set.map(id => surfaceById(id).jointRows || 0) };
}
// The biome a plan puts at row wy — the place's TARGET; the biome crossfade eases toward it.
export function planPlaceAt(plan, wy) {
    let i = plan.places[0].idx;
    for (const p of plan.places) { if (wy >= p.at) i = p.idx; else break; }
    return i;
}
// Channel weights of the surface at row wy into out[0..2] (they sum to 1): a change blends from the
// old surface to the new across [at, at + len] on a smoothstep — there is no row where it switches.
export function planSurfW(plan, wy, out) {
    out[0] = out[1] = out[2] = 0;
    const S = plan.spans;
    let k = 0;
    for (let i = 1; i < S.length; i++) { if (S[i].at <= wy) k = i; else break; }
    const cur = S[k];
    if (k > 0 && wy < cur.at + cur.len) {
        let f = (wy - cur.at) / cur.len; f = f * f * (3 - 2 * f);
        out[S[k - 1].ch] += 1 - f; out[cur.ch] += f;
    } else out[cur.ch] = 1;
    return out;
}

// ---- THE VERGE GROWS OVER THE ROAD'S EDGE (ADR 220, #167 — default on, `?overgrow=0` off) -------
// THERE IS ONE FRINGE (Amendment 1): the band between verge and pavement always overlaps the road, and has two dials
// per side, both answered here for row wy. PURE — hash01 of (row, seed), the plan and the section chain, no rng stream
// — so the surface mesh (which asks every frame) and the baked paint (which asks once) get the same answer.
//   · OVERLAP, 0..overlapMax: how far the fringe's ragged inner edge lies over the shoulder and the pavement. The
//     renderer makes it px: × (the shoulder + the road type's `overgrow`). It is the stretch's AGE (sectionAgeAt, the
//     number that already fades its paint and roughens its grain) above the road type's floor (`overgrowMin`), × the
//     surface's `grow`, × a slow PATCH field per side — which may only take it down to `patchMin`, never to nothing:
//     the edge varies along the road, it does not switch on and off. And × the stretch's LANE COUNT (Amendment 4, the
//     owner: "multilane roads, especially highways, tend to have less overlap"): `lane` per lane past two, so a
//     two-lane road is the reference and a four-lane freeway keeps well under half.
//   · GRASS, 0..grassMax: how much of the fringe the verge has taken, from the outside in. 0 is all dirt (today's
//     fringe), ~1 is mostly grass, 2 is all of it. The same age and patch, × the surface's and the PLACE's `grow`.
//   · SAND, 0..1 (Amendment 4, the owner: "sand can cover any kind of road, even highway"): the place's `drift` × its
//     own slow field per side. It owes nothing to the road type, the lanes, the surface or the age; the renderer
//     lets it lie `sandPx` over the road wherever that is more than the road's own overlap, and counts it as ground.
// Surface and place are blended exactly as the plan blends them, so there is no row where either switches.
export const overgrowTune = {
    ageLo: 0.15, ageHi: 0.6,                         // a stretch's age below ageLo adds nothing to the road type's floor; at ageHi, everything
    patchRows: 900, patchLo: 0.25, patchHi: 0.5,     // the patch field's wavelength (rows), and the band of it that counts as a full patch
    patchMin: 0.45,                                  // the least share of its overlap a row keeps between patches
    overlapMax: 1.3,                                 // ceiling on the overlap (a surface's grow can pass 1)
    grass: 1.6, grassMax: 2.2,                       // grass = this × age × surface × place × (½ + ½ patch), up to grassMax
    lane: 0.62,                                      // overlap × this per lane past two (3 lanes 0.62, 4 lanes 0.38)
    sandPx: 14, sandGrass: 1.8,                      // a full drift: px it lies over the road from the strip's inner edge (the shoulder is the first 4), and its grass dial
    sandRows: 700, sandLo: 0.35, sandHi: 0.7,        // the drift field's wavelength (rows) and the band of it that counts as a full drift
};
const _og01 = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const _ogW = [0, 0, 0];   // scratch for planSurfW
// The plan's `grow` at row wy: the surface's into out[0], the place's into out[1] (1 and 1 without a plan), and the
// place's sand `drift` into out[2] (0 without one).
export function planGrowAt(plan, wy, out) {
    out[0] = out[1] = 1; out[2] = 0;
    if (!plan) return out;
    const gs = plan._gs || (plan._gs = plan.set.map(id => surfaceById(id).grow ?? 1));
    const w = planSurfW(plan, wy, _ogW);
    let surf = 0;
    for (let c = 0; c < gs.length; c++) surf += w[c] * gs[c];
    const P = plan.places;
    let k = 0;
    for (let i = 1; i < P.length; i++) { if (P[i].at <= wy) k = i; else break; }
    let place = ROAD_THEMES[P[k].idx].grow ?? 1, drift = ROAD_THEMES[P[k].idx].drift || 0;
    if (k > 0 && wy < P[k].at + P[k].len) {          // inside the place's own blend zone
        const from = ROAD_THEMES[P[k - 1].idx], u = _og01(P[k].at, P[k].at + P[k].len, wy);
        place = (from.grow ?? 1) + (place - (from.grow ?? 1)) * u;
        drift = (from.drift || 0) + (drift - (from.drift || 0)) * u;
    }
    out[0] = surf; out[1] = place; out[2] = drift;
    return out;
}
const _ogG = [1, 1, 0];   // scratch for planGrowAt
// Writes the overlap of the left side into out[0] and the right into out[1], the grass of each into out[2] / out[3],
// and the sand of each into out[4] / out[5]. Returns whether anything lies over the edge here.
// `block` / `blend` are the marking painter's stretch length and join (cruise has no sections), as sectionAgeAt takes them.
export function overgrowAt(wy, g, plan, seed, block, blend, out, T = overgrowTune) {
    out[0] = out[1] = out[2] = out[3] = out[4] = out[5] = 0;
    const gw = planGrowAt(plan, wy, _ogG);
    if (gw[2] > 0) {   // sand: its own slow field per side, and nothing of the road's
        const xs = wy / T.sandRows, j = Math.floor(xs);
        let fs2 = xs - j; fs2 = fs2 * fs2 * (3 - 2 * fs2);
        const sL = hash01(j, seed, 0x93), sR = hash01(j, seed, 0x94);
        out[4] = gw[2] * _og01(T.sandLo, T.sandHi, sL + (hash01(j + 1, seed, 0x93) - sL) * fs2);
        out[5] = gw[2] * _og01(T.sandLo, T.sandHi, sR + (hash01(j + 1, seed, 0x94) - sR) * fs2);
    }
    const floor = (g && g.arch && g.arch.overgrowMin) || 0;
    const age = floor + (1 - floor) * _og01(T.ageLo, T.ageHi, sectionAgeAt(wy, g, seed, block, blend));
    if (age <= 0) return out[4] > 0 || out[5] > 0;
    const x = wy / T.patchRows, i = Math.floor(x);
    let f = x - i; f = f * f * (3 - 2 * f);
    const pL = hash01(i, seed, 0x91), pR = hash01(i, seed, 0x92);
    const patchL = _og01(T.patchLo, T.patchHi, pL + (hash01(i + 1, seed, 0x91) - pL) * f);
    const patchR = _og01(T.patchLo, T.patchHi, pR + (hash01(i + 1, seed, 0x92) - pR) * f);
    const over = age * gw[0] * Math.pow(T.lane, Math.max(0, (g ? raceLanesAt(wy, g) : 2) - 2)), grass = T.grass * age * gw[0] * gw[1];
    out[0] = Math.min(T.overlapMax, over * (T.patchMin + (1 - T.patchMin) * patchL));
    out[1] = Math.min(T.overlapMax, over * (T.patchMin + (1 - T.patchMin) * patchR));
    out[2] = Math.min(T.grassMax, grass * (0.5 + 0.5 * patchL));
    out[3] = Math.min(T.grassMax, grass * (0.5 + 0.5 * patchR));
    return true;
}

// ---- SIDE STREETS (ADR 225, #172) ---------------------------------------------------------------------------------
// A side street leaves the race road sideways on one side, or on both at the same row (a crossroads). Nothing comes out
// of it: parked civilians close the mouth. Everything here is pure, so the sim and the painter read ONE schedule.
//   · sizes come from the game's own numbers (LANE_WIDTH, the traffic car), never from a drawing;
//   · the schedule is a function of the race seed alone (hash01), so no shared random stream moves;
//   · `reach` is how far the side street's asphalt runs past the road's edge on a row: the drivable extent every
//     off-road reader widens the edge by (the off-road model, the player's grass test, the rumble, the marks).
// `w` is the asphalt's width in rows, `R` the corner radius, `cars` how many blockers close the mouth.
export const SIDE_STREET_SIZES = [
    { id: 'gate',   w: TRAFFIC_SIZE_W + 16, R: 10, cars: 1, gravel: true },   // a field gate or driveway: one car wide plus a margin
    { id: 'lane',   w: LANE_WIDTH,          R: 12, cars: 1, gravel: false },   // a slightly tighter corner than a street's (owner, 2026-11-13)
    { id: 'street', w: 105,                 R: 30, cars: 2, gravel: false },   // set by eye in the side-street lab (owner, 2026-11-13); still capped at the main road's width where it meets it
    // ADR 228: the town junction's avenue, two of a street's lanes each way. Only the town schedule below places it (the
    // side street row's `sizes` weight the three sizes above), and only where the main road has 3 or 4 lanes.
    { id: 'avenue', w: 210,                 R: 36, cars: 2, gravel: false, town: true },
];
// ---- THE JUNCTION KINDS (ADR 234, #185) ----------------------------------------------------------------------------
// One row per kind, with the road vocabulary's header (above ROAD_THEMES), in the order a race plans them (planJunctions
// walks the table): the exit, then side streets and town junctions, then rail crossings, then driveways, each kept clear
// of those before.
//   roads — compat with the road types: × the kind's tune `rate`, how many a race gets on each (0: none). An archId the
//           row doesn't list falls back as each planner always has: side streets and driveways to rural's, town
//           junctions and rail crossings to none. The exit lists none: a 4→3 lane drop places it, which only a freeway
//           has, and its chance is exitTune.chance (game.js), beside the other kinds' rates.
//   sizes — the side street's weights for SIDE_STREET_SIZES' first three (gate, lane, street), per road type.
//   kinds — the driveway's weights for DRIVEWAY_KINDS (gravel, paved), per road type.
// What the one planner reads (ADR 234, planJunctions below; game.js plans every race's junctions with it, _jxBake):
//   seed     — the kind's own seed: (worldSeed ^ imul(raceNumber, seed[0])) ^ seed[1]. A new kind takes a new pair.
//   sample   — where it may go and how many: the kind's own sampler, which asks fits(wy, before, after) of each
//              candidate (the rows it takes either side of wy). The exit's sampler offers only the 4→3 lane drops.
//   foot     — the rows an entry takes, [first, last]: what it paints, and what the spacing below measures from.
//   pad      — rows of plain road its needs reach past its footprint, [before, after] (absent: junctionPlanTune.pad
//              both ways). The no-go bands, the bend and the steady width are all judged over the padded footprint.
//   lanes    — the lane counts it may sit on, [fewest, most] (absent: any).
//   steady   — the width holds under it and its pad; flat — no bend there; dry — no water place near it.
//   clear    — rows of plain road it keeps between its footprint and any other kind's.
//   landmark — two landmarks keep junctionPlanTune.screen rows apart instead: never two on one screen.
// Two kinds' spacing is always the same rule: the larger of their two `clear`s, or the screen if both are landmarks.
// A kind's spacing from its own kind stays its sampler's (minGap and the rest, in its tune).
/** @typedef {(wy: number, before: number, after: number) => boolean} JunctionFits */
/**
 * @typedef {{ id: string, name: string, roads?: Record<string, number>, sizes?: Record<string, number[]>, kinds?: Record<string, number[]>,
 *   seed: number[], sample: (seed: number, rows: number, rate: number, road: string, fits: JunctionFits, o: JunctionInput) => any[],
 *   foot: (e: any, o: JunctionInput) => number[], pad?: number[], lanes?: number[], steady?: boolean, flat?: boolean, dry?: boolean,
 *   clear: number, landmark?: boolean, meta: RowMeta }} JunctionRow
 */
/** @type {JunctionRow[]} */
export const ROAD_JUNCTIONS = [
    // Its pad keeps its drop 800 rows past a checkpoint's stripe and its end 600 rows short of the next (ADR 227's margins).
    { id: 'exit', name: 'Exit ramp', seed: [0x85ebca6b, 0],
      sample: (seed, rows, rate, road, fits, o) => exitRampPlan(seed, rows, rate, o.g, o.exit, fits),
      foot: (e, o) => [e.wyB, e.wyB + o.exit.len], pad: [500, 100], clear: 600,
      meta: { tier: 'B', status: 'folded', adr: 227, cost: 'laptop +0.03 ms a frame (ADR 227 Amendment 5)' } },
    // Side streets meet two-lane roads only (ADR 225 Amendment 1), so a freeway (3–4 lanes) has none.
    { id: 'sidestreet', name: 'Side street', roads: { freeway: 0, rural: 1, mountain: 0.7, backroad: 1 },
      sizes: { freeway: [0, 0, 1], rural: [0.15, 0.2, 0.65], mountain: [0.3, 0.3, 0.4], backroad: [0.45, 0.25, 0.3] },
      seed: [0x9e3779b1, 0],
      sample: (seed, rows, rate, road, fits, o) => _jxFitW(sideStreetPlan(seed, rows, rate, road, fits), o.g),
      foot: (e) => [e.wy - e.w / 2 - e.R, e.wy + e.w / 2 + e.R], lanes: [1, 2], steady: true, flat: true, dry: true, clear: 600, landmark: true,
      meta: { tier: 'B', status: 'folded', adr: 225, cost: 'phone neutral (ADR 225 Amendment 3)' } },
    // None on a freeway (it crosses nothing at grade) or a back road (never 3 lanes).
    { id: 'town', name: 'Town junction', roads: { freeway: 0, rural: 1, mountain: 0.5, backroad: 0 },
      seed: [0x9e3779b1, 0x7a3c],
      sample: (seed, rows, rate, road, fits, o) => _jxFitW(townJunctionPlan(seed, rows, rate, road, fits), o.g),
      foot: (e) => [e.wy - e.w / 2 - townJunctionTune.run, e.wy + e.w / 2 + townJunctionTune.run], lanes: [3, 4], steady: true, flat: true, dry: true,
      clear: 600, landmark: true,
      meta: { tier: 'B', status: 'folded', adr: 228,
              cost: 'phone +0.5 ms by day, +1.3 ms at night while on screen: its four parked cars; accepted (ADR 228 Amendment 3)' } },
    // None on a freeway (it crosses nothing at grade). Its needs reach 700 rows past the tracks, as far as before them,
    // so a lane drop's arrows (they run 520 rows ahead of the drop) land past the tracks, never over the approach.
    { id: 'rail', name: 'Rail crossing', roads: { freeway: 0, rural: 1, mountain: 0.4, backroad: 1 },
      seed: [0x9e3779b1, 0x51d7],
      sample: (seed, rows, rate, road, fits) => railCrossingPlan(seed, rows, rate, road, fits),
      foot: (e) => [e.wy - railCrossingTune.before, e.wy + railCrossingTune.after], pad: [260, 660], steady: true, flat: true, dry: true, clear: 600,
      landmark: true,
      meta: { tier: 'A', status: 'folded', adr: 229, cost: 'phone neutral (ADR 229 Amendment 2)' } },
    { id: 'driveway', name: 'Driveway', roads: { freeway: 0, rural: 1, mountain: 0.6, backroad: 1.4 },
      kinds: { freeway: [0, 1], rural: [0.55, 0.45], mountain: [0.85, 0.15], backroad: [0.85, 0.15] },
      seed: [0x9e3779b1, 0x2d9b],
      sample: (seed, rows, rate, road, fits) => drivewayPlan(seed, rows, rate, road, fits),
      foot: (e) => [e.wy - e.w / 2 - e.R, e.wy + e.w / 2 + e.R], steady: true, flat: true, dry: true, clear: 600,
      meta: { tier: 'A', status: 'folded', adr: 230, cost: 'phone neutral (ADR 230 Amendment 3)' } },
];
const _J = Object.fromEntries(ROAD_JUNCTIONS.map((j) => [j.id, j]));
// A street is never wider than the main road where it meets it.
const _jxFitW = (list, g) => { for (const e of list) e.w = Math.min(e.w, 2 * raceHwAt(e.wy, g)); return list; };
export const sideStreetTune = {
    rate: 3,        // side streets a race on a rural road (× the road type's `roads` entry): RARE for now (owner, 2026-11-12)
    lead: 3200,     // rows of the race's first stretch that carry none
    tail: 1400,     // …and of its last, before the finish
    minGap: 2400,   // rows between two: never two on one screen
    len: 640,       // px the asphalt runs out from the road's edge (past any screen's side)
    both: 0.25,     // share that are crossroads (the same street on each side)
    tries: 8,       // positions tried per slot before the slot stays empty
    setBack: 30,    // px from the road's edge to the near side of the blockers
    clear: 90,      // rows over which the fringe tapers to nothing before a mouth
};
// ADR 228 (#175): THE TOWN JUNCTION. A crossroads with curbs, sidewalks and crosswalks, on a one-way road of a steady 3
// or 4 lanes only. How many a race gets per road type is the town row's `roads` (ROAD_JUNCTIONS). INFREQUENT for now
// (owner, 2026-11-13: "we will ramp up").
export const townJunctionTune = {
    rate: 1,        // town junctions a race on a rural road (× the road type's `roads` entry; a fraction is a chance)
    run: 520,       // rows the sidewalks run along the main road beyond the avenue's edge, each way (one or two screens in all)
    tries: 40,      // positions tried across the race per junction (multi-lane stretches can be short)
};
// The town schedule, sorted by wy. `fits(wy, before, after)` is the one planner's test (JunctionFits), asked of the rows
// the junction and its sidewalks take either way. Same entry shape as a side street's, side 0 (both arms), plus `town: true`.
/** @param {JunctionFits} fits */
export function townJunctionPlan(seed, rows, rate, archId, fits, T = townJunctionTune, ST = sideStreetTune) {
    const share = rate * (_J.town.roads[archId] ?? 0), out = [];
    const n = Math.floor(share) + (hash01(7, seed, 0xe0) < share - Math.floor(share) ? 1 : 0);
    const lo = ST.lead, hi = rows - ST.tail, S = SIDE_STREET_SIZES[3], half = S.w / 2 + T.run;
    if (n <= 0 || hi - lo < ST.minGap) return out;
    for (let i = 0, k = 0; i < n && k < T.tries * n; k++) {
        const wy = Math.round((lo + hash01(k, seed, 0xe1) * (hi - lo)) / 2) * 2;
        if (!fits(wy, half, half)) continue;
        if (out.some((e) => Math.abs(e.wy - wy) < ST.minGap + 2 * T.run)) continue;
        out.push({ wy, side: 0, size: 3, w: S.w, R: S.R, len: ST.len, gravel: false, cars: S.cars, k: 40 + i, town: true });
        i++;
    }
    return out.sort((a, b) => a.wy - b.wy);
}
// ADR 229 (#176): THE RAIL CROSSING (no train). A rail line crosses the race road square to it at road level. How many
// a race gets per road type is the rail row's `roads` (ROAD_JUNCTIONS).
export const railCrossingTune = {
    rate: 1,        // crossings a race on a rural road (× the road type's `roads` entry; a fraction is a chance)
    before: 440,    // rows of approach paint (RXR, stop line, crossbucks) short of the tracks' centre
    after: 40,      // rows past the centre the paint (ballast, ties) still takes
    tries: 40,      // positions tried across the race per crossing
};
// The rail schedule, sorted by wy: { wy, k }. `fits(wy, before, after)` is the one planner's test (JunctionFits), asked
// of rows [wy - before, wy + after]: the approach paint and the tracks.
/** @param {JunctionFits} fits */
export function railCrossingPlan(seed, rows, rate, archId, fits, T = railCrossingTune, ST = sideStreetTune) {
    const share = rate * (_J.rail.roads[archId] ?? 0), out = [];
    const n = Math.floor(share) + (hash01(7, seed, 0xf0) < share - Math.floor(share) ? 1 : 0);
    const lo = ST.lead + T.before, hi = rows - ST.tail;
    if (n <= 0 || hi - lo < ST.minGap) return out;
    for (let i = 0, k = 0; i < n && k < T.tries * n; k++) {
        const wy = Math.round((lo + hash01(k, seed, 0xf1) * (hi - lo)) / 2) * 2;
        if (!fits(wy, T.before, T.after)) continue;
        if (out.some((e) => Math.abs(e.wy - wy) < ST.minGap + T.before)) continue;
        out.push({ wy, k: 60 + i });
        i++;
    }
    return out.sort((a, b) => a.wy - b.wy);
}
// ADR 230 (#177): DRIVEWAYS AND FIELD GATES. Small open exits painted into the verge on one side: paint only, no traffic.
// Kinds: 0 a gravel driveway, 1 a paved driveway. `w` is the width in rows at the verge, `R` the flare. (A field gate —
// two ruts — was cut by the owner the same day.)
export const DRIVEWAY_KINDS = [
    { id: 'gravel', w: 34, R: 12 },
    { id: 'paved',  w: 36, R: 14 },
];
// How many a race gets per road type, and the two kinds' weights, are the driveway row's `roads` and `kinds`
// (ROAD_JUNCTIONS).
export const drivewayTune = {
    rate: 6,        // driveways a race on a rural road (× the road type's `roads` entry)
    minGap: 900,    // rows between two driveways
    len: 220,       // px a driveway runs out into the verge before it has faded away
    tries: 12,      // positions tried per slot before the slot stays empty
};
// The driveway schedule, sorted by wy: { wy, side (-1 / 1), kind, w, R, k }. `fits(wy, before, after)` is the one
// planner's test (JunctionFits), asked of the rows the mouth and its flare take either way.
/** @param {JunctionFits} fits */
export function drivewayPlan(seed, rows, rate, archId, fits, T = drivewayTune, ST = sideStreetTune) {
    const spec = _J.driveway, road = spec.roads[archId] != null ? archId : 'rural', mixW = spec.kinds[road], out = [];
    const n = Math.max(0, Math.round(rate * spec.roads[road])), lo = ST.lead, hi = rows - ST.tail;
    if (n <= 0 || hi - lo < T.minGap) return out;
    const slot = (hi - lo) / n;
    for (let i = 0; i < n; i++) for (let k = 0; k < T.tries; k++) {
        const j = i * 64 + k;
        const wy = Math.round((lo + (i + 0.1 + 0.8 * hash01(j, seed, 0xa1)) * slot) / 2) * 2;
        if (out.length && wy - out[out.length - 1].wy < T.minGap) continue;
        let kind = 0, acc = 0;
        const r = hash01(j, seed, 0xa2);
        for (let q = 0; q < mixW.length; q++) { acc += mixW[q]; kind = q; if (r < acc) break; }
        const K = DRIVEWAY_KINDS[kind], side = hash01(j, seed, 0xa3) < 0.5 ? -1 : 1, half = K.w / 2 + K.R;
        if (!fits(wy, half, half)) continue;
        out.push({ wy, side, kind, w: K.w, R: K.R, k: i });
        break;
    }
    return out;
}
// The race's schedule, sorted by wy. `fits(wy, before, after)` is the one planner's test (JunctionFits: bands, bridges,
// water, bends, lane changes, spacing), asked of the rows the mouth takes either way; it holds for both sides of the road
// alike. An entry: { wy, side (-1 left, 1 right, 0 both), size, w, R, len, gravel, cars, k }.
/** @param {JunctionFits} fits */
export function sideStreetPlan(seed, rows, rate, archId, fits, T = sideStreetTune) {
    const spec = _J.sidestreet, road = spec.roads[archId] != null ? archId : 'rural', mixW = spec.sizes[road], out = [];
    const n = Math.max(0, Math.round(rate * spec.roads[road])), lo = T.lead, hi = rows - T.tail;
    if (n <= 0 || hi - lo < T.minGap) return out;
    const slot = (hi - lo) / n;
    for (let i = 0; i < n; i++) for (let k = 0; k < T.tries; k++) {
        const j = i * 64 + k;
        const wy = Math.round((lo + (i + 0.1 + 0.8 * hash01(j, seed, 0xd1)) * slot) / 2) * 2;   // even: the painter scans every second row
        if (out.length && wy - out[out.length - 1].wy < T.minGap) continue;
        let size = 0, acc = 0;
        const r = hash01(j, seed, 0xd2);
        for (let q = 0; q < mixW.length; q++) { acc += mixW[q]; if (r < acc) { size = q; break; } size = q; }
        const S = SIDE_STREET_SIZES[size], half = S.w / 2 + S.R;
        if (!fits(wy, half, half)) continue;
        const first = hash01(j, seed, 0xd3) < 0.5 ? -1 : 1;
        const side = !S.gravel && hash01(j, seed, 0xd4) < T.both ? 0 : first;   // a crossroads (both sides) is never a gravel gate
        out.push({ wy, side, size, w: S.w, R: S.R, len: T.len, gravel: S.gravel, cars: S.cars, k: i });
        break;
    }
    return out;
}
// ADR 227: the rows where a 4-lane road drops to 3, in [lo, hi): where an exit may leave.
export function laneDropRows(g, lo, hi) {
    sectionAt(hi, g);   // sections are seeded per index, so generating ahead moves no stream
    const out = [], secs = g._secs;
    for (let i = 1; i < secs.length; i++) if (secs[i - 1].lanes === 4 && secs[i].lanes === 3 && secs[i].wyStart >= lo && secs[i].wyStart < hi) out.push(secs[i].wyStart);
    return out;
}
// The exit at drop row wyB: { wyB, lanes (the through lanes past it), cop (made later, when it is in view) }.
export function exitAt(wyB, g) { return { wyB, lanes: Math.round(2 * sectionAt(wyB, g).hw / LANE_WIDTH), cop: false }; }
// The exit schedule: at most one a race, at the first drop that wins its roll (`chance`) and fits. X: { lead, tail, len },
// the rows at the race's start and end that carry none, and the exit's length past the drop (game.js exitTune, exitLook).
export function exitRampPlan(seed, rows, chance, g, X, fits) {
    const drops = laneDropRows(g, X.lead, rows - X.tail - X.len);
    for (let i = 0; i < drops.length; i++) if (hash01(i, seed, 0xe1) < chance && fits(drops[i], 0, X.len)) return [exitAt(drops[i], g)];
    return [];
}
// ---- ONE JUNCTION PLANNER (ADR 234 step 3, #185) -------------------------------------------------------------------
// Every junction kind on one timeline, from the rows of ROAD_JUNCTIONS. It plans one kind at a time in table order, and
// each candidate must meet its row's needs and keep its spacing from every feature already placed. The game hands in
// the road, the rates of the kinds that are on, and the race's no-go bands; nothing here reads the game.
export const junctionPlanTune = {
    pad: 260,         // rows of plain road a junction's needs reach past its footprint, each way, unless its row says otherwise
    screen: 2200,     // rows between two landmarks' footprints: never two on one screen
    bendAt: 0.22,     // the most the road may head off straight at the junction's row (radians)…
    bendTurn: 0.14,   // …and the most it may turn across the padded footprint
    steadyStep: 100,  // rows between width samples across the padded footprint (and its far end), each within 1 px of the width at its row
    dry: 900,         // no water place within this many rows of the junction's row…
    dryStep: 300,     // …sampled this often
};
/**
 * @typedef {{ g: any, plan: any, ws: number, race: number, road: string, anyRoad?: boolean, rates: Record<string, number>,
 *   exit: { lead: number, tail: number, len: number }, bands: number[][], bendD: number }} JunctionInput
 *   g — the race genome. plan — the race's road plan (its rows; its places, for `dry`). ws, race — the world seed and the race
 *   number, for each kind's seed. road — the road type's id; anyRoad (`?tjmix=1`) reads the rural numbers on every road.
 *   rates — per kind id: the exit's chance per drop, the others' tune rates; 0 or absent plans none.
 *   bands — [first, last] row ranges no padded footprint may meet (checkpoints, the finish, bridges, gorges), sorted by
 *   first. bendD — the heading probe's half-chord (newengineTune.frameD), or 0 for no bend need.
 */
// Why a candidate does not fit: '' if it does, else the first need it fails ('band', 'water', 'bend', 'lanes', 'steady')
// or 'spacing:<kind>', the placed kind it comes too near. `line` is what is placed so far ({ J, lo, hi }).
export function junctionWhy(J, wy, before, after, o, line, T = junctionPlanTune) {
    const g = o.g, lo = wy - before, hi = wy + after, pl = lo - (J.pad ? J.pad[0] : T.pad), ph = hi + (J.pad ? J.pad[1] : T.pad);
    for (const b of o.bands) { if (b[0] >= ph) break; if (b[1] > pl) return 'band'; }
    if (J.dry && o.plan.usePlaces) for (let d = -T.dry; d <= T.dry; d += T.dryStep) if (ROAD_THEMES[planPlaceAt(o.plan, Math.max(0, wy + d))].water) return 'water';
    if (J.flat && o.bendD) {
        const t0 = frameAt(pl, g, o.bendD).theta, t1 = frameAt(ph, g, o.bendD).theta;
        if (Math.abs(frameAt(wy, g, o.bendD).theta) > T.bendAt || Math.abs(t1 - t0) > T.bendTurn) return 'bend';
    }
    const hw0 = raceHwAt(wy, g);
    if (J.lanes) { const n = Math.round(2 * hw0 / LANE_WIDTH); if (n < J.lanes[0] || n > J.lanes[1]) return 'lanes'; }
    if (J.steady) {
        for (let y = pl; y < ph; y += T.steadyStep) if (Math.abs(raceHwAt(y, g) - hw0) > 1) return 'steady';
        if (Math.abs(raceHwAt(ph, g) - hw0) > 1) return 'steady';   // and the far end, so no change hides in the last step
    }
    for (const r of line) {
        const need = Math.max(J.clear, r.J.clear, J.landmark && r.J.landmark ? T.screen : 0);
        if (Math.max(lo - r.hi, r.lo - hi) < need) return 'spacing:' + r.J.id;
    }
    return '';
}
// The race's junctions: { kinds: { [id]: entries (each sampler's own shape) }, line: [{ J, lo, hi, e }] sorted by lo }.
/** @param {JunctionInput} o */
export function planJunctions(o, T = junctionPlanTune) {
    const line = [];
    /** @type {Record<string, any[]>} */
    const kinds = {};
    for (const J of ROAD_JUNCTIONS) {
        const rate = o.rates[J.id] || 0, seed = (o.ws ^ Math.imul(o.race | 0, J.seed[0])) ^ J.seed[1];
        const got = rate > 0 ? J.sample(seed, o.plan.rows, rate, o.anyRoad ? 'rural' : o.road, (wy, b, a) => junctionWhy(J, wy, b, a, o, line, T) === '', o) : [];
        for (const e of got) { const f = J.foot(e, o); line.push({ J, lo: f[0], hi: f[1], e }); }
        kinds[J.id] = got;
    }
    line.sort((p, q) => p.lo - q.lo);
    return { kinds, line };
}
// The entry whose mouth (corners included) covers row wy, or null. The schedule is a handful of sorted entries.
export function sideStreetAt(plan, wy) {
    if (!plan) return null;
    for (let i = 0; i < plan.length; i++) {
        const e = plan[i], ext = e.w / 2 + e.R;
        if (e.wy - ext > wy) return null;
        if (wy <= e.wy + ext) return e;
    }
    return null;
}
// px of side-street asphalt past the road's edge at row wy on `side`: the full length across the street itself, the
// corner's quarter circle beside it, 0 anywhere else.
export function sideStreetReach(plan, wy, side) {
    const e = sideStreetAt(plan, wy);
    if (!e || (e.side !== 0 && e.side !== side)) return 0;
    const q = Math.abs(wy - e.wy) - e.w / 2;
    if (q <= 0) return e.len;
    return e.R - Math.sqrt(Math.max(0, e.R * e.R - (e.R - q) * (e.R - q)));
}

// Announcement geometry constants. One car length = 56 rows — glyphs are sized to read
// at speed (a 78-row arrow ≈ 1.4 car lengths; real lane-reduction arrows are LONG, ~26 ft).
export const MERGE_LOOKAHEAD = 520; // arrows start this many rows before the boundary
export const MERGE_SPACING = 130;   // glyph pitch → exactly 4 arrows per window, the last ending AT the boundary
export const MERGE_GLYPH_ROWS = 78;
export const CHEV_D = 70;           // sagitta probe half-chord
export const CHEV_LEAD = 260;       // chevrons paint this many rows before the curvature they warn about
export const CHEV_SPACING = 56;
export const CHEV_GLYPH_ROWS = 18;

// Uint hash → [0,1) — the vnoise lattice hash generalized (deterministic per (i, seed, salt)).
export function hash01(i, seed, salt) {
    let n = (Math.imul(i | 0, 374761393) + Math.imul((seed | 0) ^ (salt | 0), 668265263)) >>> 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

// ---- THE GROUND'S STRIPS (ADR 297, #311, ?groundcols=) ------------------------------------------------------------------
// What lies beside the road, as factors on the row's own ground colour, in columns `step` px apart from the road's edge out.
// A place's strips are painted in order, each over the ones before it:
//   takes: the takes (a / b / c) that carry it; take 'ab' = a's strips whole + the ones b adds at `half` · from, to: px from the road's edge · soft: px its edges fade over ·
//   wob: ± px each edge wanders along the road · f: the factor, r g b · share: how much of the road has it, on one side at a time
//   (absent = all of it, both sides) · clear: 1 = it stops short of junctions · crops: instead of f, a run of fields, two
//   pools that take turns, so a field always meets a different one.
// ⚠ FLAT GROUND (owner, 2026-12-17): a pale strip beside a dark one reads as a bank or a trench from the 3D camera. Keep a
// strip's lightness close to its neighbours', let the hue differ, and keep `soft` at 20 or more. The factors ARE each place's own
// strength (owner, 2026-12-17: Grassland at twice its first numbers, Farmland as first tuned); `amt` scales all places, for trials.
export const groundStripTune = { cols: 16, step: 16, plain: 2, amt: 1, half: 0.5, run: 5200, runFade: 900, field: 7000, fieldFade: 1400, placeFade: 2400 };
export const GROUND_STRIPS = {
    grassland: [
        { id: 'rough', takes: 'c', from: 132, to: Infinity, soft: 44, wob: 26, f: [2.00, 0.94, 1.20] },
        { id: 'mown', takes: 'abc', from: 0, to: 64, soft: 26, wob: 10, f: [1.80, 1.06, 1.30] },
        { id: 'damp', takes: 'bc', from: 84, to: 128, soft: 26, wob: 14, f: [0.48, 0.92, 0.64], share: 0.55, clear: 1 },
    ],
    farmland: [
        { id: 'field', takes: 'abc', from: 0, to: Infinity, soft: 20, wob: 0, crops: [[[1.12, 1.01, 0.90], [1.05, 1.03, 1.12]], [[0.80, 0.98, 0.90], [1.04, 0.91, 0.98]]] },
        { id: 'margin', takes: 'bc', from: 0, to: 62, soft: 26, wob: 12, f: [0.88, 1.00, 0.92] },
        { id: 'damp', takes: 'c', from: 78, to: 118, soft: 26, wob: 14, f: [0.76, 0.96, 0.96], share: 0.55, clear: 1 },
    ],
};
const _gsStep = (x) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
// The factors of one side (0 left, 1 right) at row wy, cols × rgb into out. `clear` 0..1 = how clear of a junction the row is.
export function groundStripsAt(place, take, side, wy, seed, clear, out, T = groundStripTune) {
    out.fill(1);
    const list = GROUND_STRIPS[place];
    if (!list) return out;
    for (let i = 0; i < list.length; i++) {
        const S = list[i], salt = 0x297 + i * 8 + side;
        if (!S.takes.includes(take === 'ab' ? 'b' : take)) continue;
        // the run this row is in, and how far it has handed over to the next; the right side's runs sit half a run off the left's
        const len = S.crops ? T.field : T.run, fade = S.crops ? T.fieldFade : T.runFade, x = wy + (side ? len / 2 : 0);
        const k = Math.floor(x / len), t = _gsStep((x - (k + 1) * len + fade) / fade);
        let on = 1, f = S.f;
        if (S.share) {
            const has = (q) => hash01(q, seed, 0x297 + i * 8) < S.share && (hash01(q, seed, 0x2a7 + i * 8) < 0.5 ? 0 : 1) === side ? 1 : 0;
            on = has(k) + (has(k + 1) - has(k)) * t;
        }
        if (S.crops) {
            const crop = (q) => { const p = S.crops[(q + side) & 1]; return p[(hash01(q, seed, salt) * p.length) | 0]; };
            const a = crop(k), b = crop(k + 1);
            f = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
        }
        if (S.clear) on *= clear;
        if (take === 'ab' && !S.takes.includes('a')) on *= T.half;
        if (on <= 0) continue;
        const lo = S.from + (S.from ? fbm(wy / 380, seed ^ (salt * 31), 2) * S.wob : 0), hi = S.to + (S.to < Infinity ? fbm(wy / 380, seed ^ (salt * 57), 2) * S.wob : 0);
        for (let c = T.plain; c < T.cols; c++) {   // the first columns stay plain: the road's own fringe lies on them
            const d = c * T.step;
            let w = on;
            if (S.from) w *= _gsStep((d - lo) / S.soft + 0.5);
            if (S.to < Infinity) w *= 1 - _gsStep((d - hi) / S.soft + 0.5);
            if (w <= 0) continue;
            for (let q = 0; q < 3; q++) out[c * 3 + q] += (1 + (f[q] - 1) * T.amt - out[c * 3 + q]) * w;
        }
    }
    return out;
}

// ---- Lane-drop LINE treatment (build 26 P2, revised) ------------------------
// The dropping lane's boundary line FADES OUT across this window while the arrows carry the
// message. MUTCD's wide-dotted drop line (3ft/9ft, double width) was built first and CUT by
// design call 2026-08-06: at this game's scale the dotted treatment is too small to read as a
// DISTINCT treatment — it read as the dashes varying, i.e. as a defect. A long fade says the
// same thing ("this line is going away") in a language that survives the scale, and it starts
// farther out than the arrows exactly as the records' line treatment does.
export const LANE_DROP_LINE_AHEAD = MERGE_LOOKAHEAD * 2; // the line treatment leads the arrows 2:1
// Rows until the next section boundary (1..lookahead) iff that boundary DROPS a lane;
// 0 otherwise. Sections are ≥1400 rows, so the window never reaches back into the entry
// morph, and raceHwAt is constant throughout it (the width morph happens AFTER the boundary
// — the announcement runs, THEN the lane physically merges over the ~300-row morph).
// `lookahead` defaults to the ARROW window so every existing caller (and the shipped
// test pins) stays byte-identical; the wide-dotted line passes the longer window.
export function laneDropAt(wy, g, lookahead = MERGE_LOOKAHEAD) {
    const s = sectionAt(wy, g);
    const dist = s.wyStart + s.len - wy;
    if (dist > lookahead || dist <= 0) return 0;
    return sectionAt(s.wyStart + s.len, g).lanes < s.lanes ? dist : 0;
}

// Merge-arrow glyph cross-section at `dist` rows before the boundary: writes 0..2 spans
// [dx, w, dx, w] into `out` (offsets relative to the LANE CENTRE, +x right), returns the
// span count. Extents stay inside ±LANE_WIDTH/2. Phase anchors on dist, so glyph starts land
// at dist = k·MERGE_SPACING and the final glyph ends exactly at the boundary.
//
// REDESIGNED per the US records (build 26 P2 follow-up): the MUTCD lane-reduction arrow is a
// LONG glyph — a shaft running up the dying lane that SLANTS toward the surviving lane, with
// the head at the downstream end pointing diagonally into the merge. The first cut was a
// sideways wedge + floating bar (a head lying across the lane), which is what read on screen
// as "a weird artifact" rather than as direction. This one is one solid slanted body:
//   phi 74..78  blank margin (tail)
//   phi 26..74  SHAFT, 9 px wide, centre drifting +12 → −10 (right of lane centre → flush under the head)
//   phi  4..26  HEAD, widening 2 → 26 px toward its base while the centre keeps drifting to −13
//   phi  0..4   blank margin (tip clearance)
// Small-phi = downstream = the FRONT: the tip aims forward-left, exactly the "your lane is
// ending, move left" gesture. Rightmost lane is the one that drops (one-way road), so the
// lean is always toward −x; extents: tip −13±1, head base −13±13 → [−26, 0], tail +12±4.5 —
// all inside ±LANE_WIDTH/2 (36.3).
export function mergeArrowSpansAt(dist, out) {
    const phi = dist % MERGE_SPACING;
    if (phi < 4 || phi >= MERGE_GLYPH_ROWS - 4) return 0;
    if (phi < 26) {                        // HEAD — tip at the downstream end
        const t = (phi - 4) / 22;          // 0 at the tip → 1 at the head base
        const w = 2 + 24 * t;
        out[0] = -13 + t * 3 - w / 2;      // centre −13 → −10 across the head
        out[1] = w;
        return 1;
    }
    const t = (phi - 26) / (MERGE_GLYPH_ROWS - 4 - 26); // 0 at head base → 1 at tail
    const w = 9;
    out[0] = (-10 + t * 22) - w / 2;       // centre −10 → +12: joins FLUSH under the head base, then slants right to the tail
    out[1] = w;
    return 1;
}

// GORE HATCHING (build 26) — the diagonal bars painted in a lane that is about to disappear,
// between the merge arrows. Real lane drops hatch the closing wedge; it is the single clearest
// "this lane is ending" cue there is, and the arrows alone read as advisory by comparison.
//
// Pure function of `dist` (rows before the boundary), exactly like mergeArrowSpansAt, so it bakes
// into the paint AND glow treadmills identically. Writes one [dx, w] span relative to the LANE
// CENTRE and returns 0 or 1.
//
// The bar SLANTS: its offset walks across the lane as dist falls, so the hatch leans toward the
// lane it is merging into. Bars sit on the arrow's own MERGE_SPACING grid but in the gap BETWEEN
// glyphs, so a hatch and an arrow can never overlap.
export const GORE_BAR_ROWS = 10;   // thickness of one diagonal bar, in rows
export function mergeHatchSpansAt(dist, out) {
    const phi = dist % MERGE_SPACING;
    // Live only in the gap after a glyph has finished — never under an arrow.
    if (phi < MERGE_GLYPH_ROWS + 12 || phi > MERGE_SPACING - 12) return 0;
    const local = phi - (MERGE_GLYPH_ROWS + 12);
    const span = MERGE_SPACING - 24 - MERGE_GLYPH_ROWS;
    const cyc = GORE_BAR_ROWS * 3;                 // bar, then twice its width of clear road
    if (local % cyc >= GORE_BAR_ROWS) return 0;
    // Slant: 0 at the far end of the window, full lane offset at the boundary.
    const t = 1 - Math.max(0, Math.min(1, local / span));
    const w = 14;
    out[0] = -w / 2 + (t - 0.5) * 18;
    out[1] = w;
    return 1;
}

// Signed sagitta (px) of the road centre over a ±D chord — the curvature measure for
// chevrons. cxOffset-invariant (it cancels) and continuous in wy.
export function curveSagAt(wy, g, D = CHEV_D) {
    return (raceCenterAt(wy - D, g) + raceCenterAt(wy + D, g)) * 0.5 - raceCenterAt(wy, g);
}

// ============================================================================
// ADR 051 — THE ROAD FRAME (?newengine). Pure, seekable, node-tested.
// ----------------------------------------------------------------------------
// The shipped engine measures the road HORIZONTALLY: a row's width is the horizontal span cx±hw, "how far
// off the road am I" is a horizontal distance, and every marking period counts rows. That is only honest
// while the road is nearly vertical, which is exactly why the drawn heading has always been capped.
//
// These functions give a row the frame it was missing: the tangent slope m = dcx/dwy, its angle θ, the
// secant sec = 1/cos θ = √(1+m²), and its arc length s. With them:
//   • a constant-PERPENDICULAR-width road has the horizontal half-span hw·sec  (edges = cx ∓ hw·sec)
//   • road-frame lateral distance is (x − cx)·cos θ = (x − cx)/sec
//   • arc length is ∫ sec d(wy) — the distance a car actually drives, not the distance it advances
// All of it is a pure function of (wy, genome), so it stays seekable and deterministic like the rest of the
// road model. Nothing here is engine-gated: the CALLERS decide (flag off, they simply don't ask).
//
// ⚠ These read the RAW field (raceCenterAt), matching curveSagAt/normalizeToBudget, EXCEPT frameAt/arcLen,
// which must describe the road as DRAWN AND DRIVEN — so they difference roadCenterAt and inherit the launch
// ramp. Get this backwards and the frame disagrees with the road through the whole opening straight.
export const FRAME_D = 8;   // half-width (rows) of the tangent's central difference — mirrors CHEV_D's scale: small enough to track a real bend, wide enough not to read field noise as slope

// Tangent slope dcx/dwy of the road as drawn, by central difference. Note wy DECREASES down-road (rows count
// backwards from the ring head), but slope is measured per +wy consistently everywhere here, so the frame's
// sign convention only has to agree with itself — every consumer below derives from this one function.
export function roadSlopePure(wy, g, D = FRAME_D) {
    return (roadCenterAt(wy + D, g) - roadCenterAt(wy - D, g)) / (2 * D);
}
// The full frame at wy: slope, angle, and secant. sec ≥ 1 always, and equals 1 exactly on a straight.
export function frameAt(wy, g, D = FRAME_D) {
    const m = roadSlopePure(wy, g, D);
    return { m, theta: Math.atan(m), sec: Math.sqrt(1 + m * m) };
}

// ── Arc length ───────────────────────────────────────────────────────────────
// s(wy) = ∫ sec d(wy), tabulated in fixed-size chunks and memoized on the genome so a seek is O(1) amortized
// and the walk is never repeated. The table is anchored at ARC_BASE_WY = 0 so s is absolute and comparable
// across the whole run (and never negative — the prefill floor keeps every paintable row at wy ≥ 0).
//
// ⚠ INVALIDATION IS LOAD-BEARING: normalizeToBudget and applyLaunch MUTATE the field (amplitudes, wyPhase,
// cxOffset, rampRows) and both re-run on every reset. A table built before that mutation describes a road
// that no longer exists — and because checkpoints are placed BY ARC LENGTH, a stale table silently moves
// every checkpoint in the race. Both functions therefore drop `g._sTab`; don't add a third mutator without
// doing the same.
const ARC_CHUNK = 256;   // rows per tabulated chunk — the table costs one float per 256 rows (a 25k-row race: ~100 floats)
const ARC_STEP = 16;     // integration step inside a chunk; sec varies on the sweep wavelength (~1250 rows), so 16 is far finer than the signal
// The scalar secant √(1+m²) at a midpoint wy — frameAt's `sec` without the object, for the three
// integration loops below. ⚠ Keep the expression EXACTLY this shape (Math.pow(m, 2), NOT m*m, which is
// what frameAt uses): the arc table places every checkpoint and must stay bit-reproducible, so the
// refactor may move the expression but never rewrite it.
const _secMidAt = (wy, g, D) => Math.sqrt(1 + Math.pow(roadSlopePure(wy, g, D), 2));
export function arcLenAt(wy, g, D = FRAME_D) {
    if (wy <= 0) return Math.max(0, wy);                    // flat prefill region: s ≡ wy (the field is centred and straight there)
    let tab = g._sTab;
    if (!tab) { tab = g._sTab = [0]; }                      // tab[k] = arc length at wy = k·ARC_CHUNK
    const need = Math.ceil(wy / ARC_CHUNK);
    for (let k = tab.length; k <= need; k++) {              // extend on demand, never rebuild (the sectionAt/_pushSection pattern)
        const w0 = (k - 1) * ARC_CHUNK, w1 = k * ARC_CHUNK;
        let acc = 0;
        for (let w = w0; w < w1; w += ARC_STEP) {           // midpoint rule — exact for the linear part of sec, no endpoint bookkeeping
            acc += _secMidAt(w + ARC_STEP / 2, g, D) * ARC_STEP;
        }
        tab[k] = tab[k - 1] + acc;
    }
    const ci = Math.floor(wy / ARC_CHUNK), base = ci * ARC_CHUNK;
    let s = tab[ci];
    for (let w = base; w < wy; w += ARC_STEP) {             // walk the remainder of the partial chunk
        const step = Math.min(ARC_STEP, wy - w);
        s += _secMidAt(w + step / 2, g, D) * step;
    }
    return s;
}
// Inverse: the wy whose arc length is s. Monotone (sec ≥ 1 > 0), so a bisection on the chunk table then a
// short local walk converges without any derivative work. Used to place checkpoints at honest arc miles.
export function wyAtArcLen(s, g, D = FRAME_D) {
    if (s <= 0) return s;
    arcLenAt(s, g, D);                                      // s ≤ arc(s) since sec ≥ 1 ⇒ this extends the table far enough to bracket
    const tab = g._sTab;
    let lo = 0, hi = tab.length - 1;
    if (s >= tab[hi]) { lo = hi; } else {
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (tab[mid] <= s) lo = mid; else hi = mid; }
    }
    let wy = lo * ARC_CHUNK, acc = tab[lo];
    for (let guard = 0; guard < 4096 && acc < s; guard++) { // walk forward in ARC_STEP rows, then linear-interpolate the last partial step
        const sec = _secMidAt(wy + ARC_STEP / 2, g, D);
        const d = sec * ARC_STEP;
        if (acc + d >= s) return wy + (s - acc) / sec;
        acc += d; wy += ARC_STEP;
    }
    return wy;
}

// Chevron glyph at wy: 0 = none, else ±1 (bend direction) with [dx, w] written into `out`
// (offset relative to the ROAD CENTRE). Each 18-row "<" glyph probes the field ONCE at
// its own anchor (glyphStart + CHEV_LEAD) — a glyph either fully paints or fully doesn't,
// and it warns about curvature CHEV_LEAD rows ahead of itself.
export function chevronAt(wy, g, thr, hw, out) {
    const phi = ((wy % CHEV_SPACING) + CHEV_SPACING) % CHEV_SPACING;
    if (phi >= CHEV_GLYPH_ROWS) return 0;
    const anchor = wy - phi + CHEV_LEAD;
    const sag = curveSagAt(anchor, g);
    if (Math.abs(sag) < thr) return 0;
    const dir = sag > 0 ? -1 : 1; // sign convention verified in the harness (ADR 039)
    const dy = Math.abs(phi - CHEV_GLYPH_ROWS / 2);
    const off = dir * (hw * 0.45 - dy * (hw * 0.8 / (CHEV_GLYPH_ROWS / 2)));
    const w = 5;
    out[0] = off - w / 2; out[1] = w;
    return dir;
}

// Marking dashes must READ as stripes — never stubs or dots. Their length (duty) is held to at least
// MARK_MIN_STRIPE_ASPECT × their width (w). w only rolls 2 or 3, so the single combination that would
// slip under the rule is a bold 3px dash at the shortest duty (8 → only 2.67×); this lifts it to the 3×
// floor and grows the period by the same amount, PRESERVING the gap (the road-type spacing). Pure
// post-processing — it consumes NO rng — so a genome's deterministic draw order is never perturbed
// (the shipped pins in scripts/test-road-announce.mjs stay byte-identical). Applied at the end of the
// base roll AND again after the archetype pull (which moves duty but not w).
const MARK_MIN_STRIPE_ASPECT = 3;
function enforceStripeAspect(m) {
    const minDuty = MARK_MIN_STRIPE_ASPECT * m.w;
    if (m.duty < minDuty) { m.period += minDuty - m.duty; m.duty = minDuty; }
}

// Archetype bias for the marking genome — applied AFTER rollMarkGenome on its OWN rng
// stream, so the base roll's draw order stays byte-identical for every seed (the shipped
// genomic look under walk mode must never restyle). Pulls dash geometry toward the
// archetype's targets, clamps wear into its band, re-decides the boolean styles.
export function applyArchMarkBias(m, arch, seed) {
    const r = mulberry32((((seed >>> 0) || 1) ^ 0x51ab77c3) >>> 0);
    const b = arch.mark, k = b.pull;
    m.duty = Math.max(4, Math.round(m.duty + (b.dutyT - m.duty) * k));
    const gap = Math.max(3, Math.round((m.period - m.duty) + (b.gapT - (m.period - m.duty)) * k));
    m.period = m.duty + gap;
    enforceStripeAspect(m);                            // keep dashes reading as stripes after the pull (length ≥ 3× width; w unchanged here)
    m.wear = Math.min(b.wearHi, Math.max(b.wearLo, m.wear));
    m.edges = r() < b.pEdges;
    m.divided = r() < b.pDivided;
    m.reflect = r() < b.pReflect;
    return m;
}

// MOVED VERBATIM from game.js (ADR 039) so the node tests can pin its output per seed —
// the shipped genomic look's per-race style roll. Do not change its draw order, ever.
export function rollMarkGenome(seed) {
    const r = mulberry32((seed >>> 0) ^ 0x9e2b5a3c);
    // Lane markers are STRIPES — never as short as a dot (≥ several px), and never solid (always a gap).
    // The dash LENGTH stays in a "stripe" range; only the SPACING varies, from very short (dense dashes)
    // to distant (sparse), which is what reads as different road types. enforceStripeAspect (below) then
    // guarantees the length never falls under 3× the width, so even a bold dash can't read as a stub.
    const duty = 8 + (r() * 14 | 0);                               // stripe length 8..21 px (minimum several)
    const gap = Math.max(3, Math.round(duty * (0.4 + r() * 3.4))); // spacing ~3 (very short) .. ~distant
    const period = duty + gap;
    // Surface tint — a small asphalt colour shift so roads differ as MATERIAL, not just markings.
    const tA = 6 + r() * 10, band = (r() * 4) | 0;
    const tint = band === 1 ? [tA, tA * 0.35, -tA * 0.5]          // warm (sun-baked)
               : band === 2 ? [-tA * 0.5, 0, tA * 0.9]            // cool (fresh/blue-grey)
               : band === 3 ? [tA * 0.7, tA * 0.7, tA * 0.7]      // lighter (worn/concrete-ish)
               : [0, 0, 0];                                       // neutral
    const g = {
        edges: r() < 0.88, divided: r() < 0.6, period, duty,
        wear: 0.6 + r() * 0.4, w: r() < 0.22 ? 3 : 2,
        reflect: r() < 0.45,  // reflector "botts dots" between dashes (glow bright at night)
        tint, _tintBand: band, // _tintBand: which tint preset rolled (so the genome lab can reflect it)
    };
    enforceStripeAspect(g);   // stripes read as stripes: duty ≥ 3× w (post-roll, no rng — draw order stays pinned)
    return g;
}
