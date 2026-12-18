// ============================================================
// background.js — V4 Service Worker 薄協調層
// ============================================================
// V4 的 service worker「不再」碰音訊與 Gemini API（那些都在 offscreen
// document 裡，不受 30 秒閒置回收影響）。這裡只負責：
// 1. 狀態機：唯一寫入者。所有寫入都經過同一條序列化佇列（mutateState），
//    避免並發訊息互相蓋寫；每次變更完整落地 chrome.storage.session，
//    SW 被回收再喚醒也能還原（包含「錄音中」）。
// 2. tabCapture 的 streamId 取得與分頁可錄性檢查
// 3. offscreen document 生命週期
// 4. 工具列 badge、防睡眠（power）、檔案下載（downloads）
// 5. 逐字稿歷史（storage.local，保留最近 10 場）
// 6. 看門狗：處理中超過 20 分鐘毫無進度 → 轉成可重試的錯誤，
//    使用者永遠有路可走（重試或下載錄音檔）
// ============================================================

importScripts('lib/logger.js');

const DEFAULT_STATE = {
  status: 'idle',        // idle | recording | processing | done | error
  startTime: null,       // 錄音開始時間（popup 計時器用）
  // 暫停不另立狀態：status 仍是 recording，既有的「錄音中」判斷
  //（防重複開始、防睡眠、看門狗）全部自動沿用
  paused: false,         // 錄音暫停中
  pausedAt: null,        // 這次暫停的開始時間（計時器凍結用）
  pausedMs: 0,           // 本場累計暫停毫秒（計時器要扣掉它才是實際錄音長度）
  source: null,          // 正在錄的分頁標題（錄錯分頁是最常見的意外，UI 要一直看得到）
  recordOnly: false,     // 這場是「只錄音」模式（不送 Gemini 做逐字稿）
  detail: null,          // 處理中的進度說明
  warning: null,         // 錄音中的即時警告（麥克風無聲等）
  transcript: null,      // 完成時的逐字稿（兩個版本時是兩份接在一起，給舊畫面與歷史去重用）
  versions: null,        // 5.8 起：[{ key, name, text }]，一個版本一份（popup 照它顯示分頁）
  warnings: [],          // 完成時的警告清單
  durationSec: null,
  error: null,
  canRetry: false,
  audioKept: false,      // 逐字稿完成後音訊仍留在 offscreen（可重新轉譯）
  updatedAt: null        // 最後一次狀態變更時間（看門狗用）
};

const HISTORY_LIMIT = 10;
const PROCESSING_STALL_MS = 20 * 60 * 1000; // 處理中 20 分鐘無進度視為卡住
// 預設第一順位模型。不再用 gemini-flash-latest 這種 -latest 別名：
// Google 2026-08-13 把它偷偷指向剛上市的 gemini-3.7-flash，而新模型的免費
// 額度極小（429 回報 limit: 20），使用者連五天轉不出逐字稿。改成指定具體
// 版本，並由 lib/quota.js 動態發現清單、撞牆自動換下一個模型。
// 5.8 起改成 gemini-4-hydrogen（使用者 2026-12-18 選的）：Gemini 4 裡唯一有免費層的一個。
// 這是「版本二」的第一順位；「版本一」固定用 gemini-transcribe-1（見 offscreen.js 的 VARIANTS）。
const DEFAULT_MODEL = 'gemini-4-hydrogen';
// 舊設定裡殘留的別名或已不能直接選的版本，讀到就換掉（見 migrateLegacyModel）。
// 3.7-flash、3.5-flash 2026-12 起被 Google 轉到 3.8、3.6，已不能在 AI Studio 選。
const LEGACY_MODELS = ['gemini-flash-latest', 'gemini-pro-latest', 'gemini-2.5-flash',
  'gemini-3.7-flash', 'gemini-3.5-flash'];
// 設定裡的「轉法」：both＝兩個版本都轉（預設）、stt＝只用 transcribe-1、llm＝只用一般模型
const DEFAULT_TRANSCRIBE_MODE = 'both';
const DEBUG_LOG_LIMIT = 1200;               // 除錯記錄環形緩衝（storage.local）

// ------------------------------------------------------------
// 除錯記錄：所有情境的 log 都匯集到這裡寫入 storage.local，
// popup 的「🐞 下載除錯記錄」會把它匯出成 txt（跨機器測試用）
// ------------------------------------------------------------

function appendDebugLog(entries) {
  if (!entries || entries.length === 0) return;
  serialized(async () => {
    const saved = await chrome.storage.local.get(['debugLog']);
    const log = (saved.debugLog || []).concat(entries);
    await chrome.storage.local.set({ debugLog: log.slice(-DEBUG_LOG_LIMIT) });
  }).catch(() => {});
}

LogLib.init('background', appendDebugLog);

// ------------------------------------------------------------
// 狀態存取：所有讀-改-寫都走同一條佇列，杜絕互相蓋寫
// ------------------------------------------------------------

let stateChain = Promise.resolve();

/** 把工作排進序列化佇列（狀態與 pendingDownloads 的讀改寫都用它） */
function serialized(fn) {
  const p = stateChain.then(fn);
  stateChain = p.then(() => {}, () => {});
  return p;
}

async function readStateRaw() {
  const saved = await chrome.storage.session.get(['state']);
  return { ...DEFAULT_STATE, ...(saved.state || {}) };
}

/**
 * 原子地變更狀態：fn 收到目前狀態，回傳 patch（或 null 表示不變更）。
 * fn 可以是 async（例如需要查 offscreen 是否存活再決定）。
 */
function mutateState(fn) {
  return serialized(async () => {
    const state = await readStateRaw();
    const patch = await fn(state);
    if (!patch) {
      applyBadge(state);
      applyKeepAwake(state);
      return state;
    }
    const next = { ...state, ...patch, updatedAt: Date.now() };
    if (next.status !== state.status) {
      LogLib.info(`狀態：${state.status} → ${next.status}${next.error ? `（${next.error}）` : ''}`);
    }
    await chrome.storage.session.set({ state: next });
    applyBadge(next);
    applyKeepAwake(next);
    chrome.runtime.sendMessage({ target: 'popup', type: 'stateUpdate', state: next }).catch(() => {});
    return next;
  });
}

function writeState(patch) {
  return mutateState(() => patch);
}

/**
 * SW 每次喚醒都對帳一次：
 * - offscreen 死了但狀態卡在錄音/處理中 → 轉錯誤（無法恢復）
 * - 處理中超過 20 分鐘沒有任何進度 → 轉成可重試的錯誤（看門狗）
 * 「檢查與寫入」都在佇列內原子完成，不會把剛寫入的 done 蓋掉。
 */
function reconcileState() {
  return mutateState(async (state) => {
    // 完成後留著的音訊隨 offscreen 一起活：瀏覽器重啟過就把旗標收回，
    // 否則 UI 會給出一按就失敗的「重新轉譯」
    if (state.status === 'done' && state.audioKept) {
      return (await offscreenExists()) ? null : { audioKept: false };
    }
    if (state.status !== 'recording' && state.status !== 'processing') return null;

    const alive = await offscreenExists();
    if (!alive) {
      return {
        status: 'error',
        error: '錄音程序已中斷（瀏覽器或擴充功能可能重新啟動過），這場錄音無法恢復。',
        canRetry: false,
        startTime: null,
        detail: null,
        warning: null
      };
    }
    if (state.status === 'processing' && state.updatedAt &&
        Date.now() - state.updatedAt > PROCESSING_STALL_MS) {
      return {
        status: 'error',
        error: '處理似乎卡住了（超過 20 分鐘沒有進度）。錄音資料還在，可按「重試」續跑，或「下載錄音檔」保存。',
        canRetry: true,
        detail: null
      };
    }
    return null;
  });
}

function applyBadge(state) {
  let text = '';
  let color = '#64748b';
  if (state.status === 'recording') {
    if (state.paused) {
      text = 'II';          // 暫停符號：一眼看出「沒在錄」，不必打開小視窗
      color = '#64748b';
    } else {
      text = state.warning ? 'REC!' : 'REC';
      color = state.warning ? '#f59e0b' : '#dc2626';
    }
  } else if (state.status === 'processing') {
    text = '…';
    color = '#3b82f6';
  } else if (state.status === 'error') {
    text = '!';
    color = '#dc2626';
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

function applyKeepAwake(state) {
  // 錄音/處理期間防止系統睡眠（睡眠會毀掉錄音）
  if (state.status === 'recording' || state.status === 'processing') {
    chrome.power.requestKeepAwake('system');
  } else {
    chrome.power.releaseKeepAwake();
  }
}

// SW 每次被喚醒（含瀏覽器啟動）都會執行到這裡：對帳 badge 與狀態
reconcileState().catch(() => {});
chrome.runtime.onStartup.addListener(() => { reconcileState().catch(() => {}); });

/**
 * 把舊設定裡的 -latest 別名換成具體版本。
 *
 * 使用者的設定是存在 storage 裡的，光改 DEFAULT_MODEL 常數不會動到既有設定，
 * 他會繼續用 gemini-flash-latest 撞牆。這裡在載入與更新時各清一次。
 * （gemini-2.5-flash 也一併換掉：對 2026-06 後建立的帳號已回 404。）
 */
async function migrateLegacyModel() {
  try {
    const { modelName } = await chrome.storage.local.get(['modelName']);
    if (modelName && LEGACY_MODELS.includes(modelName)) {
      await chrome.storage.local.set({ modelName: DEFAULT_MODEL });
      LogLib.info(`設定遷移：模型 ${modelName} → ${DEFAULT_MODEL}`);
    }
  } catch (e) { /* 遷移失敗不該擋住擴充啟動 */ }
}

chrome.runtime.onInstalled.addListener(() => { migrateLegacyModel().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { migrateLegacyModel().catch(() => {}); });
migrateLegacyModel().catch(() => {});

// ------------------------------------------------------------
// Offscreen document 管理
// ------------------------------------------------------------

async function offscreenExists() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await offscreenExists()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    // 只用 USER_MEDIA：這個 reason 沒有生命週期限制；
    // 不加 AUDIO_PLAYBACK 以免被它的「無聲 30 秒即關閉」規則波及
    reasons: ['USER_MEDIA'],
    justification: '雙軌錄製會議音訊（麥克風＋分頁），並在背景完成轉檔與轉錄'
  });
}

async function closeOffscreen() {
  try { await chrome.offscreen.closeDocument(); } catch (e) { /* 不存在就算了 */ }
}

// ------------------------------------------------------------
// 訊息路由（每個指令都包了 catch，保證一定會回覆 popup）
// ------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'background') return false;

  const respond = (promise) => {
    promise
      .then(sendResponse)
      .catch(err => sendResponse({ success: false, error: err.message || String(err) }));
  };

  // ---- 來自 popup 的指令 ----
  switch (message.action) {
    case 'getState':
      respond(reconcileState().then(state => ({ state })));
      return true;
    case 'startRecording':
      respond(handleStart());
      return true;
    case 'pauseRecording':
      respond(handlePauseResume(true));
      return true;
    case 'resumeRecording':
      respond(handlePauseResume(false));
      return true;
    case 'stopRecording':
      respond(handleStop());
      return true;
    case 'retryFailed':
      respond(handleRetry());
      return true;
    case 'importAudio':
      respond(handleImportAudio(message));
      return true;
    case 'retranscribe':
      respond(handleRetranscribe());
      return true;
    case 'discardAudio':
      respond(handleDiscardAudio());
      return true;
    case 'downloadRecording':
      respond(handleDownloadRecording());
      return true;
    case 'discardError':
      respond(handleDiscard());
      return true;
  }

  // ---- 來自 offscreen 的事件 ----
  switch (message.type) {
    case 'debug-log':
      appendDebugLog(message.entries || []);
      return false;

    case 'progress':
      // 進度全部進除錯記錄——429/503 的自動重試訊息都在這裡，
      // 事後查「為什麼跑那麼久」全靠它
      LogLib.info('進度：' + message.detail);
      // 只在錄音/處理中接受進度；晚到的進度不可以把 done/error 蓋掉
      mutateState(s =>
        (s.status === 'recording' || s.status === 'processing')
          ? { status: 'processing', detail: message.detail, startTime: null, paused: false, pausedAt: null }
          : null
      );
      return false;

    case 'recording-warning':
      LogLib.warn('錄音警告：' + message.message);
      mutateState(s => s.status === 'recording' ? { warning: message.message } : null);
      return false;

    case 'recording-warning-cleared':
      mutateState(s => s.warning ? { warning: null } : null);
      return false;

    case 'auto-stopped':
      mutateState(s => s.status === 'recording'
        ? {
            status: 'processing',
            detail: '會議分頁已關閉，自動整理錄音中…',
            startTime: null,
            paused: false,
            pausedAt: null
          }
        : null
      );
      return false;

    case 'auto-save-recording':
      // 錄音一結束、轉錄開始前先存（5.5 起）。這一次失敗不寫警告：
      // onPipelineDone 會再試一次，那次也失敗才提醒使用者。
      maybeAutoSaveRecording([], !!message.force)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;

    case 'pipeline-done':
      // offscreen 等這個 ack 才認定結果已送達——一定要 sendResponse。
      // 5.1 起音訊不隨 ack 釋放、offscreen 也不關閉：使用者可能要重新轉譯。
      // 真正的清除時機見 handleDiscardAudio 與 offscreen 的 releaseAudio。
      onPipelineDone(message)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;

    case 'pipeline-error':
      LogLib.error('管線錯誤：' + message.error + (message.canRetry ? '（可重試）' : '（不可重試）'));
      onPipelineError(message);
      return false;
  }

  return false;
});

// ------------------------------------------------------------
// 指令處理
// ------------------------------------------------------------

// 瀏覽器自己的頁面錄不到（系統限制，不是本工具的規定）
const UNCAPTURABLE_PREFIXES = [
  'chrome://', 'chrome-extension://', 'edge://', 'about:', 'devtools://', 'view-source:',
  'https://chromewebstore.google.com/', 'https://chrome.google.com/webstore'
];

function isCapturableUrl(url) {
  return !UNCAPTURABLE_PREFIXES.some(p => url.startsWith(p));
}

/** 分頁在 UI 上的名字：標題優先，太長會截斷（狀態要塞進 storage.session） */
function tabLabel(tab) {
  const raw = (tab.title || '').trim() || (tab.url || '').replace(/^https?:\/\//, '').split('/')[0];
  return raw.length > 60 ? raw.slice(0, 59) + '…' : raw;
}

let startInProgress = false; // 防止快速雙擊「開始」產生兩個並發啟動

async function handleStart() {
  if (startInProgress) {
    return { success: false, error: '正在啟動中，請稍候。' };
  }
  startInProgress = true;
  try {
    const state = await reconcileState();
    if (state.status === 'recording' || state.status === 'processing') {
      return {
        success: false,
        error: '已經在錄音或處理中了。若要查看進度，關閉這個視窗再點一次圖示即可。',
        state
      };
    }
    if (state.status === 'error' && state.canRetry) {
      return {
        success: false,
        error: '上一場的錄音還在等待處理。請先按「重試」完成它，或按「放棄」清除後再開始新錄音。',
        state
      };
    }

    // 錄哪個分頁由使用者自己決定：tabCapture 抓的是「這個分頁發出的聲音」，
    // 跟網站是誰無關（Meet、Teams 網頁版、YouTube 都一樣）。這裡只擋
    // 「技術上真的錄不到」的瀏覽器內建頁面，錯分頁的防呆交給 UI 顯示分頁名稱。
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) {
      return { success: false, error: '找不到目前的分頁，請切換到要錄的分頁再按「開始錄製」。', state };
    }
    if (!isCapturableUrl(tab.url)) {
      return {
        success: false,
        error: '這個分頁沒辦法錄音（瀏覽器自己的頁面，例如設定、擴充功能管理、線上應用程式商店）。'
          + '請切換到會議或影片的分頁再按「開始錄製」。',
        state
      };
    }

    // 讀取設定
    const settings = await chrome.storage.local.get(['apiKey', 'modelName', 'micDeviceId', 'recordOnly', 'transcribeMode']);
    const recordOnly = !!settings.recordOnly;
    if (!recordOnly && !settings.apiKey) {
      return {
        success: false,
        error: '請先在「設定」中輸入 Gemini API Key（或勾選「只錄音，不做逐字稿」）。',
        state
      };
    }
    const model = settings.modelName || DEFAULT_MODEL;
    LogLib.info(
      `開始錄音指令：${recordOnly ? '只錄音模式' : `模型 ${model}`}，`
      + `Chrome ${(navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0]}`
    );

    // 舊的 offscreen（上一場已結束）先關掉，確保乾淨開場
    if (await offscreenExists()) await closeOffscreen();

    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });

    await ensureOffscreen();
    let result = null;
    try {
      result = await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'start',
        streamId,
        micDeviceId: settings.micDeviceId || null,
        settings: { apiKey: settings.apiKey, model, recordOnly, mode: settings.transcribeMode || DEFAULT_TRANSCRIBE_MODE }
      });
    } catch (e) {
      result = { success: false, error: '無法聯繫錄音程序：' + e.message };
    }

    if (!result || !result.success) {
      await closeOffscreen(); // 確保被錄的分頁不會卡在靜音、資源全釋放
      return { success: false, error: (result && result.error) || '啟動錄音失敗。', state };
    }

    // 新的一場：自動保存去重旗標、重轉旗標都要歸零。
    // recTabUrl：這一場錄的是哪個分頁的網址，錄音檔交給本機程式時一起交過去（見 handoffToLocal）
    await chrome.storage.session.set({ autoSaveDone: false, retranscribing: false, recTabUrl: tab.url });

    const newState = await writeState({
      ...DEFAULT_STATE,
      status: 'recording',
      startTime: Date.now(),
      source: tabLabel(tab),
      recordOnly
    });
    return { success: true, state: newState };

  } catch (err) {
    await closeOffscreen();
    const state = await readStateRaw();
    return { success: false, error: err.message, state };
  } finally {
    startInProgress = false;
  }
}

/**
 * 暫停／繼續錄音。真正的動作在 offscreen（那裡才有錄音器），
 * 這裡只負責「先確認 offscreen 做到了、再改狀態」——反過來的話，
 * offscreen 拒絕時 UI 會顯示暫停、實際卻還在錄。
 */
async function handlePauseResume(wantPause) {
  const state = await reconcileState();
  if (state.status !== 'recording') {
    return { success: false, error: '目前沒有進行中的錄音。', state };
  }
  if (!!state.paused === wantPause) {
    return { success: true, state };   // 已經是目標狀態（連按兩下）
  }

  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: wantPause ? 'pause' : 'resume'
    });
  } catch (e) { /* result 保持 null */ }

  if (!result || !result.success) {
    return {
      success: false,
      error: (result && result.error) || (wantPause ? '暫停失敗，錄音仍在繼續。' : '繼續錄音失敗。'),
      state
    };
  }

  LogLib.info(wantPause ? '錄音暫停' : '錄音繼續');
  const s = await mutateState(cur => {
    if (cur.status !== 'recording') return null;
    if (wantPause) return { paused: true, pausedAt: Date.now() };
    return {
      paused: false,
      pausedAt: null,
      pausedMs: (cur.pausedMs || 0) + (cur.pausedAt ? Date.now() - cur.pausedAt : 0)
    };
  });
  return { success: true, state: s };
}

async function handleStop() {
  const state = await reconcileState();
  if (state.status === 'processing') {
    // 可能是 tab-ended 已自動停止：不是錯誤，直接回報現況
    return { success: true, state };
  }
  if (state.status !== 'recording') {
    return { success: false, error: '目前沒有進行中的錄音。', state };
  }

  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (e) { /* result 保持 null */ }

  if (!result || !result.success) {
    // 先重新確認狀態：若已轉為 processing（自動停止趕在前面），一切正常
    const s = await mutateState(cur => cur.status === 'recording'
      ? {
          status: 'error',
          error: (result && result.error) || '無法聯繫錄音程序，錄音可能已中斷。',
          canRetry: false,
          startTime: null
        }
      : null
    );
    if (s.status === 'processing' || s.status === 'done') {
      return { success: true, state: s };
    }
    return { success: false, error: s.error, state: s };
  }

  const s = await mutateState(cur => cur.status === 'recording'
    ? { status: 'processing', detail: '正在停止錄音並整理音訊…', startTime: null, paused: false, pausedAt: null }
    : null
  );
  return { success: true, state: s };
}

/**
 * 匯入音檔轉逐字稿（來自 import.html 分頁）。
 * files 只帶 blob URL 字串——真正的音訊由 offscreen 自己 fetch 回來，
 * SW 不碰音訊（它隨時會被回收，扛不住幾百 MB）。
 */
async function handleImportAudio({ files }) {
  const state = await reconcileState();
  if (state.status === 'recording' || state.status === 'processing') {
    return { success: false, error: '目前正在錄音或處理中，請等它完成再匯入。', state };
  }
  if (state.status === 'error' && state.canRetry) {
    return {
      success: false,
      error: '上一場的錄音還在等待處理。請先到小視窗按「重試」完成它，或按「放棄」清除後再匯入。',
      state
    };
  }
  if (!files || files.length === 0) {
    return { success: false, error: '請至少選擇一個音檔。', state };
  }

  const settings = await chrome.storage.local.get(['apiKey', 'modelName', 'transcribeMode']);
  if (!settings.apiKey) {
    return { success: false, error: '請先在小視窗的「⚙️ 設定」中輸入 Gemini API Key。', state };
  }
  const model = settings.modelName || DEFAULT_MODEL;
  LogLib.info(`匯入音檔指令：${files.length} 個檔案，模型 ${model}`);

  // 舊的 offscreen（上一場已結束）先關掉，確保乾淨開場
  if (await offscreenExists()) await closeOffscreen();
  await ensureOffscreen();

  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'import-audio',
      files,
      settings: { apiKey: settings.apiKey, model, mode: settings.transcribeMode || DEFAULT_TRANSCRIBE_MODE }
    });
  } catch (e) {
    result = { success: false, error: '無法聯繫處理程序：' + e.message };
  }

  if (!result || !result.success) {
    await closeOffscreen();
    return { success: false, error: (result && result.error) || '匯入失敗。', state };
  }

  // 匯入的音檔本來就在使用者電腦上，「完成後也保存錄音檔」再存一份只是重複。
  // 匯入的不是從分頁錄的：上一場留下的分頁網址清掉，不能跟著這一場交出去
  await chrome.storage.session.set({ autoSaveDone: true, retranscribing: false, recTabUrl: '' });

  const newState = await writeState({
    ...DEFAULT_STATE,
    status: 'processing',
    detail: '正在讀取音檔…'
  });
  return { success: true, state: newState };
}

async function handleRetry() {
  const state = await readStateRaw();
  if (state.status !== 'error' || !state.canRetry) {
    return { success: false, error: '目前沒有可重試的項目。', state };
  }
  if (!(await offscreenExists())) {
    const s = await writeState({
      status: 'error',
      error: '錄音資料已不在（瀏覽器可能重新啟動過），無法重試。',
      canRetry: false
    });
    return { success: false, error: s.error, state: s };
  }

  // 重新讀設定：使用者可能剛改好 API Key 或模型
  const settings = await chrome.storage.local.get(['apiKey', 'modelName', 'transcribeMode']);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'retry',
      settings: {
        apiKey: settings.apiKey,
        model: settings.modelName || DEFAULT_MODEL,
        mode: settings.transcribeMode || DEFAULT_TRANSCRIBE_MODE
      }
    });
  } catch (e) { /* result 保持 null */ }

  if (!result || !result.success) {
    return { success: false, error: (result && result.error) || '重試失敗。', state };
  }
  // 加狀態守衛：極端情況下結果可能已經送達（done），不要蓋回 processing
  const s = await mutateState(cur => cur.status === 'error'
    ? { status: 'processing', detail: '重新處理中…', error: null }
    : null
  );
  return { success: true, state: s };
}

/**
 * 用留著的音訊重跑一次轉錄。
 * 條件與上次相同（temperature 0.1），實務上只有換過模型／API Key 才有意義——
 * 這點在 popup 的說明文字裡要講清楚，不然使用者會白白燒額度。
 */
async function handleRetranscribe() {
  const state = await reconcileState();
  if (state.status === 'recording' || state.status === 'processing') {
    return { success: false, error: '目前正在錄音或處理中，請等它完成。', state };
  }
  if (!state.audioKept || !(await offscreenExists())) {
    const s = await mutateState(cur => cur.audioKept ? { audioKept: false } : null);
    return {
      success: false,
      error: '錄音資料已經不在了（可能已清除，或瀏覽器重新啟動過），無法重新轉譯。',
      state: s
    };
  }

  const settings = await chrome.storage.local.get(['apiKey', 'modelName', 'transcribeMode']);
  if (!settings.apiKey) {
    return { success: false, error: '請先在「設定」中輸入 Gemini API Key。', state };
  }
  LogLib.info('重新轉譯指令');

  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'retranscribe',
      settings: {
        apiKey: settings.apiKey,
        model: settings.modelName || DEFAULT_MODEL,
        mode: settings.transcribeMode || DEFAULT_TRANSCRIBE_MODE
      }
    });
  } catch (e) { /* result 保持 null */ }

  if (!result || !result.success) {
    return { success: false, error: (result && result.error) || '重新轉譯失敗。', state };
  }

  // 讓 onPipelineDone 知道這是同一場的重跑，該取代歷史而不是新增一筆
  await chrome.storage.session.set({ retranscribing: true });

  const s = await writeState({
    status: 'processing',
    detail: '重新轉譯中…',
    transcript: null,
    versions: null,
    warnings: [],
    error: null,
    canRetry: false,
    recordOnly: false   // 「只錄音」錄下來的，事後補做逐字稿就不再是只錄音了
  });
  return { success: true, state: s };
}

/**
 * 清除留著的音訊（使用者確認逐字稿沒問題了）。
 * 檢查與清除都在同一次 mutateState 內原子完成，避免和「開始下一場」互相踩到。
 */
async function handleDiscardAudio() {
  let rejection = null;
  const s = await mutateState(async (state) => {
    if (!state.audioKept) {
      rejection = '目前沒有保留中的錄音。';
      return null;
    }
    if (state.status === 'recording' || state.status === 'processing') {
      rejection = '目前正在錄音或處理中，不能清除。';
      return null;
    }
    if ((await countLiveDownloads()) > 0) {
      rejection = '錄音檔還在下載中，請等下載完成再清除。';
      return null;
    }
    try {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'discard-audio' });
    } catch (e) { /* offscreen 已經不在，那本來就等於清掉了 */ }
    await closeOffscreen();
    LogLib.info('使用者清除保留的錄音');
    return { audioKept: false };
  });

  if (rejection) return { success: false, error: rejection, state: s };
  return { success: true, state: s };
}

async function handleDiscard() {
  // 檢查與清除放在同一次 mutateState 內原子完成：
  // 只有「錯誤」狀態才能放棄——錄音中/處理中絕對不能一鍵銷毀
  let rejection = null;
  const s = await mutateState(async (state) => {
    if (state.status !== 'error') {
      rejection = state.status === 'recording' || state.status === 'processing'
        ? '目前正在錄音或處理中，不能放棄。'
        : '目前沒有可放棄的項目。';
      return null;
    }
    if ((await countLiveDownloads()) > 0) {
      rejection = '錄音檔還在下載中，請等下載完成再放棄。';
      return null;
    }
    await closeOffscreen();
    return { ...DEFAULT_STATE };
  });

  if (rejection) return { success: false, error: rejection, state: s };
  return { success: true, state: s };
}

// ------------------------------------------------------------
// 錄音檔下載（音訊在 offscreen，blob URL 由它建立、下載完才 revoke）
// ------------------------------------------------------------

async function handleDownloadRecording() {
  if (!(await offscreenExists())) {
    return { success: false, error: '錄音資料已不在，無法下載。' };
  }
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'prepare-download' });
  } catch (e) { /* result 保持 null */ }
  if (!result || !result.success) {
    return { success: false, error: (result && result.error) || '準備下載失敗。' };
  }

  const ids = [];
  for (const f of result.files) {
    try {
      const id = await chrome.downloads.download({ url: f.url, filename: f.filename });
      ids.push(id);
    } catch (e) { /* 單檔失敗不擋其他檔 */ }
  }
  if (ids.length === 0) {
    return { success: false, error: '下載啟動失敗。' };
  }

  await serialized(async () => {
    const saved = await chrome.storage.session.get(['pendingDownloads']);
    await chrome.storage.session.set({
      pendingDownloads: [...(saved.pendingDownloads || []), ...ids]
    });
    // handoffLink 在「存檔的當下」就定下來：等下載結束才讀 recTabUrl 的話，
    // 使用者已經開始錄下一場，交出去的會是下一場的網址
    const h = await chrome.storage.session.get(['handoffIds', 'recTabUrl']);
    await chrome.storage.session.set({
      handoffIds: [...(h.handoffIds || []), ...ids],
      handoffLink: h.recTabUrl || ''
    });
  });
  return { success: true, count: ids.length };
}

// ------------------------------------------------------------
// 交給本機的逐字稿程式（選用）
// 錄音檔「存好」的那一刻，用 Chrome 原生訊息叫這台電腦上的程式去轉。
// 只在使用者於設定勾了選項、而且那支程式有登記時才會發生；
// 沒裝的電腦上 sendNativeMessage 直接失敗，設定裡那組選項也不會顯示。
// ------------------------------------------------------------

// 跟 popup.js 的 HANDOFF_HOST 是同一個名字，改動要同步
const HANDOFF_HOST = 'com.aimeeting.transcribe';

/**
 * 這一批下載全部結束後呼叫（呼叫端都在序列化佇列內，這裡只碰 storage）。
 * 先清掉 handoffIds 再交出去：onChanged 與 countLiveDownloads 兩條路都會走到這裡，
 * 不先清就會同一批交兩次。
 */
async function flushHandoff() {
  const saved = await chrome.storage.session.get(['handoffIds', 'handoffLink']);
  const ids = saved.handoffIds || [];
  if (ids.length === 0) return;
  await chrome.storage.session.set({ handoffIds: [], handoffLink: '' });
  handoffToLocal(ids, saved.handoffLink || '');   // 不 await：啟動本機程式要一兩秒，不能卡住狀態佇列
}

/**
 * @param {number[]} ids 這一批下載的編號
 * @param {string} link 這一場錄的那個分頁的網址（匯入的音檔沒有，給空字串）。
 *   本機程式拿它認這場會是哪個案子的（同一個會議連結在哪個案子的聊天紀錄裡出現過）。
 *   只交給這台電腦的程式：不送 Gemini、不進除錯記錄。
 */
async function handoffToLocal(ids, link) {
  try {
    const opt = await chrome.storage.local.get(['handoffLocal', 'handoffGemini']);
    if (!opt.handoffLocal && !opt.handoffGemini) return;

    // 只交「真的存好」的檔：被取消或中斷的檔是殘缺的，轉了也是錯的
    const files = [];
    for (const id of ids) {
      try {
        const [item] = await chrome.downloads.search({ id });
        if (item && item.state === 'complete' && item.filename) files.push(item.filename);
      } catch (e) { /* 查不到就不交 */ }
    }
    if (files.length === 0) return;

    let reply = null;
    try {
      reply = await chrome.runtime.sendNativeMessage(HANDOFF_HOST, {
        action: 'transcribe',
        files,
        local: !!opt.handoffLocal,
        gemini: !!opt.handoffGemini,
        link: link || ''
      });
    } catch (e) {
      reply = { ok: false, message: '叫不到這台電腦的逐字稿程式（' + e.message + '）。錄音檔已經存好，可以之後再轉。' };
    }
    const ok = !!(reply && reply.ok);
    const message = (reply && reply.message) || (ok ? '已交給本機的逐字稿程式。' : '本機的逐字稿程式沒有回應。');
    // 記錄只留結果與檔案數：檔名可能帶會議資訊，不進除錯記錄
    LogLib[ok ? 'info' : 'warn'](`交給本機逐字稿程式：${ok ? '已啟動' : '沒啟動'}（${files.length} 個檔）`);
    await chrome.storage.local.set({ lastHandoff: { at: Date.now(), ok, message } });
  } catch (e) {
    LogLib.warn('交給本機逐字稿程式發生例外：' + e.message);
  }
}

/**
 * 「錄音結束就先保存錄音檔」選項（設定裡的勾選框）：自動把兩軌存成 WAV。
 * 呼叫兩次：錄音一結束、轉錄開始前先存一次（offscreen 的 auto-save-recording）；
 * 轉錄完成時再呼叫一次當作補救，前一次成功過就直接跳過。
 * 失敗一律降級成警告，不能因為存檔失敗把整場變成錯誤狀態。
 * autoSaveDone 去重：兩次呼叫、加上完成訊息可能因 ack 沒送達而被 offscreen 重送，
 * 都不可以再下載一份。
 * @param {boolean} force 「只錄音」模式用：那場的產出就是錄音檔本身，
 *   不管有沒有勾選項都要存，不然使用者等於什麼都沒拿到。
 */
async function maybeAutoSaveRecording(warnings, force) {
  try {
    const opt = await chrome.storage.local.get(['saveRecording']);
    if (!opt.saveRecording && !force) return;

    const flag = await chrome.storage.session.get(['autoSaveDone']);
    if (flag.autoSaveDone) return;

    const result = await handleDownloadRecording();
    if (result.success) {
      await chrome.storage.session.set({ autoSaveDone: true });
      LogLib.info(`自動保存錄音檔：${result.count} 個檔案開始下載`);
    } else {
      // 訊息不能寫「逐字稿不受影響」：只錄音模式下，錄音檔就是全部的產出
      LogLib.warn('自動保存錄音檔失敗：' + result.error);
      warnings.push(`錄音檔自動保存失敗（${result.error}），請按下面的「⬇ 下載錄音檔」再存一次。`);
    }
  } catch (e) {
    LogLib.warn('自動保存錄音檔發生例外：' + e.message);
    warnings.push('錄音檔自動保存失敗，請按下面的「⬇ 下載錄音檔」再存一次。');
  }
}

/**
 * 真正還在下載中的檔案數（順便把已結束的 id 清掉）。
 * 不能只信 pendingDownloads：SW 被回收時 onChanged 有機會整個漏掉，
 * 留下永遠清不掉的殘留 id——那會卡住「放棄」，也會讓 offscreen 一直不關、
 * 白白佔著幾百 MB 記憶體。所以每次都跟 downloads API 對帳。
 * 呼叫端都在序列化佇列內，這裡只碰 storage、不再排隊（會死鎖）。
 */
async function countLiveDownloads() {
  const saved = await chrome.storage.session.get(['pendingDownloads']);
  const ids = saved.pendingDownloads || [];
  if (ids.length === 0) return 0;

  const alive = [];
  for (const id of ids) {
    try {
      const [item] = await chrome.downloads.search({ id });
      if (item && item.state === 'in_progress') alive.push(id);
    } catch (e) { /* 查不到就當作已結束 */ }
  }
  if (alive.length !== ids.length) {
    await chrome.storage.session.set({ pendingDownloads: alive });
    if (alive.length === 0) {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke-download' }).catch(() => {});
      await flushHandoff();   // onChanged 漏掉的那一批，在這裡補交
    }
  }
  return alive.length;
}

// 下載全部結束後，通知 offscreen 釋放 blob URL（太早釋放會讓下載中斷）
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) {
    return;
  }
  // 讀-改-寫走序列化佇列：兩個檔案幾乎同時完成也不會互相蓋寫
  serialized(async () => {
    const saved = await chrome.storage.session.get(['pendingDownloads']);
    const before = saved.pendingDownloads || [];
    if (!before.includes(delta.id)) return;
    const pending = before.filter(id => id !== delta.id);
    await chrome.storage.session.set({ pendingDownloads: pending });
    if (pending.length === 0) {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke-download' }).catch(() => {});
      await flushHandoff();
    }
  });
});

// ------------------------------------------------------------
// 管線完成／失敗
// ------------------------------------------------------------

async function onPipelineDone({ transcript, versions, warnings, durationSec, recordOnly }) {
  const finalWarnings = [...(warnings || [])];

  // 正常情況錄音一結束就存過了（autoSaveDone），這裡直接跳過；
  // 那一次失敗或沒送達，這裡補存，再失敗才寫進警告。
  await maybeAutoSaveRecording(finalWarnings, !!recordOnly);

  // 寫入歷史（storage.local：關瀏覽器也不會消失）
  try {
    const flag = await chrome.storage.session.get(['retranscribing']);
    const saved = await chrome.storage.local.get(['history', 'modelName']);
    const history = saved.history || [];
    const entry = {
      id: Date.now(),
      date: new Date().toISOString(),
      durationSec: durationSec || 0,
      model: saved.modelName || DEFAULT_MODEL,
      transcript,
      versions: versions || null,
      warnings: finalWarnings
    };

    if (flag.retranscribing && history.length > 0) {
      // 重轉的是「同一場」會議：取代那一筆，不然重跑兩三次就把 10 筆歷史吃光
      history[0] = entry;
      await chrome.storage.local.set({ history });
      await chrome.storage.session.set({ retranscribing: false });
    } else if (!(history[0] && history[0].transcript === transcript)) {
      // 防重複：完成訊息可能因 ack 沒送達而被 offscreen 重送
      history.unshift(entry);
      await chrome.storage.local.set({ history: history.slice(0, HISTORY_LIMIT) });
    }
  } catch (e) {
    finalWarnings.push('逐字稿寫入歷史紀錄失敗，請立刻複製保存。');
  }

  await writeState({
    status: 'done',
    transcript,
    versions: versions || null,
    warnings: finalWarnings,
    durationSec: durationSec || 0,
    detail: null,
    warning: null,
    startTime: null,
    error: null,
    canRetry: false,
    // 音訊留在 offscreen 等使用者確認：不滿意可以重新轉譯，滿意再按「清除錄音」
    audioKept: true
  });
}

async function onPipelineError({ error, canRetry }) {
  await mutateState(s => s.status === 'done'
    ? null // 結果已成功送達的話，晚到的錯誤不要蓋掉它
    : {
        status: 'error',
        error,
        canRetry: !!canRetry,
        detail: null,
        warning: null,
        startTime: null
      }
  );
  // canRetry 時「不能」關 offscreen——錄音資料還在裡面等重試/下載
  if (!canRetry) {
    await closeOffscreen();
  }
}
