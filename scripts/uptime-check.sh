#!/usr/bin/env bash
# APGO Layer 1 diagnostic for the configured targets (uptime.yml).
# Pure curl + jq — no npm, no browser. A failing check is re-tried once after
# recheck_delay_s so a single edge blip never alerts.
#
# State (up/down, last alert time) lives in Cloudflare D1 so a hard-down site
# re-alerts every realert_minutes instead of every 10 minutes, and recovery
# gets announced. Fail-open by design: if D1 or its secrets are unavailable
# the probe still alerts — worst case duplicates, never silence.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$ROOT/config/alerts-config.json"
SITES="$ROOT/config/sites.json"

TG_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TG_CHAT="${TELEGRAM_CHAT_ID:-}"
CF_TOKEN="${CF_API_TOKEN:-}"
CF_ACCOUNT="${CF_ACCOUNT_ID:-}"
RUN_URL="${RUN_URL:-}"
FORCE_FAIL="${FORCE_FAIL:-false}"
MONITOR_MODE="${MONITOR_MODE:-shadow}"
case "$MONITOR_MODE" in live|shadow) ;; *) echo 'Invalid MONITOR_MODE'; exit 2 ;; esac
FAILED=0

DB_ID="$(jq -r '.cloudflare.database_id // empty' "$CONFIG")"
RECHECK_DELAY="$(jq -r '.uptime.recheck_delay_s // 30' "$CONFIG")"
REALERT_MIN="$(jq -r '.uptime.realert_minutes // 60' "$CONFIG")"
UA='Mozilla/5.0 (compatible; APGO-HealthCheck-Uptime)'

STATELESS=0
if [ "$MONITOR_MODE" = shadow ]; then
  STATELESS=1
  echo 'Shadow diagnostic: production state and Telegram writes disabled.'
fi
if [ -z "$CF_TOKEN" ] || [ -z "$CF_ACCOUNT" ] || [ -z "$DB_ID" ]; then
  echo "::notice::CF_API_TOKEN/CF_ACCOUNT_ID 未設定 — 無狀態模式(持續宕機會重復告警、無恢復通知)"
  STATELESS=1
fi

# --- helpers ---------------------------------------------------------------

d1_query() { # $1 sql, $2 json params array; prints result rows, non-zero on failure
  local resp
  resp=$(curl -sS --max-time 15 -X POST \
    "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${DB_ID}/query" \
    -H "Authorization: Bearer ${CF_TOKEN}" -H 'Content-Type: application/json' \
    --data "$(jq -cn --arg sql "$1" --argjson params "${2:-[]}" '{sql:$sql,params:$params}')") || return 1
  echo "$resp" | jq -e '.success == true' >/dev/null 2>&1 || return 1
  echo "$resp" | jq -c '.result[0].results // []'
}

# Same format as every other notification (workers/alert-format.mjs), written
# by hand because this backup check is shell: colour, then "is the store OK |
# do I need to act", then plain sentences, then the time, then technical
# detail. Only red rings; pass "silent" as $2 for anything else.
tg_send() { # $1 message text, $2 "silent" to deliver without ringing
  local quiet=false
  [ "${2:-}" = silent ] && quiet=true
  if [ "$MONITOR_MODE" = shadow ]; then
    echo 'Shadow: Telegram notification suppressed.'
    return 0
  fi
  if [ -z "$TG_TOKEN" ] || [ -z "$TG_CHAT" ]; then
    echo "::warning::TELEGRAM secrets 未設定,以下通知未發出:"
    echo "$1"
    return 0
  fi
  curl -fsS --max-time 15 "https://api.telegram.org/bot${TG_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TG_CHAT}" \
    --data-urlencode "text=$1" \
    --data-urlencode 'disable_web_page_preview=true' \
    --data-urlencode "disable_notification=$quiet" | jq -e '.ok == true and (.result.message_id | type == "number" and . > 0)' >/dev/null || {
      echo "::error::Telegram 回執缺失"
      exit 1
    }
}

log_alert() { # $1 kind, $2 detail json
  [ "$STATELESS" = 1 ] && return 0
  d1_query "INSERT INTO alert_log (layer, kind, detail) VALUES ('uptime', ?1, ?2)" \
    "$(jq -cn --arg k "$1" --arg d "$2" '[$k, $d]')" >/dev/null || true
}

save_state() { # $1 key, $2 value json
  [ "$STATELESS" = 1 ] && return 0
  d1_query "INSERT INTO state (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')" \
    "$(jq -cn --arg k "$1" --arg v "$2" '[$k, $v]')" >/dev/null \
    || echo "::warning::寫入狀態失敗: $1"
}

check_site() { # $1 baseUrl, $2 type, $3 homepage enabled; prints failure reason, empty = OK
  local base="$1" type="$2" code body
  if [ "$3" != "false" ]; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -A "$UA" -L "$base/" 2>/dev/null) || { echo "首頁請求失敗(連不上)"; return 0; }
    case "$code" in
      2*|3*) : ;;
      *) echo "首頁 HTTP $code"; return 0 ;;
    esac
  fi
  if [ "$type" = "shopify" ]; then
    body=$(curl -sS --max-time 20 -A "$UA" "$base/cart.js" 2>/dev/null) || { echo "/cart.js 請求失敗"; return 0; }
    echo "$body" | jq -e 'has("item_count")' >/dev/null 2>&1 || { echo "/cart.js 返回異常(非預期 JSON)"; return 0; }
  fi
  return 0
}

# --- main ------------------------------------------------------------------

NOW_EPOCH=$(date +%s)
NOW_MYT=$(TZ='Asia/Kuala_Lumpur' date '+%Y-%m-%d %H:%M')
NOW_SHORT=$(TZ='Asia/Kuala_Lumpur' date '+%m/%d %H:%M')
# "2026-10-06 03:11" -> "10/06 03:11", the way every other message writes time.
short_time() { echo "$1" | sed -E 's/^[0-9]{4}-([0-9]{2})-([0-9]{2}) /\1\/\2 /'; }

while read -r site; do
  id=$(echo "$site" | jq -r '.id')
  name=$(echo "$site" | jq -r '.name // .id')
  label=$(echo "$site" | jq -r '.alertLabel // .name // .id')
  base=$(echo "$site" | jq -r '.baseUrl')
  type=$(echo "$site" | jq -r '.type // "shopify"')
  [ -z "$base" ] && continue

  homepage=$(echo "$site" | jq -r '.homepageProbe != false')
  subject="網站"
  if [ "$homepage" = "false" ]; then subject="購物車接口"; fi
  if [ "$FORCE_FAIL" = "true" ]; then
    reason="手動測試(force_fail)"
  else
    reason=$(check_site "$base" "$type" "$homepage")
    if [ -n "$reason" ]; then
      echo "$id: 第一次檢查失敗($reason),${RECHECK_DELAY}s 後復查..."
      sleep "$RECHECK_DELAY"
      reason=$(check_site "$base" "$type" "$homepage")
    fi
  fi

  # previous state
  prev_status="unknown"; prev_since=""; prev_since_epoch=0; prev_last_alert=0
  if [ "$STATELESS" = 0 ]; then
    if row=$(d1_query "SELECT value FROM state WHERE key = ?1" "$(jq -cn --arg k "uptime:$id" '[$k]')"); then
      if [ "$row" != "[]" ] && [ -n "$row" ]; then
        val=$(echo "$row" | jq -r '.[0].value')
        prev_status=$(echo "$val" | jq -r '.status // "unknown"')
        prev_since=$(echo "$val" | jq -r '.since // ""')
        prev_since_epoch=$(echo "$val" | jq -r '.since_epoch // 0')
        prev_last_alert=$(echo "$val" | jq -r '.last_alert_at // 0')
      fi
    else
      echo "::warning::讀取狀態失敗,本輪按無歷史處理"
    fi
  fi

  if [ -n "$reason" ]; then
    FAILED=1
    echo "::error::$id DOWN: $reason"
    if [ "$prev_status" = "down" ]; then
      age_min=$(( (NOW_EPOCH - prev_last_alert) / 60 ))
      if [ "$prev_last_alert" -gt 0 ] && [ "$age_min" -lt "$REALERT_MIN" ]; then
        echo "$id: 距上次告警 ${age_min} 分鐘(<${REALERT_MIN}),不重復通知"
        continue
      fi
      tg_send "🔴 ${subject}仍然無法訪問
${label} · 店鋪有問題｜要你馬上處理
從 $(short_time "${prev_since:-未知}") 起一直無法訪問，請核對顧客的購物流程。
時間 ${NOW_SHORT}
—— 技術細節 ——
${reason}
${RUN_URL}"
      save_state "uptime:$id" "$(jq -cn --arg s "$prev_since" --argjson se "$prev_since_epoch" --argjson t "$NOW_EPOCH" '{status:"down",since:$s,since_epoch:$se,last_alert_at:$t}')"
      log_alert "realert" "$(jq -cn --arg id "$id" --arg r "$reason" '{site:$id,reason:$r}')"
    else
      tg_send "🔴 ${subject}無法訪問
${label} · 店鋪有問題｜要你馬上處理
檢查${subject}失敗，${RECHECK_DELAY} 秒後復查仍然失敗。
請用手機打開網站並測試購物車，再查看 Shopify 後台。
時間 ${NOW_SHORT}
—— 技術細節 ——
${reason}
${RUN_URL}"
      save_state "uptime:$id" "$(jq -cn --arg s "$NOW_MYT" --argjson se "$NOW_EPOCH" --argjson t "$NOW_EPOCH" '{status:"down",since:$s,since_epoch:$se,last_alert_at:$t}')"
      log_alert "alert" "$(jq -cn --arg id "$id" --arg r "$reason" '{site:$id,reason:$r}')"
    fi
  else
    echo "$id: OK"
    if [ "$prev_status" = "down" ]; then
      down_min="?"
      [ "$prev_since_epoch" -gt 0 ] && down_min=$(( (NOW_EPOCH - prev_since_epoch) / 60 ))
      tg_send "✅ ${subject}恢復了
${label} · 店鋪正常｜不用處理
${subject}恢復訪問，這次異常持續約 ${down_min} 分鐘（$(short_time "${prev_since:-未知}") 起）。
時間 ${NOW_SHORT}" silent
      save_state "uptime:$id" '{"status":"up"}'
      log_alert "recovery" "$(jq -cn --arg id "$id" --argjson m "${down_min/\?/0}" '{site:$id,down_minutes:$m}')"
    elif [ "$prev_status" != "up" ]; then
      save_state "uptime:$id" '{"status":"up"}'
    fi
  fi
done < <(jq -c '.sites[] | select(.enabled == true)' "$SITES")

exit "$FAILED"
