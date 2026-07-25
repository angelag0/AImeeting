// ============================================================
// lib/audio.js — 音訊轉檔工具
// ============================================================
// 職責：
// 1. webm 段落 → 16kHz 單聲道 16-bit PCM（逐段解碼，記憶體有界）
// 2. 產生 WAV 檔頭、把多段 PCM 零複製串成單一 WAV Blob
// 3. 順手統計每段的最大振幅（偵測「整場無聲＝錄錯麥克風」）
// 4. 靜音偵測（VAD）：每 0.5 秒統計一次 RMS，供上層剪除長靜音——
//    長靜音送給模型會產生「幻聽」（模型憑空編出發言）
//
// WAV 檔頭、串接與 VAD 區間函式都是純函式，可在 Node 中單獨測試。
// ============================================================

const AudioLib = (() => {

  const SAMPLE_RATE = 16000; // Gemini 端反正會降到 16kHz，直接用 16kHz 縮小檔案
  const FRAME_SAMPLES = 8000; // VAD 統計框：0.5 秒一格

  /**
   * 產生 16-bit 單聲道 WAV 檔頭（44 bytes）。
   * @param {number} totalSamples PCM 樣本總數
   * @param {number} sampleRate
   * @returns {ArrayBuffer}
   */
  function wavHeader(totalSamples, sampleRate) {
    const dataBytes = totalSamples * 2;
    const buf = new ArrayBuffer(44);
    const view = new DataView(buf);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);                    // fmt chunk 大小
    view.setUint16(20, 1, true);                     // PCM
    view.setUint16(22, 1, true);                     // 單聲道
    view.setUint32(24, sampleRate, true);            // 取樣率
    view.setUint32(28, sampleRate * 2, true);        // byte rate（單聲道 16-bit）
    view.setUint16(32, 2, true);                     // block align
    view.setUint16(34, 16, true);                    // 位元深度
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);
    return buf;
  }

  /**
   * 把多段 PCM（Blob 或 ArrayBuffer，皆為 16-bit LE 單聲道）串成一個 WAV Blob。
   * Blob 串接只是引用組合，不會複製記憶體。
   * @param {Array<Blob|ArrayBuffer>} pcmParts
   * @param {number} totalSamples
   * @returns {Blob}
   */
  function buildWavBlob(pcmParts, totalSamples) {
    return new Blob([wavHeader(totalSamples, SAMPLE_RATE), ...pcmParts], { type: 'audio/wav' });
  }

  /**
   * 解碼一段 webm，轉成 16kHz 單聲道 16-bit PCM。（僅瀏覽器可用）
   * @param {Blob} webmBlob
   * @returns {Promise<{pcmBlob: Blob, samples: number, maxAbs: number}|null>}
   *   maxAbs 為 0~1 的最大振幅，用於靜音偵測；空白段回傳 null
   */
  async function webmToPcm(webmBlob) {
    if (!webmBlob || webmBlob.size === 0) return null;

    const arrayBuf = await webmBlob.arrayBuffer();

    // 1. 解碼 webm/opus → PCM。解碼環境直接設 16kHz，解碼時順便降取樣
    const decodeCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    let audioBuffer;
    try {
      audioBuffer = await decodeCtx.decodeAudioData(arrayBuf);
    } finally {
      await decodeCtx.close().catch(() => {});
    }

    // 2. 降混成單聲道（OfflineAudioContext 指定 1 聲道）
    const frameCount = Math.max(1, Math.ceil(SAMPLE_RATE * audioBuffer.duration));
    const offline = new OfflineAudioContext(1, frameCount, SAMPLE_RATE);
    const src = offline.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(offline.destination);
    src.start();
    const rendered = await offline.startRendering();

    // 3. Float32 → Int16，順便統計最大振幅與每 0.5 秒的 RMS（VAD 用）
    const samples = rendered.getChannelData(0);
    const int16 = new Int16Array(samples.length);
    const frameRms = new Float32Array(Math.ceil(samples.length / FRAME_SAMPLES));
    let maxAbs = 0;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      let s = Math.max(-1, Math.min(1, samples[i]));
      const abs = s < 0 ? -s : s;
      if (abs > maxAbs) maxAbs = abs;
      sumSq += s * s;
      if ((i + 1) % FRAME_SAMPLES === 0 || i === samples.length - 1) {
        frameRms[Math.floor(i / FRAME_SAMPLES)] = Math.sqrt(sumSq / ((i % FRAME_SAMPLES) + 1));
        sumSq = 0;
      }
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }

    // 用 Blob 包起來，讓 Chrome 可在記憶體壓力下把資料分頁到磁碟
    return {
      pcmBlob: new Blob([int16.buffer]),
      samples: int16.length,
      maxAbs,
      frameRms
    };
  }

  // ---------------------------------------------------------
  // VAD：靜音偵測與剪除規劃（純函式）
  // ---------------------------------------------------------

  /**
   * 從段落序列找出「有聲」的樣本區間（全軌座標、依序不重疊）。
   * 沒有 frameRms 的段落（補靜音的 gap／轉檔失敗段）視為全靜音。
   * @param {Array<{samples:number, frameRms?:Float32Array}>} segs
   * @param {number} threshold 框 RMS 高於此值視為有聲
   * @returns {Array<{start:number, end:number}>} 單位：樣本
   */
  function speechIntervals(segs, threshold) {
    const intervals = [];
    let base = 0;
    for (const seg of segs) {
      const fr = seg.frameRms;
      if (fr) {
        for (let i = 0; i < fr.length; i++) {
          if (fr[i] < threshold) continue;
          const start = base + i * FRAME_SAMPLES;
          const end = Math.min(base + (i + 1) * FRAME_SAMPLES, base + seg.samples);
          const last = intervals[intervals.length - 1];
          if (last && last.end === start) last.end = end;
          else intervals.push({ start, end });
        }
      }
      base += seg.samples;
    }
    return intervals;
  }

  /**
   * 把有聲區間前後各加 padding 緩衝，只在「加完緩衝後仍有 minGap 以上
   * 靜音」的地方切開——短暫停頓完整保留，只剪掉真正的長靜音。
   * @returns {Array<{start:number, end:number}>} 要保留的區間（樣本）
   */
  function planKeepRegions(intervals, padSamples, minGapSamples, totalSamples) {
    const regions = [];
    for (const iv of intervals) {
      const start = Math.max(0, iv.start - padSamples);
      const end = Math.min(totalSamples, iv.end + padSamples);
      const last = regions[regions.length - 1];
      if (last && start - last.end < minGapSamples) {
        if (end > last.end) last.end = end;
      } else {
        regions.push({ start, end });
      }
    }
    return regions;
  }

  /**
   * 從段落序列切出 [startSample, endSample) 的 PCM 資料。
   * Blob.slice 只是引用，不複製記憶體。
   * @returns {Array<Blob>} 依序的 PCM 片段
   */
  function slicePcmRange(segs, startSample, endSample) {
    const parts = [];
    let cursor = 0;
    for (const seg of segs) {
      const segStart = cursor;
      const segEnd = cursor + seg.samples;
      cursor = segEnd;
      if (segEnd <= startSample) continue;
      if (segStart >= endSample) break;
      const from = Math.max(0, startSample - segStart);
      const to = Math.min(seg.samples, endSample - segStart);
      parts.push(seg.pcmBlob.slice(from * 2, to * 2));
    }
    return parts;
  }

  return {
    SAMPLE_RATE, FRAME_SAMPLES,
    wavHeader, buildWavBlob, webmToPcm,
    speechIntervals, planKeepRegions, slicePcmRange
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = AudioLib;
}
