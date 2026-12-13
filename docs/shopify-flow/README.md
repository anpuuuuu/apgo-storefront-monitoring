# APGO MY 結帳工作階段 · 正式監控

**狀態**　2026-12-13，MY 店舖已啟用「Monitor: APGO MY checkout completion」。首輪 18:05 兩個動作完成。48 個已結束小時與從同一店舖獨立查詢的結果一致。店主決定直接使用，取消七天靜默期。

## 選用這條路的理由

已核對店舖為 Grow，已安裝 Shopify Flow。使用 [Scheduled time](https://help.shopify.com/en/manual/shopify-flow/reference/triggers/scheduled-time) 每半小時啟動一次，[Get analytics data](https://help.shopify.com/en/manual/shopify-flow/reference/actions/get-analytics-data) 在 Shopify 內執行 ShopifyQL，再用 [Send HTTP request](https://help.shopify.com/en/manual/shopify-flow/reference/actions/send-http-request) 把彙總資料送到既有監控 Worker。無需自建 App 或把 Shopify Admin 憑證放到 GitHub。

備用的 [Admin GraphQL 查詢](checkout-hours.graphql) 可用 [ShopifyQL 文字](checkout-hours.shopifyql) 作為 query 變數。使用者已有的 Shopify 連線能執行查詢，並未給外部排程獨立的授權。[Shopify 官方權限要求](https://shopify.dev/docs/apps/build/shopifyql/graphql-admin-api) 包含 read_reports 及第二級受保護顧客資料權限，即使只查彙總也適用。這個採集方案不需要新增該權限。既有的訂單推送及選配棄單數查詢維持獨立。

## 設定與驗收順序

1. 在合併及核准部署後，部署 error-monitor。沿用 D1 的 state 表，無需資料庫遷移。接收端缺少專用密鑰時一律回傳 404。從秘密管理工具產生 32 個隨機位元組的 hex 值，存入 Worker 的 CHECKOUT_HOURS_TOKEN_APGO_MY 和 Flow 設定內的秘密 apgo_checkout_hours。不得沿用訂單或心跳密鑰，勿寫到版本庫、網址、聊天或日誌。
2. 在 MY 店舖設定排程。以 Asia/Kuala_Lumpur 設定 Scheduled time，從整點後 5 分開始，每 30 分鐘一次，預計每小時 05 和 35 分各一輪。
3. 加入一個 Get analytics data，貼入 [查詢](checkout-hours.shopifyql)。確認 Flow 儲存時驗證成功，顯示 hour、sessions、sessions_that_reached_checkout、sessions_that_completed_checkout。每次重讀已結束的 48 小時，另可包含當前小時。
4. 加入 Send HTTP request。方法 POST，網址 `https://apgo-error-monitor.wadeyeh.workers.dev/shopify/checkout-hours`。設定 `Content-Type: application/json` 與 `Authorization: Bearer {{secrets.apgo_checkout_hours}}`。內容用 [Liquid 模板](checkout-hours.liquid)，假設第一個分析動作的輸出為 getAnalyticsData。4xx 設 Fail，429 和 5xx 設 Retry。無須加入訊息動作。
5. 正式驗收先核對 Flow 的原始輸出欄名與時間格式。scheduledAt 和 hour 均需 ISO 8601 及時區，跨小時或延遲超過 25 分鐘的資料不應覆蓋任何已收紀錄。若 Flow 將時間轉成無時區的字串，先確認格式及時區再調整模板，勿推測時間。第一輪預期 202 recorded。同一時段重送預期 200 duplicate。開啟流程後核對 D1 的實收時間、最新完整小時與 Shopify 報表。

## 資料邊界

- 每次只接收排定時間及四個彙總欄位。拒收未預期欄位、負數、缺值、不連續小時、錯誤順序、完成數超過到達數等情形。無訂單、顧客、付款識別碼或棄單名單。單次請求上限 16 KiB。
- 每輪保存一份不可覆寫的快照到 `apgo-my:shopify:checkout-hours:<UTC 半小時起點>`。scheduledAt 用於去重，receivedAt 表示實際可見時間。hours 包含 48 個已結束小時，partial 只供診斷。收到新資料時清除本來源超過 35 天的快照。關閉時先停 Flow，再撤銷專用密鑰。停用後不再觸發清理，視需要另清除該前綴。
- 接收端無對外呼叫，不改正式告警、訂單狀態或健康心跳。無資料不代表零成交。工作階段按開始時間分組，同一時段之後可能補數。完成率用「完成結帳工作階段 ÷ 到達結帳工作階段」，分母為零時未知。無法推論個別付款失敗、付款渠道故障或實際棄單人數。

## 正式判斷

- Worker 的五分鐘排程讀取最新快照，不依賴 GA4 或 GitHub 排程。只有正式環境且已設定專用密鑰才處理。接收動作和異常判斷各自執行。每份報表只判斷一次，重送無法推進計數。
- 私有 D1 的 `apgo-my:shopify:checkout-history` 儲存最近 30 天的 `{hours:[{t,sessions,starts,completed}]}`，t 為 UTC 毫秒。首次以過去 30 天完整的小時資料初始化。之後每次以最新快照覆蓋最近 48 個完整小時，排除當前小時。舊快照保留用於量度修訂。歷史數據只作比較，不補發事件。
- 比較最近完整兩小時與過去 28 天同時段。至少 15 個到達結帳、同期到達中位數至少 8、至少 14 天有效。完成率低於平時中位數的一半且至少跌 15 個百分點，要求連續兩份報表都異常，並且兩小時窗口向前移動了一小時。同一窗口重查不能單獨確認一般跌幅。
- 另一條規則檢查兩小時內至少 8 個到達、零完成且同期訂單推送計數為零。下一份獨立報表再確認，可使用同一窗口。訂單檢查必須在 20 分鐘內、最後推送在 24 小時內、紀錄涵蓋窗口開始前。這只能反映監控收到的訂單。
- 狀態寫入 `apgo-my:shopify:checkout-completion`。50 分鐘未出新報表記為延遲。資料不足或延遲時 GA4 作備援，已開啟的事件保留原判斷來源。恢復須重新有足量且完成率回到同期的一半。缺資料、低量、重送都不能解除事件。
- 一次確認異常只向原監控群組通知一次。正常、等待確認及 Shopify 恢復不另發訊息。22:00 摘要分列 Shopify 最近完整兩小時及 GA4 當日事件比率。要暫停時先關閉 Flow，確認沒有需跟進的未解除事件，再撤銷專用密鑰。既有訂單 Flow 不受影響。

## 量度補數

可自行選取已完整的日期，最後一個小時結束後 25 小時才有隔日對照。每天預期 48 次送達。從私有 D1 按上述前綴和時間範圍讀取 value，解析成快照陣列。不要把正式資料提交到 Git 或輸出到公開 Actions。使用以下離線工具。

```sh
node scripts/shopify-checkout-lag.mjs artifacts/checkout-hours.json
```

輸入為含 from、until、snapshots 的 JSON。時間使用毫秒，整點對齊，包含 from，排除 until。快照應包括到 until 後至少 25 小時的資料。按排定時間核對送達數，按實收時間重建每小時結束後 30、60 和 120 分鐘能看到的最後一版。與 24 至 25 小時內首次收到的同小時數據比較。這一版仍可能修訂。分列缺測、無流量、修訂、原為零完成而之後有完成。優先檢查漏跑、延遲與零完成後補數，再評估警報門檻。離線工具不會發送訊息。
