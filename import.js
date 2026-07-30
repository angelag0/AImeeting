// ============================================================
// import.js — 匯入音檔轉逐字稿（獨立分頁）
// ============================================================
// 為什麼是「分頁」而不是做在 popup 裡：popup 一失焦就整個關掉，
// 檔案選擇視窗一跳出來它就沒了（麥克風授權頁也是同一個原因才獨立）。
//
// 檔案傳遞：這裡建立 blob URL，offscreen 自己 fetch 回去——
// chrome.runtime 的訊息只能帶 JSON，幾百 MB 的音訊塞不進去。
// blob URL 屬於本分頁，所以 offscreen「收完檔案」之前不能關分頁、
// 也不能 revoke；收下之後這裡就沒事了，關掉也不影響轉譯。
//
// 狀態一律以 background 的狀態機為準（跟 popup 同一份），
// 所以進度、失敗重試、歷史寫入全部自動比照錄音。
// ============================================================

LogLib.init('import', entries =>
  chrome.runtime.sendMessage({ target: 'background', type: 'debug-log', entries }).catch(() => {})
);

const el = {
  pickCard: document.getElementById('pickCard'),
  pickNote: document.getElementById('pickNote'),
  fileMe: document.getElementById('fileMe'),
  fileOthers: document.getElementById('fileOthers'),
  infoMe: document.getElementById('infoMe'),
  infoOthers: document.getElementById('infoOthers'),
  startBtn: document.getElementById('startBtn'),

  processingCard: document.getElementById('processingCard'),
  processingText: document.getElementById('processingText'),
  processingNote: document.getElementById('processingNote'),

  doneCard: document.getElementById('doneCard'),
  doneWarnings: document.getElementById('doneWarnings'),
  transcriptBox: document.getElementById('transcriptBox'),
  copyBtn: document.getElementById('copyBtn'),
  downloadTxtBtn: document.getElementById('downloadTxtBtn'),
  againBtn: document.getElementById('againBtn'),
  copyFeedback: document.getElementById('copyFeedback'),

  errorCard: document.getElementById('errorCard'),
  errorText: document.getElementById('errorText'),
  retryBtn: document.getElementById('retryBtn'),
  resetBtn: document.getElementById('resetBtn')
};

let submitted = false;        // 本分頁送出過匯入（決定要不要接管 done/error 畫面）
let handedOver = false;       // offscreen 已收下檔案，分頁可以關了
let transcriptText = '';

// ------------------------------------------------------------
// 初始化
// ------------------------------------------------------------

document.addEventListener('DOMContentLoaded', async () => {
  el.fileMe.addEventListener('change', () => onPick(el.fileMe, el.infoMe));
  el.fileOthers.addEventListener('change', () => onPick(el.fileOthers, el.infoOthers));
  el.startBtn.addEventListener('click', handleStart);
  el.copyBtn.addEventListener('click', handleCopy);
  el.downloadTxtBtn.addEventListener('click', handleDownloadTxt);
  el.againBtn.addEventListener('click', () => reset(true));
  // 失敗後回選檔畫面時「保留」原本選的檔案：多半只是 API Key 沒填或 Google 忙碌，
  // 逼使用者重挑一次幾百 MB 的檔案很煩
  el.resetBtn.addEventListener('click', () => reset(false));
  el.retryBtn.addEventListener('click', handleRetry);

  // 關掉分頁再打開，多半就是回來看進度的：處理中就直接接管畫面
  try {
    const r = await chrome.runtime.sendMessage({ target: 'background', action: 'getState' });
    if (r && r.state && r.state.status === 'processing') {
      submitted = true;
      handedOver = true;
      render(r.state);
    }
  } catch (e) { /* 取不到狀態就照常顯示選檔畫面 */ }
});

chrome.runtime.onMessage.addListener((message) => {
  // background 的狀態廣播對象是「所有 extension 頁面」，popup 與本頁共用同一則
  if (message && message.target === 'popup' && message.type === 'stateUpdate' && message.state) {
    render(message.state);
  }
});

// ------------------------------------------------------------
// 選檔
// ------------------------------------------------------------

async function onPick(input, infoEl) {
  const file = input.files && input.files[0];
  if (!file) {
    infoEl.textContent = '';
    infoEl.classList.remove('warn');
  } else {
    const desc = await describeFile(file);
    infoEl.textContent = desc.text;
    infoEl.classList.toggle('warn', desc.warn);
  }
  el.startBtn.disabled = !(el.fileMe.files[0] || el.fileOthers.files[0]);
}

/** 讀檔頭算出時長，讓使用者一眼確認選對檔（非 WAV 就只報大小） */
async function describeFile(file) {
  const mb = (file.size / 1048576).toFixed(1);
  try {
    const info = AudioLib.parseWavHeader(await file.slice(0, 8192).arrayBuffer());
    if (info && info.sampleRate > 0 && info.channels > 0 && info.bitsPerSample > 0) {
      const bytesPerSec = info.sampleRate * info.channels * info.bitsPerSample / 8;
      const declaredEnd = info.dataOffset + info.dataBytes;
      const dataBytes = (info.dataBytes > 0 && declaredEnd <= file.size)
        ? info.dataBytes
        : file.size - info.dataOffset;
      return { text: `✓ ${file.name}（${mb}MB，約 ${fmtDuration(dataBytes / bytesPerSec)}）`, warn: false };
    }
  } catch (e) { /* 不是 WAV：交給解碼器處理，這裡只報大小 */ }

  return {
    text: `✓ ${file.name}（${mb}MB）`,
    warn: false
  };
}

function fmtDuration(sec) {
  const s = Math.round(sec);
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分鐘`;
  return `${Math.floor(m / 60)} 小時 ${m % 60} 分`;
}

// ------------------------------------------------------------
// 開始轉譯
// ------------------------------------------------------------

async function handleStart() {
  const picked = [];
  if (el.fileMe.files[0]) picked.push({ track: 'me', file: el.fileMe.files[0] });
  if (el.fileOthers.files[0]) picked.push({ track: 'others', file: el.fileOthers.files[0] });
  if (picked.length === 0) return;

  el.startBtn.disabled = true;
  submitted = true;
  handedOver = false;
  showProcessing('正在讀取音檔…');
  LogLib.info(`送出匯入：${picked.map(p => `${p.track}=${(p.file.size / 1048576).toFixed(1)}MB`).join('、')}`);

  const payload = picked.map(p => ({
    track: p.track,
    name: p.file.name,
    url: URL.createObjectURL(p.file)
  }));

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      action: 'importAudio',
      files: payload
    });
    if (res && res.success) {
      handedOver = true;
      showProcessing((res.state && res.state.detail) || '正在讀取音檔…');
    } else {
      submitted = false;
      el.startBtn.disabled = false;
      showError((res && res.error) || '匯入失敗。', false);
    }
  } catch (e) {
    submitted = false;
    el.startBtn.disabled = false;
    showError('與背景程式通訊失敗：' + e.message, false);
  } finally {
    // 走到這裡 offscreen 已經回覆過（成功＝檔案收下了，失敗＝不會再用），
    // blob URL 可以放掉，不然這幾百 MB 會一直被分頁佔著
    for (const p of payload) {
      try { URL.revokeObjectURL(p.url); } catch (e) { /* ignore */ }
    }
  }
}

async function handleRetry() {
  el.retryBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ target: 'background', action: 'retryFailed' });
    if (res && res.success) render(res.state);
    else el.errorText.textContent = (res && res.error) || '重試失敗。';
  } catch (e) {
    el.errorText.textContent = '重試失敗：' + e.message;
  } finally {
    el.retryBtn.disabled = false;
  }
}

// ------------------------------------------------------------
// 畫面
// ------------------------------------------------------------

function render(state) {
  if (!state) return;
  switch (state.status) {
    case 'processing':
      showProcessing(state.detail || '處理中…');
      break;
    case 'done':
      if (submitted) showDone(state);
      break;
    case 'error':
      if (submitted) showError(state.error || '發生未知錯誤', !!state.canRetry);
      break;
    default:
      if (!submitted) showPick();
  }
}

function hideAll() {
  el.pickCard.classList.add('hidden');
  el.pickNote.classList.add('hidden');
  el.startBtn.classList.add('hidden');
  el.processingCard.classList.add('hidden');
  el.doneCard.classList.add('hidden');
  el.errorCard.classList.add('hidden');
}

function showPick() {
  hideAll();
  el.pickCard.classList.remove('hidden');
  el.pickNote.classList.remove('hidden');
  el.startBtn.classList.remove('hidden');
}

function showProcessing(detail) {
  hideAll();
  el.processingCard.classList.remove('hidden');
  el.processingText.textContent = detail;
  // 檔案交出去之前關掉分頁，blob URL 會跟著消失，轉譯就開不成
  el.processingNote.innerHTML = handedOver
    ? '音檔已經交給背景程式，<strong>這個分頁可以關掉了</strong>，'
      + '轉譯會繼續跑。進度也可以從工具列的 🎙️ 圖示查看。'
    : '⚠️ 正在讀取檔案，<strong>請先不要關閉這個分頁</strong>。';
}

function showDone(state) {
  hideAll();
  el.doneCard.classList.remove('hidden');
  transcriptText = state.transcript || '';
  el.transcriptBox.textContent = transcriptText;

  el.doneWarnings.innerHTML = '';
  for (const w of (state.warnings || [])) {
    const div = document.createElement('div');
    div.className = 'warn-item';
    div.textContent = '⚠️ ' + w;
    el.doneWarnings.appendChild(div);
  }
}

function showError(message, canRetry) {
  hideAll();
  el.errorCard.classList.remove('hidden');
  el.errorText.textContent = message;
  el.retryBtn.classList.toggle('hidden', !canRetry);
}

function reset(clearFiles) {
  submitted = false;
  handedOver = false;
  transcriptText = '';
  if (clearFiles) {
    el.fileMe.value = '';
    el.fileOthers.value = '';
    el.infoMe.textContent = '';
    el.infoOthers.textContent = '';
  }
  el.startBtn.disabled = !(el.fileMe.files[0] || el.fileOthers.files[0]);
  el.copyFeedback.classList.remove('show');
  showPick();
}

// ------------------------------------------------------------
// 複製與下載
// ------------------------------------------------------------

async function handleCopy() {
  try {
    await navigator.clipboard.writeText(transcriptText);
  } catch (e) {
    const range = document.createRange();
    range.selectNodeContents(el.transcriptBox);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('copy');
  }
  el.copyFeedback.classList.add('show');
  setTimeout(() => el.copyFeedback.classList.remove('show'), 2000);
}

function handleDownloadTxt() {
  if (!transcriptText) return;
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
  chrome.downloads.download({
    url: 'data:text/plain;charset=utf-8,' + encodeURIComponent('﻿' + transcriptText),
    filename: `Meet逐字稿_${stamp}.txt`
  });
}
