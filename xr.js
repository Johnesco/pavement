// xr.js — ENTER VR on a headset (ADR 259, #268). Loaded by game.js with a dynamic import() ONLY under ?xr=1,
// so desktop and phone players never fetch it.
//
// Slice 1 of ADR 262: the game is shown as one flat screen in front of the player, and the Touch controllers are
// folded into ONE standard-mapping pad that game.js's existing pad reader consumes (activePad()). The game itself
// does not know it is in VR: Pixi renders its canvas exactly as on a monitor, and this module copies that canvas
// onto a quad drawn per eye in a separate, xrCompatible WebGL context (isolated from Pixi's GL state).
//
// While a session runs, the HEADSET paces the frames: Pixi's ticker is stopped and stepped from
// session.requestAnimationFrame, and the 65 fps cap is lifted (the Quest runs 72/90 Hz; a cap would halve it).
// Everything is restored when the session ends.
//
// THE STEREO SCREEN (ADR 262 route A, #267): when the 3D view is live, each eye gets its own render. game.js's tiltEye(e)
// moves the camera e world px sideways (the camera only pans, so a sideways pair is exactly what it can do) and re-poses
// the models and signs; the world buffer is drawn once in the tick and shared. To spend one extra stage render a frame,
// not two, the eyes alternate: the tick renders the eye the camera was left at, the extra pass renders the other. Each
// eye's image is shifted sideways by what tiltEye returns, so the two converge on the player's car (it sits at the
// screen's depth; nearer things stand out, the road ahead sinks in). The separation is set each frame so that the far
// distance (where the camera's shift is all disparity) lands XR_FAR_M apart on the screen: under the ~6.4 cm between a
// player's eyes, which no stereo picture may pass (the eyes would have to diverge). ?xrdepth= sets it in cm (default 3.5;
// 0 = one picture for both eyes); ?xreye= pins the separation in world px instead. The HUD is drawn in both pictures, so
// it sits at the car's depth.
//
// ?xremu=1 loads Meta's IWER (Immersive Web Emulation Runtime) first and fakes a Quest 3, so all of this can be
// driven from a desktop browser without the headset. Dev only.

const IWER_URL = 'https://cdn.jsdelivr.net/npm/iwer@2.8.0/+esm';   // pinned, like every other dependency

const SCREEN = { dist: 2.2, width: 2.6, y: -0.05 };   // metres, in the 'local' space (origin = the head at session start)
const STICK_PICK = 0.05;
const _xq = new URLSearchParams(location.search);
const XR_FAR_M = Math.max(0, +(_xq.get('xrdepth') ?? 3.5) || 0) / 100;   // metres apart on the screen at infinity
const EYE_PIN = _xq.has('xreye') ? Math.max(0, +_xq.get('xreye') || 0) : null; // world px between the eyes, pinned                                // the stick pushed further wins axis 0/1 (either hand steers)

let _btn = null;

/** Show the ENTER VR button when the browser can run an immersive-vr session. */
export async function offerXR({ app, setPad, pointerOn, eye, emulate }) {
    if (emulate) {
        const { XRDevice, metaQuest3 } = await import(IWER_URL);
        const dev = new XRDevice(metaQuest3);
        // forceInstall: desktop Chromium exposes a native navigator.xr with no headset behind it; the emulator replaces it.
        dev.installRuntime({ forceInstall: true });
        dev.position.set(0, 1.6, 0);
        /** @type {any} */ (window).__xrDevice = dev;     // console handle: __xrDevice.controllers.right.updateButtonValue(...)
    }
    const xr = /** @type {any} */ (navigator).xr;   // read here: the emulator above may have replaced it
    if (!xr || !(await xr.isSessionSupported('immersive-vr').catch(() => false))) {
        console.info('[xr] immersive-vr not supported here; no ENTER VR button');
        return;
    }
    _btn = document.createElement('button');
    _btn.textContent = 'ENTER VR';
    _btn.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9000;' +
        'font:700 18px/1 system-ui,sans-serif;letter-spacing:.08em;padding:14px 28px;border:2px solid #fff;' +
        'border-radius:10px;background:#0E0E0Ecc;color:#fff;cursor:pointer';
    _btn.addEventListener('click', () => { enterXR(app, setPad, pointerOn, eye).catch((e) => console.warn('[xr] session failed', e)); });
    document.body.appendChild(_btn);
}

async function enterXR(app, setPad, pointerOn, eye) {
    const session = await /** @type {any} */ (navigator).xr.requestSession('immersive-vr', { optionalFeatures: ['local'] });
    _btn.style.display = 'none';

    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl2', { xrCompatible: true, antialias: false, alpha: false, depth: false });
    if (!gl) throw new Error('no WebGL2');
    session.updateRenderState({ baseLayer: new (/** @type {any} */ (window).XRWebGLLayer)(session, gl) });
    const space = await session.requestReferenceSpace('local').catch(() => session.requestReferenceSpace('viewer'));
    const draw = makeScreen(gl);
    const laser = makeLaser(gl);
    const ptr = makePointer(app, session, pointerOn);

    // The headset paces the game: stop Pixi's own clock and lift the 65 fps cap for the session.
    const ticker = app.ticker, cap = ticker.maxFPS;
    let cur = 0;                             // the eye (world px) the 3D camera was left at by the last extra pass
    let perPx = 0;                           // last frame's convergence shift per world px of eye: sizes this frame's eyes
    ticker.stop();
    ticker.maxFPS = 0;

    const onFrame = (time, frame) => {
        session.requestAnimationFrame(onFrame);
        setPad(foldPads(session.inputSources));
        const aspect = app.canvas.width / app.canvas.height;
        ptr.update(frame, space, aspect);    // before the tick, so a click lands on this frame
        ticker.update(time);                 // sim + Pixi render, exactly as a normal frame — at the eye the camera was left at
        const pose = frame.getViewerPose(space);
        if (!pose) return;
        // The tick's picture is eye `cur` (0 = no live 3D camera: one picture for both). The extra pass renders the other.
        const first = cur >= 0 ? 1 : 0;        // texture slot: 0 left, 1 right
        draw.upload(app.canvas, first);       // read the canvas in the same task Pixi drew it
        let shift = [0, 0], stereo = false;
        const sep = EYE_PIN ?? (perPx > 0 ? XR_FAR_M / (perPx * SCREEN.width) : 3);
        if (eye && sep > 0) {
            const h = Math.min(40, sep) / 2, next = cur > 0 ? -h : h;
            const sh = eye(next);
            if (sh !== null) {
                perPx = Math.abs(sh / next);  // screen share per world px of eye offset (changes with the zoom)
                app.render();
                draw.upload(app.canvas, next > 0 ? 1 : 0);
                shift = next > 0 ? [-sh, sh] : [sh, -sh];
                stereo = true;
                cur = next;
            } else cur = 0;
        }
        const layer = session.renderState.baseLayer;
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        gl.clearColor(0.04, 0.04, 0.05, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        for (const view of pose.views) {
            const vp = layer.getViewport(view);
            gl.viewport(vp.x, vp.y, vp.width, vp.height);
            const i = !stereo ? first : view.eye === 'right' ? 1 : 0;
            draw.quad(view.projectionMatrix, view.transform.inverse.matrix, aspect, i, stereo ? shift[i] : 0);
            laser.draw(view.projectionMatrix, view.transform.inverse.matrix, ptr.rays);
        }
    };
    session.requestAnimationFrame(onFrame);

    session.addEventListener('end', () => {
        setPad(null);
        ptr.release();
        if (eye) eye(0);                     // the camera back where the solve puts it
        ticker.maxFPS = cap;
        ticker.start();
        draw.dispose();
        laser.dispose();
        _btn.style.display = '';
    });
}

// ── The laser pointer: controllers (trigger) and hands (pinch) click the screen ────────────────────────────────
// Each tracked input source casts a ray at the screen plane. A 'select' (trigger pull or pinch) on the screen becomes
// the game's own mouse events at that spot: mousedown on the canvas, mouseup on window, mousemove while it hovers —
// the same path a desktop mouse takes, so every menu, the shop and the settings panel work unchanged. A hit off the
// canvas (an HTML overlay like the rotate card) gets a plain .click() on the element there.
// Only while pointerOn() — menus and the paused panel. In a race the trigger is the gas pedal and a canvas mousedown
// would start the drag-to-steer stick, so the laser is hidden and sends nothing.
function makePointer(app, session, pointerOn) {
    const held = new Set();          // input sources mid-select
    let lead = null;                 // the source that clicks + hovers: the last one to select
    let down = false;                // a mousedown we sent and still owe a mouseup for
    let last = null;                 // client coords of the lead's last hit
    const rays = [];                 // for the laser draw: { o:[x,y,z], e:[x,y,z], hit, lead }
    session.addEventListener('selectstart', (e) => { held.add(e.inputSource); lead = e.inputSource; });
    session.addEventListener('selectend', (e) => { held.delete(e.inputSource); });
    session.addEventListener('inputsourceschange', (e) => { for (const s of e.removed) { held.delete(s); if (lead === s) lead = null; } });

    const mouse = (target, type, c) => target.dispatchEvent(new MouseEvent(type,
        { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y, button: 0, buttons: type === 'mouseup' ? 0 : 1 }));

    function release() {
        if (down) { mouse(window, 'mouseup', last || { x: 0, y: 0 }); down = false; }
    }

    function update(frame, space, aspect) {
        rays.length = 0;
        if (!pointerOn()) { release(); return; }
        const hw = SCREEN.width / 2, hh = hw / aspect;
        let leadHit = null;
        for (const src of session.inputSources) {
            if (src.targetRayMode !== 'tracked-pointer') continue;
            const p = frame.getPose(src.targetRaySpace, space);
            if (!p) continue;
            const m = p.transform.matrix;
            const o = [m[12], m[13], m[14]], d = [-m[8], -m[9], -m[10]];
            if (!lead) lead = src;
            // The screen is the plane z = -dist; hits from behind or past its edges miss.
            let t = d[2] < -1e-4 ? (-SCREEN.dist - o[2]) / d[2] : -1;
            const hx = o[0] + d[0] * t, hy = o[1] + d[1] * t - SCREEN.y;
            const on = t > 0 && Math.abs(hx) <= hw && Math.abs(hy) <= hh;
            if (!on) t = 3;
            rays.push({ o, e: [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t], hit: on, lead: src === lead });
            if (on && src === lead) leadHit = { u: hx / (2 * hw) + 0.5, v: 0.5 - hy / (2 * hh) };
        }
        if (!leadHit) { release(); return; }
        const r = app.canvas.getBoundingClientRect();
        const c = { x: r.left + leadHit.u * r.width, y: r.top + leadHit.v * r.height };
        const pressed = held.has(lead);
        mouse(app.canvas, 'mousemove', c);
        if (pressed && !down) {
            const el = /** @type {HTMLElement | null} */ (document.elementFromPoint(c.x, c.y));
            // An HTML overlay above the canvas (the rotate card) takes a plain click. A canvas never does: the game's
            // own, or one an emulator lays over the page.
            if (el && el.tagName !== 'CANVAS' && el.click) el.click();
            else { mouse(app.canvas, 'mousedown', c); down = true; }
        } else if (!pressed && down) {
            mouse(window, 'mouseup', c); down = false;
        }
        last = c;
    }
    return { update, release, rays };
}

function makeLaser(gl) {
    const vs = `#version 300 es
        in vec3 aP; uniform mat4 uProj, uView;
        void main() { gl_Position = uProj * uView * vec4(aP, 1.0); }`;
    const fs = `#version 300 es
        precision mediump float; uniform vec4 uCol; out vec4 o;
        void main() { o = uCol; }`;
    const prog = link(gl, vs, fs);
    const uProj = gl.getUniformLocation(prog, 'uProj'), uView = gl.getUniformLocation(prog, 'uView');
    const uCol = gl.getUniformLocation(prog, 'uCol');
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const aP = gl.getAttribLocation(prog, 'aP');
    gl.enableVertexAttribArray(aP);
    gl.vertexAttribPointer(aP, 3, gl.FLOAT, false, 0, 0);
    const v = new Float32Array(8 * 3);
    const BEAM = 0.002, DOT = 0.012;   // metres: beam half-width, cursor half-size

    // The beam is a thin ribbon along the ray, widened sideways (perpendicular to the ray and world up);
    // the cursor is a small square on the screen plane, just in front of it.
    function fill(r) {
        const d = [r.e[0] - r.o[0], r.e[1] - r.o[1], r.e[2] - r.o[2]];
        let sx = -d[2], sz = d[0];
        const sl = Math.hypot(sx, sz) || 1; sx = sx / sl * BEAM; sz = sz / sl * BEAM;
        v.set([r.o[0] - sx, r.o[1], r.o[2] - sz, r.o[0] + sx, r.o[1], r.o[2] + sz,
               r.e[0] - sx, r.e[1], r.e[2] - sz, r.e[0] + sx, r.e[1], r.e[2] + sz], 0);
        const z = -SCREEN.dist + 0.004;
        v.set([r.e[0] - DOT, r.e[1] - DOT, z, r.e[0] + DOT, r.e[1] - DOT, z,
               r.e[0] - DOT, r.e[1] + DOT, z, r.e[0] + DOT, r.e[1] + DOT, z], 12);
    }
    return {
        draw(proj, view, rays) {
            if (!rays.length) return;
            gl.useProgram(prog);
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.uniformMatrix4fv(uProj, false, proj);
            gl.uniformMatrix4fv(uView, false, view);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            for (const r of rays) {
                fill(r);
                gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW);
                gl.uniform4f(uCol, 1, 1, 1, r.lead ? 0.55 : 0.25);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
                if (r.hit) { gl.uniform4f(uCol, 1, 0.81, 0.42, r.lead ? 1 : 0.5); gl.drawArrays(gl.TRIANGLE_STRIP, 4, 4); }
            }
            gl.disable(gl.BLEND);
        },
        dispose() { gl.deleteBuffer(buf); gl.deleteVertexArray(vao); gl.deleteProgram(prog); },
    };
}

function link(gl, vs, fs) {
    const sh = (type, src) => {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    return prog;
}

// ── The controllers as one standard-mapping pad ────────────────────────────────────────────────────────────────
// xr-standard: buttons 0 trigger, 1 squeeze, 3 stick press, 4 A/X, 5 B/Y; axes 2/3 the thumbstick.
// Standard (what game.js reads): axes 0/1 left stick, buttons 0 A, 1 B, 2 X, 3 Y, 4/5 bumpers, 6 LT (brake), 7 RT (gas).
// Either stick steers and nudges menus — whichever is pushed further.
const NONE = { pressed: false, value: 0 };
function foldPads(sources) {
    let L = null, R = null;
    for (const s of sources) {
        if (!s.gamepad) continue;
        if (s.handedness === 'left') L = s.gamepad; else if (s.handedness === 'right') R = s.gamepad;
    }
    if (!L && !R) return null;
    const b = (g, i) => (g && g.buttons[i]) || NONE;
    const lx = L ? L.axes[2] || 0 : 0, ly = L ? L.axes[3] || 0 : 0;
    const rx = R ? R.axes[2] || 0 : 0, ry = R ? R.axes[3] || 0 : 0;
    const useR = Math.hypot(rx, ry) > Math.hypot(lx, ly) + STICK_PICK;
    return {
        id: 'WebXR Touch controllers (folded)', mapping: 'standard', connected: true,
        axes: useR ? [rx, ry, lx, ly] : [lx, ly, rx, ry],
        buttons: [b(R, 4), b(R, 5), b(L, 4), b(L, 5), b(L, 1), b(R, 1), b(L, 0), b(R, 0), NONE, NONE, b(L, 3), b(R, 3)],
    };
}

// ── The screen: one textured quad, drawn per eye ───────────────────────────────────────────────────────────────
function makeScreen(gl) {
    const vs = `#version 300 es
        in vec2 aPos; out vec2 vUv;
        uniform mat4 uProj, uView; uniform vec3 uSize;   // half width, half height, distance
        void main() {
            vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
            gl_Position = uProj * uView * vec4(aPos.x * uSize.x, aPos.y * uSize.y + ${SCREEN.y.toFixed(3)}, -uSize.z, 1.0);
        }`;
    const fs = `#version 300 es
        precision mediump float; in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform float uShift;
        void main() { o = vec4(texture(uTex, vec2(vUv.x - uShift, vUv.y)).rgb, 1.0); }`;
    const prog = link(gl, vs, fs);
    const u = (n) => gl.getUniformLocation(prog, n);
    const uProj = u('uProj'), uView = u('uView'), uSize = u('uSize'), uTex = u('uTex'), uShift = u('uShift');

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const tex = [0, 1].map(() => {           // one picture per eye (mono uses one of them for both)
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);   // the screen is smaller than the canvas: mip it
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
    });

    return {
        upload(canvas, i) {
            gl.bindTexture(gl.TEXTURE_2D, tex[i]);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            gl.generateMipmap(gl.TEXTURE_2D);
        },
        quad(proj, view, aspect, i, shift) {
            gl.useProgram(prog);
            gl.bindVertexArray(vao);
            gl.uniformMatrix4fv(uProj, false, proj);
            gl.uniformMatrix4fv(uView, false, view);
            gl.uniform3f(uSize, SCREEN.width / 2, SCREEN.width / 2 / aspect, SCREEN.dist);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex[i]);
            gl.uniform1i(uTex, 0);
            gl.uniform1f(uShift, shift);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
        dispose() { tex.forEach((t) => gl.deleteTexture(t)); gl.deleteBuffer(buf); gl.deleteVertexArray(vao); gl.deleteProgram(prog); },
    };
}
