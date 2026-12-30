/* 双截龙 II · HD-2D — web engine v2
 *
 * Layers:
 *   1. jsnes (MIT) emulates the NES: 256x240 frames (0x00RRGGBB ints) + 48 kHz stereo samples.
 *      `nes.ppu.buffer` = composited frame, `nes.ppu.bgbuffer` = background-only layer, so the
 *      sprite layer is simply (buffer != bgbuffer).
 *   2. WebGL2 pipeline:
 *        scene  : HD-2D filter -> either an AI-redrawn HD-2D panorama for Mission 1 (panned by an
 *                 image-correlation camera tracker, NES scroll is not exposed by the ROM), or a
 *                 colour-faithful "remaster" of the NES background (crisp Catmull-Rom upscale).
 *                 Sprites are composited on top from the NES sprite layer; a blurred, offset
 *                 ground shadow is derived from the sprite mask. HUD band (rows 190..240) gets a
 *                 redrawn HD panel on top of the NES HUD text.
 *        bloom  : gentle highlight-only glow (no colour tint / no split-tone -> palette stays true)
 *        final  : composite + light vignette (HD-2D), passthrough (pixel), CRT (barrel/scanline)
 *   3. WebAudio: jsnes samples -> ring buffer -> ScriptProcessor -> optional FX chain.
 *   4. Input: touch D-pad + A/B + 必杀 + SELECT/START, keyboard, standard-mapping gamepad.
 *   5. Cheats: Game Genie ROM read hooks (无敌 / 一击倒地) + RAM lock (无限命).
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ constants
  const NES_W = 256;
  const NES_H = 240;
  const HUD_ROWS = 54;                  // NES rows 186..240 are the HUD band (black bar + text)
  const FRAME_MS = 1000 / 60;
  const ROM_URL = 'rom/dd2.nes';
  const LS_SETTINGS = 'dd2hd.settings.v1';
  const LS_SAVE_DATA = 'dd2hd.save.data.v1';
  const LS_SAVE_TIME = 'dd2hd.save.time.v1';

  // HD-2D panoramas per mission: each image is one NES screen (256 px wide in NES space, rows 0..190).
  const SCENES = {
    0: ['assets/m1_s0.png', 'assets/m1_s1.png']
  };
  const PANO_W = 256;

  // Button bit positions match jsnes.Controller.BUTTON_*
  const BTN = { A: 0, B: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };
  const B_A = 1 << BTN.A, B_B = 1 << BTN.B, B_SELECT = 1 << BTN.SELECT, B_START = 1 << BTN.START;
  const B_UP = 1 << BTN.UP, B_DOWN = 1 << BTN.DOWN, B_LEFT = 1 << BTN.LEFT, B_RIGHT = 1 << BTN.RIGHT;
  const DIR_MASK = B_UP | B_DOWN | B_LEFT | B_RIGHT;
  const NAME_TO_BIT = { a: B_A, b: B_B, select: B_SELECT, start: B_START, up: B_UP, down: B_DOWN, left: B_LEFT, right: B_RIGHT };

  // Game Genie ROM patches (decoded: addr = immediate byte address inside the ROM)
  const CHEAT_PATCHES = {
    invincible: { addr: 0x8078, to: 0x05 }, // IAYEAA
    oneHit: { addr: 0xAF6B, to: 0x50 }      // AITXUY: punches knock down in one hit
  };
  const RAM_LIVES = 0x0432;       // P1 lives counter
  const RAM_MISSION = 0x0422;     // current mission index (0 = Mission 1)

  // ------------------------------------------------------------------ shaders
  const VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  // Catmull-Rom helpers shared by several fragment shaders.
  const GLSL_CRISP = `
float crWeight(float x) {
  float ax = abs(x);
  if (ax < 1.0) return (1.5 * ax - 2.5) * ax * ax + 1.0;
  if (ax < 2.0) return ((-0.5 * ax + 2.5) * ax - 4.0) * ax + 2.0;
  return 0.0;
}
vec3 texelAt(sampler2D t, vec2 p) { return texture(t, p / uSize).rgb; }
vec3 nearestColor(sampler2D t, vec2 uv) { return texelAt(t, floor(uv * uSize) + 0.5); }
vec3 crispBicubic(sampler2D t, vec2 uv) {
  vec2 p = uv * uSize - 0.5;
  vec2 base = floor(p);
  vec2 f = p - base;
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int y = -1; y <= 2; y++) {
    for (int x = -1; x <= 2; x++) {
      float w = crWeight(float(x) - f.x) * crWeight(float(y) - f.y);
      vec2 tp = clamp(base + vec2(float(x), float(y)), vec2(0.0), uSize - 1.0) + 0.5;
      acc += texelAt(t, tp) * w;
      wsum += w;
    }
  }
  vec3 res = acc / wsum;
  vec2 c = clamp(base, vec2(0.0), uSize - 2.0);
  vec3 c00 = texelAt(t, c + 0.5);
  vec3 c10 = texelAt(t, c + vec2(1.5, 0.5));
  vec3 c01 = texelAt(t, c + vec2(0.5, 1.5));
  vec3 c11 = texelAt(t, c + vec2(1.5, 1.5));
  vec3 mn = min(min(c00, c10), min(c01, c11));
  vec3 mx = max(max(c00, c10), max(c01, c11));
  return clamp(res, mn, mx);
}`;

  const FS_SCENE = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform int uUpscale;
in vec2 vUv;
out vec4 outColor;
${GLSL_CRISP}
void main() {
  vec3 col = (uUpscale == 1) ? crispBicubic(uTex, vUv) : nearestColor(uTex, vUv);
  outColor = vec4(col, 1.0);
}`;

  // Background pass: HD-2D panorama strip (mode 1) or remastered NES background (mode 0),
  // plus the sprite-derived ground shadow.
  const FS_BG = `#version 300 es
precision highp float;
uniform sampler2D uBg;
uniform sampler2D uMask;
uniform sampler2D uPanoA;
uniform sampler2D uPanoB;
uniform vec2 uSize;
uniform int uMode;
uniform int uUpscale;
uniform int uFx;
uniform float uWorldX;
uniform float uIndexA;
uniform float uZoom;
uniform vec2 uPan;
in vec2 vUv;
out vec4 outColor;
${GLSL_CRISP}
float maskAt(vec2 uv) { return texture(uMask, clamp(uv, vec2(0.0), vec2(1.0))).r; }
float shadowAt(vec2 uv) {
  // light from top-left -> shadow shifted right & down (NES +x, +y down -> uv.x +, uv.y -)
  vec2 b = uv + vec2(2.6 / 256.0, 3.6 / 240.0);
  float s = 0.0;
  s += maskAt(b) * 0.20;
  s += maskAt(b + vec2( 0.0045, 0.0)) * 0.11;
  s += maskAt(b + vec2(-0.0045, 0.0)) * 0.11;
  s += maskAt(b + vec2(0.0,  0.006)) * 0.11;
  s += maskAt(b + vec2(0.0, -0.006)) * 0.11;
  s += maskAt(b + vec2( 0.0045,  0.006)) * 0.09;
  s += maskAt(b + vec2(-0.0045,  0.006)) * 0.09;
  s += maskAt(b + vec2( 0.0045, -0.006)) * 0.09;
  s += maskAt(b + vec2(-0.0045, -0.006)) * 0.09;
  return s;
}
void main() {
  vec3 col;
  if (uMode == 1) {
    vec2 uv = (vUv - 0.5) / uZoom + 0.5 + uPan;
    float sx = uWorldX + clamp(uv.x, 0.0, 1.0) * ${PANO_W}.0;
    float idx = floor(sx / ${PANO_W}.0);
    float fx = (sx - idx * ${PANO_W}.0) / ${PANO_W}.0;
    vec2 puv = vec2(fx, clamp(uv.y, 0.0, 1.0));
    vec3 a = texture(uPanoA, puv).rgb;
    vec3 b = texture(uPanoB, puv).rgb;
    float useA = step(abs(idx - uIndexA), 0.5);
    col = mix(b, a, useA);
  } else {
    col = (uUpscale == 1) ? crispBicubic(uBg, vUv) : nearestColor(uBg, vUv);
  }
  if (uFx == 1) {
    float sh = shadowAt(vUv);
    col *= 1.0 - clamp(sh * 0.9, 0.0, 1.0) * vec3(0.58, 0.56, 0.50);
  }
  outColor = vec4(col, 1.0);
}`;

  // Sprite pass: draws only sprite pixels (mask != 0) from the composited NES frame.
  const FS_SPR = `#version 300 es
precision highp float;
uniform sampler2D uFrame;
uniform sampler2D uMask;
uniform vec2 uSize;
uniform int uUpscale;
uniform float uMaxRow;
in vec2 vUv;
out vec4 outColor;
${GLSL_CRISP}
void main() {
  float row = (1.0 - vUv.y) * uSize.y;
  if (row >= uMaxRow) discard;
  vec2 tp = (floor(vUv * uSize) + 0.5) / uSize;
  if (texture(uMask, tp).r < 0.5) discard;
  vec3 col = (uUpscale == 1) ? crispBicubic(uFrame, vUv) : nearestColor(uFrame, vUv);
  outColor = vec4(col, 1.0);
}`;

  // HUD band pass: NES HUD rows 190..240 over a redrawn HD panel.
  const FS_HUD = `#version 300 es
precision highp float;
uniform sampler2D uFrame;
uniform vec2 uSize;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 uv = vec2(vUv.x, vUv.y * (${HUD_ROWS}.0 / ${NES_H}.0));
  vec2 tp = (floor(uv * uSize) + 0.5) / uSize;
  vec3 h = texture(uFrame, tp).rgb;
  // panel: dark navy glass with warm top accent line
  vec3 dark = vec3(0.012, 0.014, 0.024);
  vec3 lift = vec3(0.050, 0.062, 0.105);
  vec3 panel = mix(dark, lift, vUv.y);
  panel += vec3(0.10, 0.045, 0.02) * smoothstep(0.55, 1.0, vUv.y) * 0.55;
  float lum = dot(h, vec3(0.2126, 0.7152, 0.0722));
  vec3 col = mix(panel, h, smoothstep(0.03, 0.12, lum));
  float line = smoothstep(0.950, 0.972, vUv.y) * (1.0 - smoothstep(0.984, 1.0, vUv.y));
  col = mix(col, vec3(0.98, 0.56, 0.29), line * 0.85);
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
  float k = smoothstep(uThreshold, uThreshold + 0.35, lum);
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

  // Final composite. No colour grading: the NES palette (and the redrawn scenes) stay true.
  const FS_FINAL = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uRes;
uniform int uFilter;      // 0 pixel passthrough, 1 HD-2D, 2 CRT
uniform float uBloomAmt;
in vec2 vUv;
out vec4 outColor;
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
  col += bloom * uBloomAmt;
  vec2 q = uv - 0.5;
  col *= clamp(1.0 - dot(q, q) * (uFilter == 2 ? 0.35 : 0.42), 0.0, 1.0);
  if (uFilter == 2) {
    float lines = 0.5 + 0.5 * cos(uv.y * uRes.y * 2.0943951);
    col *= mix(1.0, 0.76 + 0.24 * lines, 0.85);
    col *= 0.94 + 0.06 * sin(uv.x * uRes.x * 2.0943951);
  }
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

  // ------------------------------------------------------------------ state
  let gl = null;
  let canvas = null;
  let progScene = null, progBg = null, progSpr = null, progHud = null, progBloom = null, progBlur = null, progFinal = null;
  let nesTex = null, bgTex = null, maskTex = null;
  let panoTex = [];                     // textures of loaded HD-2D panoramas (flattened in SCENES order)
  let sceneRT = null, bloomA = null, bloomB = null;
  let cw = 0, ch = 0;

  let nes = null;
  let romBinary = '';
  let paused = false;
  let booted = false;
  let acc = 0;
  let lastTs = 0;
  let frameDirty = false;
  let frameBuf = null;
  let bgBuf = null;
  let fpsValue = 0;
  let fpsAcc = 0, fpsFrames = 0;
  const frameBytes = new Uint8Array(NES_W * NES_H * 4);
  const bgBytes = new Uint8Array(NES_W * NES_H * 4);
  const maskBytes = new Uint8Array(NES_W * NES_H * 4);

  const settings = { filter: 'hd2d', fx: true, invincible: false, oneHit: false, infLives: false };
  let menuOpen = false;
  let toastTimer = 0;
  let resetDpadVisual = () => {};

  const SRC = { kb: 0, touch: 0, gp: 0, macro: 0 };
  let lastMask = 0;
  let macroFrames = 0;

  // ROM patch hook state
  let activePatches = [];

  // scene tracker state
  const sceneState = {
    gameStarted: false,
    bgRatio: 0,
    worldX: 0,
    panoOK: false,
    panoCount: 0,
    clock: 0
  };
  const tracker = { prev: null, primed: false };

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
      progBg = makeProgram(FS_BG, ['uBg', 'uMask', 'uPanoA', 'uPanoB', 'uSize', 'uMode', 'uUpscale', 'uFx', 'uWorldX', 'uIndexA', 'uZoom', 'uPan']);
      progSpr = makeProgram(FS_SPR, ['uFrame', 'uMask', 'uSize', 'uUpscale', 'uMaxRow']);
      progHud = makeProgram(FS_HUD, ['uFrame', 'uSize']);
      progBloom = makeProgram(FS_BLOOM_DOWN, ['uTex', 'uTexel', 'uThreshold']);
      progBlur = makeProgram(FS_BLUR, ['uTex', 'uDir']);
      progFinal = makeProgram(FS_FINAL, ['uScene', 'uBloom', 'uRes', 'uFilter', 'uBloomAmt']);
    } catch (e) {
      return String((e && e.message) || e);
    }
    nesTex = makeTex(NES_W, NES_H, gl.NEAREST);
    bgTex = makeTex(NES_W, NES_H, gl.NEAREST);
    maskTex = makeTex(NES_W, NES_H, gl.NEAREST);
    return null;
  }

  async function loadPanoramas() {
    const urls = [];
    const keys = Object.keys(SCENES).map(Number).sort((a, b) => a - b);
    for (const k of keys) for (const u of SCENES[k]) urls.push(u);
    if (!urls.length) return;
    try {
      const images = await Promise.all(urls.map((u) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('scene image failed: ' + u));
        img.src = u;
      })));
      for (const img of images) {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        panoTex.push(t);
      }
      sceneState.panoCount = panoTex.length;
    } catch (e) {
      // panoramas are optional: fall back to remaster rendering
      console.warn(String((e && e.message) || e));
    }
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

  function drawTri() {
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ------------------------------------------------------------------ scene tracker + cheats
  function updateSceneState() {
    if (!nes) return;
    const mem = nes.cpu.mem;
    const lives = mem[RAM_LIVES] | 0;
    const mission = mem[RAM_MISSION] | 0;
    if (lives > 0) sceneState.gameStarted = true;

    // bgRatio: fraction of non-black pixels in the background layer (gameplay vs title/story/cut)
    const bg = bgBuf;
    if (bg) {
      let non = 0, total = 0;
      for (let i = 17; i < NES_W * NES_H; i += 173) {
        if ((bg[i] & 0xffffff) !== 0) non++;
        total++;
      }
      sceneState.bgRatio = total ? non / total : 0;
    } else {
      sceneState.bgRatio = 0;
    }

    const inGame = sceneState.gameStarted && lives > 0;
    const trackable = inGame && mission === 0 && sceneState.bgRatio > 0.25;

    if (!inGame) {
      sceneState.worldX = 0;
      tracker.primed = false;
    } else if (trackable) {
      stepTracker(bg);
    } else {
      tracker.primed = false;
    }

    const maxWorld = sceneState.panoCount * PANO_W - 8;
    sceneState.panoOK = settings.filter === 'hd2d' && trackable && sceneState.panoCount > 0 &&
      sceneState.worldX >= -2 && sceneState.worldX <= maxWorld;
  }

  function stepTracker(bg) {
    if (!bg) return;
    if (!tracker.primed) {
      tracker.prev = new Int32Array(NES_W * NES_H);
      for (let i = 0; i < tracker.prev.length; i++) tracker.prev[i] = bg[i] & 0xffffff;
      tracker.primed = true;
      return;
    }
    const prev = tracker.prev;
    const ROWS = 18, COLS = 34;
    let best = 0, bestBad = 1e9;
    for (let dx = -8; dx <= 8; dx++) {
      let bad = 0;
      for (let y = 30; y < 190; y += 9) {
        const row = y * 256;
        for (let x = 22; x < 226; x += 6) {
          if ((bg[row + x] & 0xffffff) !== prev[row + x + dx]) bad++;
        }
      }
      if (bad < bestBad) { bestBad = bad; best = dx; }
    }
    const ratio = bestBad / (ROWS * COLS);
    if (ratio < 0.16 && best !== 0) sceneState.worldX += best;
    for (let i = 0; i < prev.length; i++) prev[i] = bg[i] & 0xffffff;
  }

  function rebuildPatches() {
    activePatches = [];
    for (const key of Object.keys(CHEAT_PATCHES)) {
      if (settings[key]) activePatches.push(CHEAT_PATCHES[key]);
    }
  }

  function applyRamCheats() {
    if (!nes) return;
    if (settings.infLives && sceneState.gameStarted) {
      // keep P1 lives locked at 9 (the counter is only decremented on death, so writing 9 is safe)
      nes.cpu.mem[RAM_LIVES] = 9;
    }
  }

  // ------------------------------------------------------------------ render
  function uploadFrame() {
    const f = frameBuf, b = bgBuf;
    for (let i = 0, j = 0, n = NES_W * NES_H; i < n; i++, j += 4) {
      const cf = f[i];
      const cb = b ? b[i] : 0;
      frameBytes[j] = (cf >> 16) & 255;
      frameBytes[j + 1] = (cf >> 8) & 255;
      frameBytes[j + 2] = cf & 255;
      frameBytes[j + 3] = 255;
      bgBytes[j] = (cb >> 16) & 255;
      bgBytes[j + 1] = (cb >> 8) & 255;
      bgBytes[j + 2] = cb & 255;
      bgBytes[j + 3] = 255;
      // sprite mask: frame differs from the background layer. The NES frame blackens the HUD band
      // (rows >= 186) and a 16 px column at the left edge; those are not sprites.
      const row = i >> 8;
      const x = i & 255;
      let isSprite = ((cf ^ cb) & 0xffffff) !== 0;
      if (row >= NES_H - HUD_ROWS) isSprite = false;
      if (x < 16 && cf === 0) isSprite = false;
      const m = isSprite ? 255 : 0;
      maskBytes[j] = m; maskBytes[j + 1] = 0; maskBytes[j + 2] = 0; maskBytes[j + 3] = 255;
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    bindTex(0, nesTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NES_W, NES_H, gl.RGBA, gl.UNSIGNED_BYTE, frameBytes);
    bindTex(0, bgTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NES_W, NES_H, gl.RGBA, gl.UNSIGNED_BYTE, bgBytes);
    bindTex(0, maskTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NES_W, NES_H, gl.RGBA, gl.UNSIGNED_BYTE, maskBytes);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  }

  function runBloom(threshold) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
    gl.viewport(0, 0, bloomA.w, bloomA.h);
    gl.useProgram(progBloom.p);
    bindTex(0, sceneRT.tex);
    gl.uniform1i(progBloom.u.uTex, 0);
    gl.uniform2f(progBloom.u.uTexel, 1 / cw, 1 / ch);
    gl.uniform1f(progBloom.u.uThreshold, threshold);
    drawTri();

    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fbo);
    gl.viewport(0, 0, bloomB.w, bloomB.h);
    gl.useProgram(progBlur.p);
    bindTex(0, bloomA.tex);
    gl.uniform1i(progBlur.u.uTex, 0);
    gl.uniform2f(progBlur.u.uDir, 1 / bloomA.w, 0);
    drawTri();

    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
    gl.viewport(0, 0, bloomA.w, bloomA.h);
    bindTex(0, bloomB.tex);
    gl.uniform2f(progBlur.u.uDir, 0, 1 / bloomB.h);
    drawTri();
  }

  function render() {
    if (!gl || !frameBuf) return;
    ensureSize();
    uploadFrame();

    const filter = settings.filter === 'hd2d' ? 1 : settings.filter === 'crt' ? 2 : 0;
    const v = viewRect(cw, ch);

    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneRT.fbo);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    let bloomAmt = 0;

    if (filter === 1) {
      // ---------- HD-2D path
      const usePano = sceneState.panoOK;
      const vx = v[0], vy = v[1], vw = v[2], vh = v[3];
      if (usePano) {
        // panorama occupies NES rows 0..190 (top part of the 4:3 view)
        const bandH = Math.round(vh * HUD_ROWS / NES_H);
        const topH = vh - bandH;
        const wx = Math.max(0, Math.min(sceneState.worldX, sceneState.panoCount * PANO_W - PANO_W + 8));
        const idxA = Math.max(0, Math.min(sceneState.panoCount - 1, Math.floor(wx / PANO_W)));
        const idxB = Math.min(sceneState.panoCount - 1, idxA + 1);

        gl.viewport(vx, vy + bandH, vw, topH);
        gl.useProgram(progBg.p);
        bindTex(0, bgTex); bindTex(1, maskTex); bindTex(2, panoTex[idxA]); bindTex(3, panoTex[idxB]);
        gl.uniform1i(progBg.u.uBg, 0);
        gl.uniform1i(progBg.u.uMask, 1);
        gl.uniform1i(progBg.u.uPanoA, 2);
        gl.uniform1i(progBg.u.uPanoB, 3);
        gl.uniform2f(progBg.u.uSize, NES_W, NES_H);
        gl.uniform1i(progBg.u.uMode, 1);
        gl.uniform1i(progBg.u.uUpscale, 0);
        gl.uniform1i(progBg.u.uFx, 1);
        gl.uniform1f(progBg.u.uWorldX, wx);
        gl.uniform1f(progBg.u.uIndexA, idxA);
        const tsec = sceneState.clock;
        gl.uniform1f(progBg.u.uZoom, 1.0 + 0.008 * Math.sin(tsec * 0.55));
        gl.uniform2f(progBg.u.uPan, 0.003 * Math.sin(tsec * 0.4), 0.002 * Math.sin(tsec * 0.33 + 1.0));
        drawTri();

        // sprites over the whole view (rows 0..240 space)
        if (!dbg.noSpr) {
        gl.viewport(vx, vy, vw, vh);
        gl.useProgram(progSpr.p);
        bindTex(0, nesTex); bindTex(1, maskTex);
        gl.uniform1i(progSpr.u.uFrame, 0);
        gl.uniform1i(progSpr.u.uMask, 1);
        gl.uniform2f(progSpr.u.uSize, NES_W, NES_H);
        gl.uniform1i(progSpr.u.uUpscale, 1);
        gl.uniform1f(progSpr.u.uMaxRow, NES_H - HUD_ROWS);
        drawTri();
        }

        // HUD band
        if (!dbg.noHud) {
        gl.viewport(vx, vy, vw, bandH);
        gl.useProgram(progHud.p);
        bindTex(0, nesTex);
        gl.uniform1i(progHud.u.uFrame, 0);
        gl.uniform2f(progHud.u.uSize, NES_W, NES_H);
        drawTri();
        }
      } else {
        gl.viewport(vx, vy, vw, vh);
        gl.useProgram(progBg.p);
        bindTex(0, bgTex); bindTex(1, maskTex); bindTex(2, panoTex[0] || nesTex); bindTex(3, panoTex[0] || nesTex);
        gl.uniform1i(progBg.u.uBg, 0);
        gl.uniform1i(progBg.u.uMask, 1);
        gl.uniform1i(progBg.u.uPanoA, 2);
        gl.uniform1i(progBg.u.uPanoB, 3);
        gl.uniform2f(progBg.u.uSize, NES_W, NES_H);
        gl.uniform1i(progBg.u.uMode, 0);
        gl.uniform1i(progBg.u.uUpscale, 1);
        gl.uniform1i(progBg.u.uFx, 1);
        gl.uniform1f(progBg.u.uWorldX, 0);
        gl.uniform1f(progBg.u.uIndexA, 0);
        gl.uniform1f(progBg.u.uZoom, 1.0);
        gl.uniform2f(progBg.u.uPan, 0, 0);
        drawTri();

        gl.useProgram(progSpr.p);
        bindTex(0, nesTex); bindTex(1, maskTex);
        gl.uniform1i(progSpr.u.uFrame, 0);
        gl.uniform1i(progSpr.u.uMask, 1);
        gl.uniform2f(progSpr.u.uSize, NES_W, NES_H);
        gl.uniform1i(progSpr.u.uUpscale, 1);
        gl.uniform1f(progSpr.u.uMaxRow, NES_H);
        drawTri();
      }
      runBloom(0.72);
      bloomAmt = 0.55;
    } else {
      // ---------- pixel / CRT path: plain NES frame, nearest
      gl.viewport(v[0], v[1], v[2], v[3]);
      gl.useProgram(progScene.p);
      bindTex(0, nesTex);
      gl.uniform1i(progScene.u.uTex, 0);
      gl.uniform2f(progScene.u.uSize, NES_W, NES_H);
      gl.uniform1i(progScene.u.uUpscale, 0);
      drawTri();
      if (filter === 2) {
        runBloom(0.55);
        bloomAmt = 0.6;
      }
    }

    // final composite
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.useProgram(progFinal.p);
    bindTex(0, sceneRT.tex);
    bindTex(1, bloomA.tex);
    gl.uniform1i(progFinal.u.uScene, 0);
    gl.uniform1i(progFinal.u.uBloom, 1);
    gl.uniform2f(progFinal.u.uRes, cw, ch);
    gl.uniform1i(progFinal.u.uFilter, filter);
    gl.uniform1f(progFinal.u.uBloomAmt, bloomAmt);
    drawTri();
  }

  // ------------------------------------------------------------------ input
  function applyButtons() {
    if (!nes) return;
    const mask = (SRC.kb | SRC.touch | SRC.gp | SRC.macro) & 0xff;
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

  function armSpecial() {
    unlockAudio();
    macroFrames = 7;
    SRC.macro |= (B_A | B_B);
    applyButtons();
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
      if (e.code === 'KeyL' || e.code === 'KeyC') {
        e.preventDefault();
        if (!e.repeat) armSpecial();
        return;
      }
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

    const special = document.getElementById('btnSpecial');
    if (special) {
      const press = (e) => {
        e.preventDefault();
        special.classList.add('down');
        armSpecial();
      };
      const release = () => special.classList.remove('down');
      special.addEventListener('pointerdown', press);
      special.addEventListener('pointerup', release);
      special.addEventListener('pointercancel', release);
      special.addEventListener('pointerleave', release);
    }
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
      for (const k of Object.keys(CHEAT_PATCHES)) {
        if (o && typeof o[k] === 'boolean') settings[k] = o[k];
      }
      if (o && typeof o.infLives === 'boolean') settings.infLives = o.infLives;
    } catch (e) {}
  }

  function saveSettings() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch (e) {}
  }

  const FILTER_HINTS = {
    hd2d: 'HD-2D：第 1 关用 AI 重绘全景场景 + 角色投影 + 高光泛光；其余关卡/画面为忠实高清重制（不动颜色）',
    pixel: '原始 256×240 像素点对点，无任何后期',
    crt: '显像管弧面 + 扫描线 + 荫罩 + 色散 + 泛光'
  };

  function syncUIFilter() {
    document.querySelectorAll('#segFilter button').forEach((b) => {
      b.classList.toggle('on', b.dataset.filter === settings.filter);
    });
    const hint = document.getElementById('filterHint');
    if (hint) hint.textContent = FILTER_HINTS[settings.filter];
  }

  function syncUIFx() {
    document.querySelectorAll('#segFx button').forEach((b) => {
      b.classList.toggle('on', (b.dataset.fx === 'on') === settings.fx);
    });
  }

  function syncUICheats() {
    document.querySelectorAll('#cheatBtns [data-cheat]').forEach((b) => {
      b.classList.toggle('on', !!settings[b.dataset.cheat]);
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

  function setCheat(key, on) {
    if (!(key in CHEAT_PATCHES) && key !== 'infLives') return;
    settings[key] = !!on;
    saveSettings();
    rebuildPatches();
    syncUICheats();
    const names = { invincible: '无敌', oneHit: '一击倒地', infLives: '无限命' };
    toast(names[key] + (settings[key] ? '：开' : '：关'));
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
    document.querySelectorAll('#cheatBtns [data-cheat]').forEach((b) => {
      b.addEventListener('click', () => setCheat(b.dataset.cheat, !settings[b.dataset.cheat]));
    });
    on('btnSave', 'click', saveState);
    on('btnLoad', 'click', loadState);
    on('btnReset', 'click', () => { resetGame(); closeMenu(); });
    window.addEventListener('pointerdown', unlockAudio, true);
    window.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    syncUIFilter();
    syncUIFx();
    syncUICheats();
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
      tracker.primed = false;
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
    SRC.kb = 0; SRC.touch = 0; SRC.gp = 0; SRC.macro = 0;
    macroFrames = 0;
    sceneState.gameStarted = false;
    sceneState.worldX = 0;
    tracker.primed = false;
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
      onFrame: (buf) => {
        frameBuf = buf;
        bgBuf = nes.ppu.bgbuffer;
        frameDirty = true;
      },
      onAudioSample: audio.ok ? onAudioSample : null,
      sampleRate: audio.ok ? audio.ctx.sampleRate : 48000,
      preferredFrameRate: 60,
      emulateSound: audio.ok
    });
    nes.loadROM(romBinary);

    // ROM read hook for Game Genie style cheats
    const origLoad = nes.mmap.load.bind(nes.mmap);
    nes.mmap.load = function (addr) {
      const val = origLoad(addr);
      for (let i = 0; i < activePatches.length; i++) {
        const p = activePatches[i];
        if (addr === p.addr) return p.to;
      }
      return val;
    };
  }

  const dbg = { noSpr: false, noHud: false };
  let lastBadge = '';
  function syncBadge() {
    const b = document.getElementById('badge');
    if (!b) return;
    let txt;
    if (settings.filter === 'hd2d') txt = sceneState.panoOK ? 'HD-2D 场景' : 'HD-2D';
    else txt = settings.filter === 'crt' ? 'CRT' : 'PIXEL';
    if (txt !== lastBadge) { lastBadge = txt; b.textContent = txt; }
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

    if (macroFrames > 0) {
      macroFrames--;
      if (macroFrames === 0) { SRC.macro = 0; applyButtons(); }
    }
    if (steps > 0) {
      applyRamCheats();
      updateSceneState();
    }

    if (frameDirty) {
      frameDirty = false;
      sceneState.clock += dt / 1000;
      render();
      if (!booted) { booted = true; hideLoading(); }
      syncBadge();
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
    rebuildPatches();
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
      setLoadingMsg('正在载入 HD-2D 场景…');
      await loadPanoramas();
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
    state() {
      return {
        booted, paused, filter: settings.filter, fx: settings.fx, fps: fpsValue, mask: lastMask, menuOpen,
        panoOK: sceneState.panoOK, worldX: sceneState.worldX, bgRatio: +sceneState.bgRatio.toFixed(3),
        gameStarted: sceneState.gameStarted, panoCount: sceneState.panoCount
      };
    },
    audio() { return audio.ok ? { state: audio.ctx.state, rate: audio.ctx.sampleRate, peak: audio.peak, rpos: audio.rpos, wpos: audio.wpos } : null; },
    setFilter, setFx, setCheat, armSpecial, saveState, loadState, resetGame, toggleMenu, openMenu, closeMenu, dbg
  };
  window.__dd2Back = function () { toggleMenu(); };

  boot();
})();
