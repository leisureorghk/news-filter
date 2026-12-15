# 新聞過濾（GitHub Actions）

每 **4 小時**抓取 RSS，去重後依七類各保留最新最多 **100** 則；對本輪新網址在作業記憶體讀全文，交給 MiniMax 抽出主題標籤與短述，**丟棄全文**後寫入 `data/candidates.json`。

公開檔案不含第三方全文與 API 金鑰。網站再依每位會員的興趣與「有用」紀錄個人過濾。

## 輸出

| 路徑 | 內容 |
|------|------|
| `data/candidates.json` | 標題、連結、短摘要、來源、時間、分類、圖片、`aiTags`、`aiBrief`、`bodyFetched`、`junk` |
| `data/status.json` | 來源成敗、正文／AI 統計、`shortfall` |

## 本機

```bash
# 需 Node 18+；可選 MINIMAX_API_KEY
npm run refresh
```

## GitHub Secrets

```text
MINIMAX_API_KEY=（必填，才會有 AI 標籤）
MINIMAX_BASE_URL=   # 可選
MINIMAX_REGION=cn   # 可選
MINIMAX_MODEL=MiniMax-M4  # 可選；備援可用 MINIMAX_FALLBACK_MODEL=MiniMax-M3.1-Flash

# 港時早晚日報（workflow: digest.yml）— 對 NAS 觸發 cron_digest.php
NEWS_SITE_URL=https://cpoffice203.diskstation.me:9443   # 勿尾斜線；/news 須反代到 NAS
CRON_SECRET=與 NAS .news-minimax-env 相同（至少 16 字）
```

在倉庫 Settings → Secrets and variables → Actions 設定；與 `news-relay` 封面用同一把金鑰即可。

## Workflow 推送

若 `git push` 因缺少 `workflow` scope 被拒，請在本機用有 workflow 權限的 token 推送，或於 GitHub 網頁新增 `.github/workflows/refresh.yml`（內容見本目錄同名檔）。

```bash
# 重新授權後再推
gh auth refresh -h github.com -s workflow
git add .github/workflows/refresh.yml
git commit -m "ci: add refresh workflow"
git push
```

## 網站設定

```text
RELAY_FEED_URL=https://raw.githubusercontent.com/leisureorghk/news-filter/main/data/candidates.json
```

排程：`0 */2 * * *`（UTC，見 `refresh.yml`），亦可 `workflow_dispatch`。

### 港時早晚 AI 日報（`digest.yml`）

對 NAS 公開站呼叫 `/news/api/cron_digest.php`（刷新 heatmap＋產出晨報／午報）。

| 港時 | UTC cron |
|------|----------|
| 06:00 | `0 22 * * *` |
| 18:00 | `0 10 * * *` |

需設定 Secrets：`NEWS_SITE_URL`、`CRON_SECRET`。可於 Actions 手動 **NAS digest** → Run workflow（可選 `am`／`pm`）。

免費 runner 可能延遲；若 NAS 僅內網，請改用 Synology 排程（見 `nas-php/CRON.md`）。

舊版 `news-relay` 的 **Refresh news relay** 請停用，避免兩份清單並行。
