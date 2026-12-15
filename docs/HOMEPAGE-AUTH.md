# APGO MY 首頁探測授權

只有正式 Worker 對 `https://apgo.my/` 的首頁 GET 使用 [Shopify Web Bot Auth](https://help.shopify.com/en/manual/promoting-marketing/seo/crawling-your-store)。一般手機瀏覽器、購物車、運費和結帳流程維持原狀。每五分鐘一次，429 沿用 15、30、60 分鐘退避。

## 更新與回退

在 Shopify 的 Online Store → Preferences → Crawler access 為 apgo.my 建立專用簽章。將 Signature 和 Signature-Input 原值分別放入同一 JSON 物件的 `signature` 和 `input` 欄位。使用受保護的標準輸入或 Cloudflare 加密設定更新 apgo-error-monitor 的 `SHOPIFY_WEB_BOT_AUTH_APGO_MY`。禁止放入 Git、命令列參數、日誌或工單。Signature-Agent 由程式固定設定。

簽署請求不自動跟隨轉址。只許同店 HTTPS 轉址，下一跳不再簽署。401 或 403 在原逾時內用普通身分核對一次，429 和 5xx 不追加請求。簽章缺失、過期或格式錯誤時沿用未簽署探測。日報在到期前七天和授權異常時提醒。更換後先確認新版本的探測狀態，再於 Shopify 撤銷舊簽章。移除 Worker 的此項加密設定即可回退。

## 驗收

2026-12-15 記錄。Shopify 技術團隊確認，送查的三筆 429 均在 Shopify 驗簽前由上游防護攔下。這項結論只適用於該三筆請求。保留簽章和退避，並在日報分開顯示三類探測結果。首頁的 48 小時驗收與[核心手機購物的 96 輪驗收](MONITORING-PLAN.md)使用不同分母，兩者不能互相替代。

D1 的 `uptime:apgo-my:homepage` 只存非敏感狀態 `lastSample.crawler` 及效期。signed 表示發出簽署請求，是否降低 429 須另看結果。以第一個簽署時段起算 48 小時，預定 576 輪，檢查成功覆蓋率至少 95%、實測 429 佔比低於 5%、成功間隔不超過 15 分鐘。退避與漏跑都會降低覆蓋。分開檢查購物車 API 和手機購物，避免將授權流量當成一般顧客體驗。
