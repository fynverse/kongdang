// 空檔錄：臉部定位（在背景執行緒跑，主畫面不會卡）
// 主程式傳來縮小的畫面，這裡回傳臉上 478 個點（0 到 1 的座標）
'use strict';
// 擋掉任何往外送的請求，這裡只需要讀自己網站的檔案
const _fetch = self.fetch.bind(self);
self.fetch = (u, o) => {
  const s = String(u && u.url || u);
  if (/^https?:/i.test(s) && new URL(s, location.href).origin !== location.origin) return Promise.reject(new TypeError('blocked'));
  return _fetch(u, o);
};

let lm = null, busy = false, lastT = 0;
self.onmessage = async e => {
  const d = e.data;
  if (d.type === 'init') {
    try {
      importScripts(d.vision);
      const {FaceLandmarker} = self.MPVision;
      lm = await FaceLandmarker.createFromOptions({wasmLoaderPath:d.loader, wasmBinaryPath:d.wasm}, {
        baseOptions:{modelAssetBuffer:new Uint8Array(d.model), delegate:'CPU'},
        runningMode:'VIDEO', numFaces:2,
        minFaceDetectionConfidence:.5, minFacePresenceConfidence:.5, minTrackingConfidence:.5,
        outputFaceBlendshapes:false, outputFacialTransformationMatrixes:false,
      });
      self.postMessage({type:'ready'});
    } catch (err) {
      self.postMessage({type:'error', msg:String(err && err.message || err)});
    }
    return;
  }
  if (d.type === 'frame') {
    const bmp = d.bmp;
    if (!lm || busy) { bmp.close && bmp.close(); self.postMessage({type:'lm', id:d.id, pts:null, skipped:true}); return; }
    busy = true;
    let out = null, ms = 0, nFaces = 0;
    try {
      const t = Math.max(lastT + 1, d.t); lastT = t;
      const t0 = performance.now();
      const r = lm.detectForVideo(bmp, t);
      ms = performance.now() - t0;
      const faces = r && r.faceLandmarks || []; nFaces = faces.length;
      // 畫面裡有兩張臉（例如小孩入鏡）時，只取最大的那張
      let best = null, bestA = 0;
      for (const f of faces) {
        let x0 = 1, x1 = 0, y0 = 1, y1 = 0;
        for (const p of f) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
        const a = (x1 - x0) * (y1 - y0);
        if (a > bestA) { bestA = a; best = f; }
      }
      if (best) { out = new Float32Array(best.length * 2); best.forEach((p, i) => { out[i * 2] = p.x; out[i * 2 + 1] = p.y; }); }
    } catch (err) { out = null; }
    bmp.close && bmp.close();
    busy = false;
    self.postMessage({type:'lm', id:d.id, pts:out, ms, n:nFaces}, out ? [out.buffer] : []);
  }
};
