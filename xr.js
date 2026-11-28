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
// ?xremu=1 loads Meta's IWER (Immersive Web Emulation Runtime) first and fakes a Quest 3, so all of this can be
// driven from a desktop browser without the headset. Dev only.

const IWER_URL = 'https://cdn.jsdelivr.net/npm/iwer@2.8.0/+esm';   // pinned, like every other dependency

const SCREEN = { dist: 2.2, width: 2.6, y: -0.05 };   // metres, in the 'local' space (origin = the head at session start)
const STICK_PICK = 0.05;                                // the stick pushed further wins axis 0/1 (either hand steers)

let _btn = null;

/** Show the ENTER VR button when the browser can run an immersive-vr session. */
export async function offerXR({ app, setPad, emulate }) {
    if (emulate) {
        const { XRDevice, metaQuest3 } = await import(IWER_URL);
        const dev = new XRDevice(metaQuest3);
        // forceInstall: desktop Chromium exposes a native navigator.xr with no headset behind it; the emulator replaces it.
        dev.installRuntime({ forceInstall: true });
        dev.position.set(0, 1.6, 0);
        /** @type {any} */ (window).__xrDevice = dev;     // console handle: __xrDevice.controllers.right.updateButtonValue(...)
    }
    if (!navigator.xr || !(await navigator.xr.isSessionSupported('immersive-vr').catch(() => false))) {
        console.info('[xr] immersive-vr not supported here; no ENTER VR button');
        return;
    }
    _btn = document.createElement('button');
    _btn.textContent = 'ENTER VR';
    _btn.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9000;' +
        'font:700 18px/1 system-ui,sans-serif;letter-spacing:.08em;padding:14px 28px;border:2px solid #fff;' +
        'border-radius:10px;background:#0E0E0Ecc;color:#fff;cursor:pointer';
    _btn.addEventListener('click', () => { enterXR(app, setPad).catch((e) => console.warn('[xr] session failed', e)); });
    document.body.appendChild(_btn);
}

async function enterXR(app, setPad) {
    const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local'] });
    _btn.style.display = 'none';

    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl2', { xrCompatible: true, antialias: false, alpha: false, depth: false });
    if (!gl) throw new Error('no WebGL2');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    const space = await session.requestReferenceSpace('local').catch(() => session.requestReferenceSpace('viewer'));
    const draw = makeScreen(gl);

    // The headset paces the game: stop Pixi's own clock and lift the 65 fps cap for the session.
    const ticker = app.ticker, cap = ticker.maxFPS;
    ticker.stop();
    ticker.maxFPS = 0;

    const onFrame = (time, frame) => {
        session.requestAnimationFrame(onFrame);
        setPad(foldPads(session.inputSources));
        ticker.update(time);                 // sim + Pixi render, exactly as a normal frame
        const pose = frame.getViewerPose(space);
        if (!pose) return;
        const layer = session.renderState.baseLayer;
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        gl.clearColor(0.04, 0.04, 0.05, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        draw.upload(app.canvas);             // read the canvas in the same task Pixi drew it
        for (const view of pose.views) {
            const vp = layer.getViewport(view);
            gl.viewport(vp.x, vp.y, vp.width, vp.height);
            draw.quad(view.projectionMatrix, view.transform.inverse.matrix, app.canvas.width / app.canvas.height);
        }
    };
    session.requestAnimationFrame(onFrame);

    session.addEventListener('end', () => {
        setPad(null);
        ticker.maxFPS = cap;
        ticker.start();
        draw.dispose();
        _btn.style.display = '';
    });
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
        precision mediump float; in vec2 vUv; out vec4 o; uniform sampler2D uTex;
        void main() { o = vec4(texture(uTex, vUv).rgb, 1.0); }`;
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
    const u = (n) => gl.getUniformLocation(prog, n);
    const uProj = u('uProj'), uView = u('uView'), uSize = u('uSize'), uTex = u('uTex');

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);   // the screen is smaller than the canvas: mip it
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    return {
        upload(canvas) {
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            gl.generateMipmap(gl.TEXTURE_2D);
        },
        quad(proj, view, aspect) {
            gl.useProgram(prog);
            gl.bindVertexArray(vao);
            gl.uniformMatrix4fv(uProj, false, proj);
            gl.uniformMatrix4fv(uView, false, view);
            gl.uniform3f(uSize, SCREEN.width / 2, SCREEN.width / 2 / aspect, SCREEN.dist);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.uniform1i(uTex, 0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
        dispose() { gl.deleteTexture(tex); gl.deleteBuffer(buf); gl.deleteVertexArray(vao); gl.deleteProgram(prog); },
    };
}
