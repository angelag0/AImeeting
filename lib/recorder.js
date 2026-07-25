// ============================================================
// lib/recorder.js — 雙軌分段錄音引擎
// ============================================================
// 軌道 me（我）    ＝ 麥克風（可指定裝置，錯誤時退回預設）
// 軌道 others（其他人）＝ 分頁音訊（tabCapture）
//
// 設計重點：
// 1. 分段錄音：每 10 分鐘把 MediaRecorder 停掉重建，得到「可獨立解碼」
//    的 webm 段（timeslice 的 chunk 沒有檔頭、不能獨立解碼，必須重建）。
//    換段時「先啟動新的、再停舊的」，縫隙趨近於零。
// 2. 段落事件經過「每軌一條的發射佇列」送出，保證同軌段落嚴格照時間
//    順序到達（含斷線補靜音的 gap 事件），上層串接 WAV 才不會亂序。
// 3. 麥克風即時監測：從開始錄音起完全收不到任何聲音超過 5 分鐘
//    → 發警告（對付「壞掉的麥克風錄了整場無聲」；只要曾收到聲音
//    就不再警告，避免「多聽少說」的使用者被誤報）。
// 4. 斷線處理：麥克風斷線（藍牙不穩）→ 自動用預設裝置重新接上，
//    並補一段等長的靜音讓兩軌時間對得起來；Meet 分頁被關 → 通知
//    上層自動結束錄音，已錄內容照常轉逐字稿。
// ============================================================

const RecorderLib = (() => {

  const SEGMENT_MS = 10 * 60 * 1000;   // 每 10 分鐘一段
  const CHUNK_MS = 10000;              // MediaRecorder 每 10 秒 flush 一次
  const AUDIO_BITRATE = 48000;         // 48kbps opus 對語音綽綽有餘
  const SILENCE_RMS = 1e-4;            // 低於此音量視為「完全無聲」
  const SILENCE_WARN_SEC = 300;        // 連續無聲 5 分鐘發警告

  function pickMime() {
    return MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
  }

  /**
   * 單一軌道的分段錄音器（支援中途換 stream）。
   * 所有段落與 gap 都經過 emitChain 佇列送出，保證同軌事件嚴格有序，
   * 即使 rotate / finish / replaceStream 交錯呼叫也不會亂序或重複。
   * @param {Function} emitSegment (track, blob, index, durationMs) => void
   * @param {Function} emitGap     (track, ms) => void
   */
  function makeTrackRecorder(track, stream, emitSegment, emitGap) {
    let index = 0;
    let current = null;   // { rec, stopped, beganAt }
    let finished = false;
    let emitChain = Promise.resolve();

    function begin() {
      const rec = new MediaRecorder(stream, {
        mimeType: pickMime(),
        audioBitsPerSecond: AUDIO_BITRATE
      });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      const stopped = new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType }));
      });
      rec.start(CHUNK_MS);
      current = { rec, stopped, beganAt: Date.now() };
    }

    /** 收掉目前的錄音器，把段落排進發射佇列（不等待，佇列保證順序） */
    function closeCurrent() {
      const old = current;
      current = null;
      if (!old) return;
      if (old.rec.state !== 'inactive') {
        try { old.rec.stop(); } catch (e) { /* 已停止 */ }
      }
      const stoppedAt = Date.now();
      emitChain = emitChain.then(async () => {
        const blob = await old.stopped;
        emitSegment(track, blob, index++, stoppedAt - old.beganAt);
      }).catch(() => {});
    }

    return {
      start() { begin(); },

      /** 換段：先啟動新的錄音器再收掉舊的，縫隙趨近於零 */
      rotate() {
        if (finished || !current) return;
        const old = current;
        begin(); // 新的先就位（current 已指向新錄音器）
        if (old.rec.state !== 'inactive') {
          try { old.rec.stop(); } catch (e) { /* 已停止 */ }
        }
        const stoppedAt = Date.now();
        emitChain = emitChain.then(async () => {
          const blob = await old.stopped;
          emitSegment(track, blob, index++, stoppedAt - old.beganAt);
        }).catch(() => {});
      },

      /** 換 stream（麥克風斷線重接），gapMs 為斷線期間長度（補靜音用） */
      replaceStream(newStream, gapMs) {
        if (finished) return;
        closeCurrent(); // 佇列：斷線前的段落
        if (gapMs > 0) {
          emitChain = emitChain.then(() => { emitGap(track, gapMs); }).catch(() => {});
        }
        stream = newStream;
        begin();        // 之後的段落自然排在 gap 後面
      },

      /** 結束：收掉最後一段，等佇列清空（保證所有段落都已送出） */
      async finish() {
        if (finished) return;
        finished = true;
        closeCurrent();
        await emitChain;
      }
    };
  }

  class DualRecorder {

    /**
     * @param {Object} opts
     * @param {string} opts.streamId      tabCapture 的 stream ID
     * @param {string|null} opts.micDeviceId 指定的麥克風裝置（可為空）
     * @param {Function} opts.onEvent     (type, payload) => void
     *   事件（同軌事件保證依時間順序到達）：
     *   'segment' {track, blob, index, durationMs}
     *   'gap' {track, ms}                斷線造成的空缺（上層補靜音）
     *   'warning' {code, message}
     *   'mic-active' {}                  無聲警告後聲音恢復
     *   'tab-ended' {}                   Meet 分頁被關閉
     */
    constructor({ streamId, micDeviceId, onEvent }) {
      this.streamId = streamId;
      this.micDeviceId = micDeviceId || null;
      this.onEvent = onEvent;
      this.active = false;
      this.stopping = false;

      this.tabStream = null;
      this.micStream = null;
      this.audioCtx = null;       // 回放 + 音量監測共用
      this.analyser = null;
      this.analyserSrc = null;
      this.monitorTimer = null;
      this.rotateTimer = null;
      this.tabRec = null;
      this.micRec = null;

      this.silentSec = 0;
      this.silenceWarned = false;
      this.everHeardSound = false;
      this.micReacquiring = false;
    }

    async start() {
      try {
        // 1. 分頁音訊（其他與會者）。此刻 Meet 分頁會被靜音，之後手動回放
        this.tabStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: this.streamId
            }
          }
        });

        // 2. 麥克風（我）。優先用指定裝置，失敗退回預設並警告
        this.micStream = await this.acquireMic(true);

        // 3. 把分頁音訊播回耳機/喇叭（tabCapture 會讓原分頁靜音）
        this.audioCtx = new AudioContext();
        this.audioCtx.createMediaStreamSource(this.tabStream)
          .connect(this.audioCtx.destination);
        this.audioCtx.resume().catch(() => {});

        // 4. 麥克風音量監測（只分析，不接到喇叭，不會有回音）
        this.hookAnalyser();

        // 5. 兩軌分段錄音
        const emitSegment = (track, blob, index, durationMs) =>
          this.onEvent('segment', { track, blob, index, durationMs });
        const emitGap = (track, ms) => this.onEvent('gap', { track, ms });

        this.tabRec = makeTrackRecorder('others', this.tabStream, emitSegment, emitGap);
        this.micRec = makeTrackRecorder('me', this.micStream, emitSegment, emitGap);
        this.tabRec.start();
        this.micRec.start();

        this.rotateTimer = setInterval(() => {
          this.tabRec.rotate();
          this.micRec.rotate();
        }, SEGMENT_MS);

        // 6. 斷線處理
        this.hookTrackEnded();

        this.active = true;
      } catch (err) {
        // 任一步失敗就把已開的資源全部釋放，Meet 分頁才不會卡在靜音
        this.releaseAll();
        throw err;
      }
    }

    async acquireMic(allowFallback) {
      const base = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      };
      if (this.micDeviceId) {
        try {
          return await navigator.mediaDevices.getUserMedia({
            audio: { ...base, deviceId: { exact: this.micDeviceId } }
          });
        } catch (e) {
          if (!allowFallback) throw e;
          this.onEvent('warning', {
            code: 'mic-fallback',
            message: '找不到設定中指定的麥克風，已改用系統預設麥克風。'
          });
        }
      }
      return await navigator.mediaDevices.getUserMedia({ audio: base });
    }

    hookAnalyser() {
      if (this.analyserSrc) { try { this.analyserSrc.disconnect(); } catch (e) {} }
      if (this.monitorTimer) clearInterval(this.monitorTimer);

      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyserSrc = this.audioCtx.createMediaStreamSource(this.micStream);
      this.analyserSrc.connect(this.analyser);

      const buf = new Float32Array(this.analyser.fftSize);
      this.monitorTimer = setInterval(() => {
        this.analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);

        if (rms < SILENCE_RMS) {
          this.silentSec++;
          // 只在「從開始錄音就一直沒有任何聲音」時警告一次；
          // 曾收到聲音代表麥克風是好的，之後安靜是正常的（在聽別人講）
          if (!this.everHeardSound && this.silentSec >= SILENCE_WARN_SEC && !this.silenceWarned) {
            this.silenceWarned = true;
            this.onEvent('warning', {
              code: 'mic-silent',
              message: `從開始錄音到現在，麥克風完全沒有收到任何聲音（已 ${Math.round(SILENCE_WARN_SEC / 60)} 分鐘）。可能選到壞掉的麥克風，請檢查本工具「設定 → 麥克風」與 Windows 音效設定。`
            });
          }
        } else {
          this.everHeardSound = true;
          this.silentSec = 0;
          if (this.silenceWarned) {
            this.silenceWarned = false;
            this.onEvent('mic-active', {});
          }
        }
      }, 1000);
    }

    hookTrackEnded() {
      const tabTrack = this.tabStream.getAudioTracks()[0];
      if (tabTrack) {
        tabTrack.onended = () => {
          if (this.active && !this.stopping) this.onEvent('tab-ended', {});
        };
      }
      this.hookMicEnded();
    }

    hookMicEnded() {
      const micTrack = this.micStream.getAudioTracks()[0];
      if (!micTrack) return;
      micTrack.onended = () => {
        if (this.active && !this.stopping) this.reacquireMic();
      };
    }

    /** 麥克風斷線（藍牙不穩）：嘗試重接一次，並補等長靜音維持兩軌對位 */
    async reacquireMic() {
      if (this.micReacquiring || this.stopping || !this.active) return;
      this.micReacquiring = true;
      const gapStart = Date.now();

      this.onEvent('warning', {
        code: 'mic-lost',
        message: '麥克風連線中斷（藍牙耳麥斷線？），正在嘗試重新連接…'
      });

      try {
        // 稍等一下讓系統切換裝置，再以預設裝置重取
        await new Promise(r => setTimeout(r, 2000));
        if (this.stopping || !this.active) return; // 使用者已按停止，別再開麥克風

        const newStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });

        // 取到新麥克風的瞬間再檢查一次：停止流程若已開始，立刻釋放，
        // 否則會留下一條永不關閉的麥克風（隱私問題）
        if (this.stopping || !this.active) {
          newStream.getTracks().forEach(t => t.stop());
          return;
        }

        this.micStream = newStream;
        // replaceStream 內部保證順序：斷線前段落 → 等長靜音 → 斷線後段落
        this.micRec.replaceStream(newStream, Date.now() - gapStart);
        this.hookAnalyser();
        this.hookMicEnded();

        this.onEvent('warning', {
          code: 'mic-reacquired',
          message: '麥克風已重新連接，錄音繼續。（中斷期間你的發言沒有錄到）'
        });
      } catch (e) {
        this.onEvent('warning', {
          code: 'mic-dead',
          message: '麥克風重新連接失敗，之後只會錄到其他與會者的聲音。'
        });
      } finally {
        this.micReacquiring = false;
      }
    }

    /** 結束錄音：收掉最後一段後釋放所有資源（段落經由 'segment' 事件送出） */
    async stopAll() {
      this.stopping = true;
      if (this.rotateTimer) { clearInterval(this.rotateTimer); this.rotateTimer = null; }
      if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = null; }

      try {
        await Promise.all([
          this.tabRec ? this.tabRec.finish() : Promise.resolve(),
          this.micRec ? this.micRec.finish() : Promise.resolve()
        ]);
      } finally {
        this.releaseAll();
        this.active = false;
      }
    }

    releaseAll() {
      if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = null; }
      if (this.rotateTimer) { clearInterval(this.rotateTimer); this.rotateTimer = null; }
      if (this.micStream) { this.micStream.getTracks().forEach(t => t.stop()); this.micStream = null; }
      if (this.tabStream) { this.tabStream.getTracks().forEach(t => t.stop()); this.tabStream = null; }
      if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; }
    }
  }

  return { DualRecorder, SEGMENT_MS };
})();
