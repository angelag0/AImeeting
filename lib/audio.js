// ============================================================
// lib/audio.js — 音訊轉檔工具
// ============================================================
// 職責：
// 1. 音訊段落 → 16kHz 單聲道 16-bit PCM（逐段解碼，記憶體有界）
// 2. 產生 WAV 檔頭、把多段 PCM 零複製串成單一 WAV Blob
// 3. 讀取既有音檔（匯入功能）：本工具自己產出的 WAV 走「直取」捷徑，
//    不經解碼器；其他格式（mp3／m4a／異規格 wav）退回 decodeToPcm
// 4. 順手統計每段的最大振幅（偵測「整場無聲＝錄錯麥克風」）
// 5. 靜音偵測（VAD）：每 0.5 秒統計一次 RMS，供上層剪除長靜音——
//    長靜音送給模型會產生「幻聽」（模型憑空編出發言）
//
// WAV 檔頭解析／串接／統計／VAD 區間函式都是純函式，可在 Node 中單獨測試。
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
   * 解碼一段音訊（錄音來的 webm，或匯入的 mp3／m4a／異規格 wav），
   * 轉成 16kHz 單聲道 16-bit PCM。（僅瀏覽器可用）
   * @param {Blob} srcBlob
   * @returns {Promise<{pcmBlob: Blob, samples: number, maxAbs: number}|null>}
   *   maxAbs 為 0~1 的最大振幅，用於靜音偵測；空白段回傳 null
   */
  async function decodeToPcm(srcBlob) {
    if (!srcBlob || srcBlob.size === 0) return null;

    const arrayBuf = await srcBlob.arrayBuffer();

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

  // ---------------------------------------------------------
  // 匯入既有音檔（下載回來的錄音檔補做逐字稿）
  // ---------------------------------------------------------

  /**
   * 解析 WAV 檔頭，取出格式與 data chunk 的位置。（純函式）
   * chunk 順序沒有保證（有些程式會插入 LIST／fact），所以逐一走訪到 data 為止。
   * @param {ArrayBuffer} buf 檔案開頭（幾 KB 即可，不必整份讀進來）
   * @returns {{audioFormat:number, channels:number, sampleRate:number,
   *            bitsPerSample:number, dataOffset:number, dataBytes:number}|null}
   *            不是 WAV、或檔頭還沒讀完整時回傳 null
   */
  function parseWavHeader(buf) {
    if (!buf || buf.byteLength < 44) return null;
    const view = new DataView(buf);
    const tag = (off) => String.fromCharCode(
      view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3)
    );
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

    let fmt = null;
    let pos = 12;
    while (pos + 8 <= buf.byteLength) {
      const id = tag(pos);
      const size = view.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'fmt ' && body + 16 <= buf.byteLength) {
        fmt = {
          audioFormat: view.getUint16(body, true),
          channels: view.getUint16(body + 2, true),
          sampleRate: view.getUint32(body + 4, true),
          bitsPerSample: view.getUint16(body + 14, true)
        };
      } else if (id === 'data') {
        return fmt ? { ...fmt, dataOffset: body, dataBytes: size } : null;
      }
      pos = body + size + (size % 2); // chunk 長度為奇數時後面補 1 byte 對齊
    }
    return null;
  }

  /**
   * 統計一段 16-bit PCM 的最大振幅與每 0.5 秒的 RMS。（純函式）
   * 分塊掃描時每塊長度都要對齊框邊界，串接起來才等於整軌的結果。
   * @param {Int16Array} int16
   * @returns {{maxAbs:number, frameRms:Float32Array}} 皆已正規化為 0~1
   */
  function pcmStats(int16) {
    const n = int16.length;
    const frameRms = new Float32Array(Math.ceil(n / FRAME_SAMPLES));
    let maxAbs = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const s = int16[i] / 32768;
      const abs = s < 0 ? -s : s;
      if (abs > maxAbs) maxAbs = abs;
      sumSq += s * s;
      if ((i + 1) % FRAME_SAMPLES === 0 || i === n - 1) {
        frameRms[Math.floor(i / FRAME_SAMPLES)] = Math.sqrt(sumSq / ((i % FRAME_SAMPLES) + 1));
        sumSq = 0;
      }
    }
    return { maxAbs, frameRms };
  }

  // 一次掃 512 個框（約 8MB）：記憶體有界，一小時的錄音檔也不會撐爆分頁
  const SCAN_CHUNK_BYTES = 512 * FRAME_SAMPLES * 2;

  /**
   * 「直取」捷徑：本工具自己下載的 WAV 就是 16kHz／單聲道／16-bit，
   * data chunk 本身即是我們要的 PCM，切片引用就好——不必經過解碼器，
   * 也就不會為了一小時的錄音先攤開幾百 MB 的 Float32。
   * 規格不符時回傳 null，交給 decodeToPcm 去重採樣與降混。
   */
  async function wavBlobToPcmDirect(blob, onProgress) {
    const info = parseWavHeader(await blob.slice(0, 8192).arrayBuffer());
    if (!info) return null;
    if (info.audioFormat !== 1 || info.channels !== 1
        || info.sampleRate !== SAMPLE_RATE || info.bitsPerSample !== 16) {
      return null;
    }

    // 宣告長度可能過大（錄到一半被中斷的檔案）或偏小（後面還接著別的 chunk），
    // 兩種都要能讀：取兩者中合理的那個
    const declaredEnd = info.dataOffset + info.dataBytes;
    const end = (info.dataBytes > 0 && declaredEnd <= blob.size) ? declaredEnd : blob.size;
    const pcmBlob = blob.slice(info.dataOffset, end);
    if (pcmBlob.size < 2) return null;

    const samples = Math.floor(pcmBlob.size / 2);
    const frameRms = new Float32Array(Math.ceil(samples / FRAME_SAMPLES));
    let maxAbs = 0;
    let cursor = 0;
    for (let off = 0; off < pcmBlob.size; off += SCAN_CHUNK_BYTES) {
      const part = await pcmBlob.slice(off, Math.min(pcmBlob.size, off + SCAN_CHUNK_BYTES)).arrayBuffer();
      const st = pcmStats(new Int16Array(part, 0, Math.floor(part.byteLength / 2)));
      if (st.maxAbs > maxAbs) maxAbs = st.maxAbs;
      frameRms.set(st.frameRms, cursor);
      cursor += st.frameRms.length;
      if (onProgress) onProgress(Math.min(1, (off + SCAN_CHUNK_BYTES) / pcmBlob.size));
    }

    return { pcmBlob, samples, maxAbs, frameRms };
  }

  /**
   * 把使用者選的音檔讀成 PCM（先走直取捷徑，失敗才解碼）。
   * @param {Blob} blob
   * @param {Function} [onProgress] (0~1) => void，僅直取路徑會回報
   * @returns {Promise<{pcmBlob:Blob, samples:number, maxAbs:number, frameRms:Float32Array}|null>}
   */
  async function audioFileToPcm(blob, onProgress) {
    if (!blob || blob.size === 0) return null;
    const direct = await wavBlobToPcmDirect(blob, onProgress);
    if (direct) return direct;
    return decodeToPcm(blob);
  }

  return {
    SAMPLE_RATE, FRAME_SAMPLES,
    wavHeader, buildWavBlob, decodeToPcm,
    speechIntervals, planKeepRegions, slicePcmRange,
    parseWavHeader, pcmStats, audioFileToPcm
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = AudioLib;
}
