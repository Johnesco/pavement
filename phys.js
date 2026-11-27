// phys.js — THE RAPIER CONTACT ISLAND (ADR 080: Rapier in place; Bevy is the sequel's engine). Rapier 2D
// (Rust→wasm, vendor/rapier2d-compat-0.19.3.mjs) is the game's car↔car contact resolver. It began as the
// ?phys=1 spike (2026-07-30); since ADR 051 folded it into the true-plane engine (2026-08-21) it is the
// DEFAULT. ?phys=0 is the escape: game.js never imports this file and the legacy _resolveContact runs, as
// it also does until (or unless) the wasm arrives. NOT a rewrite of the handling model: every car keeps its
// existing kinematic driver (stepCar / stepTraffic / stepRivals / stepChaser move the cars exactly as
// before), and the island runs AFTER all of them each frame as a drop-in replacement for _resolveContact's
// impulse half. What it adds over the hand-rolled law is the part that CAN'T be hand-rolled per-pair: real
// contact manifolds on ROTATED colliders (a broadside car blocks broadside), torque from offset impacts
// (corner hits SPIN cars), and a simultaneous multi-contact solve (stable pile-ups instead of pairwise
// fling). The spin it hands back is not cosmetic: game.js's sim pack (physTune.sim, on with the default
// engine since 2026-08-21) makes thrust follow the nose and steering fade mid-spin until the car recovers.
//
// Frame contract (see stepPhysIsland in game.js, which owns all game-state mapping):
//   · Coordinates are SCREEN px: x lateral, y down-screen — the pinned-player frame. That is legitimate
//     physics: contact impulses depend only on RELATIVE velocities (Galilean invariance), and positions are
//     re-synced from game truth every frame, so the frame's mild non-inertia (player accel) can't accumulate.
//   · Velocities are the game's own contact-law values: lateral px/s, forward speed·SCROLL_MULTIPLIER
//     mapped to vy = −fwd (up-screen is forward).
//   · Every frame each island car's body is teleported to the game's post-stepper pose, given its game
//     velocity, stepped once at the frame dt, and read back as DELTAS vs the contact-free expectation
//     (pos + vel·dt). Contact-free ⇒ all deltas are exactly 0 ⇒ the game is untouched. In contact, the
//     deltas are the honest mass-split impulse + separation + torque, and game.js applies them through the
//     same rules _applyContact used (player forward POSITION stays pinned — state.distance is the camera
//     clock).
//   · Rotation: bodies carry game heading + accumulated physics spin (o._physAng). e.dAng returns the
//     step's spin increment (wrapped); game.js integrates/decays _physAng and _physAngVel — the island
//     never owns long-term angle state, so a dropped body loses nothing but its spin.
// Bodies are keyed by GAME OBJECT identity and mark-and-swept every step: a car absent from one frame's
// list (despawned, off-range, flyby cop, finish watch) is removed — no stale bodies across race resets.
// ADR 215: an entry marked `solo` (nothing within reach, decided in game.js) stays in the list but not in the solve:
// its body, if it has one, is REMOVED, and its readback is the free-body answer written here.
// ⚠ REMOVED, NOT DISABLED (ADR 215 Amendment 1, 2026-11-11). It was setEnabled(false), to save rebuilding the body when
// the car comes back into reach. But Rapier 0.19.3 keeps solving contacts against the collider of a disabled body, and a
// disabled body is never moved again, so every culled car left an invisible stopped box where it was last in reach. The
// next car to drive through that spot while in reach of anything (the car behind it in a queue, as you pass) was shoved
// sideways by nothing. Measured on one seeded 60 s race: 67 of the 70 civilian body-steps the solver moved were against
// a switched-off collider (49 px of shove, kicks to 75 px/s); with the cull off, none.
export async function createPhysIsland() {
    const RAPIER = (await import('./vendor/rapier2d-compat-0.19.3.mjs')).default;
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: 0 });    // top-down: no gravity
    const bodies = new Map();                          // game object → { body, col, mass, fric, stamp, ex, ey, setAng }
    let stamp = 0;

    // ⚠ THE WORLD IS IN PIXELS — TELL RAPIER SO. Rapier's recovery constants are NORMALIZED against
    // `lengthUnit` ("how many world units make a metre"), which defaults to 1. In a metres world that is
    // right; in ours every one of them lands orders of magnitude too small. The one that bites is
    // max_corrective_velocity (normalized 10.0): at lengthUnit 1 the solver may unstack an overlap at no
    // more than 10 PX PER SECOND — 0.17 px a frame — while the cars themselves travel at ~450.
    // MEASURED (staged 12 px lateral overlap, 2026-08-22): frame 1 recovered 1.95 px on the impulse
    // alone, then 0.16, 0.15, 0.07, 0.06, 0.05 … — decaying INTO the cap, never clearing. The pair was
    // still 7 px inside each other 26 frames later, driving on. That is the "cars pass through each
    // other" report. Raise it and the curve becomes 1.80, 1.53, 1.30, 1.10 … — 15% of the remaining
    // penetration per frame, which is exactly the legacy resolver's Baumgarte bias (contactTune.beta),
    // i.e. the firmness the island was meant to inherit. Anything ≥ ~20 measures identically; the
    // sweep and the chosen value live on game.js physTune.lengthUnit, which drives setLengthUnit below.
    // ⚠ A CHANGE DROPS EVERY BODY, DELIBERATELY. `lengthUnit` rescales the solver's constants, and
    // moving it under live bodies mid-simulation is not a supported edit — it is the prime suspect for
    // a "RangeError: Invalid array length" that only ever appeared in probes A/B-ing this dial live
    // (2026-08-22; never reproduced in a plain race, and the game itself sets it once at boot and never
    // touches it again, so no player ever took this path). Rather than forbid the dial — an A/B on it
    // is exactly how its value was chosen — make it SAFE: mark-and-sweep already recreates a body from
    // the game's pose on the next step, and long-term spin state lives on the game object, so a dropped
    // body loses nothing. Costs one frame of body recreation on a dev poke, and nothing in a real game.
    let lengthUnit = 0;
    const setLengthUnit = (v) => {
        if (!(v > 0) || v === lengthUnit) return;
        lengthUnit = v;
        world.integrationParameters.lengthUnit = v;
        for (const [, rec] of bodies) world.removeRigidBody(rec.body);
        bodies.clear();                      // next step() rebuilds them at the game's current poses
    };

    const _v = { x: 0, y: 0 };
    const _sweep = (rec, o) => { if (rec.stamp !== stamp) { world.removeRigidBody(rec.body); bodies.delete(o); } };   // deleting the visited entry mid-forEach is safe for a Map
    // Create-on-first-sight; only the LIVE dials (mass — the cop ram-mode flips 1.9↔4.0 mid-chase — and
    // friction) are updated on an existing body. Collider dims are fixed at creation: they come from the
    // shared pair box, which nothing changes mid-race.
    function _ensure(e) {
        let rec = bodies.get(e.o);
        if (rec && (rec.hx !== e.hx || rec.hy !== e.hy || rec.r !== e.r || rec.shape !== (e.shape || null))) {   // live dim or shape change (?phys=2 fender, ADR 243's ends
            world.removeRigidBody(rec.body);                                   // toggle) → rebuild the body; spin
            bodies.delete(e.o);                                                // state lives on the game object, so
            rec = null;                                                        // nothing is lost
        }
        if (!rec) {
            const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
                .setTranslation(e.x, e.y)
                .setCanSleep(false)        // teleported every frame — sleep would just add wake churn
                .setCcdEnabled(true));     // cheap at island size; guards the fastest cop closes
            // roundCuboid takes the CORE half-extents (total = core + radius) — e.hx/e.hy are the game's
            // per-car half extents (the shared pair box halved), e.r the per-car corner radius, so two
            // unrotated colliders reproduce _carSep's pair geometry exactly and the damage PROBES (the
            // gated _resolveContact) fire on the same overlaps the island resolves.
            // ADR 243: e.shape (car-local core vertices, x y pairs) = a rounded convex hull with bulging ends instead of the box.
            const shape = e.shape || null;
            const desc = (shape && RAPIER.ColliderDesc.roundConvexHull(Float32Array.from(shape), e.r))
                || RAPIER.ColliderDesc.roundCuboid(Math.max(1, e.hx - e.r), Math.max(1, e.hy - e.r), e.r);
            const col = world.createCollider(desc
                .setFriction(e.fric)
                .setRestitution(0)         // the collision-feel rule: no marble bounce, ever
                .setMass(e.mass), body);
            rec = { body, col, mass: e.mass, fric: e.fric, hx: e.hx, hy: e.hy, r: e.r, shape, stamp: 0, ex: 0, ey: 0, setAng: 0 };
            bodies.set(e.o, rec);
        }
        if (rec.mass !== e.mass) { rec.col.setMass(e.mass); rec.mass = e.mass; }
        if (rec.fric !== e.fric) { rec.col.setFriction(e.fric); rec.fric = e.fric; }
        return rec;
    }

    // Dev timing (game.js's ?trafprobe=1 sets prof.on and drains the sums): ms in the pose writes, in Rapier's own step, and
    // in the readback. Off, it is three boolean tests a step.
    const prof = { on: false, set: 0, world: 0, read: 0 };
    return {
        version: '0.19.3', prof,
        world, RAPIER,                     // exposed for __pixi poking / future dials
        bodyCount: () => bodies.size,
        setLengthUnit,                     // px per "metre" — scales Rapier's normalized recovery constants (see above)
        lengthUnit: () => lengthUnit,
        // list = pooled entries [0..n): { o, x, y, ang, vx, vy, mass, hx, hy, r, fric } →
        // writes back { dvx, dvy, dpx, dpy, dAng, angVel } onto each entry.
        step(list, n, dt) {
            stamp++;
            let live = 0, pt = prof.on ? performance.now() : 0;
            // One scratch vector for every set*() call (#128 A9): Rapier copies x/y into its own raw vector inside
            // the call and keeps no reference, so the per-body {x, y} literals were pure garbage.
            for (let i = 0; i < n; i++) {
                const e = list[i];
                if (e.solo) continue;                      // ADR 215: out of the solve, and no body made for it; one it had is swept below (its stamp is stale), see the header on why it is not merely disabled
                const rec = _ensure(e);
                live++;
                const ang = e.ang + (e.o._physAng || 0);   // game heading + accumulated physics spin
                _v.x = e.x; _v.y = e.y; rec.body.setTranslation(_v, true);
                rec.body.setRotation(ang, true);
                _v.x = e.vx; _v.y = e.vy; rec.body.setLinvel(_v, true);
                rec.body.setAngvel(e.o._physAngVel || 0, true);
                rec.stamp = stamp;
                rec.ex = e.x + e.vx * dt;                  // contact-free landing spot (semi-implicit Euler,
                rec.ey = e.y + e.vy * dt;                  // no gravity/damping ⇒ exact) — the delta baseline
                rec.setAng = ang;
            }
            bodies.forEach(_sweep);                        // sweep bodies whose car left the island OR went solo this frame (forEach, not for…of: no entry array per body; same insertion order)
            if (prof.on) { const t = performance.now(); prof.set += t - pt; pt = t; }
            // ADR 215: with every car out of reach there is nothing enabled to step. (live === n whenever nothing is
            // marked solo, so without the cull this only ever skips an empty list's step.)
            if (live > 0 || n === 0) { world.timestep = dt; world.step(); }
            if (prof.on) { const t = performance.now(); prof.world += t - pt; pt = t; }
            for (let i = 0; i < n; i++) {
                const e = list[i];
                if (e.solo) {                              // free body: nothing changes, and the spin carries on
                    const av = e.o._physAngVel || 0;
                    e.dvx = 0; e.dvy = 0; e.dpx = 0; e.dpy = 0; e.dAng = av * dt; e.angVel = av;
                    continue;
                }
                const rec = bodies.get(e.o);
                const t = rec.body.translation(), v = rec.body.linvel();
                e.dvx = v.x - e.vx; e.dvy = v.y - e.vy;
                e.dpx = t.x - rec.ex; e.dpy = t.y - rec.ey;
                e.dAng = _wrapPi(rec.body.rotation() - rec.setAng); // Rapier stores angle wrapped (−π, π] — wrap the
                e.angVel = rec.body.angvel();                       // difference so a set near ±π can't read as a full turn
            }
            if (prof.on) prof.read += performance.now() - pt;
        },
    };
}

function _wrapPi(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
}
