# ⚡ 台電發電比例與碳排強度追蹤（GitHub Pages 公開版）

自動追蹤台灣電力公司全系統即時發電量（`d006001/001.json`）與每度電碳排放強度（IPCC 生命週期中位數，儲能不重複計排），並附 `2026-05 ~ 2026-07` 台電自有機組（`d006010`）獨立歷史分頁。

## 架構說明
- **資料收集**：Google Apps Script 每 5 分鐘收集並存檔於私人 Google Drive（電腦關機照跑）。
- **公開展示**：Apps Script 透過 `syncToGitHub()` 定時將精簡 JSON 推送至 `docs/data/`，由 **GitHub Pages** 提供無限流量免費靜態儀表板（完全不消耗 Apps Script 讀取配額）。

## 設定 `syncToGitHub()`（只需做一次）
1. 至 GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens** 建立一把僅授權 `taipower-tracker` Repo **Contents: Read and write** 的 Token。
2. 至 Apps Script → **專案設定（齒輪）→ 指令碼屬性** 新增：
   - 屬性：`GITHUB_TOKEN`　值：你的 Token
   - 屬性：`GITHUB_REPO`　值：`TRWAG14159265/taipower-tracker`
3. 執行一次 `syncToGitHub()` 測試推送，接著在觸發條件加上每小時（或每日結算後）執行 `syncToGitHub` 即可！
