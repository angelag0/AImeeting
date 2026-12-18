# AIMeeting — 雙軌錄音逐字稿助手（Chrome 擴充功能）

Chrome MV3 擴充功能：雙軌錄音（麥克風＝「我」、分頁音訊＝「其他與會者」），
結束後上傳 Gemini API 轉成繁體中文逐字稿，依時間戳合併雙軌。
純 vanilla JS、無建置流程、無外部相依，`chrome://extensions` 「載入未封裝項目」即可執行。

**錄哪個分頁不設限**（5.3 起）：tabCapture 抓的是分頁自己的聲音，與網站無關——
Meet、Teams 網頁版、YouTube 都一樣。只擋 `chrome://` 之類真的錄不到的頁面
（`isCapturableUrl`），防呆改由 UI 一直顯示「正在錄／即將錄製哪個分頁」承擔。
不需要逐字稿時有「只錄音」模式（`recordOnly`）：停止後直接下載 WAV，完全不碰 Gemini。

## 架構地圖（動工前先讀）

| 檔案 | 角色 |
|---|---|
| `background.js` | Service Worker 薄協調層：狀態機唯一寫入者（storage.session）、badge、下載、看門狗。**不碰音訊與 Gemini API** |
| `offscreen.js` | 總指揮：錄音、轉檔、VAD 剪靜音、上傳、轉錄、合併全在這裡（offscreen document 不受 SW 30 秒閒置回收影響） |
| `lib/recorder.js` | 雙軌分段錄音引擎（10 分鐘一段、斷線補靜音、麥克風監測、暫停／繼續） |
| `lib/audio.js` | webm→PCM/WAV 轉檔、VAD 靜音偵測（純函式可 Node 測） |
| `lib/gemini.js` | Gemini Files API 上傳 + generateContent、錯誤分流、依模型的 RPM 節流、提示詞；語音轉文字專用模型（transcribe-1）另一條送法 `transcribeUnitStt`＋`sttToLines` |
| `lib/quota.js` | 額度帳本與模型輪替：models.list 動態清單、RPM/RPD 自算、撞牆換模型、冷卻記憶（純函式可 Node 測） |
| `lib/merge.js` | 逐字稿解析、時間戳還原（cutMap）、雙軌合併（純函式可 Node 測） |
| `lib/logger.js` | 跨情境除錯記錄（storage.local 環形緩衝，popup 一鍵匯出） |
| `popup.html` / `popup.js` | 使用者介面（設定、錄音控制、逐字稿、歷史） |
| `import.html` / `import.js` | 匯入音檔的選檔分頁——popup 一失焦就關，開不了檔案選擇視窗 |
| `使用說明.md` | 給**非技術使用者**的操作手冊，維持白話 |

訊息流：popup／import ↔ background ↔ offscreen，全部走 `chrome.runtime` message，
以 `target` 欄位路由。匯入的音訊走 blob URL 由 offscreen 自己 fetch（訊息只能帶 JSON），
offscreen「收完檔案」才回覆——回覆等於放行匯入分頁關閉。

## 必守約束

1. **lib/ 的純函式必須維持 Node 可測**（檔尾 `module.exports` 防護已就位）：
   改 audio／merge／gemini 的純函式後跑 `node tests/pure-functions.test.js`。
2. **提示詞絕對不放完整範例句**：音訊遇到靜音時，模型會把範例句整句抄進逐字稿
   （實際踩過的坑，見 `lib/gemini.js` 的註解）。同理，長靜音一律先由 VAD 剪除再送轉錄。
3. **除錯記錄不得含逐字稿內文與 API Key**：LogLib 只記長度、HTTP 狀態碼、統計值，
   讓使用者能放心把記錄檔傳回來。
4. **音訊資料在使用者明確清除前絕不釋放**（5.1 起連成功送達也保留，逐字稿做出來
   不代表使用者滿意）；任何失敗路徑都必須留活路（「重試」或「下載錄音檔」至少一個可用）。
   清除只有三個入口：手動「清除錄音」、開始下一場錄音、開始新的匯入，全部走
   offscreen 的 `releaseAudio()`。
5. **狀態一律經 background 的 `mutateState` 序列化佇列**讀改寫，不得繞過
   （並發訊息互相蓋寫是 V3 時代的災難來源）。
6. **兩軌的時間軸必須同進同退**。暫停、斷線補靜音、空白段補靜音全部服從這條：
   長度一律用 `recorder.clockMs()`（暫停期間不前進）計算，不要用 `Date.now()` 相減。
   只有一軌被拉長，逐字稿的雙軌合併就會整段錯開，而且極難事後察覺。
7. 對使用者可見的改動，三件事一起做：`manifest.json` 版本號遞增、
   `CHANGELOG.md` 補條目、必要時更新 `使用說明.md`。

## 驗證（改動後必跑）

```bash
node tests/pure-functions.test.js                         # 音訊/合併純函式測試
node tests/quota.test.js                                  # 額度帳本與模型輪替測試
for f in *.js lib/*.js tests/*.js; do node --check "$f"; done   # 語法檢查
```

實測流程：`chrome://extensions` 重新載入 → 開一場會議（或任何有聲音的分頁）實錄一小段 →
確認逐字稿、時間戳、警告訊息符合預期。查問題先看 popup「⚙️ 設定 → 🐞 下載除錯記錄」。

要從使用者的電腦救回逐字稿或查哪一軌沒聲音：資料在 Chrome 設定檔的
`Local Extension Settings\<擴充功能 ID>\`（leveldb）。鍵 `history` 是逐字稿歷史的 JSON 陣列；
鍵 `debugLog` 有每一段的峰值，看得出哪一軌從什麼時候開始無聲。錄音只留在幕後頁面的記憶體，
使用者清除或開新的一場就釋放；沒勾「錄音結束就先保存錄音檔」就不會有 WAV。

測試 Gemini 相關改動時注意免費額度：**Flash 系列只有 5 RPM、Flash Lite 15 RPM**
（2026-08-22 於 AI Studio 額度頁實測），每日上限 Google 不公開。節流依模型計算，
不要再寫死秒數。**失敗的請求一樣消耗額度**，所以任何「自動重試」都要先想清楚代價——
5.4.0 的事故就是重試把每天的配額燒光，詳見 CHANGELOG。

## 慣例

- 溝通、註解、commit 訊息、文件一律繁體中文（台灣用語）；程式識別字維持英文。
- 註解風格沿用現有檔案：檔頭「職責清單」區塊註解＋關鍵決策寫 why（不寫 what）。
- 預設模型集中在 `DEFAULT_MODEL` 常數（`background.js` 與 `popup.js` 各一份，改動要同步），
  但它只是**第一順位**——實際用哪個由 `lib/quota.js` 的輪替決定。
- **5.8 起一場轉兩個版本**（`offscreen.js` 的 `VARIANTS`，設定 `transcribeMode`：both／stt／llm）：
  版本一＝`gemini-transcribe-1`（不收提示詞、只分得了 15 分鐘內，「其他與會者」切 ≤14 分鐘；失敗不換模型），
  版本二＝提示詞＋輪替。每個 unit 帶 `variant`；一個版本失敗不擋另一個，轉好的先交（`partialDone`），
  「重新轉譯」只補沒轉完的版本。完成訊息帶 `versions: [{key,name,text}]`，`transcript` 是兩份接起來的舊欄位。
- **絕對不要用 `-latest` 之類的別名當模型名**：Google 會偷偷改它的指向，2026-08-13
  就這樣把使用者推到免費額度只有 20 的新模型上（見 CHANGELOG 5.4.0）。要「自動跟上
  最新版」請用 `QuotaLib.getModelList()` 動態取清單。
- 錯誤訊息面向非技術使用者：白話、講清楚下一步該按什麼（參照 `lib/gemini.js` 的 `friendlyMessage`）。
