// ============================================================
// tests/pure-functions.test.js — 純函式測試（node 直接跑，零相依）
// ============================================================
// 涵蓋：VAD 區間偵測與剪除規劃、跨段 PCM 切片、
//       時間戳「濃縮 → 原始」還原、雙軌合併排序、
//       WAV 檔頭解析與 PCM 統計（匯入音檔用）。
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

console.log('== parseWavHeader 檔頭解析 ==');
const ownHeader = AudioLib.parseWavHeader(AudioLib.wavHeader(SR, SR)); // 1 秒份
assert(ownHeader !== null, '認得本工具自己產生的 WAV 檔頭');
assert(ownHeader.audioFormat === 1 && ownHeader.channels === 1 && ownHeader.bitsPerSample === 16,
  '格式＝PCM／單聲道／16-bit');
assert(ownHeader.sampleRate === SR, `取樣率 ${ownHeader.sampleRate}`);
assert(ownHeader.dataOffset === 44 && ownHeader.dataBytes === SR * 2,
  `data 位於 byte 44、長度 ${ownHeader.dataBytes}`);

/** 造一個 fmt 與 data 之間夾了 LIST chunk 的檔頭（別的程式存的 WAV 常這樣） */
function wavWithExtraChunk(extraSize) {
  const pad = extraSize % 2; // chunk 長度為奇數時後面補 1 byte
  const total = 12 + 8 + 16 + 8 + extraSize + pad + 8;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, total - 8, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  let pos = 36;
  str(pos, 'LIST'); v.setUint32(pos + 4, extraSize, true);
  pos += 8 + extraSize + pad;
  str(pos, 'data'); v.setUint32(pos + 4, 999, true);
  return { buf, dataOffset: pos + 8 };
}

const evenChunk = wavWithExtraChunk(10);
const evenInfo = AudioLib.parseWavHeader(evenChunk.buf);
assert(evenInfo && evenInfo.dataOffset === evenChunk.dataOffset,
  `跳過中間的 LIST chunk 找到 data（offset ${evenInfo && evenInfo.dataOffset}）`);

const oddChunk = wavWithExtraChunk(9);
const oddInfo = AudioLib.parseWavHeader(oddChunk.buf);
assert(oddInfo && oddInfo.dataOffset === oddChunk.dataOffset,
  `chunk 長度為奇數時有處理補齊位元組（offset ${oddInfo && oddInfo.dataOffset}）`);

assert(AudioLib.parseWavHeader(new ArrayBuffer(64)) === null, '不是 WAV 回傳 null');
assert(AudioLib.parseWavHeader(new ArrayBuffer(8)) === null, '檔頭太短回傳 null');

console.log('== pcmStats 振幅與 RMS ==');
const pcm = new Int16Array(F * 3);
for (let i = F; i < F * 2; i++) pcm[i] = 16384;      // 第 2 框：半幅
for (let i = F * 2; i < F * 3; i++) pcm[i] = 8192;   // 第 3 框：四分之一幅
const st = AudioLib.pcmStats(pcm);
assert(st.frameRms.length === 3, `3 個 0.5 秒框（實際 ${st.frameRms.length}）`);
assert(st.frameRms[0] === 0, '靜音框 RMS = 0');
assert(Math.abs(st.frameRms[1] - 0.5) < 0.001, `半幅框 RMS ≈ 0.5（${st.frameRms[1].toFixed(3)}）`);
assert(Math.abs(st.maxAbs - 0.5) < 0.001, `最大振幅 ≈ 0.5（${st.maxAbs.toFixed(3)}）`);

// 匯入時是分塊掃描大檔案的，串接結果必須與整段一次算完相同
const chunkA = AudioLib.pcmStats(pcm.subarray(0, F * 2));
const chunkB = AudioLib.pcmStats(pcm.subarray(F * 2));
const joined = [...chunkA.frameRms, ...chunkB.frameRms];
assert(joined.length === st.frameRms.length && joined.every((x, i) => Math.abs(x - st.frameRms[i]) < 1e-6),
  '分塊掃描串接後與整段一次算完相同');

const tail = new Int16Array(F + 4000);
for (let i = F; i < F + 4000; i++) tail[i] = 32767;
const tailSt = AudioLib.pcmStats(tail);
assert(tailSt.frameRms.length === 2, '不足一框的尾巴也算一框');
assert(Math.abs(tailSt.frameRms[1] - 1) < 0.01, `尾框 RMS 以實際樣本數計算（${tailSt.frameRms[1].toFixed(3)}）`);

// VAD 吃得下 pcmStats 的輸出（匯入的音檔就是靠這條路徑做剪靜音）
const importSeg = [{ samples: pcm.length, frameRms: st.frameRms }];
const importIv = AudioLib.speechIntervals(importSeg, 0.005);
assert(importIv.length === 1 && importIv[0].start === F && importIv[0].end === F * 3,
  '匯入音檔的統計可直接餵給 VAD，抓出第 2～3 框為有聲');

// ------------------------------------------------------------
console.log('== 5.8：transcribe-1 的回應轉成「[分:秒]【誰】內容」 ==');
const GeminiLib = require(path.join(__dirname, '..', 'lib', 'gemini.js'));
{
  const w = (word, s, e) => ({ word, startOffset: `${s}s`, endOffset: `${e}s` });
  const resp = {
    candidates: [{
      finishReason: 'STOP',
      content: { role: 'model', parts: [
        { audioTranscription: { text: '大家好，今天開會。', speakerLabel: 'spk:3',
          words: [w('大家', 5.2, 5.6), w('好', 5.6, 5.8), w('開會', 6.0, 6.5)] } },
        { audioTranscription: { text: '好的 API 先看。', speakerLabel: 'spk:1',
          words: [w('好的', 65, 65.5), w('API', 65.6, 66), w('先看', 66.1, 66.5)] } },
        { audioTranscription: { text: '我補充一下。', speakerLabel: 'spk:3',
          words: [w('我', 70, 70.2), w('補充', 70.2, 70.6)] } }
      ] }
    }]
  };
  const r = GeminiLib.sttToLines(resp, {});
  const lines = r.text.split('\n');
  assert(lines.length === 3, `一個說話段落一行（實際 ${lines.length} 行）`);
  assert(lines[0] === '[0:05]【與會者 A】大家好，今天開會。', `第一個說話的人標 A、時間取第一個詞（${lines[0]}）`);
  assert(lines[1] === '[1:05]【與會者 B】好的 API 先看。', `第二個人標 B（${lines[1]}）`);
  assert(lines[2].startsWith('[1:10]【與會者 A】'), '同一個 speakerLabel 回來還是 A');
  assert(r.speakers === 2, '回報分出 2 人');

  const parsed = MergeLib.parseEntries(r.text, '與會者 A');
  assert(parsed.entries.length === 3 && parsed.entries[1].t === 65 && parsed.entries[1].label === '與會者 B',
    '轉出來的格式合併那一層解析得了');

  const chunk = GeminiLib.sttToLines(resp, { chunkNo: 2 });
  assert(chunk.text.split('\n')[0].includes('【與會者 A（第 2 段）】'), '切段時名字後面標第幾段');
  const chunkParsed = MergeLib.parseEntries(chunk.text, '與會者 A');
  assert(chunkParsed.entries[0].label === '與會者 A（第 2 段）', '帶段號的名字合併時照樣認得');

  const me = GeminiLib.sttToLines(resp, { fixedLabel: '我' });
  assert(me.text.split('\n').every(l => l.includes('【我】')), '「我」那一軌整段標「我」');

  // 長段落（只有一個人、沒有分人）照停頓切行；英數字之間補空格
  const longWords = [w('第一句', 0, 1), w('話', 1, 1.2), w('OK', 1.3, 1.5), w('go', 1.6, 1.8),
    w('第二句', 100, 101), w('話', 101, 101.3)];
  const long = GeminiLib.sttToLines({ candidates: [{ content: { parts: [
    { audioTranscription: { text: '一大段', words: longWords } }] } }] }, { fixedLabel: '我' });
  const ll = long.text.split('\n');
  assert(ll.length === 2, `超過 90 秒的段落照停頓切成 2 行（實際 ${ll.length}）`);
  assert(ll[0] === '[0:00]【我】第一句話OK go', `英數字之間補空格、中文直接接（${ll[0]}）`);
  assert(ll[1].startsWith('[1:40]【我】第二句話'), '第二行的時間取它第一個詞');

  const trunc = GeminiLib.sttToLines({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [
    { audioTranscription: { text: '斷', words: [w('斷', 1, 2)] } }] } }] }, {});
  assert(trunc.truncated === true, '輸出上限被截斷會回報');

  let threw = false;
  try { GeminiLib.sttToLines({ candidates: [] }, {}); } catch (e) { threw = true; }
  assert(threw, '沒有內容時丟出錯誤（不默默回空的逐字稿）');

  assert(GeminiLib.isSttModel('gemini-transcribe-1') && !GeminiLib.isSttModel('gemini-4-hydrogen'),
    '分得出哪個是語音轉文字專用模型');
  const tc = GeminiLib.buildThinkingConfig('gemini-4-hydrogen');
  assert(tc && tc.thinkingLevel === 'low', 'Gemini 4 的思考設定用 low（不收 minimal）');
  assert(GeminiLib.buildThinkingConfig('gemini-3.8-flash').thinkingLevel === 'minimal', '3.x 照舊用 minimal');
}

// ------------------------------------------------------------
console.log('== 5.8.1：回空白換下一個模型 ==');
{
  const grab = (data) => {
    try { return { ok: GeminiLib.extractTranscript(data) }; } catch (e) { return { err: e }; }
  };
  const cand = (finishReason, parts) => ({ candidates: [{ finishReason, content: parts ? { parts } : {} }] });

  const good = grab(cand('STOP', [{ text: '[0:01] 有字' }]));
  assert(good.ok && good.ok.text === '[0:01] 有字' && good.ok.truncated === false, '有字照常回傳');
  const cut = grab(cand('MAX_TOKENS', [{ text: '[0:01] 有字' }]));
  assert(cut.ok && cut.ok.truncated === true, '有字但達輸出上限：照常回傳、標成截斷');

  const space = grab(cand('STOP', [{ text: ' \n ' }])).err;
  assert(space && space.blank && space.quiet && !space.refused, '只有空白：帶 blank，算正常講完沒有字');
  const noParts = grab(cand('STOP')).err;
  assert(noParts && noParts.blank && noParts.quiet, '正常結束但沒有 parts：同樣是 blank');
  const spent = grab(cand('MAX_TOKENS')).err;
  assert(spent && spent.blank && !spent.quiet, '達輸出上限又沒有字：blank，但不能當成沒人說話');
  const nothing = grab({}).err;
  assert(nothing && nothing.blank && !nothing.quiet, '連候選回應都沒有：blank，但不能當成沒人說話');
  const safety = grab(cand('SAFETY')).err;
  assert(safety && safety.blank && safety.refused && !safety.quiet, '安全過濾拒絕：blank 加 refused');
  const blocked = grab({ promptFeedback: { blockReason: 'SAFETY' } }).err;
  assert(blocked && blocked.blank && blocked.refused, '整個請求被擋（promptFeedback）：也是拒絕');

  assert(GeminiLib.shouldSwitchModel(space) && GeminiLib.shouldSwitchModel(safety), '空白與拒絕都換下一個模型');
  assert(GeminiLib.shouldSwitchModel({ status: 429 }) && GeminiLib.shouldSwitchModel({ status: 503 })
    && GeminiLib.shouldSwitchModel({ status: 404, apiMessage: 'models/x is not found' }), '429、503、模型停用照舊換');
  assert(!GeminiLib.shouldSwitchModel({ status: 400 }) && !GeminiLib.shouldSwitchModel({ isNetwork: true }),
    '其他錯誤照舊不換');
  let sttErr = null;
  try { GeminiLib.sttToLines({ candidates: [] }, {}); } catch (e) { sttErr = e; }
  assert(sttErr && !GeminiLib.shouldSwitchModel(sttErr), '語音轉文字專用模型沒有下一個可換，不標 blank');

  const q = { quiet: true, refused: false };
  assert(GeminiLib.judgeBlank([q, q], 0) === 'empty', '另一個版本也沒聽到字：收成空的逐字稿');
  assert(GeminiLib.judgeBlank([q, q], null) === 'unsure', '沒有另一個版本可對：收下但要提醒');
  assert(GeminiLib.judgeBlank([q], 3) === 'unsure', '另一個版本只聽到幾個字（可能是雜音）：收下但要提醒');
  assert(GeminiLib.judgeBlank([q, q], 200) === 'failed', '另一個版本聽到一大段話：算失敗');
  assert(GeminiLib.judgeBlank([q, { quiet: false, refused: true }], 0) === 'failed', '有模型拒絕處理：算失敗');
  assert(GeminiLib.judgeBlank([{ quiet: false, refused: false }], 0) === 'failed', '沒有一個是正常講完：算失敗');

  const heard = [
    { offsetSec: 0, text: '[0:10]【與會者 A】一二三\n[5:00]【與會者 B】四五' },
    { offsetSec: 600, text: '[0:10]【與會者 A】六七八九' }
  ];
  assert(MergeLib.charsHeardBetween(heard, 0, 300) === 3, '只數範圍內的字（結尾那一秒不算）');
  assert(MergeLib.charsHeardBetween(heard, 300, 700) === 6, '跨單位時加上各自的起點');
  assert(MergeLib.charsHeardBetween([{ offsetSec: 0, text: '沒有時間戳' }], 100, 200) === 5, '沒有時間戳的整份算進去');
  assert(MergeLib.charsHeardBetween([{ offsetSec: 0, text: '' }], 0, 100) === 0, '空的逐字稿是 0 個字');
}

console.log(failures === 0 ? '\n全部通過 ✅' : `\n${failures} 項失敗 ❌`);
process.exit(failures === 0 ? 0 : 1);
