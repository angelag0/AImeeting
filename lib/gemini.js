// ============================================================
// lib/gemini.js — Gemini API 客戶端（在 offscreen document 中執行）
// ============================================================
// 職責：
// 1. Files API 上傳（fetch 直接用 Blob 當 body，零 base64、零 atob）
// 2. generateContent 轉錄單一音訊單位
// 3. 錯誤分流：429/503/回空白標成「該換模型」丟給上層，只有網路錯誤才原地重試
// 4. thinking 相容層：gemini-4 用 thinkingLevel low、gemini-3.x 用 minimal、gemini-2.5 用 thinkingBudget
// 6. 語音轉文字專用模型（transcribe-1）另一條路：transcribeUnitStt＋sttToLines
// 5. RPM 節流：依模型算間隔（Flash 5 RPM、Flash Lite 15 RPM），分模型計帳
//
// 模型的挑選與輪替不在這裡，在 lib/quota.js。
// ============================================================

const GeminiLib = (() => {

  const BASE = 'https://generativelanguage.googleapis.com';
  const FILE_READY_TRIES = 120;      // 每 5 秒輪詢一次，最長等 10 分鐘
  const FILE_READY_INTERVAL_MS = 5000;

  // RPM 節流：舊版寫死 7 秒並註明「免費層約 10 RPM」，但 2026-08-22 於
  // AI Studio 額度頁實測，Flash 系列其實只有 5 RPM（Flash Lite 才 15）。
  // 7 秒＝每分鐘 8.5 次，本身就會撞 429。改成依模型算間隔，多留 10% 緩衝。
  function genCallGapMs(model) {
    const rpm = (typeof QuotaLib !== 'undefined' && QuotaLib.defaultRpm)
      ? QuotaLib.defaultRpm(model || '')
      : 5;
    return Math.ceil((60 * 1000) / rpm * 1.1);
  }

  // 節流帳要分模型記：換模型等於換一個額度桶，不該被前一個模型的間隔卡住
  const lastGenCallAt = {};

  // ---------------------------------------------------------
  // 提示詞
  // ---------------------------------------------------------

  // 注意：提示詞裡「絕對不要」放完整的範例發言句——實測發現音訊
  // 遇到靜音時，模型會把範例句整句抄進逐字稿（幻聽的來源之一）。
  const COMMON_RULES = `3. 忠實轉錄原始發言，不要摘要、不要修飾語意；無法辨識的部分以 [...] 標記。
4. 中英文夾雜時，英文詞彙、人名、產品名、縮寫（如 API、OKR）保留英文原文，不要翻譯。
5. 數字、金額、日期照實轉錄，使用台灣慣用標點（，。？）。
6. 沒有人說話的時段直接略過，不要輸出任何東西；寧可少寫，也絕對不要編造沒有聽到的內容。
7. 只輸出逐字稿本身，不要有開場白、結尾說明或其他文字。
8. 這段音訊中較長的無聲片段已被預先剪除，段落之間可能出現話題跳接，這是正常現象，照聽到的內容轉錄即可。`;

  const PROMPT_ME = `你是一位專業的中文逐字稿聽寫員。
這段音訊「只有一位說話者」，就是「我」本人（透過麥克風直接錄製）。

請將音訊轉錄為繁體中文（台灣用語）逐字稿，嚴格遵守以下規則：
1. 每一段發言獨立成一行，行首標註該段「開始」的時間戳，格式為 [分:秒]，例如 [0:05]、[12:40]；超過 60 分鐘用累計分鐘表示，例如 [75:12]。
2. 時間戳後面直接接發言內容，不要加名字或其他標記。
${COMMON_RULES}`;

  const PROMPT_OTHERS = `你是一位專業的中文逐字稿聽寫員。
這段音訊來自線上會議，包含「一位或多位其他與會者」的聲音（不包含我本人）。

請將音訊轉錄為繁體中文（台灣用語）逐字稿，嚴格遵守以下規則：
1. 每一段發言獨立成一行，格式為：[分:秒]【與會者 A】發言內容
2. 時間戳為該段「開始」的時間，格式 [分:秒]，例如 [0:05]、[12:40]；超過 60 分鐘用累計分鐘表示，例如 [75:12]。請盡量根據音色、語速分辨不同說話者，分別標【與會者 A】、【與會者 B】…；若聽起來只有一位，全部標【與會者 A】。
${COMMON_RULES}`;

  const SEGMENT_NOTE = '\n\n注意：這是一場會議錄音的其中一段，時間戳一律從這段音訊的 0:00 起算即可，不要猜測它在整場會議中的位置。';

  function buildPrompt(track, isSegmented) {
    const base = track === 'me' ? PROMPT_ME : PROMPT_OTHERS;
    return isSegmented ? base + SEGMENT_NOTE : base;
  }

  // ---------------------------------------------------------
  // 錯誤處理與重試
  // ---------------------------------------------------------

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  /**
   * fetch 包裝：非 2xx 丟出帶 status / apiMessage / errJson 的錯誤。
   * 一律帶逾時（timeoutMs），連線僵死不會讓整條管線永遠卡住。
   */
  async function doFetch(url, opts, timeoutMs) {
    let res;
    try {
      res = await fetch(url, {
        ...opts,
        signal: AbortSignal.timeout(timeoutMs || 120000)
      });
    } catch (e) {
      const err = new Error(
        e && e.name === 'TimeoutError'
          ? '連線逾時（伺服器太久沒有回應），請按「重試」。'
          : '網路連線失敗，請確認網路後按「重試」。'
      );
      err.isNetwork = true;
      throw err;
    }
    if (!res.ok) {
      let errJson = {};
      try { errJson = await res.json(); } catch (e) { /* ignore */ }
      const apiMessage = errJson.error && errJson.error.message ? errJson.error.message : res.statusText;
      const err = new Error(friendlyMessage(res.status, apiMessage));
      err.status = res.status;
      err.apiMessage = apiMessage;
      err.errJson = errJson;
      throw err;
    }
    return res;
  }

  function friendlyMessage(status, apiMessage) {
    const msg = apiMessage || '';
    if (status === 400 && /api[ _]?key/i.test(msg)) {
      return 'API Key 無效，請到「設定」檢查金鑰是否貼錯。';
    }
    if (status === 403) {
      return `API Key 沒有使用權限（${msg}）。請到 Google AI Studio 重新建立金鑰。`;
    }
    if (status === 404) {
      return '這個模型已經被 Google 停用了。按「重試」會自動改用其他還能用的模型。';
    }
    if (status === 429) {
      return '這個模型的免費額度用完了（429）。';
    }
    if (status === 503) {
      return 'Google 這個模型的伺服器忙碌中（503）。';
    }
    if (status >= 500) {
      return `Gemini 伺服器暫時出錯（${status}），請稍後按「重試」。`;
    }
    return `Gemini API 錯誤 (${status})：${msg}`;
  }

  /** 從 429 回應解析官方建議的等待秒數（RetryInfo.retryDelay，如 "58s"） */
  function parseRetryDelaySec(errJson) {
    try {
      const details = errJson.error && errJson.error.details ? errJson.error.details : [];
      for (const d of details) {
        if (d['@type'] && d['@type'].includes('RetryInfo') && d.retryDelay) {
          const sec = parseFloat(String(d.retryDelay).replace('s', ''));
          if (!isNaN(sec) && sec > 0) return Math.ceil(sec);
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /**
   * 這個錯誤該不該「換一個模型重送」？
   *
   * 429（額度滿）與 503（塞車）都是「這個模型現在不行」，
   * 但別的模型有各自獨立的額度桶，換過去往往立刻就成功。
   * 舊版對這兩種錯誤原地重試最多 6 次，每一次都消耗額度，
   * 是 2026-08-22 那次「連五天轉不出來」的直接成因。
   */
  function shouldSwitchModel(err) {
    if (!err) return false;
    if (err.status === 429 || err.status === 503) return true;
    // 模型被 Google 停用時回 404（2.5 系列就是這樣消失的），換一個還活著的
    // 模型就能繼續。但「上傳的檔案過期」也是 404，那個要重新上傳而不是換
    // 模型，靠錯誤訊息裡有沒有提到 model 來區分。
    if (err.status === 404 && /model/i.test(err.apiMessage || '')) return true;
    // 回空白或拒絕處理（見 extractTranscript）：同一段錄音換一個模型常常就轉得出來
    if (err.blank) return true;
    return false;
  }

  /**
   * 網路層重試——只處理「換模型也救不了」的錯誤。
   *
   * - 429 / 503 / 回空白 → 完全不重試，直接丟出，交給上層換模型（見 shouldSwitchModel）
   * - 網路斷線／逾時／500、502、504 → 這是連線或 Google 內部的問題，
   *   換模型沒有意義，等一下再送同一個。但只重試 2 次（舊版 3 次），
   *   而且退避縮短為 5s → 20s，避免拖太久又白燒額度。
   * - 其他 4xx → 直接丟出，重試也不會好
   *
   * 註：等待期間 onWait 會持續回報進度，順帶讓 background 的
   *     「20 分鐘無進度」看門狗不會誤判成卡死。
   * @param {Function} fn 要執行的非同步工作
   * @param {Function} onWait (message) => void，等待時回報進度
   */
  const TRANSIENT_DELAYS = [5000, 20000];

  /**
   * @param {Object} [opts]
   * @param {boolean} [opts.retryOn503] 檔案上傳專用。Files API 的 503 換模型救不了
   *   （上傳跟模型無關），所以上傳時要原地重試；轉錄則相反，要丟出去換模型。
   */
  async function withRetry(fn, onWait, opts) {
    const retryOn503 = !!(opts && opts.retryOn503);
    let transientRetries = 0;

    while (true) {
      try {
        return await fn();
      } catch (err) {
        // 交給上層換模型，別在這裡燒額度
        if (shouldSwitchModel(err) && !(retryOn503 && err.status === 503)) throw err;

        const isTransient = err.isNetwork || err.status >= 500;
        if (isTransient && transientRetries < TRANSIENT_DELAYS.length) {
          const waitMs = TRANSIENT_DELAYS[transientRetries];
          transientRetries++;
          if (onWait) {
            onWait(`連線出錯，${Math.round(waitMs / 1000)} 秒後自動重試（第 ${transientRetries}/${TRANSIENT_DELAYS.length} 次）…`);
          }
          await sleep(waitMs);
          continue;
        }
        throw err;
      }
    }
  }

  // ---------------------------------------------------------
  // Files API
  // ---------------------------------------------------------

  /**
   * 上傳 WAV Blob 到 Files API 並等待處理完成。
   * @returns {Promise<{fileUri: string, fileName: string}>}
   */
  async function uploadWav(apiKey, wavBlob, displayName) {
    // Step 1: 初始化 resumable upload
    const initRes = await doFetch(`${BASE}/upload/v1beta/files?key=${apiKey}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(wavBlob.size),
        'X-Goog-Upload-Header-Content-Type': 'audio/wav'
      },
      body: JSON.stringify({ file: { display_name: displayName } })
    }, 60 * 1000);

    const uploadUrl = initRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) throw new Error('無法取得上傳 URL，請按「重試」。');

    // Step 2: 上傳音訊（Blob 直接當 body，由瀏覽器串流，不佔 JS 記憶體）
    // 逾時放寬到 30 分鐘：45 分鐘的音檔約 86MB，慢速網路要傳一陣子
    const upRes = await doFetch(uploadUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize'
      },
      body: wavBlob
    }, 30 * 60 * 1000);

    const fileInfo = await upRes.json();
    const fileUri = fileInfo.file && fileInfo.file.uri;
    const fileName = fileInfo.file && fileInfo.file.name;
    if (!fileUri) throw new Error('上傳完成但無法取得檔案位址，請按「重試」。');

    // Step 3: 等待伺服器端處理完成
    await waitForFileReady(apiKey, fileName);

    return { fileUri, fileName };
  }

  async function waitForFileReady(apiKey, fileName) {
    for (let i = 0; i < FILE_READY_TRIES; i++) {
      try {
        const res = await doFetch(`${BASE}/v1beta/${fileName}?key=${apiKey}`, {}, 30 * 1000);
        const data = await res.json();
        if (data.state === 'ACTIVE') return;
        if (data.state === 'FAILED') throw new Error('Gemini 端音訊處理失敗，請按「重試」。');
      } catch (e) {
        if (e.status && e.status < 500 && !e.isNetwork) throw e; // 4xx 直接失敗
        // 網路/5xx：當作還沒好，繼續輪詢
      }
      await sleep(FILE_READY_INTERVAL_MS);
    }
    throw new Error('Gemini 端音訊處理超時（10 分鐘），請按「重試」。');
  }

  /** 轉錄成功後把已上傳的檔案刪掉（免費層 20GB 額度，主動清比較保險） */
  async function deleteFileQuiet(apiKey, fileName) {
    if (!fileName) return;
    try {
      await fetch(`${BASE}/v1beta/${fileName}?key=${apiKey}`, { method: 'DELETE' });
    } catch (e) { /* 清不掉也沒關係，48 小時會自動刪 */ }
  }

  // ---------------------------------------------------------
  // generateContent
  // ---------------------------------------------------------

  /**
   * thinking 相容層：各代的參數不同，其他模型不帶。
   * Gemini 4 不收 minimal（官方「thinking」頁 2026-12：Not supported on Gemini 4 models），
   * 最低一級是 low，也沒有關掉思考的選項。
   */
  function buildThinkingConfig(model) {
    if (/^gemini-4/.test(model)) return { thinkingLevel: 'low' };
    if (/^gemini-3/.test(model)) return { thinkingLevel: 'minimal' };
    if (/^gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
    return null;
  }

  /**
   * 轉錄一個音訊單位。
   * @returns {Promise<{text: string, truncated: boolean}>}
   */
  async function transcribeUnit(apiKey, model, fileUri, systemPrompt) {
    // RPM 節流：距離「同一個模型」的上一次 generateContent 要夠久
    const wait = (lastGenCallAt[model] || 0) + genCallGapMs(model) - Date.now();
    if (wait > 0) await sleep(wait);

    const url = `${BASE}/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const makeBody = (withThinking) => {
      const generationConfig = { temperature: 0.1 };
      const tc = withThinking ? buildThinkingConfig(model) : null;
      if (tc) generationConfig.thinkingConfig = tc;
      return JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{
          parts: [
            { text: '請將這段會議音訊轉錄為逐字稿。' },
            { fileData: { mimeType: 'audio/wav', fileUri } }
          ]
        }],
        generationConfig
      });
    };

    // 轉錄長音訊要等很久，逾時設 15 分鐘（真僵死時才切斷，可重試）
    const GEN_TIMEOUT_MS = 15 * 60 * 1000;

    lastGenCallAt[model] = Date.now();
    let res;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeBody(true)
      }, GEN_TIMEOUT_MS);
    } catch (err) {
      // 兜底：thinking 參數不被此模型接受時，去掉再試一次
      if (err.status === 400 && /thinking/i.test(err.apiMessage || '')) {
        lastGenCallAt[model] = Date.now();
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: makeBody(false)
        }, GEN_TIMEOUT_MS);
      } else {
        throw err;
      }
    }

    const data = await res.json();
    return extractTranscript(data);
  }

  // ---------------------------------------------------------
  // 語音轉文字專用模型（gemini-transcribe-1，2026-12-10 上市）
  // ---------------------------------------------------------
  // 跟上面的一般模型完全不同：不收提示詞、不收 temperature 與 thinking，
  // 只收 generationConfig.audioTranscriptionConfig 裡的幾個開關；
  // 回的也不是一段文字，而是一個說話段落一個 part（audioTranscription 欄位，
  // 帶 speakerLabel 與每個詞的起訖時間）。所以另寫一條路，最後轉成跟
  // 提示詞要求的同一種格式「[分:秒]【誰】內容」，合併那一層（merge.js）就不用分辨。
  //
  // 分說話者（diarization）只對 15 分鐘以內的錄音有效（官方 transcribe 頁），
  // 所以 offscreen 給這個模型的「其他與會者」軌切成 ≤14 分鐘一段。
  // 語言表裡國語只有簡體（cmn-Hans-CN），轉出來可能是簡體——使用者說沒關係，
  // 她要的是分人分得對（2026-12-18）。

  const STT_LINE_GAP_SEC = 1.5;     // 同一個人的長段落裡，停頓這麼久就換一行
  const STT_LONG_PART_SEC = 90;     // 一個段落超過這麼長才用詞的時間切行；短的整段一行，標點最完整

  function parseOffsetSec(v) {
    if (v == null) return null;
    const n = parseFloat(String(v).replace(/s$/, ''));
    return isNaN(n) ? null : n;
  }

  /** 詞接起來：兩邊都是英數字才補空格，中文直接接 */
  function joinWord(acc, word) {
    const w = String(word || '');
    if (!acc) return w;
    if (/[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(w)) return acc + ' ' + w;
    return acc + w;
  }

  function fmtMinSec(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /**
   * 把 transcribe-1 的回應轉成「[分:秒]【誰】內容」一行一段（純函式，可測試）。
   * @param {Object} data generateContent 的回應
   * @param {Object} opts
   * @param {string} [opts.fixedLabel] 整段都標這個名字（「我」那一軌）
   * @param {number|null} [opts.chunkNo] 這一軌切成好幾段時是第幾段（1 起算）；
   *   每一段模型重新編號說話者，所以名字後面標段號，不讓人誤以為跨段是同一個人
   * @returns {{text:string, truncated:boolean, speakers:number}}
   */
  function sttToLines(data, opts) {
    const o = opts || {};
    const cand = data && data.candidates && data.candidates[0];
    if (!cand || !cand.content || !Array.isArray(cand.content.parts)) {
      if (cand && cand.finishReason === 'SAFETY') {
        throw new Error('Gemini 因安全過濾而拒絕處理此音訊。');
      }
      throw new Error('Gemini 沒有回傳逐字稿內容，請按「重試」。');
    }

    const letters = new Map();   // speakerLabel → A、B、C…（照第一次出現的順序）
    const nameOf = (spk) => {
      if (o.fixedLabel) return o.fixedLabel;
      const key = spk == null ? '?' : String(spk);
      if (!letters.has(key)) letters.set(key, String.fromCharCode(65 + (letters.size % 26)));
      const suffix = o.chunkNo ? `（第 ${o.chunkNo} 段）` : '';
      return `與會者 ${letters.get(key)}${suffix}`;
    };

    const lines = [];
    let lastT = 0;
    let plain = [];   // 沒有 audioTranscription 結構的純文字（退路）

    for (const p of cand.content.parts) {
      const at = p && p.audioTranscription;
      if (!at) {
        if (p && p.text) plain.push(p.text);
        continue;
      }
      const label = nameOf(at.speakerLabel);
      const words = Array.isArray(at.words) ? at.words : [];
      const text = String(at.text || '').trim();

      if (!words.length) {
        if (text) lines.push({ t: lastT, label, text });
        continue;
      }

      const start = parseOffsetSec(words[0].startOffset);
      const end = parseOffsetSec(words[words.length - 1].endOffset);
      const t0 = start != null ? start : lastT;

      if (text && (end == null || end - t0 <= STT_LONG_PART_SEC)) {
        lines.push({ t: t0, label, text });
        lastT = t0;
        continue;
      }

      // 長段落（多半是只有一個人的那一軌）：照詞與詞之間的停頓切行
      let cur = null;
      for (const w of words) {
        const s = parseOffsetSec(w.startOffset);
        const e = parseOffsetSec(w.endOffset);
        if (!cur || (s != null && cur.end != null && s - cur.end >= STT_LINE_GAP_SEC)) {
          if (cur && cur.text) lines.push({ t: cur.t, label, text: cur.text });
          cur = { t: s != null ? s : lastT, end: e, text: '' };
        }
        cur.text = joinWord(cur.text, w.word);
        if (e != null) cur.end = e;
      }
      if (cur && cur.text) lines.push({ t: cur.t, label, text: cur.text });
      lastT = cur ? cur.t : lastT;
    }

    let out = lines.map(l => `[${fmtMinSec(l.t)}]【${l.label}】${l.text}`).join('\n');
    if (!out && plain.length) out = plain.join('\n').trim();
    return {
      text: out,
      truncated: cand.finishReason === 'MAX_TOKENS',
      speakers: o.fixedLabel ? 1 : letters.size
    };
  }

  /**
   * 用語音轉文字專用模型轉一個音訊單位。
   * @param {Object} opts { diarization:boolean, fixedLabel?:string, chunkNo?:number }
   * @returns {Promise<{text:string, truncated:boolean, speakers:number}>}
   */
  async function transcribeUnitStt(apiKey, model, fileUri, opts) {
    const o = opts || {};
    const wait = (lastGenCallAt[model] || 0) + genCallGapMs(model) - Date.now();
    if (wait > 0) await sleep(wait);

    const url = `${BASE}/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const body = JSON.stringify({
      contents: [{ parts: [{ fileData: { mimeType: 'audio/wav', fileUri } }] }],
      generationConfig: {
        audioTranscriptionConfig: {
          mode: 'VERBATIM',          // 分說話者與時間戳都只有逐字模式能用
          wordTimestamp: true,
          diarization: !!o.diarization
        }
      }
    });

    lastGenCallAt[model] = Date.now();
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    }, 15 * 60 * 1000);
    const data = await res.json();
    return sttToLines(data, o);
  }

  /** 這個模型是不是語音轉文字專用的（要走 transcribeUnitStt） */
  function isSttModel(model) {
    return /transcribe/.test(String(model || ''));
  }

  // 這幾種結束原因是「模型拒絕處理」，不是「沒聽到人說話」
  const REFUSED_REASONS = ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'];

  /**
   * 從一般模型的回應取出逐字稿（純函式，可測試）。
   *
   * 沒有字就丟出帶 blank 記號的錯，讓上層換下一個模型（5.8.1 起）。
   * 舊版把空白當成功收下，有人說話的那一段就無聲無息少掉。
   * 錯誤另帶兩個記號，給 judgeBlank 分辨「真的沒人說話」：
   * - quiet：模型正常講完、只是沒有字（提示詞要它沒人說話就不要輸出）
   * - refused：安全過濾之類的拒絕，不能當成沒人說話
   */
  function extractTranscript(data) {
    const cand = data && data.candidates && data.candidates[0];
    const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    const text = parts.map(p => p.text || '').join('\n').trim();
    if (text) return { text, truncated: cand.finishReason === 'MAX_TOKENS' };

    const reason = (cand && cand.finishReason) || '';
    const refused = REFUSED_REASONS.includes(reason)
      || !!(data && data.promptFeedback && data.promptFeedback.blockReason);
    const err = new Error(refused
      ? 'Gemini 因安全過濾而拒絕處理此音訊。'
      : 'Gemini 回了空白，沒有轉出這一段的逐字稿。');
    err.blank = true;
    err.refused = refused;
    err.quiet = !!cand && !refused && (reason === '' || reason === 'STOP');
    throw err;
  }

  // 另一個版本在同一段聽到這麼多字，就認定真的有人說話。
  // 幾個字可能是把雜音聽成「嗯」，不能因此讓整個版本失敗。
  const BLANK_HEARD_MIN_CHARS = 20;

  /**
   * 能問的模型都問過、沒有一個轉出字來：這一段是沒人說話，還是轉失敗？（純函式，可測試）
   *
   * 整軌無聲的 VAD 已經擋掉不送；會走到這裡的是「有聲音但沒人說話」
   * （鍵盤聲、冷氣聲），只聽不說的會議很常見，當成失敗會讓整個版本交不出來。
   * @param {Array<{quiet:boolean, refused:boolean}>} blanks 回空白的那幾次
   * @param {number|null} heardChars 另一個版本在同一段聽到幾個字；null＝沒有另一個版本可對
   * @returns {'empty'|'unsure'|'failed'} empty＝收成空的；unsure＝收成空的但要提醒；failed＝算失敗
   */
  function judgeBlank(blanks, heardChars) {
    const list = blanks || [];
    if (!list.some(b => b.quiet) || list.some(b => b.refused)) return 'failed';
    if (heardChars === 0) return 'empty';
    if (heardChars != null && heardChars >= BLANK_HEARD_MIN_CHARS) return 'failed';
    return 'unsure';
  }

  return {
    buildPrompt,
    withRetry,
    uploadWav,
    deleteFileQuiet,
    transcribeUnit,
    transcribeUnitStt,
    isSttModel,
    sttToLines,            // 供測試
    extractTranscript,     // 供測試
    judgeBlank,
    shouldSwitchModel,
    genCallGapMs,
    buildThinkingConfig,   // 供測試
    friendlyMessage,       // 供測試
    parseRetryDelaySec     // 供測試
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = GeminiLib;
}
