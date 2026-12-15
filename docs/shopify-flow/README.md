# APGO MY 結帳工作階段 · 正式監控

> 兩小時完成率及未完成量以 Shopify 分類為真人的工作階段計算。全量報表保留作獨立核對。

**2026-12-15 正式驗收通過。** 全量 Flow 自 12 月 13 日啟用。12 月 15 日 19:35 新版真人與全量報表在排程後約一秒到達，兩份報表各有 48 個完整小時，真人數值與獨立查詢逐列一致。正式判斷已使用 `basis=human` 及 28 天同期樣本。

| Shopify Flow 名稱 | 接收端 | 提供的資料 |
| --- | --- | --- |
| Monitor: APGO MY checkout completion | `/shopify/checkout-hours` | 全量工作階段、進入及完成數 |
| Monitor: APGO MY human checkout completion | `/shopify/checkout-human` | 同一時段的真人工作階段、進入及完成數 |

兩條都要保留。訂單建立推送另有獨立流程及憑證。

## 選用這條路的理由

已核對店舖為 Grow，已安裝 Shopify Flow。使用 [Scheduled time](https://help.shopify.com/en/manual/shopify-flow/reference/triggers/scheduled-time) 每半小時啟動一次，[Get analytics data](https://help.shopify.com/en/manual/shopify-flow/reference/actions/get-analytics-data) 在 Shopify 內執行 ShopifyQL，再用 [Send HTTP request](https://help.shopify.com/en/manual/shopify-flow/reference/actions/send-http-request) 把彙總資料送到既有監控 Worker。無需自建 App 或把 Shopify Admin 憑證放到 GitHub。

備用的 [Admin GraphQL 查詢](checkout-hours.graphql) 可用 [ShopifyQL 文字](checkout-hours.shopifyql) 作為 query 變數。使用者已有的 Shopify 連線能執行查詢，並未給外部排程獨立的授權。[Shopify 官方權限要求](https://shopify.dev/docs/apps/build/shopifyql/graphql-admin-api) 包含 read_reports 及第二級受保護顧客資料權限，即使只查彙總也適用。這個採集方案不需要新增該權限。既有的訂單推送及選配棄單數查詢維持獨立。

## 設定與驗收順序

以下步驟先設定全量 Flow。再依[真人對照與內部複查](#真人對照與內部複查)設定第二條，最後核對正式判斷。

1. 在合併及核准部署後，部署 error-monitor。沿用 D1 的 state 表，無需資料庫遷移。接收端缺少專用密鑰時一律回傳 404。從秘密管理工具產生 32 個隨機位元組的 hex 值，存入 Worker 的 CHECKOUT_HOURS_TOKEN_APGO_MY 和 Flow 設定內的秘密 apgo_checkout_hours。不得沿用訂單或心跳密鑰，勿寫到版本庫、網址、聊天或日誌。
2. 在 MY 店舖設定排程。以 Asia/Kuala_Lumpur 設定 Scheduled time，從整點後 5 分開始，每 30 分鐘一次，預計每小時 05 和 35 分各一輪。
3. 加入一個 Get analytics data，貼入 [查詢](checkout-hours.shopifyql)。確認 Flow 儲存時驗證成功，顯示 hour、sessions、sessions_that_reached_checkout、sessions_that_completed_checkout。每次重讀已結束的 48 小時，另可包含當前小時。
4. 加入 Send HTTP request。方法 POST，網址 `https://apgo-error-monitor.wadeyeh.workers.dev/shopify/checkout-hours`。設定 `Content-Type: application/json` 與 `Authorization: Bearer {{secrets.apgo_checkout_hours}}`。內容用 [Liquid 模板](checkout-hours.liquid)，假設第一個分析動作的輸出為 getAnalyticsData。4xx 設 Fail，429 和 5xx 設 Retry。無須加入訊息動作。
5. 正式驗收先核對 Flow 的原始輸出欄名與時間格式。scheduledAt 和 hour 均需 ISO 8601 及時區，跨小時或延遲超過 25 分鐘的資料不應覆蓋任何已收紀錄。若 Flow 將時間轉成無時區的字串，先確認格式及時區再調整模板，勿推測時間。第一輪預期 202 recorded。同一時段重送預期 200 duplicate。開啟流程後核對 D1 的實收時間、最新完整小時與 Shopify 報表。

## 資料邊界

- 每次只接收排定時間及四個彙總欄位。拒收未預期欄位、負數、缺值、不連續小時、錯誤順序、完成數超過到達數等情形。無訂單、顧客、付款識別碼或棄單名單。單次請求上限 16 KiB。
- 每輪分別保存不可覆寫的 `apgo-my:shopify:checkout-hours:<UTC 半小時起點>` 與 `apgo-my:shopify:checkout-human:<UTC 半小時起點>`。scheduledAt 用於去重，receivedAt 表示實際可見時間。hours 包含 48 個已結束小時，partial 中已出現的成交可否決零成交推斷，不計入完成率或恢復判斷。收到新資料時清除本來源超過 35 天的快照。關閉時先停 Flow，再撤銷專用密鑰。停用後不再觸發清理，視需要另清除該前綴。
- 接收端無對外呼叫，不改正式告警、訂單狀態或健康心跳。無資料不代表零成交。工作階段按開始時間分組，同一時段之後可能補數。完成率用「完成結帳工作階段 ÷ 到達結帳工作階段」，分母為零時未知。無法推論個別付款失敗、付款渠道故障或實際棄單人數。

## 正式判斷

- Worker 的五分鐘排程讀取最新快照，不依賴 GA4 或 GitHub 排程。只有正式環境且已設定專用密鑰才處理。接收動作和異常判斷各自執行。每份報表只判斷一次，重送無法推進計數。
- 私有 D1 的 `apgo-my:shopify:checkout-history`（全量）與 `apgo-my:shopify:checkout-human-history`（真人）分別儲存最近 30 天的 `{hours:[{t,sessions,starts,completed}]}`，t 為 UTC 毫秒。首次以過去 30 天完整的小時資料初始化。之後每次以最新快照覆蓋最近 48 個完整小時，排除當前小時。舊快照保留用於量度修訂。歷史數據只作比較，不補發事件。
- 比較最近完整兩小時與過去 28 天同時段。至少 15 個真人工作階段到達結帳、同期到達中位數至少 8、至少 14 天有效。完成率低於平時中位數的一半且至少跌 15 個百分點，要求連續兩份報表都異常，並且兩小時窗口向前移動了一小時。同一窗口重查不能單獨確認一般跌幅。
- 另一條規則檢查兩小時內至少 8 個真人工作階段到達、真人及全量均零完成且同期訂單推送計數為零。下一份獨立報表再確認，可使用同一窗口。訂單檢查必須在 20 分鐘內、最後推送在 24 小時內、紀錄涵蓋窗口開始前。這只能反映監控收到的訂單。
- 狀態寫入 `apgo-my:shopify:checkout-completion`。上一組有效配對超過 50 分鐘時視為過期。資料不足或延遲時 GA4 作備援，已開啟的事件保留原判斷來源。恢復須重新有足量且完成率回到同期的一半。缺資料、低量、重送都不能解除事件。
- Phase 5 依事件合併提醒，待核對可升級。僅已送達且確認恢復的事件會發靜音恢復。22:00 日報列出最近兩個完整小時的真人進入、完成、完成率、同期基準、未完成量、排除的非真人進入量與全量完成數。當天 Flow 送達數和全量報表修訂另列。
- 例子採用模擬數字。若全量有 40 次進入和 9 次完成，真人有 20 次進入和 8 次完成，日報顯示真人完成率 40%、未完成 12 次、排除 20 次非真人進入、全量完成 9 次。分子和分母都使用真人資料。

## 真人對照與內部複查

在 MY 店舖另用一條排程與上述流程同步的 Flow。不要替換原有查詢。使用[真人查詢](checkout-human.shopifyql)、[真人模板](checkout-human.liquid)、同一個專用驗證及同一 Worker 的 `/shopify/checkout-human`。先部署接收端，再開啟複本。兩個端點的欄位不能互換。新版提供真人工作階段、進入與完成數。只用 48 個已結束小時更新歷史，進行中小時的成交只用來排除零成交。Shopify 分組不是使用者識別，也不能驗證付款原因。

正式環境啟用 `HUMAN_CHECKOUT_RATES=true`。同一排程的兩份報表通過核對後，以真人完成數除以真人進入數。未完成量為兩者之差，供日報比較過去 28 天同時段中位數，不能當作棄單名單。全量減真人的進入數只作流量說明。真人歷史另存 `apgo-my:shopify:checkout-human-history`，首次使用同店同條件的逐小時彙總初始化，排除未結束時段。舊版只含進入數的資料不參與完成率。缺少配對時等待重試，超時依原有延遲規則處理。切換前的低值不作為新版的連續確認。若要回退，按下方順序操作。

每五分鐘檢查已到期的配對。兩個來源須有相同的 05 或 35 分排程、對應的完整小時。每次判讀只寫入獨立的 `apgo-my:shopify:checkout-review:` 半小時紀錄。每份均保留當時的總進入、真人進入、全部完成、同期及之後的訂單數、當前小時完成、實收與判讀時間、距完整小時起點的秒數。來源或訂單資料不足時不能推斷零成交。收到重送也不能改寫已記錄的結論。單小時複查可供通知策略核對，獨立於兩小時完成率。

只有連續兩組真人各達 8 個，全部完成、訂單及當前小時完成皆為零，且沒有更新成交反證，才可標示 `review`。首份需在第二份到達前判讀，兩條來源各相隔至少 12 分鐘。已收到的其他成交不因真人過濾而消失。`by100` 僅標示符合條件且 6000 秒內開始判讀的紀錄。缺少某一來源會等下一輪，過期後不補造當時結果。

按 `t` 比對每個完整小時第二組的 `first` 和隔日兩組的 `dayLater`。隔日同小時應跨 24 小時，訂單計數不可用時為 null。沒有可比版本或沒有合格零成交，不能報零誤報。兩個新增前綴各自保存 35 天並在新寫入時清除過期紀錄。只回退真人口徑時，先將 `HUMAN_CHECKOUT_RATES` 關閉並部署，確認全量判斷已接續，再還原真人查詢和模板。直接停用真人 Flow 會中斷配對及單小時複查。全量 Flow 和共用的結帳報表密鑰須保留。

## 如何核對一次正式判斷

1. 依同一 `scheduledAt` 配對兩份快照。例如排程為 MYT 19:35，UTC 時段鍵是 11:30，`scheduledAt` 為 11:35。兩份 `receivedAt` 分開記錄，重送不能變成第二次確認。
2. 在私有 D1 核對 `apgo-my:shopify:checkout-completion` 的 `basis`、`humanAt`、`receivedAt` 及 `end`。19:35 的兩小時窗口為 MYT 17:00 至 19:00，不含 19:00 起的進行中時段。
3. 對照真人 `starts` 和 `completed`、全量 `allStarts` 和 `allCompleted`。前者計完成率，後者核對是否確實無成交。用 `sampleDays`、`status` 及 `reason` 確認樣本量與判斷。低樣本可顯示比率，但不把它判成正常或一般跌幅異常。至少 8 次真人進入時仍可獨立檢查零成交。
4. 要查實際發送，另看[正式通知交接](../PHASE4-PREVIEW.md#phase-5-部署與交接)。快照接收成功只表示資料已寫入。

## 量度補數

可自行選取已完整的日期，最後一個小時結束後 25 小時才有隔日對照。每天預期 48 次送達。從私有 D1 按上述前綴和時間範圍讀取 value，解析成快照陣列。不要把正式資料提交到 Git 或輸出到公開 Actions。使用以下離線工具。

```sh
node scripts/shopify-checkout-lag.mjs artifacts/checkout-hours.json
```

輸入為含 from、until、snapshots 的 JSON。時間使用毫秒，整點對齊，包含 from，排除 until。快照應包括到 until 後至少 25 小時的資料。按排定時間核對送達數，按實收時間重建每小時結束後 30、60 和 120 分鐘能看到的最後一版。與 24 至 25 小時內首次收到的同小時數據比較。這一版仍可能修訂。分列缺測、無流量、修訂、原為零完成而之後有完成。優先檢查漏跑、延遲與零完成後補數，再評估警報門檻。離線工具不會發送訊息。
