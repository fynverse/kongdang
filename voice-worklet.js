// 空檔錄：收音處理（在聲音執行緒跑）
// 去低頻風聲 → 停頓時把背景壓低 → 自動把講話音量拉到固定大小 → 壓縮 → 防爆音
class KdVoice extends AudioWorkletProcessor {
  constructor(){
    super();
    const sr = sampleRate;
    this.mode = 'voice';
    const k = s => Math.exp(-1 / (s * sr));
    this.kEnvA = k(.005); this.kEnvR = k(.15);
    this.kNfDown = k(.4); this.kNfUp = k(6);
    this.kOpen = k(.004); this.kClose = k(.18);
    this.kAgcUp = k(1.2); this.kAgcDown = k(.4);
    this.kCmpA = k(.003); this.kCmpR = k(.12);
    this.kLimR = k(.06);
    this.env = 1e-6; this.nf = 3e-6; this.hold = 0; this.holdN = Math.round(.25 * sr);
    this.gExp = 1; this.agcDb = 14; this.cEnv = 0; this.gLim = 1;
    this.peak = 0; this.speech = 0; this.n = 0; this.reportN = Math.round(.05 * sr);
    // 二階高通 85Hz（去掉風聲、碰撞的低頻）
    const w = 2 * Math.PI * 85 / sr, q = .707, al = Math.sin(w) / (2 * q), cw = Math.cos(w), a0 = 1 + al;
    this.b0 = (1 + cw) / 2 / a0; this.b1 = -(1 + cw) / a0; this.b2 = this.b0; this.a1 = -2 * cw / a0; this.a2 = (1 - al) / a0;
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
    this.port.onmessage = e => { if (e.data && e.data.mode) this.mode = e.data.mode; };
  }
  process(inputs, outputs){
    const inp = inputs[0], out = outputs[0];
    if (!out || !out.length) return true;
    const o = out[0], N = o.length;
    const x = inp && inp.length ? inp[0] : null;
    if (!x) { o.fill(0); for (let c = 1; c < out.length; c++) out[c].fill(0); return true; }
    const target = .04;              // 講話時的音量約 -14 dBFS
    const maxAtt = this.mode === 'voice' ? .25 : .3; // 停頓時背景最多壓到 -12 dB 或 -10.5 dB
    const cThr = .063, cRatio = 3, mk = 4, lim = .89; // 壓縮從 -24 dBFS 開始、補 12 dB；最高 -1 dBFS
    for (let i = 0; i < N; i++) {
      let s = x[i];
      // 高通
      const y = this.b0 * s + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = s; this.y2 = this.y1; this.y1 = y; s = y;
      // 音量包絡（平方）
      const p = s * s;
      this.env = p > this.env ? this.kEnvA * this.env + (1 - this.kEnvA) * p : this.kEnvR * this.env + (1 - this.kEnvR) * p;
      // 背景噪音底：往下很快、往上很慢
      this.nf = this.env < this.nf ? this.kNfDown * this.nf + (1 - this.kNfDown) * this.env : this.kNfUp * this.nf + (1 - this.kNfUp) * this.env;
      if (this.nf < 1e-9) this.nf = 1e-9; if (this.nf > .003) this.nf = .003;
      const thr = Math.max(this.nf * 8, 1e-6);
      const talking = this.env > thr;
      if (talking) this.hold = this.holdN; else if (this.hold > 0) this.hold--;
      // 停頓時壓低背景（1:2 下壓，最多 maxAtt）
      let gT = 1;
      if (!talking && this.hold === 0) { gT = Math.sqrt(this.env / thr); if (gT < maxAtt) gT = maxAtt; }
      this.gExp = gT > this.gExp ? this.kOpen * this.gExp + (1 - this.kOpen) * gT : this.kClose * this.gExp + (1 - this.kClose) * gT;
      // 自動音量：只在講話時調整，-6 到 +30 dB
      if (talking) {
        let want = 10 * Math.log10(target / this.env);
        if (want > 30) want = 30; if (want < -6) want = -6;
        const kk = want > this.agcDb ? this.kAgcUp : this.kAgcDown;
        this.agcDb = kk * this.agcDb + (1 - kk) * want;
      }
      s *= Math.pow(10, this.agcDb / 20) * this.gExp;
      // 壓縮
      const a = Math.abs(s);
      this.cEnv = a > this.cEnv ? this.kCmpA * this.cEnv + (1 - this.kCmpA) * a : this.kCmpR * this.cEnv + (1 - this.kCmpR) * a;
      if (this.cEnv > cThr) s *= Math.pow(this.cEnv / cThr, 1 / cRatio - 1);
      s *= mk;
      // 防爆音
      const b = Math.abs(s);
      if (b * this.gLim > lim) this.gLim = lim / b; else this.gLim = this.kLimR * this.gLim + (1 - this.kLimR);
      s *= this.gLim;
      if (s > .98) s = .98; else if (s < -.98) s = -.98;
      o[i] = s;
      const ab = Math.abs(s); if (ab > this.peak) this.peak = ab;
      if (talking) this.speech = 1;
    }
    for (let c = 1; c < out.length; c++) out[c].set(o);
    this.n += N;
    if (this.n >= this.reportN) { this.port.postMessage({l:this.peak, s:this.speech, g:this.agcDb}); this.peak = 0; this.speech = 0; this.n = 0; }
    return true;
  }
}
registerProcessor('kd-voice', KdVoice);
