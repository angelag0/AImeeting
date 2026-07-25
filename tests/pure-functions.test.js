// ============================================================
// tests/pure-functions.test.js — 純函式測試（node 直接跑，零相依）
// ============================================================
// 涵蓋：VAD 區間偵測與剪除規劃、跨段 PCM 切片、
//       時間戳「濃縮 → 原始」還原、雙軌合併排序。
// 執行：node tests/pure-functions.test.js
// ============================================================

const path = require('path');
const AudioLib = require(path.join(__dirname, '..', 'lib', 'audio.js'));
const MergeLib = require(path.join(__dirname, '..', 'lib', 'merge.js'));

const SR = AudioLib.SAMPLE_RATE;       // 16000
const F = AudioLib.FRAME_SAMPLES;      // 8000（0.5 秒）
let failures = 0;

function assert(cond, msg) {
  if (cond) { console.log('  ✓', msg); }
  else { failures++; console.error('  ✗', msg); }
}

/** 造一個假段落：durSec 秒長，speechRanges（秒）內為有聲 */
function makeSeg(durSec, speechRanges) {
  const samples = durSec * SR;
  const frameRms = new Float32Array(Math.ceil(samples / F));
  for (const [s, e] of speechRanges) {
    for (let i = Math.floor(s * SR / F); i < Math.ceil(e * SR / F); i++) frameRms[i] = 0.1;
  }
  // pcmBlob 只需要 slice 介面（Node 沒有 Blob，用假物件記錄切點）
  return { samples, frameRms, pcmBlob: { slice: (a, b) => ({ from: a, to: b }) } };
}

// 模擬 20 分鐘軌：0:00-1:00 有聲、長靜音、6:00-6:10 有聲、
// 15 秒短停頓（不足剪除門檻）、6:25-7:00 有聲、之後全靜音
console.log('== speechIntervals / planKeepRegions ==');
const segs = [makeSeg(10 * 60, [[0, 60], [360, 370], [385, 420]]), makeSeg(10 * 60, [])];
const intervals = AudioLib.speechIntervals(segs, 0.005);
assert(intervals.length === 3, `找到 3 個有聲區間（實際 ${intervals.length}）`);
assert(intervals[0].start === 0 && intervals[0].end === 60 * SR, '區間 1 = 0:00-1:00');

const regions = AudioLib.planKeepRegions(intervals, Math.round(1.5 * SR), 30 * SR, 20 * 60 * SR);
assert(regions.length === 2, `剪除 ≥30s 靜音後剩 2 個保留區（實際 ${regions.length}）`);
assert(regions[0].start === 0 && Math.abs(regions[0].end / SR - 61.5) < 0.01,
  `保留區 1 ≈ 0~61.5s（${regions[0].end / SR}）`);
assert(Math.abs(regions[1].start / SR - 358.5) < 0.01 && Math.abs(regions[1].end / SR - 421.5) < 0.01,
  `保留區 2 ≈ 358.5~421.5s，15 秒短停頓保留在內（${regions[1].start / SR}~${regions[1].end / SR}）`);

console.log('== slicePcmRange 跨段切片 ==');
const parts = AudioLib.slicePcmRange(segs, 9 * 60 * SR, 11 * 60 * SR); // 跨越兩個 10 分鐘段
assert(parts.length === 2, `跨段切出 2 個片段（實際 ${parts.length}）`);
assert(parts[0].from === 9 * 60 * SR * 2 && parts[0].to === 10 * 60 * SR * 2, '片段 1 = 第一段最後 1 分鐘（byte 座標）');
assert(parts[1].from === 0 && parts[1].to === 60 * SR * 2, '片段 2 = 第二段最前 1 分鐘（byte 座標）');

console.log('== remapTime 濃縮 → 原始 ==');
const cutMap = [{ c: 0, o: 0 }, { c: 61.5, o: 358.5 }];
assert(MergeLib.remapTime(30, cutMap) === 30, '濃縮 30s → 原始 30s（第一區內）');
assert(Math.abs(MergeLib.remapTime(61.5, cutMap) - 358.5) < 0.01, '濃縮 61.5s → 原始 358.5s（第二區起點）');
assert(Math.abs(MergeLib.remapTime(70, cutMap) - 367) < 0.01, '濃縮 70s → 原始 367s');
assert(MergeLib.remapTime(50, null) === 50, '沒有 cutMap 時原樣返回');

console.log('== mergeUnits 整合（cutMap 還原＋雙軌穩定排序）==');
const merged = MergeLib.mergeUnits([
  { track: 'me', defaultLabel: '我', offsetSec: 0, unitIndex: 0, unitCount: 1,
    cutMap, text: '[0:30] 我第一句\n[1:10] 我第二句' },
  { track: 'others', defaultLabel: '與會者 A', offsetSec: 0, unitIndex: 0, unitCount: 1,
    cutMap: [{ c: 0, o: 0 }], text: '[0:30]【與會者 A】對方同秒發言\n[6:00]【與會者 A】對方後面發言' }
]);
const lines = merged.text.split('\n');
assert(lines[0] === '[0:30]【我】我第一句', '同一秒時「我」排在前面');
assert(lines[1] === '[0:30]【與會者 A】對方同秒發言', '與會者排在「我」之後');
assert(lines[3] === '[6:07]【我】我第二句', '「我」的濃縮 1:10 還原成原始 6:07');

console.log('== 多單位 offsetSec + cutMap ==');
const m2 = MergeLib.mergeUnits([
  { track: 'me', defaultLabel: '我', offsetSec: 61.5, unitIndex: 1, unitCount: 2,
    cutMap, text: '[0:10] 第二單位的發言' } // 濃縮 71.5s → 原始 368.5s ≈ [6:08]/[6:09]
]);
assert(/^\[6:0[89]\]/.test(m2.text), `第二單位時間戳還原正確（${m2.text.split('】')[0]}】）`);

console.log(failures === 0 ? '\n全部通過 ✅' : `\n${failures} 項失敗 ❌`);
process.exit(failures === 0 ? 0 : 1);
