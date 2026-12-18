// ============================================================
// lib/quota.js — 額度帳本與模型輪替
// ============================================================
// 為什麼需要這個模組（2026-08-22 的災情）：
// Google 8/13 推出 gemini-3.7-flash，`gemini-flash-latest` 這個別名
// 被自動指過去，而新模型的免費層額度極小（實測 429 回報 limit: 20）。
// 舊的做法是「撞牆 → 等 → 重試同一個模型」，最多送 10 個請求，
// 每一個都算額度——等於自己把當天的配額燒光，連五天轉不出逐字稿。
//
// 本模組的四個職責：
// 1. 模型清單：用 models.list 動態發現（新模型自動納入、停用的自動剔除）
// 2. 額度帳本：本機記錄每次請求，自己算 RPM／RPD，不必去爬 Google 的頁面
// 3. 模型輪替：撞到額度／塞車就換下一個模型，不空等（各模型額度桶獨立）
// 4. 主動節流：送出前先算這分鐘還能不能送，從源頭避免產生 429
//
// 注意：Google 沒有任何 API 會告訴你「這個模型免不免費／每天幾次」，
//       models.list 也不含價格與額度欄位。RPD 只能靠實際撞牆去觀測學習。
// ============================================================

const QuotaLib = (() => {

  const BASE = 'https://generativelanguage.googleapis.com';
  const STORE_KEY = 'quotaLedger';

  // models.list 抓不到時的後備清單（照品質由高到低）。
  // 2026-12-18 照 Google 官方模型頁與停用時間表重列：3.7-flash、3.5-flash 已不能直接選
  // （請求被轉到 3.8、3.6），2.5-flash 12/1 停用；3.1-flash-lite 最早 2027-05-07 停。
  const FALLBACK_MODELS = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite'
  ];

  // 語音轉文字專用模型（版本一用它）。不進上面的輪替清單：它不收提示詞，
  // 要走另一條送法（GeminiLib.transcribeUnitStt）。
  const STT_MODEL = 'gemini-transcribe-1';

  // 名字裡沒有 flash、但免費層能用的模型，照樣收進輪替清單。
  // Gemini 4 的 carbon、neon 官方頁寫免費層「Not available」，所以不收（使用者 2026-12-18 定）。
  const EXTRA_FREE_MODELS = ['gemini-4-hydrogen'];

  // 模型清單快取多久（毫秒）。一天抓一次就夠，新模型不會分鐘級冒出來。
  const MODEL_LIST_TTL_MS = 24 * 60 * 60 * 1000;

  // 帳本只留 48 小時，避免無限長大
  const LEDGER_KEEP_MS = 48 * 60 * 60 * 1000;

  // 撞牆後的冷卻時間：額度滿要久一點，塞車可能幾分鐘就過
  const COOLDOWN_QUOTA_MS = 10 * 60 * 1000;        // 429
  const COOLDOWN_BUSY_MS = 2 * 60 * 1000;          // 503
  const COOLDOWN_GONE_MS = 24 * 60 * 60 * 1000;    // 404（模型被停用）

  // 等待超過這個時間就不要傻等，直接換模型
  const MAX_INLINE_WAIT_MS = 15 * 1000;

  // ---------------------------------------------------------
  // 模型辨識（純函式，可測試）
  // ---------------------------------------------------------

  /**
   * 各模型的每分鐘請求上限。
   * 數字來自使用者 2026-08-22 的 AI Studio 額度頁實測：
   * Flash 系列＝5、Flash Lite 系列＝15。
   * 未知的新模型一律保守給 5，之後由觀測結果修正。
   */
  function defaultRpm(model) {
    // transcribe-1 免費層每分鐘 30 次、每天 300 次（官方額度頁 2026-12）
    if (/transcribe/.test(model)) return 30;
    if (/flash-lite/.test(model)) return 15;
    if (/flash/.test(model)) return 5;
    return 5;
  }

  /**
   * 模型排序用的分數：版本號越大越前面（新的品質較好），
   * 同版本時 flash 排在 flash-lite 前面（lite 是輕量版，品質較低）。
   * 例：gemini-3.7-flash → 3.7 + 0.05；gemini-3.1-flash-lite → 3.1
   */
  function modelRank(model) {
    const m = /gemini-(\d+)(?:\.(\d+))?-/.exec(model);
    if (!m) return 0;
    const major = parseInt(m[1], 10);
    const minor = m[2] ? parseInt(m[2], 10) : 0;
    const base = major + minor / 100;
    return /flash-lite/.test(model) ? base : base + 0.005;
  }

  /** 品質由高到低排序 */
  function sortModels(names) {
    return names.slice().sort((a, b) => modelRank(b) - modelRank(a));
  }

  /** 給使用者看的短名稱：gemini-3.8-flash → 3.8 Flash；gemini-4-hydrogen → 4 Hydrogen */
  function displayName(model) {
    return String(model || '')
      .replace(/^gemini-/, '')
      .replace(/-flash-lite$/, ' Flash Lite')
      .replace(/-flash$/, ' Flash')
      .replace(/^transcribe-(\d+)$/, 'Transcribe $1')
      .replace(/^(\d+)-([a-z])([a-z]*)$/, (m, v, a, rest) => `${v} ${a.toUpperCase()}${rest}`);
  }

  /**
   * 把使用者在設定裡選的模型排到第一順位，其餘照品質順序接在後面。
   * 使用者選的可能已經不在清單裡（被 Google 停用），那就直接忽略。
   */
  function orderWithPreferred(list, preferred) {
    const base = list && list.length ? list.slice() : FALLBACK_MODELS.slice();
    if (!preferred || !base.includes(preferred)) return base;
    return [preferred].concat(base.filter(m => m !== preferred));
  }

  /**
   * 從 models.list 的回應挑出「能拿來做音訊轉錄的 flash 家族模型」。
   *
   * 排除規則的理由：
   * - 沒有 generateContent 的（embedding／imagen／veo）根本不能用
   * - 帶 preview／exp／thinking／image／tts／live／native-audio 的是特殊用途或
   *   不穩定版本，拿來跑正式逐字稿風險太高
   * - *-latest 這種別名不收：它會被 Google 偷偷改指向，正是這次災情的成因
   */
  function filterUsableModels(listResponse) {
    const models = (listResponse && listResponse.models) || [];
    const out = [];
    for (const m of models) {
      const name = String(m.name || '').replace(/^models\//, '');
      const methods = m.supportedGenerationMethods || [];
      if (!methods.includes('generateContent')) continue;
      if (!/^gemini-\d/.test(name)) continue;
      if (!/flash/.test(name) && !EXTRA_FREE_MODELS.includes(name)) continue;
      if (/latest|preview|exp|thinking|image|tts|live|native-audio|robotics/.test(name)) continue;
      out.push(name);
    }
    return sortModels(Array.from(new Set(out)));
  }

  // ---------------------------------------------------------
  // 帳本計算（純函式，可測試）
  // ---------------------------------------------------------

  /**
   * 「今天」以太平洋時間為準——Google 的每日額度在太平洋午夜重置，
   * 換算台灣約是下午 3 點（夏令）或下午 4 點（冬令）。
   * 用 Intl 取當地日期字串，日光節約時間自動處理，不必自己算時差。
   */
  function pacificDayKey(ts) {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date(ts));
    } catch (e) {
      // 極端環境沒有時區資料時退回 UTC，寧可算得保守一點
      return new Date(ts).toISOString().slice(0, 10);
    }
  }

  /** 最近 60 秒內某模型送出過幾次 */
  function countLastMinute(calls, model, now) {
    return calls.filter(c => c.model === model && now - c.t < 60 * 1000).length;
  }

  /** 太平洋時間的今天，某模型送出過幾次 */
  function countToday(calls, model, now) {
    const today = pacificDayKey(now);
    return calls.filter(c => c.model === model && pacificDayKey(c.t) === today).length;
  }

  /**
   * 這個模型現在可不可以用？回傳 { ok, reason, waitMs }
   * waitMs 是「等多久之後就能用」，null 代表今天都不用等了（等重置）。
   */
  function checkModel(state, model, now) {
    const calls = state.calls || [];
    const limits = (state.limits && state.limits[model]) || {};
    const cooldownUntil = (state.cooldowns && state.cooldowns[model]) || 0;

    if (cooldownUntil > now) {
      return { ok: false, reason: 'cooldown', waitMs: cooldownUntil - now };
    }

    // 每日上限：只有實際撞過 429 才會有觀測值，沒撞過就不設限
    const rpd = limits.rpdObserved;
    if (rpd && countToday(calls, model, now) >= rpd) {
      return { ok: false, reason: 'rpd', waitMs: null };
    }

    // 每分鐘上限：算出最舊的那次呼叫何時滿 60 秒，等到那時就有空位
    const rpm = limits.rpm || defaultRpm(model);
    const recent = calls.filter(c => c.model === model && now - c.t < 60 * 1000);
    if (recent.length >= rpm) {
      const oldest = Math.min.apply(null, recent.map(c => c.t));
      return { ok: false, reason: 'rpm', waitMs: (oldest + 60 * 1000) - now };
    }

    return { ok: true, reason: null, waitMs: 0 };
  }

  /**
   * 挑出這次該用哪個模型。
   *
   * 順序上的三個考量（依使用者 2026-08-22 的指定）：
   * 1. 品質優先：清單本身已照版本由新到舊排好
   * 2. 同一場會議盡量沿用同一個模型，否則各段落的用字風格會不一致，
   *    所以 lastGood（上一段成功的模型）只要還能用就優先
   * 3. 撞牆的模型會進冷卻，短時間內自動跳過，不會每次都白撞一次
   *
   * @returns {{ model: string|null, waitMs: number, blocked: Array }}
   *   model 為 null 代表全部都不能用，waitMs 是「最快多久之後會有模型可用」
   */
  function pickModel(state, candidates, now) {
    const list = candidates && candidates.length ? candidates : FALLBACK_MODELS;
    const blocked = [];

    // 上一段成功的模型排第一順位（維持逐字稿風格一致）
    const ordered = [];
    if (state.lastGood && list.includes(state.lastGood)) ordered.push(state.lastGood);
    for (const m of list) if (m !== state.lastGood) ordered.push(m);

    let soonest = null;
    for (const m of ordered) {
      const r = checkModel(state, m, now);
      if (r.ok) return { model: m, waitMs: 0, blocked };
      blocked.push({ model: m, reason: r.reason, waitMs: r.waitMs });
      if (r.waitMs !== null && (soonest === null || r.waitMs < soonest)) soonest = r.waitMs;
    }

    // 全部卡住：短等待就等一下（外層會再問一次），長等待交給呼叫端決定
    return { model: null, waitMs: soonest === null ? null : soonest, blocked };
  }

  /** 只在等待很短時才值得原地等，否則應該換模型或直接回報 */
  function shouldWaitInline(waitMs) {
    return waitMs !== null && waitMs > 0 && waitMs <= MAX_INLINE_WAIT_MS;
  }

  /**
   * 撞牆後更新帳本裡的觀測值。
   * RPD 是 Google 不公開的數字，只能從「今天撞牆時已經送過幾次」反推：
   * 取歷來觀測到的最小值，用越久越接近真實上限。
   */
  function learnFromFailure(state, model, status, now) {
    state.limits = state.limits || {};
    state.cooldowns = state.cooldowns || {};
    const lim = state.limits[model] || {};

    if (status === 429) {
      const usedToday = countToday(state.calls || [], model, now);
      if (usedToday > 0) {
        lim.rpdObserved = lim.rpdObserved ? Math.min(lim.rpdObserved, usedToday) : usedToday;
      }
      lim.lastQuotaHitAt = now;
      state.cooldowns[model] = now + COOLDOWN_QUOTA_MS;
    } else if (status === 503) {
      state.cooldowns[model] = now + COOLDOWN_BUSY_MS;
    } else if (status === 404) {
      // 模型被 Google 停用了。冷凍一天，並把清單快取作廢，
      // 下次會重新向 models.list 問一遍，被停用的自然就消失了。
      state.cooldowns[model] = now + COOLDOWN_GONE_MS;
      state.models = null;
    }

    state.limits[model] = lim;
    if (state.lastGood === model) state.lastGood = null;
    return state;
  }

  /** 記一次成功，並把這個模型設為下次的優先選項 */
  function learnFromSuccess(state, model) {
    state.lastGood = model;
    return state;
  }

  /** 丟掉過舊的紀錄，避免帳本無限長大 */
  function pruneCalls(calls, now) {
    return (calls || []).filter(c => now - c.t < LEDGER_KEEP_MS);
  }

  // ---------------------------------------------------------
  // 持久化（需要 chrome.storage，測試時不會走到）
  // ---------------------------------------------------------

  async function load() {
    try {
      const saved = await chrome.storage.local.get([STORE_KEY]);
      const s = saved[STORE_KEY] || {};
      return {
        calls: s.calls || [],
        limits: s.limits || {},
        cooldowns: s.cooldowns || {},
        models: s.models || null,
        lastGood: s.lastGood || null
      };
    } catch (e) {
      return { calls: [], limits: {}, cooldowns: {}, models: null, lastGood: null };
    }
  }

  async function save(state) {
    try {
      state.calls = pruneCalls(state.calls, Date.now());
      await chrome.storage.local.set({ [STORE_KEY]: state });
    } catch (e) { /* 存不進去不該讓轉錄失敗 */ }
  }

  /** 記一次請求（不論成敗都要記，因為失敗的請求一樣消耗額度） */
  async function recordCall(model, status) {
    const state = await load();
    state.calls = pruneCalls(state.calls, Date.now());
    state.calls.push({ t: Date.now(), model, status: status || 200 });
    await save(state);
  }

  // ---------------------------------------------------------
  // 模型清單：動態發現
  // ---------------------------------------------------------

  /**
   * 取得可用模型清單。優先用快取，過期才向 Google 問。
   *
   * 這是使用者堅持要保留「自動跟上最新版」能力的解法：
   * 不再用 gemini-flash-latest 這個會被偷改指向的別名，
   * 而是自己問「現在有哪些模型」，拿到具體版本號來輪替。
   * 新模型上市會自動出現在清單裡，被停用的會自動消失。
   */
  async function getModelList(apiKey, forceRefresh) {
    const state = await load();
    const now = Date.now();
    const cached = state.models;

    if (!forceRefresh && cached && cached.list && cached.list.length &&
        now - (cached.fetchedAt || 0) < MODEL_LIST_TTL_MS) {
      return cached.list;
    }

    // 沒有金鑰就別白打一次一定會失敗的請求（popup 只想讀清單時會這樣呼叫）
    if (!apiKey) {
      return (cached && cached.list && cached.list.length) ? cached.list : FALLBACK_MODELS.slice();
    }

    try {
      const res = await fetch(`${BASE}/v1beta/models?pageSize=1000&key=${apiKey}`);
      if (!res.ok) throw new Error('models.list 回應 ' + res.status);
      const json = await res.json();
      const list = filterUsableModels(json);
      if (list.length) {
        state.models = { list, fetchedAt: now };
        await save(state);
        return list;
      }
    } catch (e) {
      // 抓不到就沿用舊快取；連快取都沒有才用內建後備清單
    }

    if (cached && cached.list && cached.list.length) return cached.list;
    return FALLBACK_MODELS.slice();
  }

  /**
   * 給 popup 顯示用的摘要：每個模型這分鐘用了幾次、今天用了幾次、
   * 是否冷卻中。純讀取，不會改動帳本。
   */
  async function getSummary(candidates) {
    const state = await load();
    const now = Date.now();
    const list = candidates && candidates.length ? candidates : FALLBACK_MODELS;
    return list.map(model => {
      const limits = (state.limits && state.limits[model]) || {};
      const cooldownUntil = (state.cooldowns && state.cooldowns[model]) || 0;
      return {
        model,
        rpmUsed: countLastMinute(state.calls || [], model, now),
        rpmLimit: limits.rpm || defaultRpm(model),
        todayUsed: countToday(state.calls || [], model, now),
        rpdObserved: limits.rpdObserved || null,
        cooldownMs: cooldownUntil > now ? cooldownUntil - now : 0,
        isLastGood: state.lastGood === model
      };
    });
  }

  return {
    // 純函式（供測試與計算）
    defaultRpm,
    modelRank,
    sortModels,
    displayName,
    orderWithPreferred,
    filterUsableModels,
    pacificDayKey,
    countLastMinute,
    countToday,
    checkModel,
    pickModel,
    shouldWaitInline,
    learnFromFailure,
    learnFromSuccess,
    pruneCalls,
    // 需要 chrome.storage 的
    load,
    save,
    recordCall,
    getModelList,
    getSummary,
    // 常數
    FALLBACK_MODELS,
    STT_MODEL,
    MAX_INLINE_WAIT_MS
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = QuotaLib;
}
