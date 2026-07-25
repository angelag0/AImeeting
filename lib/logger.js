// ============================================================
// lib/logger.js — 跨情境除錯記錄
// ============================================================
// 在不同電腦上測試時，console 的訊息拿不回來——所以每個情境
// （background / offscreen / popup）的 log 除了照常印到自己的
// console，也會批次送到 background 寫進 chrome.storage.local 的
// 環形緩衝（保留最近 1200 筆，跨重開瀏覽器仍在）。
// 使用者從 popup「⚙️ 設定 → 🐞 下載除錯記錄」一鍵匯出成 txt。
//
// 用法：各情境啟動時呼叫 LogLib.init(名稱, relay)，之後
// LogLib.info/warn/error(...) 即可。relay 收到一批 entries，
// 負責把它們送到 background（background 自己則直接寫入 storage）。
// ============================================================

const LogLib = (() => {

  const FLUSH_DELAY_MS = 800; // 批次送出，避免每行 log 都打一次訊息

  let source = '?';
  let relay = null;
  let pending = [];
  let flushTimer = null;

  function init(name, relayFn) {
    source = name;
    relay = relayFn;
  }

  function fmt(v) {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.message;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  function write(level, args) {
    const m = args.map(fmt).join(' ');
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn(`[${source}] ${m}`);
    if (!relay) return;
    pending.push({ t: Date.now(), s: source, l: level, m });
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
  }

  function flush() {
    flushTimer = null;
    if (pending.length === 0 || !relay) return;
    const batch = pending;
    pending = [];
    try { relay(batch); } catch (e) { /* 記錄失敗不能影響主流程 */ }
  }

  return {
    init,
    flush,   // 情境即將被關閉前（offscreen 完成收尾）呼叫，避免最後一批 log 遺失
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a)
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = LogLib;
}
