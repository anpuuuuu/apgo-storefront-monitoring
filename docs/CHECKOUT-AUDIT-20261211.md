# APGO MY 結帳審計與故障演練

## 12 月 11 日的金額故障

[Android 運行原始日誌](https://github.com/anpuuuuu/apgo-storefront-monitoring/actions/runs/48775797743/job/149953109125) 比對 Anniversary Atomic Glaze、Laundry Detergent、Atomic Glaze，預期分別為 RM218、RM88、RM65。六次失敗都已進到 Checkout，畫面仍顯示 `Loading payment...`，抓到的可見文字沒有任何 Checkout 金額。原斷言是對整頁文字的即時比對，無法證明客人被多收或少收。

修正後等候可辨識的「Pay now」或訂單總額，最多 30 秒。若有金額但不同，明確報 `CHECKOUT_TOTAL_MISMATCH` 並列兩個值。若持續讀不到，報 `CHECKOUT_TOTAL_UNAVAILABLE`。折扣後的應付額優先於原價。固定商品明確打開原設定的規格，避免店鋪預設由 M Size 改為 L Size 時錯判加購。

固定 Android 旅程在正式店通過，使用匿名購物車，到結帳摘要為止。原廣告流程的現場複測在第一條遇到 Shopify `/cart.js` 持續回 429，因此停止其餘寫入。三條廣告尚未完成重新驗收。

## 10 月 1–3 日的 Fiuu 事故

APGO Theme 的 QA 備註記載 Fiuu（TNG／FPX）在 10 月 1–3 日停擺，於 Fiuu App 重新授權後恢復。備註沒有記首次故障、人工發現、恢復的分鐘時間。

從 153 個 Layer 4 Actions runs 取得 141 份含時段和事件數的即時快照。以每個半小時當時第一次讀到的結果為準，10 月 1–3 日 MYT 取得 133／144 個時段，合計 497 次 `begin_checkout`、112 次 `purchase`。每次判讀的時段結束約 90–116 分鐘才出現在該工作日誌中，中位數約 105 分鐘。[10 月 1 日樣本](https://github.com/anpuuuuu/apgo-storefront-monitoring/actions/runs/36880194223)、[10 月 2 日樣本](https://github.com/anpuuuuu/apgo-storefront-monitoring/actions/runs/37011256068)、[10 月 3 日樣本](https://github.com/anpuuuuu/apgo-storefront-monitoring/actions/runs/37112436675)。

以每四段連續且已出現的半小時快照加總，得到 112 個兩小時評估窗口。22 個達到開始量及基線量門檻，沒有一個同時符合「低於基線一半」和「下降至少 15 個百分點」。這次重建用歷史日誌中各半小時基線中位數的加總近似兩小時基線，缺少原始日樣本和交易配對，不能精確重跑正式規則。結果只代表手上的全店事件訊號不能證明可提早發現。當時執行版本也尚未有後來的兩小時完成率規則。

要驗證部分付款方式故障，需有可配對的結帳／完成事件及同一付款方式的可靠嘗試與結果。方法層級可用彙總交易資料或 Shopify 付款時間線抽查。只有成功付款方式的分布時，最多能指出該方式近期成功量偏低，無法計算失敗率。

## 可持續驗收

- 瀏覽器：執行 `npm run test:layer2-config` 覆蓋金額晚渲染、持續空白、實際金額不符、折扣與幣別。固定旅程由 Actions 單獨執行，現有運費探測的測試覆蓋沒有運費、購物車失敗、限流和短暫故障。
- 完成率：執行 `npm run test:checkout-replay`，覆蓋全店付款失敗、部分失敗、單一付款方式被全店數據掩蓋、薄樣本、正常流量尖峰、資料延遲、資料源失效、重覆與跳過時段。候選門檻連續兩個 30 分鐘批次、每批次至少 15 次結帳、等候 45 分鐘，在事件剛好於批次邊界開始的離線情境下，最早於 105 分鐘後觸發。門檻仍需用正式流量和正常付款時間校準。
- 真實回放可用 `node scripts/checkout-completion-replay.mjs <cohort-snapshots.json>`。輸入包含 `baselineRate` 及 `windows`。每筆窗口提供 `end`、`availableAt`、`started`、`completed`，可用 `sourceHealthy: false` 模擬資料源失效。只用當時觀測到的資料，完成數須來自同一批開始結帳。當時無資料的窗口不能用事後報表補成當時已知。
