// ============================================================
// popup.js — V4 彈出視窗 UI
// ============================================================
// 狀態一律以 background 的回覆為準（background 存在 storage.session，
// 就算 service worker 被回收、popup 關掉再開，狀態也不會消失）。
// ============================================================

// 跟 background.js 的同名常數是同一個值，改動要同步
const DEFAULT_MODEL = 'gemini-4-hydrogen';
const DEFAULT_TRANSCRIBE_MODE = 'both';

LogLib.init('popup', entries =>
  chrome.runtime.sendMessage({ target: 'background', type: 'debug-log', entries }).catch(() => {})
);

const el = {
  // 設定
  apiKey: document.getElementById('apiKey'),
  exportLogBtn: document.getElementById('exportLogBtn'),
  modelName: document.getElementById('modelName'),
  transcribeMode: document.getElementById('transcribeMode'),
  refreshModelsBtn: document.getElementById('refreshModelsBtn'),
  micSelect: document.getElementById('micSelect'),
  micTestBtn: document.getElementById('micTestBtn'),
  levelBar: document.getElementById('levelBar'),
  saveRecording: document.getElementById('saveRecording'),
  recordOnly: document.getElementById('recordOnly'),
  handoffGroup: document.getElementById('handoffGroup'),
  handoffLocal: document.getElementById('handoffLocal'),
  handoffGemini: document.getElementById('handoffGemini'),
  handoffStatus: document.getElementById('handoffStatus'),
  saveBtn: document.getElementById('saveBtn'),
  saveFeedback: document.getElementById('saveFeedback'),
  settingsToggle: document.getElementById('settingsToggle'),
  settingsBody: document.getElementById('settingsBody'),

  // 錄音
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  timer: document.getElementById('timer'),
  sourceRow: document.getElementById('sourceRow'),
  sourceLabel: document.getElementById('sourceLabel'),
  sourceName: document.getElementById('sourceName'),
  recordOnlyBadge: document.getElementById('recordOnlyBadge'),
  startBtn: document.getElementById('startBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  stopBtn: document.getElementById('stopBtn'),
  importBtn: document.getElementById('importBtn'),
  recWarning: document.getElementById('recWarning'),
  recWarningText: document.getElementById('recWarningText'),
  micPermBanner: document.getElementById('micPermBanner'),
  micPermText: document.getElementById('micPermText'),
  micPermBtn: document.getElementById('micPermBtn'),

  // 處理中
  processingSection: document.getElementById('processingSection'),
  processingText: document.getElementById('processingText'),

  // 逐字稿
  transcriptSection: document.getElementById('transcriptSection'),
  transcriptTitle: document.getElementById('transcriptTitle'),
  transcriptContent: document.getElementById('transcriptContent'),
  versionTabs: document.getElementById('versionTabs'),
  warnList: document.getElementById('warnList'),
  copyBtn: document.getElementById('copyBtn'),
  downloadTxtBtn: document.getElementById('downloadTxtBtn'),
  copyFeedback: document.getElementById('copyFeedback'),

  // 錄音保留（完成後可重新轉譯）
  audioKeptBox: document.getElementById('audioKeptBox'),
  audioKeptTitle: document.getElementById('audioKeptTitle'),
  retranscribeBtn: document.getElementById('retranscribeBtn'),
  downloadAudioBtn: document.getElementById('downloadAudioBtn'),
  discardAudioBtn: document.getElementById('discardAudioBtn'),
  audioFeedback: document.getElementById('audioFeedback'),

  // 歷史
  historyToggle: document.getElementById('historyToggle'),
  historyBody: document.getElementById('historyBody'),
  historyList: document.getElementById('historyList'),
  historyEmpty: document.getElementById('historyEmpty'),

  // 錯誤
  errorSection: document.getElementById('errorSection'),
  errorText: document.getElementById('errorText'),
  permissionHelpBtn: document.getElementById('permissionHelpBtn'),
  retryBtn: document.getElementById('retryBtn'),
  downloadRecBtn: document.getElementById('downloadRecBtn'),
  dismissError: document.getElementById('dismissError'),
  downloadFeedback: document.getElementById('downloadFeedback')
};

let timerInterval = null;
let recordingStartTime = null;
let recordingPaused = false;      // 目前是暫停中（status 仍是 recording）
let recordingPausedAt = null;     // 這次暫停的開始時間（計時器停在這一刻）
let recordingPausedMs = 0;        // 本場累計暫停毫秒
let micTest = null;               // { stream, ctx, raf }
let viewingText = '';             // 目前顯示中的逐字稿（複製/下載用；兩個版本時是選中的那一份）
let viewingVersions = null;       // 兩個版本時：[{ key, name, text }]
let viewingVersionIdx = 0;        // 兩個版本時選中第幾份
let viewingDate = new Date();
let dismissArmed = false;
let dismissTimer = null;
let localErrorActive = false;     // 目前顯示的是「本地錯誤」（非 background 的錯誤狀態）
let viewingHistory = false;       // 目前逐字稿區塊顯示的是歷史紀錄（狀態更新不可以把它收掉）
let micPermission = 'unknown';    // granted | prompt | denied | unknown（查不到就不擋人）
let audioKept = false;            // 這場的錄音還留在記憶體（可重新轉譯）
let keptDurationSec = 0;

/** 重新向 background 要一次狀態並渲染 */
async function refreshState() {
  try {
    const r = await chrome.runtime.sendMessage({ target: 'background', action: 'getState' });
    if (r && r.state) updateUI(r.state);
  } catch (e) { /* ignore */ }
}

// ============================================================
// 初始化
// ============================================================

document.addEventListener('DOMContentLoaded', async () => {
  const settings = await chrome.storage.local.get(
    ['apiKey', 'modelName', 'micDeviceId', 'saveRecording', 'recordOnly', 'transcribeMode']
  );
  if (settings.apiKey) el.apiKey.value = settings.apiKey;
  el.transcribeMode.value = settings.transcribeMode || DEFAULT_TRANSCRIBE_MODE;
  await fillModelOptions(settings.modelName, false);
  await renderQuotaPanel();
  el.saveRecording.checked = !!settings.saveRecording;
  el.recordOnly.checked = !!settings.recordOnly;

  await readCurrentTab();
  await refreshMicList(settings.micDeviceId || '');
  await refreshMicPermission();
  await renderHistory();
  bindEvents();
  initHandoff();   // 不 await：要啟動本機程式才問得到，不能讓它拖慢整個視窗

  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'getState' });
    if (response && response.state) updateUI(response.state);
  } catch (e) {
    console.warn('無法取得背景狀態:', e);
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.target === 'popup' && message.type === 'stateUpdate' && message.state) {
    updateUI(message.state);
    if (message.state.status === 'done') renderHistory();
  }
});

// ============================================================
// 事件綁定
// ============================================================

function bindEvents() {
  el.settingsToggle.addEventListener('click', () => toggleSection(el.settingsToggle, el.settingsBody));
  el.historyToggle.addEventListener('click', () => toggleSection(el.historyToggle, el.historyBody));

  el.saveBtn.addEventListener('click', async () => {
    await chrome.storage.local.set({
      apiKey: el.apiKey.value.trim(),
      modelName: el.modelName.value || DEFAULT_MODEL,
      transcribeMode: el.transcribeMode.value || DEFAULT_TRANSCRIBE_MODE,
      micDeviceId: el.micSelect.value || '',
      saveRecording: el.saveRecording.checked,
      recordOnly: el.recordOnly.checked
    });
    showFeedback(el.saveFeedback);
  });

  // 轉法在錄音結束才用到，選了就存：忘了按「儲存設定」會整場照舊的轉法轉
  el.transcribeMode.addEventListener('change', async () => {
    await chrome.storage.local.set({ transcribeMode: el.transcribeMode.value || DEFAULT_TRANSCRIBE_MODE });
    showFeedback(el.saveFeedback);
  });

  // 同上：這個選項也是「開始錄音前」就決定的，忘了按儲存的代價是整場白錄
  el.recordOnly.addEventListener('change', async () => {
    await chrome.storage.local.set({ recordOnly: el.recordOnly.checked });
    renderRecordOnlyBadge(el.recordOnly.checked);
    showFeedback(el.saveFeedback);
  });

  // 勾選當下就存檔：這個選項在「錄音結束後」才生效，
  // 忘了按「儲存設定」就整場錄音白勾，代價太大
  el.saveRecording.addEventListener('change', async () => {
    await chrome.storage.local.set({ saveRecording: el.saveRecording.checked });
    showFeedback(el.saveFeedback);
  });

  // 同上：錄音結束、檔案存好才生效，勾了就存
  for (const box of [el.handoffLocal, el.handoffGemini]) {
    box.addEventListener('change', async () => {
      await chrome.storage.local.set({
        handoffLocal: el.handoffLocal.checked,
        handoffGemini: el.handoffGemini.checked
      });
      showFeedback(el.saveFeedback);
    });
  }

  el.exportLogBtn.addEventListener('click', exportDebugLog);

  el.refreshModelsBtn.addEventListener('click', async () => {
    const { apiKey } = await chrome.storage.local.get(['apiKey']);
    if (!apiKey) {
      el.refreshModelsBtn.textContent = '⚠️ 請先填 API Key';
      setTimeout(() => { el.refreshModelsBtn.textContent = '🔄 重新偵測可用模型'; }, 2000);
      return;
    }
    el.refreshModelsBtn.disabled = true;
    el.refreshModelsBtn.textContent = '偵測中…';
    const list = await fillModelOptions(el.modelName.value, true);
    await renderQuotaPanel();
    el.refreshModelsBtn.textContent = `✓ 找到 ${list.length} 個可用模型`;
    setTimeout(() => {
      el.refreshModelsBtn.textContent = '🔄 重新偵測可用模型';
      el.refreshModelsBtn.disabled = false;
    }, 2500);
  });
  el.micTestBtn.addEventListener('click', toggleMicTest);
  el.importBtn.addEventListener('click', openImportPage);
  el.startBtn.addEventListener('click', handleStart);
  el.pauseBtn.addEventListener('click', handlePauseToggle);
  el.stopBtn.addEventListener('click', handleStop);
  el.copyBtn.addEventListener('click', handleCopy);
  el.downloadTxtBtn.addEventListener('click', handleDownloadTxt);
  el.retranscribeBtn.addEventListener('click', handleRetranscribe);
  el.downloadAudioBtn.addEventListener('click', handleDownloadKeptAudio);
  el.discardAudioBtn.addEventListener('click', handleDiscardAudio);
  el.retryBtn.addEventListener('click', handleRetry);
  el.downloadRecBtn.addEventListener('click', handleDownloadRec);
  el.dismissError.addEventListener('click', handleDismiss);
  el.permissionHelpBtn.addEventListener('click', openPermissionPage);
  el.micPermBtn.addEventListener('click', openPermissionPage);
}

function toggleSection(toggle, body) {
  body.classList.toggle('collapsed');
  toggle.querySelector('.chevron').classList.toggle('rotated');
}

/**
 * 填模型選單。
 *
 * 清單不再寫死——寫死的版本會被 Google 停用（2.5 系列就是這樣消失的），
 * 而 -latest 別名又會被偷偷改指向（2026-08-13 的災情）。改成用 models.list
 * 動態取得，快取一天。這裡只讀快取，不主動打 API；要更新按「重新偵測」。
 */
async function fillModelOptions(preferred, forceRefresh) {
  let list;
  try {
    const { apiKey } = await chrome.storage.local.get(['apiKey']);
    list = await QuotaLib.getModelList(apiKey || '', !!forceRefresh);
  } catch (e) {
    list = QuotaLib.FALLBACK_MODELS.slice();
  }

  el.modelName.innerHTML = '';
  list.forEach((m, i) => {
    const opt = document.createElement('option');
    opt.value = m;
    const rpm = QuotaLib.defaultRpm(m);
    const tag = i === 0 ? '（最新）' : (rpm >= 15 ? '（額度最寬）' : '');
    opt.textContent = `${QuotaLib.displayName(m)}${tag}`;
    el.modelName.appendChild(opt);
  });

  setModelValue(preferred);
  return list;
}

/**
 * 套用已存的模型設定。
 * 不在選單裡的值（舊版帶過來的、或手動改過 storage 的）要補一個選項——
 * 否則 select 會靜默變成第一項，使用者按下「儲存設定」就把設定改掉了。
 */
function setModelValue(value) {
  const v = (value || '').trim() || DEFAULT_MODEL;
  if (!Array.from(el.modelName.options).some(o => o.value === v)) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = `目前設定：${v}`;
    el.modelName.appendChild(opt);
  }
  el.modelName.value = v;
}

/** 額度面板：每個模型這分鐘用了幾次、今天用了幾次、有沒有在冷卻 */
async function renderQuotaPanel() {
  const panel = document.getElementById('quotaPanel');
  if (!panel) return;

  let rows = [];
  try {
    const list = await QuotaLib.getModelList('', false);
    // 版本一的 transcribe-1 不在輪替清單裡，額度另外列在最前面
    rows = await QuotaLib.getSummary([QuotaLib.STT_MODEL, ...list.filter(m => m !== QuotaLib.STT_MODEL)]);
  } catch (e) { /* 讀不到就顯示空狀態 */ }

  const used = rows.filter(r => r.todayUsed > 0 || r.cooldownMs > 0);
  if (!used.length) {
    panel.innerHTML = '<div class="hint">尚無紀錄。轉譯過一次之後這裡就會顯示各模型的用量。</div>';
    return;
  }

  panel.innerHTML = '';
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'quota-row';

    const name = document.createElement('span');
    name.className = 'quota-name';
    name.innerHTML = (r.isLastGood ? '<span class="star">★</span> ' : '')
      + QuotaLib.displayName(r.model);

    const num = document.createElement('span');
    num.className = 'quota-num';
    const rpd = r.rpdObserved ? `／今日 ${r.todayUsed}/${r.rpdObserved}` : `／今日 ${r.todayUsed}`;
    num.textContent = `本分鐘 ${r.rpmUsed}/${r.rpmLimit}${rpd}`;

    const badge = document.createElement('span');
    if (r.cooldownMs > 0) {
      badge.className = 'quota-badge cool';
      badge.textContent = `冷卻 ${Math.ceil(r.cooldownMs / 60000)} 分`;
    } else if (r.rpdObserved && r.todayUsed >= r.rpdObserved) {
      badge.className = 'quota-badge cool';
      badge.textContent = '額度滿';
    } else {
      badge.className = 'quota-badge ok';
      badge.textContent = '可用';
    }

    row.appendChild(name);
    row.appendChild(num);
    row.appendChild(badge);
    panel.appendChild(row);
  }
}

// ============================================================
// 錄哪個分頁
// ============================================================
// 開放錄任何分頁之後，「錄錯分頁」變成最容易犯的錯（停在筆記分頁按下去，
// 整場只錄到自己）。所以按下去之前就把分頁名字寫在按鈕上方，
// 錄音中顯示的則是「當初真的被錄的那個分頁」（存在狀態裡）。
// ============================================================

let currentTabTitle = '';

async function readCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabTitle = (tab && (tab.title || tab.url)) || '';
  } catch (e) {
    currentTabTitle = '';
  }
}

function renderSource(state) {
  // 處理中沒有「分頁」的概念（音訊已經在記憶體裡了），收起來免得誤導
  if (state.status === 'processing') {
    el.sourceRow.classList.add('hidden');
    return;
  }
  el.sourceRow.classList.remove('hidden');

  if (state.status === 'recording') {
    el.sourceLabel.textContent = state.paused ? '暫停中，來源' : '正在錄';
    el.sourceName.textContent = state.source || '（不明的分頁）';
    renderRecordOnlyBadge(state.recordOnly);
  } else {
    el.sourceLabel.textContent = '即將錄製';
    el.sourceName.textContent = currentTabTitle || '（找不到分頁）';
    renderRecordOnlyBadge(el.recordOnly.checked);
  }
}

function renderRecordOnlyBadge(on) {
  el.recordOnlyBadge.classList.toggle('hidden', !on);
}

/** 匯入音檔要開檔案選擇視窗，popup 一失焦就關了——跟麥克風授權一樣走獨立分頁 */
function openImportPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('import.html') });
}

// ============================================================
// 除錯記錄匯出（跨機器測試時把記錄檔帶回來查）
// ============================================================

async function exportDebugLog() {
  const pad2 = n => String(n).padStart(2, '0');
  const saved = await chrome.storage.local.get(['debugLog', 'modelName']);
  const log = saved.debugLog || [];
  const mf = chrome.runtime.getManifest();

  const lines = [
    `# ${mf.name} v${mf.version} 除錯記錄`,
    `# 匯出時間：${new Date().toLocaleString('zh-TW')}｜模型設定：${saved.modelName || DEFAULT_MODEL}`,
    `# ${navigator.userAgent}`,
    ''
  ];
  for (const e of log) {
    const d = new Date(e.t);
    const ts = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
      + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    lines.push(`${ts} [${e.s}] ${e.l.toUpperCase()} ${e.m}`);
  }
  if (log.length === 0) lines.push('（目前沒有任何記錄）');

  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  chrome.downloads.download({
    url: 'data:text/plain;charset=utf-8,' + encodeURIComponent('﻿' + lines.join('\n')),
    filename: `AImeeting除錯記錄_${stamp}.txt`
  });
}

// ============================================================
// 麥克風權限預檢
// ============================================================
// popup 裡「跳不出」麥克風授權對話框（小視窗一失焦就關閉，對話框還沒回應
// 就被連帶關掉），所以權限不在時 getUserMedia 只會直接丟 NotAllowedError。
// 等使用者按下去才發現太晚——尤其重新載入擴充功能後授權常會被清掉。
// 開啟 popup 就先查一次，缺權限直接在錄音卡片上掛橫幅與授權按鈕。
// ============================================================

async function refreshMicPermission() {
  let state = 'unknown';
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const status = await navigator.permissions.query({ name: 'microphone' });
      state = status.state;
      // 使用者在授權頁按下允許時，還開著的 popup 要即時把橫幅收掉
      status.onchange = () => renderMicPermission(status.state);
    }
  } catch (e) {
    // 查詢失敗（舊版 Chrome 不認 microphone）：一律當作不明，不誤報也不擋人
    state = 'unknown';
  }
  renderMicPermission(state);
}

function renderMicPermission(state) {
  micPermission = state;
  const missing = state === 'prompt' || state === 'denied';
  el.micPermBanner.classList.toggle('hidden', !missing);
  if (!missing) return;

  el.micPermText.textContent = state === 'denied'
    ? '麥克風被封鎖了，現在錄音只會錄到其他人的聲音。按右邊「授權」開啟授權頁，'
      + '照頁面指示把麥克風改成「允許」。'
    : '還沒授權麥克風，現在錄音只會錄到其他人的聲音。按右邊「授權」完成授權'
      + '（這個小視窗裡跳不出授權框，一定要用授權頁）。';
  if (state === 'denied') LogLib.warn('麥克風權限預檢：已被封鎖');
  else LogLib.warn('麥克風權限預檢：尚未授權');
}

function openPermissionPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
}

// ============================================================
// 麥克風清單與測試
// ============================================================

async function refreshMicList(selectedId) {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter(d => d.kind === 'audioinput');
    el.micSelect.innerHTML = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = '系統預設';
    el.micSelect.appendChild(defaultOpt);

    let hasLabels = false;
    for (const m of mics) {
      if (!m.deviceId || m.deviceId === 'default') continue;
      const opt = document.createElement('option');
      opt.value = m.deviceId;
      opt.textContent = m.label || '（未命名裝置）';
      if (m.label) hasLabels = true;
      el.micSelect.appendChild(opt);
    }

    if (!hasLabels && mics.length > 0) {
      defaultOpt.textContent = '系統預設（按「測試收音」授權後可看到裝置名稱）';
    }
    if (selectedId) el.micSelect.value = selectedId;
    if (el.micSelect.value !== selectedId) el.micSelect.value = '';
  } catch (e) {
    console.warn('列舉麥克風失敗:', e);
  }
}

async function toggleMicTest() {
  if (micTest) { stopMicTest(); return; }

  const deviceId = el.micSelect.value;
  try {
    // 用 exact：測試的必須「正是」正式錄音會用的那支麥克風
    const constraints = deviceId ? { audio: { deviceId: { exact: deviceId } } } : { audio: true };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);

    const buf = new Uint8Array(analyser.fftSize);
    micTest = { stream, ctx, raf: null };
    el.micTestBtn.textContent = '⏹ 停止測試';

    const loop = () => {
      if (!micTest) return;
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const dev = Math.abs(buf[i] - 128);
        if (dev > peak) peak = dev;
      }
      el.levelBar.style.width = Math.min(100, Math.round(peak / 128 * 300)) + '%';
      micTest.raf = requestAnimationFrame(loop);
    };
    loop();

    // 已取得權限，重新整理清單以顯示裝置名稱
    await refreshMicList(el.micSelect.value);
    await refreshMicPermission();
  } catch (e) {
    await refreshMicPermission();
    if (e.name === 'NotAllowedError') {
      showLocalError('麥克風權限被拒絕。請按下面的「開啟麥克風授權頁」，在該頁面允許使用麥克風。', { permissionHelp: true });
    } else if (e.name === 'OverconstrainedError' || e.name === 'NotFoundError') {
      showLocalError('找不到選擇的麥克風，它可能已中斷連線。請重新選擇後再測一次。');
    } else {
      showLocalError('無法開啟麥克風：' + e.message);
    }
  }
}

function stopMicTest() {
  if (!micTest) return;
  if (micTest.raf) cancelAnimationFrame(micTest.raf);
  micTest.stream.getTracks().forEach(t => t.stop());
  micTest.ctx.close().catch(() => {});
  micTest = null;
  el.micTestBtn.textContent = '🎤 測試收音';
  el.levelBar.style.width = '0%';
}

// ============================================================
// 錄音控制
// ============================================================

async function handleStart() {
  // 第一時間就鎖住按鈕，杜絕快速雙擊送出兩個啟動指令
  if (el.startBtn.disabled) return;
  el.startBtn.disabled = true;
  stopMicTest();

  try {
    const settings = await chrome.storage.local.get(['apiKey']);
    if (!settings.apiKey) {
      el.startBtn.disabled = false;
      showLocalError('請先在「設定」中輸入 Gemini API Key。');
      return;
    }

    // 先確認麥克風權限（需要使用者手勢才能跳出授權泡泡）
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
    } catch (err) {
      el.startBtn.disabled = false;
      await refreshMicPermission();   // 順便把錄音卡片上的權限橫幅點亮
      showLocalError(
        micPermission === 'denied'
          ? '麥克風被封鎖了。請按下面的「開啟麥克風授權頁」，在該頁依指示把麥克風改成「允許」後再試一次。'
          : '麥克風權限尚未允許。請按下面的「開啟麥克風授權頁」完成授權後再試一次。',
        { permissionHelp: true }
      );
      return;
    }

    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'startRecording' });
    if (response && response.success) {
      updateUI(response.state);
    } else {
      // 有回傳狀態就以狀態渲染（error 狀態會帶出重試/下載按鈕），
      // 沒有的話用本地錯誤顯示，不去動 background 的狀態
      if (response && response.state && response.state.status === 'error') {
        updateUI(response.state);
        if (response.error) el.errorText.textContent = response.error;
      } else {
        if (response && response.state) updateUI(response.state);
        else el.startBtn.disabled = false;
        showLocalError((response && response.error) || '啟動錄音失敗。');
      }
    }
  } catch (err) {
    el.startBtn.disabled = false;
    showLocalError('與背景程式通訊失敗：' + err.message);
  }
}

/** 暫停／繼續錄音（同一顆按鈕，依目前狀態決定送哪個指令） */
async function handlePauseToggle() {
  if (el.pauseBtn.disabled) return;
  el.pauseBtn.disabled = true;
  const wantPause = !recordingPaused;

  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      action: wantPause ? 'pauseRecording' : 'resumeRecording'
    });
    // 先照 background 回來的狀態重畫（按鈕的可按與否由 updateUI 決定），
    // 失敗時再補上原因
    if (response && response.state) updateUI(response.state);
    else await refreshState();
    if (response && !response.success) {
      showLocalError(response.error || (wantPause ? '暫停失敗。' : '繼續錄音失敗。'));
    }
  } catch (err) {
    await refreshState();
    showLocalError('與背景程式通訊失敗：' + err.message);
  }
}

async function handleStop() {
  el.stopBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'stopRecording' });
    if (response && response.state) updateUI(response.state);
    else await refreshState();
  } catch (err) {
    await refreshState(); // 重新渲染（若仍在錄音，「結束」按鈕會恢復可按）
    showLocalError('停止錄音失敗：' + err.message);
  }
}

async function handleRetry() {
  el.retryBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'retryFailed' });
    if (response && response.success) {
      updateUI(response.state);
    } else {
      // 只更新錯誤文字，不重畫錯誤卡片——「重試／下載錄音檔」按鈕要留著
      el.errorText.textContent = (response && response.error) || '重試失敗。';
    }
  } finally {
    el.retryBtn.disabled = false;
  }
}

async function handleDownloadRec() {
  el.downloadRecBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'downloadRecording' });
    if (response && response.success) {
      showFeedback(el.downloadFeedback);
    } else {
      el.errorText.textContent = (response && response.error) || '下載失敗。';
    }
  } finally {
    el.downloadRecBtn.disabled = false;
  }
}

// ============================================================
// 保留的錄音：重新轉譯／下載／清除
// ============================================================

async function handleRetranscribe() {
  el.retranscribeBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background', action: 'retranscribe'
    });
    if (response && response.success) {
      // 剛才可能正在看歷史紀錄：重轉開始了，畫面要讓給「處理中」
      viewingHistory = false;
      updateUI(response.state);
    } else {
      if (response && response.state) updateUI(response.state);
      showLocalError((response && response.error) || '重新轉譯失敗。');
    }
  } catch (err) {
    showLocalError('與背景程式通訊失敗：' + err.message);
  } finally {
    el.retranscribeBtn.disabled = false;
  }
}

async function handleDownloadKeptAudio() {
  el.downloadAudioBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'downloadRecording' });
    if (response && response.success) {
      showFeedback(el.audioFeedback, '✓ 已開始下載，請看瀏覽器的下載清單');
    } else {
      showLocalError((response && response.error) || '下載失敗。');
    }
  } finally {
    el.downloadAudioBtn.disabled = false;
  }
}

async function handleDiscardAudio() {
  el.discardAudioBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ target: 'background', action: 'discardAudio' });
    if (response && response.success) {
      audioKept = false;
      el.audioKeptBox.classList.add('hidden');
    } else {
      if (response && response.state) updateUI(response.state);
      showLocalError((response && response.error) || '清除錄音失敗。');
    }
  } finally {
    el.discardAudioBtn.disabled = false;
  }
}

// 關閉錯誤訊息：
// - 「本地錯誤」（popup 自己顯示的訊息）：直接關掉，不動 background 的狀態
// - 「background 的錯誤狀態」：按兩次確認才放棄（會清掉還沒成功的錄音資料）
async function handleDismiss() {
  if (localErrorActive) {
    localErrorActive = false;
    el.errorSection.classList.add('hidden');
    el.dismissError.textContent = '✕ 放棄';
    await refreshState();
    return;
  }

  if (!dismissArmed) {
    dismissArmed = true;
    el.dismissError.textContent = '⚠ 再按一次確定放棄';
    dismissTimer = setTimeout(() => {
      dismissArmed = false;
      el.dismissError.textContent = '✕ 放棄';
    }, 4000);
    return;
  }
  clearTimeout(dismissTimer);
  dismissArmed = false;
  el.dismissError.textContent = '✕ 放棄';
  const response = await chrome.runtime.sendMessage({ target: 'background', action: 'discardError' });
  if (response && response.success) {
    updateUI(response.state);
  } else {
    // background 拒絕放棄（例如其實正在錄音/下載中）：顯示原因並依實況重畫
    if (response && response.state) updateUI(response.state);
    if (response && response.error) showLocalError(response.error);
  }
}

// ============================================================
// 複製與下載
// ============================================================

async function handleCopy() {
  try {
    await navigator.clipboard.writeText(viewingText);
    showFeedback(el.copyFeedback);
  } catch (err) {
    const range = document.createRange();
    range.selectNodeContents(el.transcriptContent);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand('copy');
    showFeedback(el.copyFeedback);
  }
}

function handleDownloadTxt() {
  if (!viewingText) return;
  const d = viewingDate;
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  // 兩個版本時檔名帶「版本一／版本二」，兩份下載下來才不會撞名
  const ver = viewingVersions ? (viewingVersions[viewingVersionIdx].key === 'stt' ? '_版本一' : '_版本二') : '';
  chrome.downloads.download({
    url: 'data:text/plain;charset=utf-8,' + encodeURIComponent('﻿' + viewingText),
    filename: `逐字稿_${stamp}${ver}.txt`
  });
}

// ============================================================
// 歷史紀錄
// ============================================================

async function renderHistory() {
  const saved = await chrome.storage.local.get(['history']);
  const history = saved.history || [];
  el.historyList.innerHTML = '';
  el.historyEmpty.classList.toggle('hidden', history.length > 0);

  for (const item of history) {
    const row = document.createElement('div');
    row.className = 'history-item';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const d = new Date(item.date);
    const dateStr = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const mins = Math.round((item.durationSec || 0) / 60);
    meta.innerHTML = `<span class="d"></span><br>會議長度約 ${mins} 分鐘`;
    meta.querySelector('.d').textContent = dateStr;

    const viewBtn = document.createElement('button');
    viewBtn.className = 'btn-icon';
    viewBtn.textContent = '檢視';
    viewBtn.addEventListener('click', () => {
      showTranscript(item.transcript, item.warnings || [], new Date(item.date), true, item.versions);
      // 逐字稿區塊排在歷史紀錄「上面」，不捲過去的話按了像沒反應
      el.transcriptSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    row.appendChild(meta);
    row.appendChild(viewBtn);
    el.historyList.appendChild(row);
  }
}

// ============================================================
// UI 更新
// ============================================================

function updateUI(state) {
  if (!state) return;

  audioKept = !!state.audioKept;
  keptDurationSec = state.durationSec || 0;
  recordingPaused = state.status === 'recording' && !!state.paused;

  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }

  // 暫停按鈕與計時器樣式先歸零，只有 recording 分支會再打開
  el.pauseBtn.disabled = true;
  el.pauseBtn.textContent = '⏸ 暫停';
  el.pauseBtn.classList.remove('resume');
  el.timer.classList.remove('paused');
  renderSource(state);

  el.processingSection.classList.add('hidden');
  el.errorSection.classList.add('hidden');
  el.recWarning.classList.add('hidden');
  // 錄音保留區只屬於「當下這場」：不是完成狀態就收起來
  if (state.status !== 'done') el.audioKeptBox.classList.add('hidden');
  // 逐字稿區塊只在 done / 檢視歷史時顯示，其他狀態先藏起來。
  // 正在看歷史時不收——處理中每來一次進度就把使用者正在讀的逐字稿藏掉，很惱人
  if (state.status !== 'done' && !viewingHistory) el.transcriptSection.classList.add('hidden');

  switch (state.status) {
    case 'idle':
      el.statusDot.className = 'status-dot idle';
      el.statusText.textContent = '待命中';
      el.timer.textContent = '00:00:00';
      el.startBtn.disabled = false;
      el.stopBtn.disabled = true;
      break;

    case 'recording':
      el.startBtn.disabled = true;
      el.stopBtn.disabled = false;
      el.pauseBtn.disabled = false;
      recordingStartTime = state.startTime;
      recordingPausedMs = state.pausedMs || 0;
      recordingPausedAt = recordingPaused ? state.pausedAt : null;

      if (recordingPaused) {
        el.statusDot.className = 'status-dot paused';
        el.statusText.textContent = '已暫停（這段不會錄進去，按「繼續」接回來）';
        el.pauseBtn.textContent = '▶ 繼續';
        el.pauseBtn.classList.add('resume');
        el.timer.classList.add('paused');
        updateTimerDisplay();   // 時間停住，不需要每秒重畫
      } else {
        el.statusDot.className = 'status-dot recording';
        el.statusText.textContent = '錄音中…（關掉這個小視窗也會繼續錄）';
        updateTimerDisplay();
        timerInterval = setInterval(updateTimerDisplay, 1000);
      }

      if (state.warning) {
        el.recWarning.classList.remove('hidden');
        el.recWarningText.textContent = state.warning;
      }
      break;

    case 'processing':
      el.statusDot.className = 'status-dot processing';
      el.statusText.textContent = '處理中';
      el.timer.textContent = '00:00:00';
      el.startBtn.disabled = true;
      el.stopBtn.disabled = true;
      el.processingSection.classList.remove('hidden');
      el.processingText.textContent = state.detail || '正在處理音訊…';
      break;

    case 'done':
      el.statusDot.className = 'status-dot done';
      el.statusText.textContent = state.recordOnly ? '錄音完成 ✓' : '完成 ✓';
      el.timer.textContent = '00:00:00';
      el.startBtn.disabled = false;
      el.stopBtn.disabled = true;
      showTranscript(state.transcript || '', state.warnings || [], new Date(), false, state.versions);
      // 只錄音模式沿用同一個區塊（連「重新轉譯」都能直接用來補做），只換標題
      if (state.recordOnly) el.transcriptTitle.textContent = '🎵 錄音完成（沒有做逐字稿）';
      break;

    case 'error':
      el.statusDot.className = 'status-dot error';
      el.statusText.textContent = '發生錯誤';
      el.timer.textContent = '00:00:00';
      el.startBtn.disabled = false;
      el.stopBtn.disabled = true;
      showError(state.error || '發生未知錯誤', { canRetry: state.canRetry });
      break;
  }
}

function showTranscript(text, warnings, date, isHistory, versions) {
  // 同一場（同一個日期）重畫時記得剛才選的是哪一份：處理中的狀態更新會一直重畫
  // （當下這場每次重畫都傳 new Date()，所以「前一次也是當下這場」就算同一場）
  const sameScene = isHistory
    ? (viewingHistory && viewingDate && date && viewingDate.getTime() === date.getTime())
    : !viewingHistory;
  viewingDate = date;
  viewingHistory = isHistory;
  viewingVersions = Array.isArray(versions) && versions.length > 1 ? versions : null;
  if (!sameScene || !viewingVersions || viewingVersionIdx >= viewingVersions.length) viewingVersionIdx = 0;
  el.transcriptSection.classList.remove('hidden');
  // 歷史逐字稿標上日期，才分得出現在看的是哪一場
  el.transcriptTitle.textContent = isHistory
    ? `📝 逐字稿（${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}）`
    : '📝 逐字稿';

  // 只有一個版本（或舊的歷史紀錄沒有 versions）就照舊顯示一份
  if (!viewingVersions && Array.isArray(versions) && versions.length === 1) text = versions[0].text;
  renderVersionTabs();
  if (viewingVersions) {
    showVersion(viewingVersionIdx);
  } else {
    viewingText = text;
    el.transcriptContent.innerHTML = formatTranscript(text);
  }

  el.warnList.innerHTML = '';
  el.warnList.classList.toggle('hidden', warnings.length === 0);
  for (const w of warnings) {
    const div = document.createElement('div');
    div.className = 'warn-item';
    div.textContent = '⚠️ ' + w;
    el.warnList.appendChild(div);
  }

  // 歷史紀錄那幾場的錄音早就不在了，只有「當下這場」能重新轉譯
  const canRetranscribe = audioKept && !isHistory;
  el.audioKeptBox.classList.toggle('hidden', !canRetranscribe);
  if (canRetranscribe) {
    const mins = Math.round(keptDurationSec / 60);
    el.audioKeptTitle.textContent = mins > 0
      ? `🎧 這場的錄音還留著（約 ${mins} 分鐘），可以重新轉譯`
      : '🎧 這場的錄音還留著，可以重新轉譯';
  }
}

/** 兩個版本時，在逐字稿上面放兩個分頁鈕；一個版本時整列藏起來 */
function renderVersionTabs() {
  el.versionTabs.innerHTML = '';
  el.versionTabs.classList.toggle('hidden', !viewingVersions);
  if (!viewingVersions) return;
  viewingVersions.forEach((v, i) => {
    const b = document.createElement('button');
    b.className = 'btn-icon' + (i === viewingVersionIdx ? ' active' : '');
    b.textContent = v.name;
    b.addEventListener('click', () => showVersion(i));
    el.versionTabs.appendChild(b);
  });
}

function showVersion(i) {
  viewingVersionIdx = i;
  const v = viewingVersions[i];
  viewingText = v.text || '';
  el.transcriptContent.innerHTML = formatTranscript(viewingText);
  Array.from(el.versionTabs.children).forEach((b, j) => b.classList.toggle('active', j === i));
}

/** background 的錯誤「狀態」：有放棄（二次確認）與重試/下載按鈕 */
function showError(message, opts = {}) {
  localErrorActive = false;
  clearTimeout(dismissTimer);
  dismissArmed = false;
  el.errorSection.classList.remove('hidden');
  el.errorText.textContent = message;
  el.statusDot.className = 'status-dot error';
  el.statusText.textContent = '錯誤';
  el.retryBtn.classList.toggle('hidden', !opts.canRetry);
  el.downloadRecBtn.classList.toggle('hidden', !opts.canRetry);
  el.permissionHelpBtn.classList.add('hidden');
  el.dismissError.textContent = '✕ 放棄';
}

/**
 * popup 自己的「本地錯誤訊息」（設定沒填、權限沒過、通訊失敗等）：
 * 不代表 background 進入錯誤狀態，所以不動狀態列、不提供「放棄」，
 * 關閉按鈕只是把訊息收起來。
 */
function showLocalError(message, opts = {}) {
  LogLib.warn('本地錯誤：' + message);
  localErrorActive = true;
  clearTimeout(dismissTimer);
  dismissArmed = false;
  el.errorSection.classList.remove('hidden');
  el.errorText.textContent = message;
  el.retryBtn.classList.add('hidden');
  el.downloadRecBtn.classList.add('hidden');
  el.permissionHelpBtn.classList.toggle('hidden', !opts.permissionHelp);
  el.dismissError.textContent = '✕ 關閉訊息';
}

// ============================================================
// 計時器與輔助
// ============================================================

/** 計時器顯示的是「實際錄進去的長度」：暫停期間停住，繼續後接著跑 */
function updateTimerDisplay() {
  if (!recordingStartTime) return;
  const until = recordingPausedAt || Date.now();
  const elapsed = Math.max(0, Math.floor((until - recordingStartTime - recordingPausedMs) / 1000));
  const h = String(Math.floor(elapsed / 3600)).padStart(2, '0');
  const m = String(Math.floor((elapsed % 3600) / 60)).padStart(2, '0');
  const s = String(elapsed % 60).padStart(2, '0');
  el.timer.textContent = `${h}:${m}:${s}`;
}

function formatTranscript(text) {
  if (!text) return '';
  let html = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  html = html.replace(
    /\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g,
    '<span class="timestamp">[$1]</span>'
  );
  html = html.replace(/【我】/g, '<span class="speaker speaker-me">【我】</span>');
  html = html.replace(
    /【(與會者[^】]*)】/g,   // 版本一切段時名字後面帶「（第 2 段）」
    '<span class="speaker speaker-other">【$1】</span>'
  );
  html = html.replace(/\n/g, '<br>');
  return html;
}

// ============================================================
// 交給本機的逐字稿程式（選用：這台電腦有裝才出現）
// ============================================================

// 跟 background.js 的 HANDOFF_HOST 是同一個名字，改動要同步
const HANDOFF_HOST = 'com.aimeeting.transcribe';

/**
 * 問本機程式在不在。問不到（沒裝、沒登記）就整組選項不顯示：
 * 這個擴充是公開的，大多數人的電腦上沒有那支程式，看到勾了沒反應的選項只會困惑。
 */
async function initHandoff() {
  let info = null;
  try {
    info = await chrome.runtime.sendNativeMessage(HANDOFF_HOST, { action: 'ping' });
  } catch (e) { /* 沒裝：維持隱藏 */ }
  if (!info || !info.ok) return;

  const saved = await chrome.storage.local.get(['handoffLocal', 'handoffGemini']);
  el.handoffLocal.checked = !!saved.handoffLocal;
  el.handoffGemini.checked = !!saved.handoffGemini;
  el.handoffGroup.classList.remove('hidden');
  handoffInfo = info;
  await renderHandoffStatus();
}

let handoffInfo = null;

/** 兩行：這台缺什麼（缺了那個選項勾了也轉不了）、上一次交出去的結果 */
async function renderHandoffStatus() {
  if (!handoffInfo) return;
  const lines = [];
  if (!handoffInfo.local) lines.push('注意：這台電腦還沒裝本機轉檔用的模型，「在這台電腦轉」現在轉不了。');
  if (!handoffInfo.geminiKey) lines.push('注意：本機程式那邊還沒存 Gemini 金鑰，「送 Gemini 轉」現在送不出去。');
  const { lastHandoff } = await chrome.storage.local.get(['lastHandoff']);
  if (lastHandoff && lastHandoff.message) {
    const when = new Date(lastHandoff.at).toLocaleString('zh-TW', { hour12: false });
    lines.push(`上一次（${when}）：${lastHandoff.ok ? '' : '沒有開始轉。'}${lastHandoff.message}`);
  }
  el.handoffStatus.textContent = lines.join('\n');
  el.handoffStatus.style.whiteSpace = 'pre-line';
}

// 視窗開著的時候交出去了，結果要當場看得到
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.lastHandoff) renderHandoffStatus();
});

function showFeedback(feedbackEl, text) {
  if (text) feedbackEl.textContent = text;
  feedbackEl.classList.remove('hidden');
  feedbackEl.classList.add('show');
  setTimeout(() => {
    feedbackEl.classList.remove('show');
    setTimeout(() => feedbackEl.classList.add('hidden'), 300);
  }, 1800);
}
