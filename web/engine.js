/* 双截龙 II · HD-2D — web engine
 *
 * Layers:
 *   1. jsnes (MIT) emulates the NES: 256x240 frames (0x00RRGGBB ints) + 48 kHz stereo samples.
 *   2. WebGL2 "HD-2D" pipeline:
 *        scene  : Catmull-Rom bicubic upscale with anti-ringing (or nearest for pixel/CRT modes)
 *        bloom  : highlight threshold -> 1/4 downsample -> separable gaussian -> additive glow
 *        final  : split-tone color grade, vignette (HD-2D) / barrel + scanline + mask (CRT)
 *   3. WebAudio: jsnes samples -> ring buffer -> ScriptProcessor -> optional FX chain
 *      (low-shelf / high-shelf / compressor / short synthetic room) -> output.
 *   4. Input: touch D-pad + A/B + SELECT/START chips, keyboard, standard-mapping gamepad.
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ constants
  const NES_W = 256;
  const NES_H = 240;
  const FRAME_MS = 1000 / 60;
  const ROM_URL = 'rom/dd2.nes';
  const LS_SETTINGS = 'dd2hd.settings.v1';
  const LS_SAVE_DATA = 'dd2hd.save.data.v1';
  const LS_SAVE_TIME = 'dd2hd.save.time.v1';

  // Button bit positions match jsnes.Controller.BUTTON_*
  const BTN = { A: 0, B: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };
  const B_A = 1 << BTN.A, B_B = 1 << BTN.B, B_SELECT = 1 << BTN.SELECT, B_START = 1 << BTN.START;
  const B_UP = 1 << BTN.UP, B_DOWN = 1 << BTN.DOWN, B_LEFT = 1 << BTN.LEFT, B_RIGHT = 1 << BTN.RIGHT;
  const DIR_MASK = B_UP | B_DOWN | B_LEFT | B_RIGHT;
  const NAME_TO_BIT = { a: B_A, b: B_B, select: B_SELECT, start: B_START, up: B_UP, down: B_DOWN, left: B_LEFT, right: B_RIGHT };

  // ------------------------------------------------------------------ shaders
  const VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const FS_SCENE = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform int uUpscale;
in vec2 vUv;
out vec4 outColor;

vec3 texelAt(vec2 p) {
  return texture(uTex, p / uSize).rgb;
}
float crWeight(float x) {
  float ax = abs(x);
  if (ax < 1.0) return (1.5 * ax - 2.5) * ax * ax + 1.0;
  if (ax < 2.0) return ((-0.5 * ax + 2.5) * ax - 4.0) * ax + 2.0;
  return 0.0;
}
vec3 nearestColor(vec2 uv) {
  vec2 p = floor(uv * uSize) + 0.5;
  return texelAt(p);
}
vec3 crispBicubic(vec2 uv) {
  vec2 p = uv * uSize - 0.5;
  vec2 base = floor(p);
  vec2 f = p - base;
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int y = -1; y <= 2; y++) {
    for (int x = -1; x <= 2; x++) {
      float w = crWeight(float(x) - f.x) * crWeight(float(y) - f.y);
      vec2 tp = clamp(base + vec2(float(x), float(y)), vec2(0.0), uSize - 1.0) + 0.5;
      acc += texelAt(tp) * w;
      wsum += w;
    }
  }
  vec3 res = acc / wsum;
  // anti-ringing: keep the bicubic result inside the local 2x2 texel range
  vec2 c = clamp(base, vec2(0.0), uSize - 2.0);
  vec3 c00 = texelAt(c + 0.5);
  vec3 c10 = texelAt(c + vec2(1.5, 0.5));
  vec3 c01 = texelAt(c + vec2(0.5, 1.5));
  vec3 c11 = texelAt(c + vec2(1.5, 1.5));
  vec3 mn = min(min(c00, c10), min(c01, c11));
  vec3 mx = max(max(c00, c10), max(c01, c11));
  return clamp(res, mn, mx);
}
void main() {
  vec3 col = (uUpscale == 1) ? crispBicubic(vUv) : nearestColor(vUv);
  outColor = vec4(col, 1.0);
}`;

  const FS_BLOOM_DOWN = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uThreshold;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 c = vec3(0.0);
  c += texture(uTex, vUv + uTexel * vec2(-0.75, -0.75)).rgb;
  c += texture(uTex, vUv + uTexel * vec2( 0.75, -0.75)).rgb;
  c += texture(uTex, vUv + uTexel * vec2(-0.75,  0.75)).rgb;
  c += texture(uTex, vUv + uTexel * vec2( 0.75,  0.75)).rgb;
  c *= 0.25;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float k = smoothstep(uThreshold, uThreshold + 0.4, lum);
  outColor = vec4(c * k, 1.0);
}`;

  const FS_BLUR = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uDir;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 c = texture(uTex, vUv).rgb * 0.227027;
  c += (texture(uTex, vUv + uDir * 1.384615).rgb + texture(uTex, vUv - uDir * 1.384615).rgb) * 0.316216;
  c += (texture(uTex, vUv + uDir * 3.230769).rgb + texture(uTex, vUv - uDir * 3.230769).rgb) * 0.070270;
  outColor = vec4(c, 1.0);
}`;

  const FS_FINAL = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uRes;
uniform int uFilter;
uniform float uBloomAmt;
in vec2 vUv;
out vec4 outColor;

vec3 grade(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, 1.16);                 // saturation
  c = (c - 0.5) * 1.08 + 0.5;                // contrast
  c += vec3(-0.012, 0.002, 0.024) * (1.0 - l) * 0.9;  // cool shadows
  c += vec3(0.030, 0.012, -0.022) * l * 0.9;          // warm highlights
  return clamp(c, 0.0, 1.0);
}
void main() {
  if (uFilter == 0) { outColor = vec4(texture(uScene, vUv).rgb, 1.0); return; }
  vec2 uv = vUv;
  if (uFilter == 2) {
    vec2 cc = uv - 0.5;
    float r2 = dot(cc, cc);
    uv = 0.5 + cc * (1.0 + 0.055 * r2);
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  }
  vec3 col;
  if (uFilter == 2) {
    float ca = 0.0012;
    col.r = texture(uScene, uv + vec2(ca, 0.0)).r;
    col.g = texture(uScene, uv).g;
    col.b = texture(uScene, uv - vec2(ca, 0.0)).b;
  } else {
    col = texture(uScene, uv).rgb;
  }
  vec3 bloom = texture(uBloom, uv).rgb;
  col = grade(col + bloom * (uFilter == 2 ? uBloomAmt * 0.55 : uBloomAmt));
  vec2 q = uv - 0.5;
  col *= clamp(1.0 - dot(q, q) * (uFilter == 2 ? 0.35 : 0.62), 0.0, 1.0);
  if (uFilter == 2) {
    float lines = 0.5 + 0.5 * cos(uv.y * uRes.y * 2.0943951);
    col *= mix(1.0, 0.76 + 0.24 * lines, 0.85);
    col *= 0.94 + 0.06 * sin(uv.x * uRes.x * 2.0943951);
  }
  outColor = vec4(col, 1.0);
}`;

  // ------------------------------------------------------------------ state
  let gl = null;
  let canvas = null;
  let progScene = null, progBloom = null, progBlur = null, progFinal = null;
  let nesTex = null, sceneRT = null, bloomA = null, bloomB = null;
  let cw = 0, ch = 0;

  let nes = null;
  let romBinary = '';
  let paused = false;
  let booted = false;
  let acc = 0;
  let lastTs = 0;
  let frameDirty = false;
  let frameBuf = null;
  let fpsValue = 0;
  let fpsAcc = 0, fpsFrames = 0;
  const frameBytes = new Uint8Array(NES_W * NES_H * 4);

  const settings = { filter: 'hd2d', fx: true };
  let menuOpen = false;
  let toastTimer = 0;
  let resetDpadVisual = () => {};

  const SRC = { kb: 0, touch: 0, gp: 0 };
  let lastMask = 0;

  // ------------------------------------------------------------------ audio
  const AUDIO_RING = 1 << 14;
  const audio = {
    ok: false, ctx: null, script: null, ringL: null, ringR: null,
    rpos: 0, wpos: 0, master: null, bypass: null, fxOut: null, peak: 0
  };

  function makeImpulse(ctx, seconds, decay) {
    const rate = ctx.sampleRate;
    const len = Math.max(1, Math.round(rate * seconds));
    const buf = ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let seed = c === 0 ? 0x9e3779b9 : 0x7f4a7c15;
      for (let i = 0; i < len; i++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const rnd = ((seed >>> 0) / 4294967295) * 2 - 1;
        const env = Math.pow(1 - i / len, decay);
        d[i] = rnd * env * (i < 64 ? i / 64 : 1) * 0.5;
      }
    }
    return buf;
  }

  function initAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    let ctx = null;
    try { ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); }
    catch (e) { try { ctx = new AC(); } catch (e2) { return; } }
    audio.ctx = ctx;
    audio.ringL = new Float32Array(AUDIO_RING);
    audio.ringR = new Float32Array(AUDIO_RING);

    const script = ctx.createScriptProcessor(2048, 0, 2);
    audio.script = script;
    script.onaudioprocess = (ev) => {
      const L = ev.outputBuffer.getChannelData(0);
      const R = ev.outputBuffer.getChannelData(1);
      const mask = AUDIO_RING - 1;
      let rp = audio.rpos;
      const wp = audio.wpos;
      const rl = audio.ringL, rr = audio.ringR;
      for (let i = 0; i < L.length; i++) {
        if (rp === wp) { L[i] = 0; R[i] = 0; }
        else { L[i] = rl[rp]; R[i] = rr[rp]; rp = (rp + 1) & mask; }
      }
      audio.rpos = rp;
      let peak = 0;
      for (let i = 0; i < L.length; i += 32) {
        const v = Math.abs(L[i]);
        if (v > peak) peak = v;
      }
      audio.peak = peak;
    };

    const master = ctx.createGain(); master.gain.value = 0.9;
    master.connect(ctx.destination);
    audio.master = master;

    const bypass = ctx.createGain(); bypass.gain.value = 0;
    script.connect(bypass); bypass.connect(master);
    audio.bypass = bypass;

    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 30;
    const low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 170; low.gain.value = 3.0;
    const high = ctx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 6800; high.gain.value = -2.0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 18; comp.ratio.value = 3.2; comp.attack.value = 0.004; comp.release.value = 0.16;
    const dry = ctx.createGain(); dry.gain.value = 0.88;
    const conv = ctx.createConvolver(); conv.buffer = makeImpulse(ctx, 0.85, 2.6);
    const wet = ctx.createGain(); wet.gain.value = 0.18;
    const fxOut = ctx.createGain(); fxOut.gain.value = 0;
    script.connect(hp); hp.connect(low); low.connect(high); high.connect(comp);
    comp.connect(dry); dry.connect(fxOut);
    comp.connect(conv); conv.connect(wet); wet.connect(fxOut);
    fxOut.connect(master);
    audio.fxOut = fxOut;

    audio.ok = true;
    applyAudioFx(settings.fx);
  }

  function applyAudioFx(on) {
    if (!audio.ok) return;
    const t = audio.ctx.currentTime;
    audio.fxOut.gain.setTargetAtTime(on ? 1 : 0, t, 0.02);
    audio.bypass.gain.setTargetAtTime(on ? 0 : 0.8, t, 0.02);
  }

  function onAudioSample(left, right) {
    const mask = AUDIO_RING - 1;
    audio.ringL[audio.wpos] = left;
    audio.ringR[audio.wpos] = right;
    const nw = (audio.wpos + 1) & mask;
    if (nw === audio.rpos) audio.rpos = (audio.rpos + 1) & mask;
    audio.wpos = nw;
  }

  function flushAudioRing() {
    if (!audio.ok) return;
    audio.rpos = 0;
    audio.wpos = 0;
  }

  function unlockAudio() {
    if (!audio.ok) return;
    if (audio.ctx.state !== 'running') {
      audio.ctx.resume().then(() => { flushAudioRing(); }).catch(() => {});
    }
  }

  function setPaused(p) {
    if (paused === p) return;
    paused = p;
    lastTs = 0;
    if (!audio.ok) return;
    if (p) {
      if (audio.ctx.state === 'running') audio.ctx.suspend().catch(() => {});
    } else {
      audio.ctx.resume().then(() => { flushAudioRing(); }).catch(() => {});
    }
  }

  // ------------------------------------------------------------------ WebGL2
  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('shader: ' + log);
    }
    return sh;
  }

  function makeProgram(fsSrc, uniforms) {
    const vs = compileShader(gl.VERTEX_SHADER, VS);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const p = gl.createProgram();
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('link: ' + gl.getProgramInfoLog(p));
    }
    const u = {};
    for (const n of uniforms) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  function makeTex(w, h, filter) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  function makeRT(w, h) {
    const tex = makeTex(w, h, gl.LINEAR);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error('framebuffer incomplete: 0x' + status.toString(16));
    return { fbo, tex, w, h };
  }

  function disposeRT(rt) {
    if (!rt) return;
    gl.deleteFramebuffer(rt.fbo);
    gl.deleteTexture(rt.tex);
  }

  function initGL(canvasEl) {
    canvas = canvasEl;
    gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
      powerPreference: 'high-performance'
    });
    if (!gl) return '此设备不支持 WebGL2';
    try {
      progScene = makeProgram(FS_SCENE, ['uTex', 'uSize', 'uUpscale']);
      progBloom = makeProgram(FS_BLOOM_DOWN, ['uTex', 'uTexel', 'uThreshold']);
      progBlur = makeProgram(FS_BLUR, ['uTex', 'uDir']);
      progFinal = makeProgram(FS_FINAL, ['uScene', 'uBloom', 'uRes', 'uFilter', 'uBloomAmt']);
    } catch (e) {
      return String((e && e.message) || e);
    }
    nesTex = makeTex(NES_W, NES_H, gl.NEAREST);
    return null;
  }

  function ensureSize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    let h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const MAX_PIXELS = 2.6e6;
    if (w * h > MAX_PIXELS) {
      const k = Math.sqrt(MAX_PIXELS / (w * h));
      w = Math.round(w * k);
      h = Math.round(h * k);
    }
    if (w === cw && h === ch && sceneRT) return;
    cw = w; ch = h;
    canvas.width = w; canvas.height = h;
    disposeRT(sceneRT); disposeRT(bloomA); disposeRT(bloomB);
    sceneRT = makeRT(w, h);
    const bw = Math.max(1, Math.round(w / 4));
    const bh = Math.max(1, Math.round(h / 4));
    bloomA = makeRT(bw, bh);
    bloomB = makeRT(bw, bh);
  }

  function viewRect(w, h) {
    const target = 4 / 3;
    let vw, vh;
    if (w / h > target) { vh = h; vw = h * target; }
    else { vw = w; vh = w / target; }
    const x = Math.round((w - vw) / 2);
    const y = Math.round((h - vh) / 2);
    return [x, y, Math.round(vw), Math.round(vh)];
  }

  function bindTex(unit, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  function render() {
    if (!gl || !frameBuf) return;
    ensureSize();

    // 0x00RRGGBB ints -> RGBA8
    for (let i = 0, j = 0, n = NES_W * NES_H; i < n; i++, j += 4) {
      const c = frameBuf[i];
      frameBytes[j] = (c >> 16) & 255;
      frameBytes[j + 1] = (c >> 8) & 255;
      frameBytes[j + 2] = c & 255;
      frameBytes[j + 3] = 255;
    }
    bindTex(0, nesTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NES_W, NES_H, gl.RGBA, gl.UNSIGNED_BYTE, frameBytes);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const filter = settings.filter === 'hd2d' ? 1 : settings.filter === 'crt' ? 2 : 0;

    // 1. scene (4:3 letterboxed)
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneRT.fbo);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const v = viewRect(cw, ch);
    gl.viewport(v[0], v[1], v[2], v[3]);
    gl.useProgram(progScene.p);
    bindTex(0, nesTex);
    gl.uniform1i(progScene.u.uTex, 0);
    gl.uniform2f(progScene.u.uSize, NES_W, NES_H);
    gl.uniform1i(progScene.u.uUpscale, filter === 1 ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. bloom
    let bloomAmt = 0;
    if (filter !== 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
      gl.viewport(0, 0, bloomA.w, bloomA.h);
      gl.useProgram(progBloom.p);
      bindTex(0, sceneRT.tex);
      gl.uniform1i(progBloom.u.uTex, 0);
      gl.uniform2f(progBloom.u.uTexel, 1 / cw, 1 / ch);
      gl.uniform1f(progBloom.u.uThreshold, 0.52);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fbo);
      gl.viewport(0, 0, bloomB.w, bloomB.h);
      gl.useProgram(progBlur.p);
      bindTex(0, bloomA.tex);
      gl.uniform1i(progBlur.u.uTex, 0);
      gl.uniform2f(progBlur.u.uDir, 1 / bloomA.w, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
      gl.viewport(0, 0, bloomA.w, bloomA.h);
      bindTex(0, bloomB.tex);
      gl.uniform2f(progBlur.u.uDir, 0, 1 / bloomB.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      bloomAmt = filter === 2 ? 0.75 : 0.9;
    }

    // 3. final composite
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.useProgram(progFinal.p);
    bindTex(0, sceneRT.tex);
    bindTex(1, bloomA ? bloomA.tex : sceneRT.tex);
    gl.uniform1i(progFinal.u.uScene, 0);
    gl.uniform1i(progFinal.u.uBloom, 1);
    gl.uniform2f(progFinal.u.uRes, cw, ch);
    gl.uniform1i(progFinal.u.uFilter, filter);
    gl.uniform1f(progFinal.u.uBloomAmt, bloomAmt);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ------------------------------------------------------------------ input
  function applyButtons() {
    if (!nes) return;
    const mask = (SRC.kb | SRC.touch | SRC.gp) & 0xff;
    if (mask === lastMask) return;
    const changed = mask ^ lastMask;
    for (let i = 0; i < 8; i++) {
      if ((changed >> i) & 1) {
        if ((mask >> i) & 1) nes.buttonDown(1, i);
        else nes.buttonUp(1, i);
      }
    }
    lastMask = mask;
  }

  const KEYMAP = {
    ArrowUp: 'up', KeyW: 'up',
    ArrowDown: 'down', KeyS: 'down',
    ArrowLeft: 'left', KeyA: 'left',
    ArrowRight: 'right', KeyD: 'right',
    KeyX: 'a', KeyK: 'a', Space: 'a',
    KeyZ: 'b', KeyJ: 'b',
    Enter: 'start', NumpadEnter: 'start',
    ShiftLeft: 'select', ShiftRight: 'select'
  };

  function bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      unlockAudio();
      if (e.code === 'Escape') { toggleMenu(); return; }
      const name = KEYMAP[e.code];
      if (!name) return;
      e.preventDefault();
      if (e.repeat) return;
      SRC.kb |= NAME_TO_BIT[name];
      applyButtons();
    });
    window.addEventListener('keyup', (e) => {
      const name = KEYMAP[e.code];
      if (!name) return;
      e.preventDefault();
      SRC.kb &= ~NAME_TO_BIT[name];
      applyButtons();
    });
    window.addEventListener('blur', () => {
      SRC.kb = 0; SRC.touch = 0;
      resetDpadVisual();
      applyButtons();
    });
  }

  function bindTouchControls() {
    const dpad = document.getElementById('dpad');
    const nib = document.getElementById('dpadNib');
    let dpadPointer = null;

    const updateDpad = (e) => {
      const r = dpad.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const len = Math.hypot(dx, dy);
      const dead = r.width * 0.13;
      const travel = r.width * 0.30;
      let mask = 0;
      if (len > dead) {
        const nx = dx / len;
        const ny = dy / len;
        if (nx > 0.38) mask |= B_RIGHT;
        if (nx < -0.38) mask |= B_LEFT;
        if (ny > 0.38) mask |= B_DOWN;
        if (ny < -0.38) mask |= B_UP;
      }
      const k = len > 0 ? Math.min(len, travel) / len : 0;
      nib.style.transform = 'translate(' + (dx * k).toFixed(1) + 'px,' + (dy * k).toFixed(1) + 'px)';
      SRC.touch = (SRC.touch & ~DIR_MASK) | mask;
      applyButtons();
    };

    dpad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      unlockAudio();
      if (dpadPointer !== null) return;
      dpadPointer = e.pointerId;
      try { dpad.setPointerCapture(e.pointerId); } catch (err) {}
      dpad.classList.add('active');
      updateDpad(e);
    });
    dpad.addEventListener('pointermove', (e) => {
      if (e.pointerId !== dpadPointer) return;
      e.preventDefault();
      updateDpad(e);
    });
    const endDpad = (e) => {
      if (e.pointerId !== dpadPointer) return;
      dpadPointer = null;
      dpad.classList.remove('active');
      nib.style.transform = 'translate(0,0)';
      SRC.touch &= ~DIR_MASK;
      applyButtons();
    };
    dpad.addEventListener('pointerup', endDpad);
    dpad.addEventListener('pointercancel', endDpad);
    dpad.addEventListener('lostpointercapture', endDpad);

    resetDpadVisual = () => {
      dpadPointer = null;
      dpad.classList.remove('active');
      nib.style.transform = 'translate(0,0)';
    };

    document.querySelectorAll('[data-btn]').forEach((el) => {
      const b = NAME_TO_BIT[el.dataset.btn];
      if (!b) return;
      let pid = null;
      const down = (e) => {
        e.preventDefault();
        unlockAudio();
        if (pid !== null) return;
        pid = e.pointerId;
        try { el.setPointerCapture(e.pointerId); } catch (err) {}
        el.classList.add('down');
        SRC.touch |= b;
        applyButtons();
      };
      const up = (e) => {
        if (pid !== null && e.pointerId !== pid) return;
        pid = null;
        el.classList.remove('down');
        SRC.touch &= ~b;
        applyButtons();
      };
      el.addEventListener('pointerdown', down);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      el.addEventListener('lostpointercapture', up);
    });
  }

  function pollGamepad() {
    if (!navigator.getGamepads) return;
    let gp = null;
    try {
      const pads = navigator.getGamepads();
      for (let i = 0; i < pads.length; i++) {
        const p = pads[i];
        if (p && p.connected) { gp = p; break; }
      }
    } catch (e) { return; }
    let m = 0;
    if (gp) {
      const pressed = (i) => !!(gp.buttons[i] && gp.buttons[i].pressed);
      if (pressed(0) || pressed(2)) m |= B_A;
      if (pressed(1) || pressed(3)) m |= B_B;
      if (pressed(8)) m |= B_SELECT;
      if (pressed(9)) m |= B_START;
      if (pressed(12)) m |= B_UP;
      if (pressed(13)) m |= B_DOWN;
      if (pressed(14)) m |= B_LEFT;
      if (pressed(15)) m |= B_RIGHT;
      const ax = gp.axes[0] || 0;
      const ay = gp.axes[1] || 0;
      if (ax < -0.5) m |= B_LEFT; else if (ax > 0.5) m |= B_RIGHT;
      if (ay < -0.5) m |= B_UP; else if (ay > 0.5) m |= B_DOWN;
    }
    if (m !== SRC.gp) { SRC.gp = m; applyButtons(); }
  }

  // ------------------------------------------------------------------ settings & UI
  function loadSettings() {
    try {
      const raw = localStorage.getItem(LS_SETTINGS);
      if (!raw) return;
      const o = JSON.parse(raw);
      if (o && ['hd2d', 'pixel', 'crt'].includes(o.filter)) settings.filter = o.filter;
      if (o && typeof o.fx === 'boolean') settings.fx = o.fx;
    } catch (e) {}
  }

  function saveSettings() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch (e) {}
  }

  const FILTER_HINTS = {
    hd2d: '边缘定向高清重绘 + 高光泛光 + 冷暖分层调色 + 暗角',
    pixel: '原始 256×240 像素点对点，无任何后期',
    crt: '显像管弧面 + 扫描线 + 荫罩 + 色散 + 泛光'
  };

  function syncUIFilter() {
    document.querySelectorAll('#segFilter button').forEach((b) => {
      b.classList.toggle('on', b.dataset.filter === settings.filter);
    });
    const hint = document.getElementById('filterHint');
    if (hint) hint.textContent = FILTER_HINTS[settings.filter];
    const badge = document.getElementById('badge');
    if (badge) badge.textContent = settings.filter === 'hd2d' ? 'HD-2D' : settings.filter === 'crt' ? 'CRT' : 'PIXEL';
  }

  function syncUIFx() {
    document.querySelectorAll('#segFx button').forEach((b) => {
      b.classList.toggle('on', (b.dataset.fx === 'on') === settings.fx);
    });
  }

  function setFilter(f) {
    if (!['hd2d', 'pixel', 'crt'].includes(f)) return;
    settings.filter = f;
    saveSettings();
    syncUIFilter();
  }

  function setFx(on) {
    settings.fx = !!on;
    saveSettings();
    applyAudioFx(settings.fx);
    syncUIFx();
  }

  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => { el.hidden = true; }, 240);
    }, 1400);
  }

  function openMenu() {
    if (!booted) return;
    menuOpen = true;
    document.getElementById('menu').hidden = false;
  }
  function closeMenu() {
    menuOpen = false;
    const el = document.getElementById('menu');
    if (el) el.hidden = true;
  }
  function toggleMenu() {
    if (!booted) return;
    if (menuOpen) closeMenu(); else openMenu();
  }

  function bindUI() {
    const on = (id, ev, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener(ev, fn);
    };
    on('btnMenu', 'click', () => openMenu());
    on('btnClose', 'click', () => closeMenu());
    const menu = document.getElementById('menu');
    if (menu) menu.addEventListener('pointerdown', (e) => { if (e.target === menu) closeMenu(); });
    document.querySelectorAll('#segFilter button').forEach((b) => {
      b.addEventListener('click', () => setFilter(b.dataset.filter));
    });
    document.querySelectorAll('#segFx button').forEach((b) => {
      b.addEventListener('click', () => setFx(b.dataset.fx === 'on'));
    });
    on('btnSave', 'click', saveState);
    on('btnLoad', 'click', loadState);
    on('btnReset', 'click', () => { resetGame(); closeMenu(); });
    window.addEventListener('pointerdown', unlockAudio, true);
    window.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    syncUIFilter();
    syncUIFx();
  }

  // ------------------------------------------------------------------ save state
  const TA_CTORS = {
    Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
    Float32Array, Float64Array, Uint8ClampedArray
  };

  function stateReplacer(key, value) {
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      return { __ta: value.constructor.name, d: Array.from(value) };
    }
    return value;
  }

  function stateReviver(key, value) {
    if (value && typeof value === 'object' && typeof value.__ta === 'string' && Array.isArray(value.d)) {
      const Ctor = TA_CTORS[value.__ta];
      return Ctor ? new Ctor(value.d) : value.d;
    }
    return value;
  }

  function saveState() {
    if (!nes) return;
    try {
      const state = nes.toJSON();
      delete state.romData;
      const payload = JSON.stringify(state, stateReplacer);
      localStorage.setItem(LS_SAVE_DATA, payload);
      localStorage.setItem(LS_SAVE_TIME, String(Date.now()));
      toast('已存档 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } catch (e) {
      toast('存档失败：' + ((e && e.message) || e));
    }
  }

  function loadState() {
    if (!nes) return;
    let raw = null;
    try { raw = localStorage.getItem(LS_SAVE_DATA); } catch (e) {}
    if (!raw) { toast('还没有存档'); return; }
    try {
      const state = JSON.parse(raw, stateReviver);
      // curNt must reference a live NameTable instance (with methods), not a plain object.
      if (state.ppu && state.ppu.curNt && typeof state.ppu.curNt.getTileIndex !== 'function') {
        const name = state.ppu.curNt.name;
        const match = nes.ppu.nameTable.find((nt) => nt && nt.name === name);
        if (match) state.ppu.curNt = match;
      }
      nes.fromJSON(state);
      flushAudioRing();
      acc = 0;
      closeMenu();
      toast('已读档');
    } catch (e) {
      toast('读档失败：' + ((e && e.message) || e));
    }
  }

  function resetGame() {
    if (!nes || !romBinary) return;
    nes.loadROM(romBinary);
    flushAudioRing();
    acc = 0;
    lastMask = 0;
    SRC.kb = 0; SRC.touch = 0; SRC.gp = 0;
    resetDpadVisual();
    toast('已重置游戏');
  }

  // ------------------------------------------------------------------ loading / fatal
  function hideLoading() {
    const el = document.getElementById('loading');
    if (el) el.hidden = true;
  }

  function showFatal(msg) {
    const ld = document.getElementById('loading');
    if (ld) ld.hidden = false;
    const bar = document.getElementById('ldBar');
    if (bar) bar.style.display = 'none';
    const el = document.getElementById('ldMsg');
    if (el) {
      el.textContent = String(msg);
      el.style.color = '#ff8a66';
      el.style.whiteSpace = 'pre-line';
    }
  }

  function setLoadingMsg(msg) {
    const el = document.getElementById('ldMsg');
    if (el) el.textContent = msg;
  }

  // ------------------------------------------------------------------ emulator + loop
  function arrayBufferToBinary(ab) {
    const bytes = new Uint8Array(ab);
    const CH = 0x8000;
    let out = '';
    for (let i = 0; i < bytes.length; i += CH) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return out;
  }

  function createNES() {
    nes = new jsnes.NES({
      onFrame: (buf) => { frameBuf = buf; frameDirty = true; },
      onAudioSample: audio.ok ? onAudioSample : null,
      sampleRate: audio.ok ? audio.ctx.sampleRate : 48000,
      preferredFrameRate: 60,
      emulateSound: audio.ok
    });
    nes.loadROM(romBinary);
  }

  function loop(ts) {
    requestAnimationFrame(loop);
    if (!lastTs) lastTs = ts;
    let dt = ts - lastTs;
    lastTs = ts;
    if (dt < 0) dt = 0;
    if (dt > 100) dt = 100;

    pollGamepad();
    if (!nes || paused) return;

    acc += dt;
    let steps = 0;
    while (acc >= FRAME_MS && steps < 5) {
      nes.frame();
      acc -= FRAME_MS;
      steps++;
    }
    if (acc > FRAME_MS * 5) acc = 0;

    if (frameDirty) {
      frameDirty = false;
      render();
      if (!booted) { booted = true; hideLoading(); }
    }

    fpsAcc += dt;
    fpsFrames++;
    if (fpsAcc >= 1000) {
      fpsValue = Math.round(fpsFrames * 1000 / fpsAcc);
      fpsAcc = 0;
      fpsFrames = 0;
    }
  }

  async function boot() {
    loadSettings();
    initAudio();
    const glError = initGL(document.getElementById('screen'));
    if (glError) { showFatal(glError); return; }
    bindUI();
    bindKeyboard();
    bindTouchControls();
    document.addEventListener('visibilitychange', () => setPaused(document.hidden));

    try {
      setLoadingMsg('正在加载 ROM…');
      const resp = await fetch(ROM_URL, { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      romBinary = arrayBufferToBinary(await resp.arrayBuffer());
      if (romBinary.indexOf('NES\x1a') !== 0) throw new Error('不是有效的 iNES ROM');
      setLoadingMsg('正在启动模拟器…');
      createNES();
      requestAnimationFrame(loop);
    } catch (e) {
      showFatal('启动失败：' + ((e && e.message) || e));
    }
  }

  // ------------------------------------------------------------------ debug / shell hooks
  window.__dd2 = {
    get nes() { return nes; },
    get settings() { return settings; },
    get fps() { return fpsValue; },
    get filter() { return settings.filter; },
    state() { return { booted, paused, filter: settings.filter, fx: settings.fx, fps: fpsValue, mask: lastMask, menuOpen }; },
    audio() { return audio.ok ? { state: audio.ctx.state, rate: audio.ctx.sampleRate, peak: audio.peak, rpos: audio.rpos, wpos: audio.wpos } : null; },
    setFilter, setFx, saveState, loadState, resetGame, toggleMenu, openMenu, closeMenu
  };
  window.__dd2Back = function () { toggleMenu(); };

  boot();
})();
