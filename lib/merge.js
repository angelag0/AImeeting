// ============================================================
// lib/merge.js — 逐字稿解析與合併（純函式，可在 Node 中單獨測試）
// ============================================================
// 職責：
// 1. 把 Gemini 回傳的逐字稿文字逐行解析成 {秒數, 發言者, 內容}
// 2. 把多個「轉錄單位」（軌 × 分段）的結果加上時間偏移後合併
// 3. 任一單位解析不出時間戳時，原文照錄附在結尾（逐單位退路，
//    不會像 V3 一樣整軌靜默遺失）
// ============================================================

const MergeLib = (() => {

  // 放寬版時間戳解析：
  // - 容忍 Markdown 粗體 **[0:05]**、行首 - / • / * 條列符號
  // - 容忍全形括號 ［0:05］、【0:05】 與全形冒號 ０：０５ 的冒號部分
  // - 容忍單位數秒 [0:5]、毫秒 [00:05.5]、[時:分:秒]
  // - 時間戳後可接 : - – — 分隔符
  // - 發言者標記僅接受全形【】（與提示詞一致，避免誤把 [備註] 當發言者）
  const LINE_RE = /^\s*(?:[-•*]\s+)?\*{0,2}[\[［【]?\s*(\d{1,3})[:：](\d{1,2})(?:[:：](\d{1,2}))?(?:[.．]\d{1,3})?\s*[\]］】]?\*{0,2}\s*(?:[:：\-–—]\s*)?(?:【([^】]+)】)?\s*(.*)$/;

  /**
   * 把一段逐字稿文字解析成結構化條目。
   * @param {string} text
   * @param {string} defaultLabel 沒有【】標記時使用的發言者名稱
   * @returns {{entries: Array<{t:number,label:string,text:string}>, parsedAny: boolean}}
   */
  function parseEntries(text, defaultLabel) {
    const entries = [];
    if (!text) return { entries, parsedAny: false };

    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;

      const m = line.match(LINE_RE);
      if (m) {
        // 有第三個數字 → [時:分:秒]，否則 → [分:秒]（分可為累計分鐘）
        const t = m[3] !== undefined
          ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])
          : (+m[1]) * 60 + (+m[2]);
        const content = (m[5] || '').trim();
        if (content) {
          entries.push({ t, label: (m[4] || defaultLabel).trim(), text: content });
          continue;
        }
        // 只有時間戳沒有內容的行：忽略
        continue;
      }

      // 沒有時間戳的行，視為上一段發言的延續；
      // 出現在第一個時間戳之前的行（多半是模型的開場白）直接略過
      if (entries.length > 0) {
        entries[entries.length - 1].text += ' ' + line;
      }
    }

    return { entries, parsedAny: entries.length > 0 };
  }

  /**
   * 「濃縮時間 → 原始時間」還原。
   * 上層剪除長靜音後，送給模型的音訊是「濃縮」過的，模型回報的時間戳
   * 也是濃縮座標。cutMap 記錄每個保留區間在兩個座標系的起點
   * （c＝濃縮秒、o＝原始秒，依 c 遞增排序），據此把時間戳還原回
   * 會議的真實時間軸。
   * @param {number} t 濃縮座標的秒數
   * @param {Array<{c:number, o:number}>|null} cutMap
   */
  function remapTime(t, cutMap) {
    if (!cutMap || cutMap.length === 0) return t;
    let m = cutMap[0];
    for (const p of cutMap) {
      if (p.c <= t) m = p;
      else break;
    }
    return m.o + Math.max(0, t - m.c);
  }

  /**
   * 合併多個轉錄單位。
   * @param {Array<{track:string, defaultLabel:string, offsetSec:number,
   *                unitIndex:number, unitCount:number, text:string,
   *                cutMap?:Array<{c:number,o:number}>}>} units
   *   請把「我」軌的單位排在前面，同秒時「我」會排在其他人前（穩定排序）。
   *   offsetSec 與 cutMap 都以「濃縮座標」計：先加 offsetSec 再經
   *   cutMap 還原成原始時間。
   * @returns {{text:string, fallbackCount:number}}
   */
  function mergeUnits(units) {
    const all = [];
    const fallbacks = [];

    for (const u of units) {
      const { entries, parsedAny } = parseEntries(u.text, u.defaultLabel);
      if (parsedAny) {
        for (const e of entries) {
          all.push({ t: remapTime(e.t + u.offsetSec, u.cutMap), label: e.label, text: e.text });
        }
      } else if (u.text && u.text.trim()) {
        fallbacks.push(u);
      }
    }

    // 兩邊都空：把有原文的單位原樣輸出，至少不遺失內容
    const blocks = [];

    if (all.length > 0) {
      all.sort((a, b) => a.t - b.t); // V8 穩定排序：同秒維持插入順序
      blocks.push(all.map(e => `[${formatTime(e.t)}]【${e.label}】${e.text}`).join('\n'));
    }

    for (const u of fallbacks) {
      const seg = u.unitCount > 1 ? `第 ${u.unitIndex + 1}/${u.unitCount} 段` : '';
      blocks.push(
        `──【${u.defaultLabel}】${seg}未能解析時間戳，原文照錄──\n` + u.text.trim()
      );
    }

    return { text: blocks.join('\n\n'), fallbackCount: fallbacks.length };
  }

  /**
   * 這幾個單位在某一段時間裡一共轉出幾個字（濃縮座標，含頭不含尾）。
   * 用來對照：一般模型整段回空白時，看另一個版本在同一段有沒有聽到人說話。
   * 解析不出時間戳的單位整份算進去，寧可當成有人說話。
   * @param {Array<{offsetSec:number, text:string}>} units
   */
  function charsHeardBetween(units, fromSec, toSec) {
    let n = 0;
    for (const u of units) {
      const { entries, parsedAny } = parseEntries(u.text, '');
      if (!parsedAny) {
        n += (u.text || '').trim().length;
        continue;
      }
      for (const e of entries) {
        const t = e.t + u.offsetSec;
        if (t >= fromSec && t < toSec) n += e.text.length;
      }
    }
    return n;
  }

  /** 秒數 → 累計分鐘制 [分:秒]（與提示詞要求的格式一致） */
  function formatTime(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  return { parseEntries, mergeUnits, charsHeardBetween, formatTime, remapTime, LINE_RE };
})();

// Node 單元測試用（瀏覽器中無 module 物件，不影響執行）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = MergeLib;
}
