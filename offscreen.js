// ============================================================
// offscreen.js — V4 總指揮（在 offscreen document 中執行）
// ============================================================
// V4 的核心架構決策：錄音、轉檔、上傳、轉錄、合併「全部」在這裡完成。
// offscreen document（USER_MEDIA reason）沒有生命週期限制，不像
// service worker 會被 30 秒閒置回收——這根治了 V3「轉錄到一半背景
// 程式被回收、整場錄音蒸發」的致命問題。
//
// 音訊備援：所有段落的 PCM 都保留在這裡，直到使用者清除才釋放。
// 任何失敗都可以「只重跑失敗的段落」或「下載錄音檔」。
//
// 匯入音檔（import.html 選檔）也走進這裡：讀成 PCM 塞進 segments 之後，
// 分組、轉錄、合併、重試全部沿用錄音那條路徑，不另開分支。
//
// 與 background 的通訊全部經 chrome.runtime 訊息（offscreen 不能直接
// 用 storage / badge / downloads，一律由 background 代理）。
// ============================================================

// ------------------------------------------------------------
// 模組狀態
// ------------------------------------------------------------

let recorder = null;                     // RecorderLib.DualRecorder
let settings = null;                     // { apiKey, model }
let convertChain = Promise.resolve();    // 轉檔序列化（一次只解一段，記憶體有界）
let segments = { me: [], others: [] };   // [{ index, pcmBlob, samples, maxAbs }]
let recordingWarnings = [];              // 錄音期間累積的警告
let units = [];                          // 轉錄單位（軌 × 分組）
let pipelineRunning = false;
let stopRequested = false;
let recordingDurationSec = 0;
let pauseCount = 0;                      // 本場暫停過幾次（完成時提醒使用者）
let downloadUrls = [];                   // 已建立的 blob URL，下載完成後 revoke
let retryNote = null;                    // 重新轉譯的提醒（獨立於 recordingWarnings，重轉多次不會疊加）

const WHOLE_TRACK_MAX_SEC = 45 * 60;     // 總長 ≤45 分鐘：整軌一個請求（與會者 A/B 一致性最好）
const UNIT_TARGET_SEC = 20 * 60;         // 超過 45 分鐘：以 20 分鐘為單位分段轉錄
// transcribe-1 只對 15 分鐘以內的錄音分說話者（官方 transcribe 頁），留 1 分鐘餘裕
const STT_DIARIZE_MAX_SEC = 14 * 60;

// 兩個版本（5.8 起，使用者 2026-12-18：「預設兩個各轉一次」，比哪個分人分得準）：
// - stt：語音轉文字專用的 transcribe-1。分人是模型內建的功能，但只能分 15 分鐘以內，
//        所以「其他與會者」軌切成 ≤14 分鐘一段，每段重新編 A、B（名字後面標第幾段）。
// - llm：一般模型（預設 Gemini 4 Hydrogen），照提示詞「聽音色」分人，整軌一次轉，
//        整場的 A、B 前後一致；額度滿或忙碌時照舊換 flash 系列接手。
// stt 失敗不換別的模型接手：它是拿來跟 llm 比的，換成 flash 就比不出來了。
const VARIANTS = {
  stt: { key: 'stt', name: '版本一（Transcribe 1）' },
  llm: { key: 'llm', name: '版本二（一般模型）' }
};

/** 設定裡的「轉法」→ 這一場要轉哪幾個版本 */
function variantsForMode(mode) {
  if (mode === 'stt') return ['stt'];
  if (mode === 'llm') return ['llm'];
  return ['stt', 'llm'];   // 預設：兩個都轉
}

let partialDone = false;   // 有一個版本轉好、另一個沒轉完，結果已交出去（開新的一場不該被擋）
let builtForMode = null;   // units 是照哪個「轉法」分的（重新轉譯時轉法改了就整個重分）
const TRACK_SILENT_PEAK = 0.01;          // 整軌最大振幅低於此值 → 視為錄到無聲

// VAD 靜音剪除：長靜音送給模型會產生「幻聽」（模型憑空編出發言，
// 「多聽少說」的麥克風軌尤其嚴重），所以只把有聲區間送去轉錄。
const VAD_SPEECH_RMS = 0.005;            // 0.5 秒框的 RMS 高於此值視為有聲（約 -46dBFS）
const VAD_PAD_SEC = 1.5;                 // 有聲區間前後保留的緩衝
const VAD_MIN_GAP_SEC = 30;              // 只剪除 30 秒以上的靜音；短暫停頓完整保留

LogLib.init('offscreen', entries => sendToBackground({ type: 'debug-log', entries }));

// ------------------------------------------------------------
// 訊息路由
// ------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  switch (message.type) {
    case 'start':
      handleStart(message)
        .then(() => sendResponse({ success: true }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'stop':
      // 已在停止流程中（例如 tab-ended 自動停止與手動停止同時發生）：
      // 回成功，不要回「沒有錄音」的假錯誤嚇使用者
      if (stopRequested) {
        sendResponse({ success: true });
        return false;
      }
      if (!recorder || !recorder.active) {
        sendResponse({ success: false, error: '目前沒有進行中的錄音。' });
        return false;
      }
      sendResponse({ success: true });
      stopAndProcess('manual');
      return false;

    case 'pause':
      if (!recorder || !recorder.active || stopRequested) {
        sendResponse({ success: false, error: '目前沒有進行中的錄音。' });
      } else if (!recorder.pause()) {
        sendResponse({ success: false, error: '錄音已經是暫停狀態。' });
      } else {
        pauseCount++;
        LogLib.info(`錄音暫停（第 ${pauseCount} 次，已錄 ${fmtSec(recorder.clockMs() / 1000)}）`);
        sendResponse({ success: true });
      }
      return false;

    case 'resume':
      if (!recorder || !recorder.active || stopRequested) {
        sendResponse({ success: false, error: '目前沒有進行中的錄音。' });
      } else if (!recorder.resume()) {
        sendResponse({ success: false, error: '錄音目前不是暫停狀態。' });
      } else {
        LogLib.info(`錄音繼續（本場累計暫停 ${fmtSec(recorder.totalPausedMs() / 1000)}）`);
        sendResponse({ success: true });
      }
      return false;

    case 'retry':
      if (pipelineRunning) {
        sendResponse({ success: false, error: '正在處理中，請稍候。' });
        return false;
      }
      // units 意外是空的但音訊還在（極端錯誤路徑）：重建分組再跑
      if (units.length === 0 && (trackSamples('me') + trackSamples('others')) > 0) {
        buildUnits();
      }
      if (units.length === 0) {
        sendResponse({ success: false, error: '沒有可重試的項目。' });
        return false;
      }
      settings = message.settings || settings;
      sendResponse({ success: true });
      // 全部單位都已完成時，runPipeline 會直接重新送出成功結果
      //（涵蓋「逐字稿做好了但完成訊息沒送達」的情況）
      runPipeline().catch(err => {
        sendToBackground({
          type: 'pipeline-error',
          error: '處理時發生錯誤：' + err.message,
          canRetry: units.length > 0
        });
      });
      return false;

    case 'import-audio':
      // 先把檔案「收進來」再回覆：blob URL 屬於匯入分頁，回覆等於放行它關閉，
      // 所以 fetch 一定要在 sendResponse 之前完成。後面的解碼與轉錄不 await——
      // 那段可能要跑十幾分鐘，訊息通道不能一直吊著。
      receiveImportFiles(message).then(
        received => {
          sendResponse({ success: true });
          // 用雙引數的 then：這一段的錯誤走自己的 pipeline-error，
          // 絕不能掉到下面的 rejection 分支去二次呼叫 sendResponse
          processImport(received).catch(err => {
            sendToBackground({
              type: 'pipeline-error',
              error: err.message,
              canRetry: units.length > 0
            });
          });
        },
        err => sendResponse({ success: false, error: err.message })
      );
      return true;

    case 'retranscribe':
      if (pipelineRunning) {
        sendResponse({ success: false, error: '正在處理中，請稍候。' });
        return false;
      }
      if (trackSamples('me') + trackSamples('others') === 0) {
        sendResponse({ success: false, error: '錄音資料已經不在了，無法重新轉譯。' });
        return false;
      }
      settings = message.settings || settings;
      sendResponse({ success: true });
      retranscribe().catch(err => {
        sendToBackground({
          type: 'pipeline-error',
          error: '重新轉譯時發生錯誤：' + err.message,
          canRetry: units.length > 0
        });
      });
      return false;

    case 'discard-audio':
      releaseAudio();
      LogLib.info('已清除保留的錄音資料');
      sendResponse({ success: true });
      return false;

    case 'prepare-download': {
      const files = prepareDownload();
      if (files.length === 0) {
        sendResponse({ success: false, error: '沒有可下載的錄音資料。' });
      } else {
        sendResponse({ success: true, files });
      }
      return false;
    }

    case 'revoke-download':
      for (const url of downloadUrls) {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      }
      downloadUrls = [];
      sendResponse({ success: true });
      return false;
  }

  return false;
});

function sendToBackground(payload) {
  chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => {});
}

function progress(detail) {
  sendToBackground({ type: 'progress', detail });
}

// ------------------------------------------------------------
// 開始錄音
// ------------------------------------------------------------

async function handleStart({ streamId, micDeviceId, settings: s }) {
  if (recorder && recorder.active) {
    throw new Error('已在錄音中，請勿重複啟動。');
  }
  if (pipelineRunning) {
    throw new Error('上一場的逐字稿還在處理中。');
  }
  if (units.some(u => u.status !== 'done') && !partialDone) {
    throw new Error('上一場還有未完成的逐字稿，請先按「重試」完成或按「放棄」。');
  }

  settings = s;
  LogLib.info(`開始錄音：模型 ${s.model}，麥克風 ${micDeviceId ? '指定裝置' : '系統預設'}`);
  releaseAudio(); // 上一場若還留著錄音（等重轉），開新的一場就是放棄它
  convertChain = Promise.resolve();
  stopRequested = false;

  recorder = new RecorderLib.DualRecorder({
    streamId,
    micDeviceId,
    onEvent: onRecorderEvent
  });
  await recorder.start();

  // 啟動階段產生的警告（例如「指定麥克風失效、改用預設」）發生在
  // background 把狀態寫成 recording 之前，會被吞掉——延遲重送一次
  if (recordingWarnings.length > 0) {
    const w = recordingWarnings[recordingWarnings.length - 1];
    setTimeout(() => {
      sendToBackground({ type: 'recording-warning', code: 'startup', message: w });
    }, 1500);
  }
}

function onRecorderEvent(type, payload) {
  switch (type) {
    case 'segment':
      // 轉檔序列化：一次只解一段，順序即到達順序
      convertChain = convertChain.then(async () => {
        try {
          const res = await AudioLib.decodeToPcm(payload.blob);
          if (res) {
            segments[payload.track].push({
              index: payload.index,
              pcmBlob: res.pcmBlob,
              samples: res.samples,
              maxAbs: res.maxAbs,
              frameRms: res.frameRms
            });
            LogLib.info(`段落轉檔完成：${payload.track} #${payload.index}，${Math.round(res.samples / AudioLib.SAMPLE_RATE)} 秒，峰值 ${res.maxAbs.toFixed(3)}`);
          } else if (payload.durationMs > 0) {
            // 空白段（錄音器整段沒吐資料）：也要補等長靜音，時間軸才不會前移
            const silSamples = Math.round(AudioLib.SAMPLE_RATE * payload.durationMs / 1000);
            segments[payload.track].push({
              index: payload.index,
              pcmBlob: new Blob([new Int16Array(silSamples).buffer]),
              samples: silSamples,
              maxAbs: 0
            });
          }
        } catch (e) {
          // 轉檔失敗：補等長靜音，該軌之後的時間戳才不會整體前移、
          // 與另一軌錯位（durationMs 由錄音器計時提供）
          const silSamples = Math.round(AudioLib.SAMPLE_RATE * (payload.durationMs || 0) / 1000);
          if (silSamples > 0) {
            segments[payload.track].push({
              index: payload.index,
              pcmBlob: new Blob([new Int16Array(silSamples).buffer]),
              samples: silSamples,
              maxAbs: 0
            });
          }
          recordingWarnings.push(
            `「${payload.track === 'me' ? '我' : '其他與會者'}」的第 ${payload.index + 1} 段錄音轉檔失敗，該段內容遺失（已以靜音代替，時間軸不受影響）。`
          );
        }
      });
      break;

    case 'gap':
      // 麥克風斷線的空缺：補等長靜音，讓兩軌時間對得起來
      convertChain = convertChain.then(() => {
        const gapSamples = Math.round(AudioLib.SAMPLE_RATE * payload.ms / 1000);
        if (gapSamples > 0) {
          segments[payload.track].push({
            index: -1,
            pcmBlob: new Blob([new Int16Array(gapSamples).buffer]),
            samples: gapSamples,
            maxAbs: 0
          });
        }
      });
      break;

    case 'warning':
      recordingWarnings.push(payload.message);
      sendToBackground({ type: 'recording-warning', code: payload.code, message: payload.message });
      break;

    case 'mic-active':
      sendToBackground({ type: 'recording-warning-cleared' });
      break;

    case 'tab-ended':
      recordingWarnings.push('被錄的分頁被關閉了，已自動結束錄音。');
      sendToBackground({ type: 'auto-stopped' });
      stopAndProcess('tab-ended');
      break;
  }
}

// ------------------------------------------------------------
// 停止錄音 → 轉檔收尾 → 進入轉錄管線
// ------------------------------------------------------------

async function stopAndProcess(reason) {
  if (stopRequested) return;
  stopRequested = true;

  try {
    progress('正在停止錄音並整理最後一段音訊…');
    await recorder.stopAll();
    await convertChain; // 等所有段落轉檔完成

    const meSamples = trackSamples('me');
    const otSamples = trackSamples('others');
    recordingDurationSec = Math.round(Math.max(meSamples, otSamples) / AudioLib.SAMPLE_RATE);
    LogLib.info(
      `停止錄音（${reason}）：我 ${fmtSec(meSamples / AudioLib.SAMPLE_RATE)}（峰值 ${trackPeak('me').toFixed(3)}），`
      + `其他 ${fmtSec(otSamples / AudioLib.SAMPLE_RATE)}（峰值 ${trackPeak('others').toFixed(3)}）`
    );

    if (meSamples === 0 && otSamples === 0) {
      sendToBackground({
        type: 'pipeline-error',
        error: '兩條音軌都是空的，沒有錄到任何聲音。',
        canRetry: false
      });
      return;
    }

    // 暫停過就要講清楚：逐字稿比會議實際時間短是正常的，不是漏錄
    if (pauseCount > 0) {
      recordingWarnings.push(
        `本場錄音中途暫停過 ${pauseCount} 次（合計約 ${fmtSec(recorder.totalPausedMs() / 1000)}）。`
        + '暫停期間沒有錄音，逐字稿的時間戳也不包含這些時間。'
      );
    }

    // 靜音體檢（對付「錄到壞掉的麥克風」）
    if (meSamples === 0 || trackPeak('me') < TRACK_SILENT_PEAK) {
      recordingWarnings.push('「我」的音軌整場幾乎無聲——你的發言可能沒有被錄到，請檢查 Windows 預設麥克風或本工具「設定 → 麥克風」。');
    }
    if (otSamples === 0 || trackPeak('others') < TRACK_SILENT_PEAK) {
      recordingWarnings.push('「分頁的聲音」這軌整場幾乎無聲——請確認開始錄音時停留在正確的分頁。');
    }

    // 先存錄音檔再轉錄（5.5 起）：轉錄要跑好幾分鐘，期間額度用完、網路斷、
    // 瀏覽器當掉都會讓錄音只剩記憶體裡那一份。先落地到「下載」資料夾才安全。
    await requestEarlySave();

    // 只錄音模式：到此為止，不碰 Gemini。錄音檔由 background 強制下載，
    // 音訊照樣留著——使用者事後想補逐字稿，按「重新轉譯」就有
    if (settings && settings.recordOnly) {
      await finishRecordOnly();
      return;
    }

    await resetLastGood();
    buildUnits();
    await runPipeline();
  } catch (err) {
    sendToBackground({
      type: 'pipeline-error',
      error: '停止錄音時發生錯誤：' + err.message,
      // 只要還有音訊就可以重試（retry 會自動重建分組）
      canRetry: units.length > 0 || (trackSamples('me') + trackSamples('others')) > 0
    });
  }
}

/**
 * 請 background 依「錄音結束就先保存錄音檔」設定下載兩軌（只錄音模式一律下載）。
 * 這一次失敗不擋轉錄、也不在這裡寫警告：完成時 background 會再試一次
 * （autoSaveDone 去重，成功過就不會存第二份），那次也失敗才提醒使用者，
 * 免得第二次存成功了，畫面上還掛著一句「請再存一次」。
 * 轉錄失敗時錯誤卡片本來就有「下載錄音檔」按鈕，活路一直都在。
 */
async function requestEarlySave() {
  try {
    progress('正在保存錄音檔…');
    await chrome.runtime.sendMessage({
      target: 'background',
      type: 'auto-save-recording',
      force: !!(settings && settings.recordOnly)
    });
  } catch (e) {
    LogLib.warn('先存錄音檔的請求沒有送達：' + e.message);
  }
}

function trackSamples(track) {
  return segments[track].reduce((a, s) => a + s.samples, 0);
}

function trackPeak(track) {
  return segments[track].reduce((a, s) => Math.max(a, s.maxAbs), 0);
}

// ------------------------------------------------------------
// 匯入音檔（用下載回來的錄音檔補做逐字稿）
// ------------------------------------------------------------
// 音訊一旦讀成 PCM 塞進 segments，後面就跟錄音走「完全同一條路」：
// buildUnits 的 VAD 剪靜音與分段、runPipeline 的上傳轉錄與失敗重試、
// finishSuccess 的雙軌合併全部沿用，不另開分支。
// ------------------------------------------------------------

/** 把匯入分頁的 blob URL 取回成 Blob；回覆之後那些 URL 就可能失效了 */
async function receiveImportFiles({ files, settings: s }) {
  if (recorder && recorder.active) {
    throw new Error('正在錄音中，請先結束這場錄音再匯入。');
  }
  if (pipelineRunning) {
    throw new Error('上一場的逐字稿還在處理中，請等它跑完。');
  }
  if (units.some(u => u.status !== 'done') && !partialDone) {
    throw new Error('上一場還有未完成的逐字稿，請先按「重試」完成或按「放棄」。');
  }

  const list = files || [];
  if (list.length === 0) throw new Error('沒有收到任何音檔。');

  const received = [];
  for (const f of list) {
    let blob = null;
    try {
      blob = await (await fetch(f.url)).blob();
    } catch (e) {
      throw new Error(`讀取「${f.name}」失敗（匯入分頁可能已經關閉），請重新選檔再試一次。`);
    }
    if (!blob || blob.size === 0) throw new Error(`「${f.name}」是空檔案。`);
    received.push({ track: f.track, name: f.name, blob });
  }

  settings = s || settings;
  LogLib.info(`匯入音檔：收到 ${received.length} 個檔案，共 ${Math.round(received.reduce((a, r) => a + r.blob.size, 0) / 1048576)}MB`);
  return received;
}

async function processImport(received) {
  // 匯入等於開新的一場：把上一場的殘留全部清乾淨
  releaseAudio();
  stopRequested = false;

  for (const item of received) {
    const label = item.track === 'me' ? '你的聲音' : '其他與會者';
    progress(`正在讀取音檔：${label}…`);

    // 進度每滿一成才回報一次：大檔案掃描會觸發幾十次回呼，
    // 每次都寫狀態只是徒增負擔（但要有動靜，看門狗才不會誤判卡死）
    let lastTenth = -1;
    let res = null;
    try {
      res = await AudioLib.audioFileToPcm(item.blob, (p) => {
        const tenth = Math.floor(p * 10);
        if (tenth > lastTenth) {
          lastTenth = tenth;
          progress(`正在讀取音檔：${label}…${tenth * 10}%`);
        }
      });
    } catch (e) {
      throw new Error(
        `「${item.name}」無法讀取（${e.message}）。`
        + '請確認它是本工具下載的 WAV 錄音檔，或是常見的 mp3／m4a 音檔。'
      );
    }
    if (!res || res.samples === 0) {
      throw new Error(`「${item.name}」裡沒有可用的音訊資料，請換一個檔案。`);
    }

    segments[item.track].push({
      index: 0,
      pcmBlob: res.pcmBlob,
      samples: res.samples,
      maxAbs: res.maxAbs,
      frameRms: res.frameRms
    });
    LogLib.info(`匯入解碼完成：${item.track}，${fmtSec(res.samples / AudioLib.SAMPLE_RATE)}，峰值 ${res.maxAbs.toFixed(3)}`);
  }

  const meSamples = trackSamples('me');
  const otSamples = trackSamples('others');
  recordingDurationSec = Math.round(Math.max(meSamples, otSamples) / AudioLib.SAMPLE_RATE);

  if (meSamples === 0 && otSamples === 0) {
    sendToBackground({
      type: 'pipeline-error',
      error: '匯入的音檔沒有任何聲音資料。',
      canRetry: false
    });
    return;
  }

  // 只匯入單軌是正常用法（例如只想補做對方那軌），不必警告；
  // 但「有匯入卻整段幾乎無聲」通常是選錯檔，要講出來
  for (const item of received) {
    if (trackPeak(item.track) < TRACK_SILENT_PEAK) {
      recordingWarnings.push(`「${item.name}」整段幾乎無聲，可能選錯檔案了。`);
    }
  }
  recordingWarnings.push('本場逐字稿由匯入的音檔產生（非即時錄音）。');

  await resetLastGood();
  buildUnits();
  await runPipeline();
}

// ------------------------------------------------------------
// 分組：剪除長靜音（VAD）後，把有聲音訊組成轉錄單位（單一程式路徑）
// ------------------------------------------------------------

function fmtSec(sec) {
  const s = Math.round(sec);
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
}

function buildUnits() {
  units = [];
  partialDone = false;
  const SR = AudioLib.SAMPLE_RATE;
  builtForMode = (settings && settings.mode) || 'both';
  const variants = variantsForMode(builtForMode);

  // 「我」軌排前面：合併時同一秒的發言，「我」會排在其他人之前（穩定排序）
  for (const track of ['me', 'others']) {
    const segs = segments[track];
    const totalSamples = segs.reduce((a, s) => a + s.samples, 0);
    if (totalSamples === 0) continue;

    // 1. 找出有聲區間，只剪掉 30 秒以上的長靜音（幻聽的主因）
    const intervals = AudioLib.speechIntervals(segs, VAD_SPEECH_RMS);
    const regions = AudioLib.planKeepRegions(
      intervals,
      Math.round(VAD_PAD_SEC * SR),
      Math.round(VAD_MIN_GAP_SEC * SR),
      totalSamples
    );

    if (regions.length === 0) {
      // 整軌無聲：完全不送轉錄（送了只會得到幻聽）；
      // stopAndProcess 的靜音體檢已經對這種情況發出警告
      LogLib.warn(`VAD：「${track}」軌 ${fmtSec(totalSamples / SR)} 全程無聲，不送轉錄`);
      continue;
    }

    // 2. 把保留區間切成 ≤10 分鐘的片段（濃縮音訊），
    //    並記錄「濃縮秒 → 原始秒」對照表，合併時把時間戳還原
    const keptSamples = regions.reduce((a, r) => a + (r.end - r.start), 0);
    LogLib.info(
      `VAD：「${track}」軌 ${fmtSec(totalSamples / SR)} → 保留 ${regions.length} 個有聲區間`
      + `共 ${fmtSec(keptSamples / SR)}（剪除靜音 ${fmtSec((totalSamples - keptSamples) / SR)}）`
    );

    const CHUNK_SAMPLES = 10 * 60 * SR;
    const pieces = [];   // { pcmParts, samples }
    const cutMap = [];   // { c: 濃縮秒, o: 原始秒 }
    let condSamples = 0;
    for (const r of regions) {
      cutMap.push({ c: condSamples / SR, o: r.start / SR });
      for (let s = r.start; s < r.end; s += CHUNK_SAMPLES) {
        const e = Math.min(r.end, s + CHUNK_SAMPLES);
        pieces.push({ pcmParts: AudioLib.slicePcmRange(segs, s, e), samples: e - s });
        condSamples += e - s;
      }
    }

    // 3. 依「濃縮後」長度分組，每個版本各分一次
    const totalSec = condSamples / SR;
    for (const variant of variants) {
      let groups;
      if (variant === 'stt' && track === 'others') {
        // 版本一的「其他與會者」：塞滿 14 分鐘就換下一段（片段本身 ≤10 分鐘，不會單一片段超過）
        groups = packPieces(pieces, STT_DIARIZE_MAX_SEC * SR);
      } else if (totalSec <= WHOLE_TRACK_MAX_SEC) {
        groups = [pieces];
      } else {
        groups = [];
        let cur = [];
        let curSamples = 0;
        for (const p of pieces) {
          cur.push(p);
          curSamples += p.samples;
          if (curSamples >= UNIT_TARGET_SEC * SR) {
            groups.push(cur);
            cur = [];
            curSamples = 0;
          }
        }
        if (cur.length > 0) groups.push(cur);
      }

      let offsetSamples = 0;
      groups.forEach((g, i) => {
        const gSamples = g.reduce((a, p) => a + p.samples, 0);
        units.push({
          variant,
          track,
          unitIndex: i,
          unitCount: groups.length,
          offsetSec: offsetSamples / SR,   // 濃縮座標；合併時經 cutMap 還原
          lengthSec: gSamples / SR,        // 濃縮座標的長度；跟另一個版本對同一段時用
          cutMap,
          wavBlob: AudioLib.buildWavBlob(g.flatMap(p => p.pcmParts), gSamples),
          status: 'pending',   // pending | done | failed
          fileUri: null,
          fileName: null,
          text: null,
          truncated: false,
          model: null,         // 實際轉這一段的模型（版本二可能換成 flash 接手）
          blankUnsure: false,  // 模型都回空白、當成沒人說話收下，但沒有別的佐證（完成時提醒）
          error: null
        });
        offsetSamples += gSamples;
      });
    }
  }

  // 版本一整個排在前面：先拿到 transcribe-1 的結果，版本二再跑
  units.sort((a, b) => (a.variant === b.variant ? 0 : (a.variant === 'stt' ? -1 : 1)));
}

/** 把片段依序塞進「每組不超過 maxSamples」的組（貪婪；單一片段本身不切） */
function packPieces(pieces, maxSamples) {
  const groups = [];
  let cur = [];
  let curSamples = 0;
  for (const p of pieces) {
    if (cur.length > 0 && curSamples + p.samples > maxSamples) {
      groups.push(cur);
      cur = [];
      curSamples = 0;
    }
    cur.push(p);
    curSamples += p.samples;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

// ------------------------------------------------------------
// 轉錄管線（依序處理每個單位；失敗即中斷，可只重跑未完成的）
// ------------------------------------------------------------

async function runPipeline() {
  if (pipelineRunning) return;
  pipelineRunning = true;

  try {
    await runPipelineInner();
  } catch (e) {
    // 最外層兜底：任何未預期的例外都要回報，否則狀態會永遠卡在「處理中」
    sendToBackground({
      type: 'pipeline-error',
      error: '處理逐字稿時發生錯誤：' + e.message,
      canRetry: units.length > 0
    });
  } finally {
    pipelineRunning = false;
  }
}

/**
 * 新的一場開轉前，忘掉「上一段成功的模型」。
 * 它是為了同一場會議各段用字一致才沿用的；跨場還沿用，使用者在設定選的
 * 第一順位（例如 5.8 起預設的 4 Hydrogen）就會被上一場的 flash 一直搶走。
 */
async function resetLastGood() {
  try {
    const s = await QuotaLib.load();
    if (s.lastGood) {
      s.lastGood = null;
      await QuotaLib.save(s);
    }
  } catch (e) { /* 清不掉只是順序不理想，不擋轉錄 */ }
}

function sleepMs(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/** 全部模型都用不了時，給使用者一句看得懂的話 */
function buildAllBlockedMessage(blocked) {
  const quota = blocked.filter(b => b.reason === 'rpd' || b.reason === 'cooldown');
  const names = blocked.map(b => QuotaLib.displayName(b.model)).join('、');
  if (quota.length === blocked.length && blocked.length > 0) {
    return `目前可用的模型（${names}）額度都用完了。`
      + 'Google 的免費額度在台灣時間下午 3 點前後重置，屆時再按「重試」即可'
      + '（錄音都還在，已完成的段落不用重跑）。';
  }
  return `目前所有模型（${names}）都在限流或忙碌中，請過幾分鐘按「重試」。`;
}

/**
 * 另一個版本在同一軌、同一段時間聽到幾個字。
 * 沒有另一個版本、或它這一段沒轉成而且沒聽到字 → null（無從對照）。
 */
function heardByOtherVariant(u) {
  const end = u.offsetSec + u.lengthSec;
  const others = units.filter(x => x.variant !== u.variant && x.track === u.track
    && x.offsetSec < end && x.offsetSec + x.lengthSec > u.offsetSec);
  const chars = MergeLib.charsHeardBetween(others.filter(x => x.status === 'done'), u.offsetSec, end);
  if (chars === 0 && (!others.length || others.some(x => x.status !== 'done'))) return null;
  return chars;
}

/**
 * 轉錄一個音訊單位——撞牆就換模型，絕不空等。
 * 模型回空白（或拒絕處理）也換下一個；都問完還是空白，才由 judgeBlank 判斷
 * 是真的沒人說話（收成空的逐字稿）還是轉失敗。
 *
 * 每個模型有各自獨立的額度桶，所以 429／503 時「換一個模型立刻重送」
 * 幾乎總是比「等同一個模型恢復」快，而且不會重複燒同一份額度。
 * 舊版對 429／503 原地重試最多 6 次，是 2026-08-22 連五天轉不出來的成因。
 *
 * 模型順序由 QuotaLib 決定：使用者指定的排第一，其餘照版本由新到舊，
 * 但上一段成功的模型會被優先沿用——同一場會議換模型會讓各段落的
 * 用字風格不一致，能不換就不換。
 */
async function transcribeWithFallback(u, stepNo, stepName) {
  const fileUri = u.fileUri;
  const isStt = u.variant === 'stt';
  // 版本一只用 transcribe-1，不換別的模型接手（見檔頭 VARIANTS 的說明）
  const candidates = isStt
    ? [QuotaLib.STT_MODEL]
    : QuotaLib.orderWithPreferred(
        await QuotaLib.getModelList(settings.apiKey),
        settings.model
      );
  const prompt = isStt ? null : GeminiLib.buildPrompt(u.track, u.unitCount > 1);
  const sttOpts = isStt
    ? {
        diarization: u.track === 'others',
        fixedLabel: u.track === 'me' ? '我' : null,
        chunkNo: u.track === 'others' && u.unitCount > 1 ? u.unitIndex + 1 : null
      }
    : null;

  const exhausted = [];   // 這一段已經試過而且撞牆的模型
  const blanks = [];      // 其中回空白的那幾次 { model, quiet, refused }
  let lastErr = null;

  /** 沒有模型可問了：判斷得出「沒人說話」就回空的逐字稿，否則回 null（照舊丟錯） */
  const settleBlank = () => {
    if (!blanks.length) return null;
    const verdict = GeminiLib.judgeBlank(blanks, heardByOtherVariant(u));
    LogLib.warn(`${stepName}：${blanks.length} 個模型回空白，判斷為 ${verdict}`);
    if (verdict === 'failed') return null;
    return {
      text: '',
      truncated: false,
      model: blanks.find(b => b.quiet).model,
      blankUnsure: verdict === 'unsure'
    };
  };

  while (true) {
    const state = await QuotaLib.load();
    const remaining = candidates.filter(m => !exhausted.includes(m));

    // 全部試完就收手。這個守衛不能省：pickModel 收到空陣列會退回內建後備清單，
    // 少了它會變成無限重試已經撞過牆的模型。
    if (!remaining.length) {
      const settled = settleBlank();
      if (settled) return settled;
      throw lastErr || new Error('沒有可用的模型。');
    }

    const pick = QuotaLib.pickModel(state, remaining, Date.now());

    if (!pick.model) {
      // 短暫的 RPM 限流就等一下（等完再挑一次）；額度用完則沒必要空等
      if (remaining.length && QuotaLib.shouldWaitInline(pick.waitMs)) {
        const sec = Math.ceil(pick.waitMs / 1000);
        progress(`${stepNo}${stepName}：每分鐘上限已滿，等 ${sec} 秒…`);
        await sleepMs(pick.waitMs);
        continue;
      }
      const settled = settleBlank();
      if (settled) return settled;
      throw lastErr || new Error(buildAllBlockedMessage(pick.blocked));
    }

    const model = pick.model;
    if (exhausted.length) {
      progress(`${stepNo}正在轉錄：${stepName}…（改用 ${QuotaLib.displayName(model)}）`);
    }

    try {
      const result = await GeminiLib.withRetry(
        () => isStt
          ? GeminiLib.transcribeUnitStt(settings.apiKey, model, fileUri, sttOpts)
          : GeminiLib.transcribeUnit(settings.apiKey, model, fileUri, prompt),
        (m) => progress(`${stepNo}${stepName}：${m}`)
      );
      await QuotaLib.recordCall(model, 200);
      // 「上一段成功的模型優先沿用」只對版本二的輪替有意義；transcribe-1 不在那份清單裡
      if (!isStt) {
        const s = await QuotaLib.load();
        QuotaLib.learnFromSuccess(s, model);
        await QuotaLib.save(s);
      }
      result.model = model;
      return result;
    } catch (e) {
      // 失敗的請求一樣消耗額度，所以不論成敗都要記帳
      await QuotaLib.recordCall(model, e.status || 0);
      if (!GeminiLib.shouldSwitchModel(e)) throw e;

      let why;
      if (e.blank) {
        // 模型本身好好的，只是這一段沒轉出來：不進冷卻、不記成額度用完，下一段照樣先問它
        blanks.push({ model, quiet: e.quiet, refused: e.refused });
        why = e.refused ? '拒絕處理' : '回空白';
      } else {
        const s = await QuotaLib.load();
        QuotaLib.learnFromFailure(s, model, e.status, Date.now());
        await QuotaLib.save(s);
        why = e.status === 429 ? '額度用完' : (e.status === 404 ? '已被停用' : '忙碌中');
      }

      exhausted.push(model);
      lastErr = e;
      LogLib.warn(`${QuotaLib.displayName(model)} ${why}${e.status ? `（HTTP ${e.status}）` : ''}，改用下一個模型`);
      progress(`${stepNo}${stepName}：${QuotaLib.displayName(model)}${why}，換下一個模型…`);
    }
  }
}

/** 這一場的 units 有哪幾個版本（照出現順序） */
function variantsInUnits() {
  const out = [];
  for (const u of units) {
    const v = u.variant || 'llm';
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

async function runPipelineInner() {
  const total = units.length;
  const multi = variantsInUnits().length > 1;
  // 一個版本有一段失敗，這個版本後面的段就先不送（多半也是額度或網路，送了白燒額度），
  // 但另一個版本照跑：它有自己的模型與額度桶
  const failedVariants = new Set();

    for (const u of units) {
      if (u.status === 'done') continue;
      const variant = u.variant || 'llm';
      if (failedVariants.has(variant)) continue;

      const trackName = u.track === 'me' ? '你的聲音' : '其他與會者';
      const segName = u.unitCount > 1
        ? `${trackName}（第 ${u.unitIndex + 1}/${u.unitCount} 段）`
        : trackName;
      const stepName = multi ? `${variant === 'stt' ? '版本一' : '版本二'}・${segName}` : segName;
      const stepNo = `[${units.filter(x => x.status === 'done').length + 1}/${total}] `;

      try {
        if (!u.fileUri) {
          progress(`${stepNo}正在上傳：${stepName}…`);
          const { fileUri, fileName } = await GeminiLib.withRetry(
            () => GeminiLib.uploadWav(settings.apiKey, u.wavBlob, `meet_${u.track}_${u.unitIndex}`),
            (m) => progress(`${stepNo}${stepName}：${m}`),
            { retryOn503: true }   // 上傳跟模型無關，塞車時原地重試才有意義
          );
          u.fileUri = fileUri;
          u.fileName = fileName;
        }

        progress(`${stepNo}正在轉錄：${stepName}…（約 1-3 分鐘）`);
        const result = await transcribeWithFallback(u, stepNo, stepName);
        const text = result.text || '';

        u.text = text;
        u.truncated = !!result.truncated;
        u.model = result.model || null;
        u.blankUnsure = !!result.blankUnsure;
        u.status = 'done';
        u.error = null;
        // 只記長度與人數，不記內文（除錯記錄要能放心傳回來）
        const spk = result.speakers != null ? `，分出 ${result.speakers} 人` : '';
        LogLib.info(`轉錄完成：${stepName}（${u.model}），${text.length} 字${spk}${u.truncated ? '（達輸出上限，可能被截斷）' : ''}`);
        GeminiLib.deleteFileQuiet(settings.apiKey, u.fileName);
        u.fileName = null;
      } catch (e) {
        u.status = 'failed';
        u.error = e.message;
        LogLib.error(`轉錄失敗：${stepName}，HTTP ${e.status || '網路/其他'}：${e.apiMessage || e.message}`);
        // 檔案不存在/沒權限時，重試要重新上傳
        if (e.status === 404 || e.status === 403) u.fileUri = null;
        failedVariants.add(variant); // 這個版本後面的段留給「重試」，另一個版本照跑
      }
    }

  const unfinished = units.filter(u => u.status !== 'done');
  const doneVariants = variantsInUnits().filter(v =>
    units.filter(u => (u.variant || 'llm') === v).every(u => u.status === 'done'));
  if (unfinished.length === 0) {
    await finishSuccess();
  } else if (doneVariants.length > 0) {
    // 有一個版本轉好了：先交出去，沒轉完的那個版本寫進警告，按「重新轉譯」只補它
    await finishSuccess();
  } else {
    const firstErr = unfinished.find(u => u.error);
    sendToBackground({
      type: 'pipeline-error',
      error: (firstErr ? firstErr.error : '轉錄未完成。')
        + `（還有 ${unfinished.length} 個段落未完成，音訊都還在，可按「重試」續跑或「下載錄音檔」保存）`,
      canRetry: true
    });
  }
}

/** 版本的顯示名稱：版本二寫出實際用的模型（可能中途換成 flash 接手） */
function variantTitle(variant, vUnits) {
  if (variant === 'stt') return VARIANTS.stt.name;
  const models = [];
  for (const u of vUnits) if (u.model && !models.includes(u.model)) models.push(u.model);
  return models.length
    ? `版本二（${models.map(m => QuotaLib.displayName(m)).join('、')}）`
    : VARIANTS.llm.name;
}

async function finishSuccess() {
  progress('正在合併逐字稿…');

  // 重轉提醒排最前面：使用者一打開就要先看到「這份是怎麼來的」
  const warnings = retryNote ? [retryNote, ...recordingWarnings] : [...recordingWarnings];
  const versions = [];   // [{ key, name, text }]
  const variants = variantsInUnits();
  const multi = variants.length > 1;
  partialDone = false;

  for (const v of variants) {
    const vUnits = units.filter(u => (u.variant || 'llm') === v);
    const title = variantTitle(v, vUnits);
    const tag = multi ? `${title}：` : '';

    if (!vUnits.every(u => u.status === 'done')) {
      partialDone = true;
      const err = (vUnits.find(u => u.error) || {}).error || '沒有轉完。';
      warnings.push(`${title}沒有轉完：${err}錄音還在，按下面的「🔄 重新轉譯」會只補轉這個版本。`);
      continue;
    }

    const merged = MergeLib.mergeUnits(vUnits.map(u => ({
      track: u.track,
      defaultLabel: u.track === 'me' ? '我' : '與會者 A',
      offsetSec: u.offsetSec,
      unitIndex: u.unitIndex,
      unitCount: u.unitCount,
      text: u.text,
      cutMap: u.cutMap
    })));
    versions.push({ key: v, name: title, text: merged.text || '（沒有辨識到任何發言）' });

    if (vUnits.some(u => u.truncated)) {
      warnings.push(`${tag}部分段落的逐字稿達到模型輸出上限，結尾可能被截斷。`);
    }
    const unsure = vUnits.filter(u => u.blankUnsure).map(u =>
      `「${u.track === 'me' ? '你的聲音' : '其他與會者'}」${u.unitCount > 1 ? `第 ${u.unitIndex + 1} 段` : ''}`);
    if (unsure.length) {
      warnings.push(`${tag}${unsure.join('、')}沒有轉出任何字，已當成沒有人說話。`
        + '如果那時候有人說話，按下面的「🔄 重新轉譯」再試一次。');
    }
    if (merged.fallbackCount > 0) {
      warnings.push(`${tag}有 ${merged.fallbackCount} 段逐字稿無法解析時間戳，已以原文照錄附在結尾。`);
    }
    const sttChunks = vUnits.filter(u => u.track === 'others').length;
    if (v === 'stt' && sttChunks > 1) {
      warnings.push(`${tag}「其他與會者」切成 ${sttChunks} 段分人，每段重新編 A、B，`
        + '名字後面標了第幾段；不同段的 A 不一定是同一個人。');
    }
  }

  // transcript 是給舊畫面與歷史去重用的單一文字；兩個版本時把兩份接在一起
  const transcript = versions.length === 1
    ? versions[0].text
    : versions.map(x => `═══ ${x.name} ═══\n${x.text}`).join('\n\n');

  const acked = await sendDone({
    transcript,
    versions,
    warnings,
    durationSec: recordingDurationSec
  });

  LogLib.info(`逐字稿完成：${versions.map(x => `${x.key} ${x.text.length} 字`).join('、')}`
    + `${partialDone ? '（有版本沒轉完）' : ''}，送達確認 ${acked ? '成功' : '失敗（資料保留，可重試）'}`);
  LogLib.flush(); // 本文件即將被 background 關閉，立刻送出最後一批 log

  // 音訊「不」釋放：逐字稿做出來了不代表使用者滿意——漏內容、幻聽都要能重新轉譯。
  // 清除時機改成三種：使用者按「清除錄音」、開始下一場錄音、開始新的匯入。
  // 沒送達時同樣保留：使用者按「重試」時 runPipeline 會發現全部單位已完成、直接重送結果。
}

/**
 * 只錄音模式的收尾：不做逐字稿，但走「完全同一條」完成路徑
 * （ack 確認、歷史紀錄、音訊保留、錄音檔下載都沿用），
 * 逐字稿欄位放一段說明文字，UI 因此一行都不用改。
 */
async function finishRecordOnly() {
  const warnings = [
    '本場是「只錄音」模式，沒有送去做逐字稿。錄音檔已經開始下載。',
    ...recordingWarnings
  ];

  const acked = await sendDone({
    transcript: '（這場是「只錄音」模式，沒有做逐字稿。錄音檔已經存到你的「下載」資料夾，'
      + '兩軌分開：一軌是你的麥克風，一軌是分頁的聲音。'
      + '如果後來又想要逐字稿，按下面的「🔄 重新轉譯」就可以補做。）',
    warnings,
    durationSec: recordingDurationSec,
    recordOnly: true
  });

  LogLib.info(`只錄音完成：${fmtSec(recordingDurationSec)}，送達確認 ${acked ? '成功' : '失敗（資料保留，可重試）'}`);
  LogLib.flush();
}

/** 完成訊息必須「收到 background 的確認」才算送達——音訊在確認之前不釋放 */
async function sendDone(fields) {
  const payload = { target: 'background', type: 'pipeline-done', ...fields };
  for (let i = 0; i < 5; i++) {
    try {
      const res = await chrome.runtime.sendMessage(payload);
      if (res && res.ok) return true;
    } catch (e) { /* SW 可能正在喚醒，稍後重送 */ }
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

/** 釋放保留的音訊與相關資源（清除錄音、開新的一場都走這裡） */
function releaseAudio() {
  segments = { me: [], others: [] };
  units = [];
  partialDone = false;
  builtForMode = null;
  recordingWarnings = [];
  retryNote = null;
  recordingDurationSec = 0;
  pauseCount = 0;
  for (const url of downloadUrls) {
    try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
  }
  downloadUrls = [];
}

/**
 * 用留著的音訊重跑一次轉錄。
 * 條件與上次相同（模型 temperature 0.1），所以真正有意義的是
 * 換過模型／API Key 之後重跑，或上次的結果被截斷。
 */
async function retranscribe() {
  // 兩個版本只轉好一個、轉法也沒改：只補沒轉完的那個版本，轉好的不重送（失敗的請求也算額度）
  const mode = (settings && settings.mode) || 'both';
  if (partialDone && units.length > 0 && builtForMode === mode) {
    LogLib.info('重新轉譯：只補沒轉完的版本');
    for (const u of units) if (u.status === 'failed') u.status = 'pending';
    retryNote = '這次補轉了上次沒轉完的版本。';
    await runPipeline();
    return;
  }

  LogLib.info('重新轉譯');
  units = [];
  await resetLastGood();
  buildUnits();

  if (units.length === 0) {
    sendToBackground({
      type: 'pipeline-error',
      error: '兩條音軌都沒有可以轉錄的內容（整場幾乎無聲），重新轉譯也救不回來。',
      canRetry: false
    });
    return;
  }

  retryNote = '本次為重新轉譯的結果。';
  await runPipeline();
}

// ------------------------------------------------------------
// 錄音檔下載：兩軌各組成一個 WAV
// 兩種觸發——使用者手動按「下載錄音檔」，或錄音一結束 background 依
// 「錄音結束就先保存錄音檔」設定自動呼叫（都走同一條路：background 代發 downloads）
// ------------------------------------------------------------

function prepareDownload() {
  const files = [];
  const date = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  // 帶到「時分」：同一天開好幾場會時，檔名才不會撞在一起（撞名 Chrome 會自動加 (1)，很難分辨）
  const stamp = `${date.getFullYear()}-${p2(date.getMonth() + 1)}-${p2(date.getDate())}_${p2(date.getHours())}${p2(date.getMinutes())}`;

  for (const track of ['me', 'others']) {
    const segs = segments[track];
    const total = segs.reduce((a, s) => a + s.samples, 0);
    if (total === 0) continue;
    const blob = AudioLib.buildWavBlob(segs.map(s => s.pcmBlob), total);
    const url = URL.createObjectURL(blob);
    downloadUrls.push(url);
    files.push({
      url,
      filename: `錄音_${track === 'me' ? '我的聲音' : '分頁聲音'}_${stamp}.wav`
    });
  }
  LogLib.info(`準備錄音檔下載：${files.length} 個 WAV`);
  return files;
}
