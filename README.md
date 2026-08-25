# AIMeeting — 雙軌錄音逐字稿助手

Chrome 擴充功能（Manifest V3）：把「分頁的聲音」與「你的麥克風」分兩軌錄下來——
麥克風（【我】）與分頁音訊（【與會者 A/B…】）分開錄——
再透過 Gemini API 轉成繁體中文逐字稿，依時間戳合併雙軌輸出。

錄哪個分頁由使用者決定：Google Meet、Teams 網頁版、YouTube……任何會發出聲音的分頁都可以
（瀏覽器自己的 `chrome://` 頁面除外，那是系統限制）。不需要逐字稿時可切「只錄音」模式。

- **給使用者**：安裝與操作請看 [使用說明.md](使用說明.md)。
- **給開發者**：架構、約束與慣例請看 [CLAUDE.md](CLAUDE.md)。

## 特色

- 雙軌分離：「我」與「分頁的聲音」永遠分得清楚，時間戳自動對齊合併。
- 可暫停續錄：中場休息按「⏸ 暫停」，暫停期間照樣聽得到會議，暫停的時間不進逐字稿。
- VAD 靜音剪除：長靜音不送模型，根治「沒說話卻生出逐字稿」的幻聽問題，也省流量與額度。
- 分段防當：每 10 分鐘一段錄音、offscreen document 常駐處理，瀏覽器分頁關閉／麥克風斷線都有補救路徑。
- 失敗可重試：轉錄失敗時錄音都還在，可續跑或下載 WAV 自救；429/503 自動退避重試。
- 音檔匯入：下載的 WAV（或 mp3／m4a）可事後重新轉譯，走的是與錄音完全相同的管線——
  一樣剪靜音、分段、雙軌合併、失敗可重試。
- 完成也能重跑：逐字稿做完後音訊仍保留在記憶體，可換模型後「重新轉譯」，
  確認滿意再手動清除。「只錄音」錄下來的也一樣，事後想補逐字稿隨時可以。
- 免付費：使用 Gemini 免費額度。模型清單由 Google 即時提供，**撞到額度上限會自動換下一個模型**接著跑。

## 開發

無建置流程、無外部相依，純 vanilla JS。

```bash
# 載入：chrome://extensions → 開發人員模式 → 載入未封裝項目 → 選這個資料夾

# 純函式測試（Node 即可，不需瀏覽器）
node tests/pure-functions.test.js

# 語法檢查
for f in *.js lib/*.js tests/*.js; do node --check "$f"; done
```

改動後請實測：重新載入擴充功能 → 實錄一小段會議或影片。
除錯記錄可從 popup「⚙️ 設定 → 🐞 下載除錯記錄」匯出。

## 專案結構

```text
manifest.json        擴充功能宣告（MV3）
background.js        Service Worker：狀態機、badge、下載、看門狗
offscreen.html/js    錄音與轉錄核心引擎（常駐 offscreen document）
popup.html/js        使用者介面
import.html/js       匯入音檔的選檔分頁（popup 失焦即關，開不了檔案選擇視窗）
permission.html/js   麥克風授權備援頁
lib/                 錄音、轉檔、VAD、Gemini 呼叫、合併、記錄（純函式可 Node 測）
tests/               純函式測試
```

## 授權

[MIT](LICENSE)

## 隱私

- 音訊只上傳到 Google Gemini API（免費層條款允許 Google 使用內容改進產品，介意請勿使用）。
- API Key 與逐字稿只存在本機 `chrome.storage`；除錯記錄不含逐字稿內文與 API Key。
