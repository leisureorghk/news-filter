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
MINIMAX_MODEL=MiniMax-M3.1-Flash  # 可選
```

## 網站設定

```text
RELAY_FEED_URL=https://raw.githubusercontent.com/leisureorghk/news-filter/main/data/candidates.json
```

排程：`0 */4 * * *`（UTC），亦可 `workflow_dispatch`。
