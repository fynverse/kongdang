// 空檔錄：畫面處理（亮度、美肌、口紅、眉毛、腮紅、黑眼圈、法令紋）
// 鏡頭畫面 → WebGL 一格一格處理 → 畫到 canvas → 錄影錄的就是 canvas
// 臉部定位在 face-worker.js 背景跑；模型第一次用才下載，之後存在手機裡
(() => {
'use strict';
const MP = 'mp/1.3.0/';
const MP_CACHE = 'kd-mp-1.3.0';

/* ---------- 臉上的點（MediaPipe 478 點的編號） ---------- */
const OVAL = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109];
const LIP_O = [61,185,40,39,37,0,267,269,270,409,291,375,321,405,314,17,84,181,91,146];
const LIP_I = [78,191,80,81,82,13,312,311,310,415,308,324,318,402,317,14,87,178,88,95];
const EYE_A = [33,246,161,160,159,158,157,173,133,155,154,153,145,144,163,7];
const EYE_B = [263,466,388,387,386,385,384,398,362,382,381,380,374,373,390,249];
const BROW_A = [70,63,105,66,107,55,65,52,53,46];
const BROW_B = [300,293,334,296,336,285,295,282,283,276];

/* ---------- 讓點不抖（One Euro filter） ---------- */
function OneEuro(minCut, beta){ this.minCut = minCut; this.beta = beta; this.x = null; this.dx = 0; this.t = 0; }
OneEuro.prototype.f = function(x, t){
  if (this.x === null) { this.x = x; this.t = t; return x; }
  const dt = Math.max(1e-3, (t - this.t) / 1000); this.t = t;
  const a = c => { const r = 2 * Math.PI * c * dt; return r / (r + 1); };
  const dx = (x - this.x) / dt; this.dx += a(1) * (dx - this.dx);
  const cut = this.minCut + this.beta * Math.abs(this.dx);
  this.x += a(cut) * (x - this.x); return this.x;
};

/* ---------- 檔案：先找手機裡存的，沒有才下載 ---------- */
async function asset(name){
  const url = new URL(MP + name, location.href).href;
  let r = null;
  try {
    const c = await caches.open(MP_CACHE);
    r = await c.match(url);
    if (!r) { r = await fetch(url, {cache:'no-cache'}); if (r.ok) await c.put(url, r.clone()); }
  } catch (e) { r = await fetch(url); }
  if (!r || !r.ok) throw new Error('下載失敗 ' + name);
  return r.arrayBuffer();
}

/* ---------- shaders ---------- */
const VS = `#version 300 es
in vec2 p; out vec2 uv; void main(){ uv = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }`;
const FS_COPY = `#version 300 es
precision mediump float; in vec2 uv; out vec4 o; uniform sampler2D s;
void main(){ o = vec4(texture(s, uv).rgb, 1.); }`;
// 保邊模糊（皮膚變平滑但五官的邊不糊）
const FS_BILAT = `#version 300 es
precision mediump float; in vec2 uv; out vec4 o; uniform sampler2D s; uniform vec2 d; uniform float sr;
void main(){
  vec3 c0 = texture(s, uv).rgb; float l0 = dot(c0, vec3(.299,.587,.114));
  vec3 acc = c0; float ws = 1.;
  for (int i = 1; i <= 5; i++) {
    float fi = float(i), w0 = exp(-fi * fi / 12.5);
    vec3 a = texture(s, uv + d * fi).rgb, b = texture(s, uv - d * fi).rgb;
    float la = dot(a, vec3(.299,.587,.114)) - l0, lb = dot(b, vec3(.299,.587,.114)) - l0;
    float wa = w0 * exp(-la * la / (2. * sr * sr)), wb = w0 * exp(-lb * lb / (2. * sr * sr));
    acc += a * wa + b * wb; ws += wa + wb;
  }
  o = vec4(acc / ws, 1.);
}`;
const FS_GAUSS = `#version 300 es
precision mediump float; in vec2 uv; out vec4 o; uniform sampler2D s; uniform vec2 d;
void main(){
  vec4 acc = texture(s, uv) * .2270270270;
  acc += (texture(s, uv + d * 1.3846153846) + texture(s, uv - d * 1.3846153846)) * .3162162162;
  acc += (texture(s, uv + d * 3.2307692308) + texture(s, uv - d * 3.2307692308)) * .0702702703;
  o = acc;
}`;
// 遮罩模糊：r 嘴唇、g 眉毛、b 臉，各自不同的柔邊
const FS_MBLUR = `#version 300 es
precision mediump float; in vec2 uv; out vec4 o; uniform sampler2D s; uniform vec2 d;
float g(int ch, float sp){
  float acc = 0., ws = 0.;
  for (int i = -4; i <= 4; i++) { float fi = float(i), w = exp(-fi * fi / 8.); acc += texture(s, uv + d * fi * sp)[ch] * w; ws += w; }
  return acc / ws;
}
void main(){ o = vec4(g(0, .6), g(1, 1.1), g(2, 2.2), 1.); }`;
const FS_FINAL = `#version 300 es
precision highp float; in vec2 uv; out vec4 o;
uniform sampler2D T0, H1, H3, Q3, MB;
uniform float uOn, uFade, uSkin, uKeep, uDark, uFold, uBlush, uBrow, uLipA, uLipB, uLipL, uEV, uYaw;
uniform vec2 uRes;
uniform vec4 uUA, uUB, uBA, uBB;     // 黑眼圈、腮紅：中心 xy、半徑 zw（像素）
uniform vec2 uRot;                    // 臉的角度（cos, sin）
uniform vec4 uFA, uFB;                // 法令紋：起點 xy、終點 zw
uniform float uFR;                    // 法令紋寬度
uniform vec2 uRefA, uRefB;            // 兩邊臉頰取色點（uv）
uniform vec4 uEyes;                   // 兩眼中心（像素）
float luma(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
float ell(vec2 p, vec4 e){
  vec2 q = p - e.xy; q = vec2(dot(q, uRot), dot(q, vec2(-uRot.y, uRot.x)));
  q /= e.zw; return exp(-2.2 * dot(q, q));
}
float cap(vec2 p, vec4 s, float r){
  vec2 a = s.xy, b = s.zw, ab = b - a; float h = clamp(dot(p - a, ab) / dot(ab, ab), 0., 1.);
  float dd = length(p - a - ab * h) / r; return exp(-2.5 * dd * dd) * smoothstep(0., .18, h) * (1. - smoothstep(.82, 1., h));
}
float skinP(vec3 c){
  float y = luma(c), cb = (c.b - y) * .564, cr = (c.r - y) * .713;
  return smoothstep(-.005, .03, cr) * (1. - smoothstep(.2, .27, cr)) * smoothstep(-.24, -.17, cb) * (1. - smoothstep(.0, .05, cb)) * smoothstep(.06, .16, y);
}
vec3 lin(vec3 c){ return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(.04045, c)); }
vec3 srgb(vec3 c){ c = clamp(c, 0., 1.); return mix(c * 12.92, 1.055 * pow(c, vec3(1. / 2.4)) - .055, step(.0031308, c)); }
vec3 toLab(vec3 c){
  vec3 l = lin(c);
  vec3 x = mat3(.4124564, .2126729, .0193339, .3575761, .7151522, .1191920, .1804375, .0721750, .9503041) * l;
  x /= vec3(.95047, 1., 1.08883);
  vec3 f = mix(7.787 * x + 16. / 116., pow(max(x, 1e-6), vec3(1. / 3.)), step(.008856, x));
  return vec3(116. * f.y - 16., 500. * (f.x - f.y), 200. * (f.y - f.z));
}
vec3 fromLab(vec3 lab){
  float fy = (lab.x + 16.) / 116.; vec3 f = vec3(fy + lab.y / 500., fy, fy - lab.z / 200.);
  vec3 x = mix((f - 16. / 116.) / 7.787, f * f * f, step(.206893, f)) * vec3(.95047, 1., 1.08883);
  vec3 l = mat3(3.2404542, -.9692660, .0556434, -1.5371385, 1.8760108, -.2040259, -.4985314, .0415560, 1.0572252) * x;
  return srgb(l);
}
vec3 expo(vec3 c, float ev){
  if (abs(ev) < .01) return c;
  vec3 l = lin(c) * exp2(ev);
  vec3 over = max(l - .78, 0.); l = min(l, .78) + .22 * (1. - exp(-over / .22));
  return srgb(l);
}
void main(){
  vec3 c = texture(T0, uv).rgb;
  if (uOn > .5 && uFade > .001) {
    vec4 m = texture(MB, uv);
    vec2 px = uv * uRes;
    vec3 q = texture(Q3, uv).rgb;
    float face = m.b * uFade, sk = skinP(c);
    float under = (ell(px, uUA) + ell(px, uUB)) * uYaw, fold = uFold > 0. ? (cap(px, uFA, uFR) + cap(px, uFB, uFR)) * uYaw : 0.;
    // 1. 去瑕疵：皮膚用保邊模糊，再補回一點細紋理，不會像塑膠
    if (uSkin > 0.) {
      vec3 h = texture(H1, uv).rgb, b = texture(H3, uv).rgb;
      float w = face * sk * (1. - .85 * m.r) * (1. - m.g) * clamp(uSkin + .35 * (under + fold), 0., 1.);
      c = mix(c, b + (c - h) * uKeep, w);
    }
    // 2. 黑眼圈、法令紋：把暗下去的地方往臉頰的顏色拉
    vec2 ea = uEyes.xy, eb = uEyes.zw; float t = clamp(dot(px - ea, eb - ea) / max(1., dot(eb - ea, eb - ea)), 0., 1.);
    vec3 ref = mix(texture(Q3, uRefA).rgb, texture(Q3, uRefB).rgb, smoothstep(.3, .7, t));
    float wl = face * sk * (under * uDark + fold * uFold);
    if (wl > .002) {
      vec3 dd = clamp(ref - q, vec3(-.03), vec3(.16));
      c += dd * wl * smoothstep(.0, .025, luma(dd));
    }
    // 3. 腮紅、眉毛、嘴唇：在 Lab 色彩空間調，顏色自然
    float wb = face * sk * (ell(px, uBA) + ell(px, uBB)) * uBlush * uYaw;
    float hair = smoothstep(.015, .11, luma(q) - luma(c));
    float wbr = m.g * uFade * uBrow * (.3 + .7 * hair);
    float wlip = m.r * uFade;
    if (wb > .002 || wbr > .002 || wlip > .002) {
      vec3 lab = toLab(c);
      if (wb > .002) { lab.y += 7. * wb; lab.z += 1.5 * wb; lab.x -= .6 * wb; }
      if (wbr > .002) { lab.x -= 14. * wbr; lab.y = mix(lab.y, lab.y * .7 + 2., wbr); lab.z = mix(lab.z, lab.z * .8 + 5., wbr); }
      if (wlip > .002) {
        vec3 rl = toLab(ref);
        float gate = smoothstep(1., 6., lab.y - rl.y) * smoothstep(22., 38., lab.x) * (1. - smoothstep(78., 92., lab.x));
        float w = wlip * gate;
        lab.y += uLipA * w; lab.z += uLipB * w; lab.x -= uLipL * w;
        lab.yz *= 1. + .04 * w * step(.1, uLipA);
      }
      c = fromLab(lab);
    }
  }
  o = vec4(expo(c, uEV), 1.);
}`;

/* ---------- WebGL 小工具 ---------- */
function compile(gl, vs, fs){
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, a.name); }
  return {p, u};
}
function tex(gl, w, h){
  const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (w) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  return t;
}
function target(gl, w, h){ const t = tex(gl, w, h), f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return {t, f, w, h}; }

/* ---------- 主體 ---------- */
function create(opts){
  const video = opts.video, canvas = opts.canvas, onStatus = opts.onStatus || (() => {});
  const gl = canvas.getContext('webgl2', {alpha:false, antialias:false, depth:false, stencil:false, premultipliedAlpha:false, preserveDrawingBuffer:true, powerPreference:'high-performance'});
  if (!gl) throw new Error('no webgl2');
  const P = {
    copy: compile(gl, VS, FS_COPY), bilat: compile(gl, VS, FS_BILAT), gauss: compile(gl, VS, FS_GAUSS),
    mblur: compile(gl, VS, FS_MBLUR), fin: compile(gl, VS, FS_FINAL),
  };
  const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);

  const fx = {
    params:{ev:0, skin:1, lips:1}, running:false, ready:false, loading:false, failed:'', face:false,
    W:0, H:0, scale:1, fps:0, detMs:0, lost:false,
  };
  let T0 = tex(gl), Mtex = tex(gl), H1, H2, H3, Q1, Q2, Q3, M1, MB;
  let vfc = 0, raf = 0, frames = 0, vidFrames = 0, lastPF = 0, fpsT = 0, slowSince = 0, lastRender = 0, useRAF = !video.requestVideoFrameCallback, wd = 0;
  let worker = null, detBusy = false, detId = 0, lastDet = 0, detCanvas = null, detCtx = null;
  let pts = null, lmAt = 0, maskDirty = false, fade = 0, fadeT = 0, yaw = 1, multi = false, mkFade = 1, roi = null, roiMiss = 0, search = 0;
  const crops = new Map();
  const filt = [];
  const shp = {UA:[0,0,1,1], UB:[0,0,1,1], BA:[0,0,1,1], BB:[0,0,1,1], FA:[0,0,0,0], FB:[0,0,0,0], FR:1, rot:[1,0], refA:[.3,.5], refB:[.7,.5], eyes:[0,0,1,1]};
  const mcan = document.createElement('canvas'), mctx = mcan.getContext('2d');

  function alloc(){
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return false;
    const W = Math.round(vw * fx.scale / 2) * 2, H = Math.round(vh * fx.scale / 2) * 2;
    if (W === fx.W && H === fx.H) return true;
    fx.W = W; fx.H = H; canvas.width = W; canvas.height = H;
    [H1, H2, H3, Q1, Q2, Q3, M1, MB].forEach(o => { if (o) { gl.deleteTexture(o.t); gl.deleteFramebuffer(o.f); } });
    const w2 = Math.round(W / 2), h2 = Math.round(H / 2), w4 = Math.round(W / 4), h4 = Math.round(H / 4);
    H1 = target(gl, w2, h2); H2 = target(gl, w2, h2); H3 = target(gl, w2, h2);
    Q1 = target(gl, w4, h4); Q2 = target(gl, w4, h4); Q3 = target(gl, w4, h4);
    M1 = target(gl, w4, h4); MB = target(gl, w4, h4);
    mcan.width = w4; mcan.height = h4; maskDirty = true; pts = null; filt.length = 0; roi = null; fx.face = false;
    // 遮罩先清空
    gl.bindFramebuffer(gl.FRAMEBUFFER, MB.f); gl.viewport(0, 0, w4, h4); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    onStatus('size');
    return true;
  }
  function pass(prog, out, setup){
    gl.useProgram(prog.p);
    if (out) { gl.bindFramebuffer(gl.FRAMEBUFFER, out.f); gl.viewport(0, 0, out.w, out.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, fx.W, fx.H); }
    setup(prog.u);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function bind(unit, t, loc){ gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); gl.uniform1i(loc, unit); }

  /* ----- 臉部定位 ----- */
  async function loadFace(){
    if (worker || fx.loading || fx.faceFailed) return;
    fx.loading = true; onStatus('loading');
    try {
      const [vis, ldr, wasm, model] = await Promise.all(['vision.js', 'vision_wasm_internal.js', 'vision_wasm_internal.wasm', 'face_landmarker.task'].map(asset));
      const url = (b, t) => URL.createObjectURL(new Blob([b], {type:t}));
      const w = new Worker('face-worker.js');
      await new Promise((res, rej) => {
        const to = setTimeout(() => rej(new Error('timeout')), 45000);
        w.onmessage = e => { if (e.data.type === 'ready') { clearTimeout(to); res(); } else if (e.data.type === 'error') { clearTimeout(to); rej(new Error(e.data.msg)); } };
        w.onerror = e => { clearTimeout(to); rej(new Error(e.message || 'worker')); };
        w.postMessage({type:'init', vision:url(vis, 'text/javascript'), loader:url(ldr, 'text/javascript'), wasm:url(wasm, 'application/wasm'), model}, [model]);
      });
      w.onmessage = onWorker; w.onerror = () => { fx.faceFailed = 'worker'; fx.ready = false; onStatus('facefail'); };
      worker = w; fx.ready = true; fx.loading = false; onStatus('ready');
    } catch (e) {
      fx.loading = false; fx.faceFailed = String(e && e.message || e); onStatus('facefail');
    }
  }
  function onWorker(e){
    const d = e.data; if (d.type !== 'lm') return;
    detBusy = false; if (d.ms) fx.detMs = fx.detMs * .8 + d.ms * .2;
    const cr = crops.get(d.id); crops.delete(d.id);
    if (d.skipped || !cr) return;
    const now = performance.now();
    if (!d.pts) {
      // 框裡連續 3 次沒臉，就回去整個畫面找
      if (cr.roi && ++roiMiss >= 3) { roi = null; roiMiss = 0; }
      if (now - lmAt > 350) fx.face = false;
      return;
    }
    roiMiss = 0;
    const n = d.pts.length / 2;
    if (cr.vw !== video.videoWidth || cr.vh !== video.videoHeight) return; // 剛轉向，這次的點不算
    const kx = fx.W / cr.vw, ky = fx.H / cr.vh;
    if (!pts || pts.length !== d.pts.length) { pts = new Float32Array(d.pts.length); filt.length = 0; }
    if (!fx.face) filt.length = 0; // 臉剛出現：不要從舊位置滑過來
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (let i = 0; i < n * 2; i++) {
      if (!filt[i]) filt[i] = new OneEuro(1.6, .012);
      const vpx = i % 2 ? cr.cy + d.pts[i] * cr.ch : cr.cx + d.pts[i] * cr.cw; // 影片像素
      if (i % 2) { if (vpx < y0) y0 = vpx; if (vpx > y1) y1 = vpx; } else { if (vpx < x0) x0 = vpx; if (vpx > x1) x1 = vpx; }
      pts[i] = filt[i].f(vpx * (i % 2 ? ky : kx), now);
    }
    // 下一次只框臉附近（臉的 2.4 倍），人站遠、臉很小也看得清楚；臉移動夠多才搬框，框不要一直跳
    const fcx = (x0 + x1) / 2, fcy = (y0 + y1) / 2, fs = Math.max(x1 - x0, y1 - y0) * 2.4;
    if (!roi) roi = {x:fcx, y:fcy, s:fs};
    else if (Math.abs(fcx - roi.x) > roi.s * .12 || Math.abs(fcy - roi.y) > roi.s * .12 || Math.abs(fs - roi.s) > roi.s * .2) {
      roi = {x:roi.x + (fcx - roi.x) * .7, y:roi.y + (fcy - roi.y) * .7, s:roi.s + (fs - roi.s) * .7};
    }
    fx.face = true; lmAt = now; maskDirty = true; multi = (d.n || 1) > 1;
  }
  function sendDet(now){
    if (!worker || detBusy) return;
    const gap = opts.isRecording && opts.isRecording() ? 30 : 55;
    if (now - lastDet < gap) return;
    const vw = video.videoWidth, vh = video.videoHeight; if (!vw) return;
    // 要看的範圍（影片像素）：有臉就框臉附近；沒臉就輪流看整個畫面、中間、中間偏上、左上、右上
    const m = Math.min(vw, vh), cl = (v, a, b) => Math.min(b, Math.max(a, v));
    let cx, cy, cw, ch, isRoi = false;
    if (roi) {
      const sz = cl(roi.s, Math.min(220, m), m); cw = ch = sz;
      cx = cl(roi.x - sz / 2, 0, vw - sz); cy = cl(roi.y - sz / 2, 0, vh - sz); isRoi = true;
    } else {
      const k = search++ % 5, q = Math.round(m * .6);
      if (k === 0) { cx = 0; cy = 0; cw = vw; ch = vh; }
      else if (k === 1) { cw = ch = m; cx = (vw - m) / 2; cy = (vh - m) / 2; }
      else { cw = ch = q; cy = cl(vh * .4 - q / 2, 0, vh - q); cx = k === 2 ? (vw - q) / 2 : k === 3 ? cl(vw * .3 - q / 2, 0, vw - q) : cl(vw * .7 - q / 2, 0, vw - q); }
    }
    const ds = 384 / Math.max(cw, ch), dw = Math.max(8, Math.round(cw * ds)), dh = Math.max(8, Math.round(ch * ds));
    if (!detCanvas) { detCanvas = document.createElement('canvas'); detCtx = detCanvas.getContext('2d', {alpha:false}); }
    if (detCanvas.width !== dw || detCanvas.height !== dh) { detCanvas.width = dw; detCanvas.height = dh; }
    detCtx.drawImage(video, cx, cy, cw, ch, 0, 0, dw, dh);
    detBusy = true; lastDet = now; const id = ++detId;
    crops.set(id, {cx, cy, cw, ch, vw, vh, roi:isRoi});
    if (crops.size > 20) crops.delete(crops.keys().next().value);
    createImageBitmap(detCanvas).then(bmp => { worker.postMessage({type:'frame', bmp, t:now, id}, [bmp]); }).catch(() => { detBusy = false; crops.delete(id); });
  }

  /* ----- 由臉上的點算出遮罩和形狀 ----- */
  const P2 = i => [pts[i * 2], pts[i * 2 + 1]];
  const avg = ids => { let x = 0, y = 0; ids.forEach(i => { x += pts[i * 2]; y += pts[i * 2 + 1]; }); return [x / ids.length, y / ids.length]; };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], add = (a, b) => [a[0] + b[0], a[1] + b[1]], mul = (a, k) => [a[0] * k, a[1] * k];
  const len = a => Math.hypot(a[0], a[1]), dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  function paintMask(){
    const W = fx.W, H = fx.H, mw = mcan.width, mh = mcan.height, sx = mw / W, sy = mh / H;
    const g = mctx;
    const poly = (ids, close) => { g.beginPath(); ids.forEach((i, k) => { const x = pts[i * 2] * sx, y = pts[i * 2 + 1] * sy; k ? g.lineTo(x, y) : g.moveTo(x, y); }); if (close !== false) g.closePath(); };
    const ea = avg([33, 133]), eb = avg([263, 362]);
    const ew = (len(sub(P2(33), P2(133))) + len(sub(P2(263), P2(362)))) / 2;
    g.globalCompositeOperation = 'source-over'; g.fillStyle = '#000'; g.fillRect(0, 0, mw, mh);
    g.lineJoin = 'round'; g.lineCap = 'round';
    // 臉（藍）
    g.globalCompositeOperation = 'lighter'; g.fillStyle = 'rgb(0,0,255)'; poly(OVAL); g.fill();
    // 眼睛、嘴巴裡面不要動（只擦掉藍色）
    g.globalCompositeOperation = 'multiply'; g.fillStyle = g.strokeStyle = 'rgb(255,255,0)';
    g.lineWidth = Math.max(1, ew * .3 * sx);
    poly(EYE_A); g.fill(); g.stroke(); poly(EYE_B); g.fill(); g.stroke();
    g.lineWidth = Math.max(1, ew * .06 * sx); poly(LIP_I); g.fill(); g.stroke();
    // 嘴唇（紅）：外框減掉內框
    g.globalCompositeOperation = 'lighter'; g.fillStyle = g.strokeStyle = 'rgb(255,0,0)';
    g.beginPath();
    LIP_O.forEach((i, k) => { const x = pts[i * 2] * sx, y = pts[i * 2 + 1] * sy; k ? g.lineTo(x, y) : g.moveTo(x, y); }); g.closePath();
    LIP_I.forEach((i, k) => { const x = pts[i * 2] * sx, y = pts[i * 2 + 1] * sy; k ? g.lineTo(x, y) : g.moveTo(x, y); }); g.closePath();
    g.fill('evenodd');
    g.lineWidth = Math.max(1, ew * .05 * sx); poly(LIP_O); g.stroke();
    // 眉毛（綠）
    g.fillStyle = g.strokeStyle = 'rgb(0,255,0)'; g.lineWidth = Math.max(1, ew * .12 * sx);
    poly(BROW_A); g.fill(); g.stroke(); poly(BROW_B); g.fill(); g.stroke();
    g.globalCompositeOperation = 'source-over';

    // 形狀（像素座標，y 往上）
    const up = p => [p[0], H - p[1]];
    const EA = up(ea), EB = up(eb);
    let ax = sub(EB, EA); const al = len(ax) || 1; ax = mul(ax, 1 / al);
    let dn = [ax[1], -ax[0]];
    const mouth = up(avg([61, 291]));
    if (dot(sub(mouth, mul(add(EA, EB), .5)), dn) < 0) dn = mul(dn, -1);
    const rot = [ax[0], ax[1]];
    const lidA = up(P2(145)), lidB = up(P2(374));
    shp.UA = [...add(lidA, mul(dn, ew * .34)), ew * .56, ew * .25];
    shp.UB = [...add(lidB, mul(dn, ew * .34)), ew * .56, ew * .25];
    // 腮紅：眼睛正下方偏外、鼻翼高度
    const outA = mul(ax, -1), outB = ax;
    const cheek = (E, out) => add(add(E, mul(dn, ew * 1.05)), mul(out, ew * .22));
    const cA = cheek(EA, outA), cB = cheek(EB, outB);
    shp.BA = [...cA, ew * .62, ew * .44]; shp.BB = [...cB, ew * .62, ew * .44];
    // 法令紋：鼻翼外側 → 嘴角外側
    const nA = up(P2(98)), nB = up(P2(327)), mA = up(P2(61)), mB = up(P2(291));
    const fa0 = add(add(nA, mul(outA, ew * .16)), mul(dn, ew * -.02)), fa1 = add(add(mA, mul(outA, ew * .14)), mul(dn, ew * .06));
    const fb0 = add(add(nB, mul(outB, ew * .16)), mul(dn, ew * -.02)), fb1 = add(add(mB, mul(outB, ew * .14)), mul(dn, ew * .06));
    shp.FA = [...fa0, ...fa1]; shp.FB = [...fb0, ...fb1]; shp.FR = ew * .17;
    shp.rot = rot; shp.eyes = [...EA, ...EB];
    const refA = add(cA, mul(dn, ew * -.15)), refB = add(cB, mul(dn, ew * -.15));
    shp.refA = [refA[0] / W, refA[1] / H]; shp.refB = [refB[0] / W, refB[1] / H];
    // 臉轉太側：黑眼圈、法令紋、腮紅變淡
    const nose = P2(1), dA = len(sub(nose, P2(33))), dB = len(sub(nose, P2(263)));
    const r = Math.abs(Math.log((dA + 1) / (dB + 1)));
    yaw = 1 - Math.min(1, Math.max(0, (r - .3) / .45));
    fx.faceW = ew;
  }

  /* ----- 每一格 ----- */
  function render(now){
    if (!alloc()) return;
    const p = fx.params, beauty = (p.skin > 0 || p.lips > 0) && fx.ready;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.bindTexture(gl.TEXTURE_2D, T0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    // 臉出現淡入、消失淡出
    const tgt = beauty && fx.face && pts ? 1 : 0, dt = Math.min(.1, (now - (fadeT || now)) / 1000); fadeT = now;
    fade += (tgt - fade) * Math.min(1, dt * 6); if (Math.abs(tgt - fade) < .01) fade = tgt;
    // 兩張臉（小孩入鏡）：口紅、腮紅、眉毛先拿掉，只留皮膚和亮度
    const mkT = multi ? 0 : 1; mkFade += (mkT - mkFade) * Math.min(1, dt * 5); if (Math.abs(mkT - mkFade) < .01) mkFade = mkT;
    const on = beauty && pts && fade > .001;
    if (on) {
      if (maskDirty) {
        paintMask();
        gl.bindTexture(gl.TEXTURE_2D, Mtex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mcan);
        pass(P.mblur, M1, u => { bind(0, Mtex, u.s); gl.uniform2f(u.d, 1 / M1.w, 0); });
        pass(P.mblur, MB, u => { bind(0, M1.t, u.s); gl.uniform2f(u.d, 0, 1 / MB.h); });
        maskDirty = false;
      }
      pass(P.copy, H1, u => bind(0, T0, u.s));
      const st = Math.min(2, Math.max(.5, (fx.faceW || 110) / 70));
      if (p.skin > 0) {
        pass(P.bilat, H2, u => { bind(0, H1.t, u.s); gl.uniform2f(u.d, st / H1.w, 0); gl.uniform1f(u.sr, .055); });
        pass(P.bilat, H3, u => { bind(0, H2.t, u.s); gl.uniform2f(u.d, 0, st / H1.h); gl.uniform1f(u.sr, .055); });
      }
      pass(P.copy, Q1, u => bind(0, H1.t, u.s));
      pass(P.gauss, Q2, u => { bind(0, Q1.t, u.s); gl.uniform2f(u.d, 1.6 / Q1.w, 0); });
      pass(P.gauss, Q3, u => { bind(0, Q2.t, u.s); gl.uniform2f(u.d, 0, 1.6 / Q1.h); });
    }
    const L = p.lips === 2 ? [15, 3, 4] : p.lips === 1 ? [10, 1.5, 2] : [0, 0, 0];
    // 第 4 個是法令紋：12/6 Fyn 說提亮出現兩條白白的太奇怪，先關掉（設 0 就完全不處理）
    const SK = p.skin === 2 ? [.85, .22, .75, 0] : p.skin === 1 ? [.62, .32, .55, 0] : [0, 0, 0, 0];
    pass(P.fin, null, u => {
      bind(0, T0, u.T0);
      if (on) { bind(1, H1.t, u.H1); bind(2, H3.t, u.H3); bind(3, Q3.t, u.Q3); bind(4, MB.t, u.MB); }
      else { bind(1, T0, u.H1); bind(2, T0, u.H3); bind(3, T0, u.Q3); bind(4, T0, u.MB); }
      gl.uniform1f(u.uOn, on ? 1 : 0); gl.uniform1f(u.uFade, fade);
      gl.uniform1f(u.uSkin, SK[0]); gl.uniform1f(u.uKeep, SK[1]); gl.uniform1f(u.uDark, SK[2]); gl.uniform1f(u.uFold, SK[3]);
      gl.uniform1f(u.uBlush, p.skin > 0 ? (p.skin === 2 ? .55 : .4) * mkFade : 0); gl.uniform1f(u.uBrow, p.skin > 0 ? (p.skin === 2 ? .75 : .55) * mkFade : 0);
      gl.uniform1f(u.uLipA, L[0] * mkFade); gl.uniform1f(u.uLipB, L[1] * mkFade); gl.uniform1f(u.uLipL, L[2] * mkFade);
      gl.uniform1f(u.uEV, fx.hwEV ? 0 : p.ev); gl.uniform1f(u.uYaw, yaw);
      gl.uniform2f(u.uRes, fx.W, fx.H);
      gl.uniform4fv(u.uUA, shp.UA); gl.uniform4fv(u.uUB, shp.UB); gl.uniform4fv(u.uBA, shp.BA); gl.uniform4fv(u.uBB, shp.BB);
      gl.uniform2fv(u.uRot, shp.rot); gl.uniform4fv(u.uFA, shp.FA); gl.uniform4fv(u.uFB, shp.FB); gl.uniform1f(u.uFR, shp.FR);
      gl.uniform2fv(u.uRefA, shp.refA); gl.uniform2fv(u.uRefB, shp.refB); gl.uniform4fv(u.uEyes, shp.eyes);
    });
    if (beauty || (p.skin > 0 || p.lips > 0)) sendDet(now);
    // 速度統計：處理不及、一直掉格才降畫質，再不行就關掉
    // （暗的地方鏡頭本身會變慢，那不算手機忙，所以拿鏡頭送來幾格跟我們畫了幾格比）
    frames++;
    if (!fpsT) fpsT = now;
    if (now - fpsT > 1000) {
      fx.fps = frames * 1000 / (now - fpsT);
      fx.drop = vidFrames > frames ? 1 - frames / vidFrames : 0;
      const slow = !useRAF ? fx.drop > .25 : fx.fps < 18;
      frames = 0; vidFrames = 0; fpsT = now;
      if (slow && !video.paused) { if (!slowSince) slowSince = now; } else slowSince = 0;
      if (slowSince && now - slowSince > 2500) { slowSince = 0; onStatus('slow'); }
    }
  }
  function loop(now, meta){
    if (!fx.running) return;
    if (useRAF && performance.now() - lastRender < 30) { schedule(); return; }
    lastRender = performance.now();
    if (meta && meta.presentedFrames) { vidFrames += lastPF ? Math.max(1, meta.presentedFrames - lastPF) : 1; lastPF = meta.presentedFrames; } else vidFrames++;
    try { render(performance.now()); } catch (e) { fx.failed = String(e && e.message || e); fx.running = false; onStatus('failed'); return; }
    if (fx.W && !fx.shown) { fx.shown = true; onStatus('frame'); }
    schedule();
  }
  function schedule(){
    if (!fx.running) return;
    if (!useRAF) vfc = video.requestVideoFrameCallback(loop);
    else raf = requestAnimationFrame(loop);
  }
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); fx.running = false; fx.failed = 'context'; onStatus('failed'); });

  fx.setParams = p => { Object.assign(fx.params, p); if ((fx.params.skin > 0 || fx.params.lips > 0) && !worker) loadFace(); };
  fx.start = () => {
    if (fx.running) return; fx.running = true; fx.shown = false; fadeT = 0; lastRender = performance.now(); schedule();
    if ((fx.params.skin > 0 || fx.params.lips > 0)) loadFace();
    // 保險：鏡頭的「新畫面」通知沒來，就改成跟著螢幕更新畫
    clearInterval(wd);
    wd = setInterval(() => { if (fx.running && !useRAF && !video.paused && video.readyState >= 2 && performance.now() - lastRender > 800) { useRAF = true; schedule(); } }, 500);
  };
  fx.stop = () => { fx.running = false; clearInterval(wd); if (vfc && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(vfc); cancelAnimationFrame(raf); fx.face = false; pts = null; filt.length = 0; fade = 0; roi = null; crops.clear(); frames = 0; vidFrames = 0; lastPF = 0; fpsT = 0; slowSince = 0; };
  fx.setScale = s => { fx.scale = s; fx.W = 0; };
  fx.stream = fps => { if (!fx._st || fx._st.getVideoTracks()[0].readyState === 'ended') fx._st = canvas.captureStream(fps || 30); return fx._st; };
  fx.preload = loadFace;
  fx.destroy = () => { fx.stop(); if (worker) worker.terminate(); worker = null; };
  fx.renderOnce = () => { try { render(performance.now()); } catch (e) {} };
  fx._debug = () => ({pts, shp, fade, yaw, roi, search, W:fx.W, H:fx.H, fps:fx.fps, detMs:fx.detMs, face:fx.face, mask:mcan});
  return fx;
}

window.KDFX = {
  supported(){
    try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') && c.captureStream && window.Worker && window.createImageBitmap); } catch (e) { return false; }
  },
  create,
};
})();
