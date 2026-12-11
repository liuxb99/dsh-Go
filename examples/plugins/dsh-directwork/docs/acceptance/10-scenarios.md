# 十項 Android 驗收矩陣（R01-F）

更新：2026-12-11（Asia/Taipei）
分支：`rd/f-product`（worktree `dsh-directwork-wt/agent-f`）

使用者要求的十項 Android 測試，對應到測試 ID、目前證據層級、狀態與**確切的
device-only 缺口**。原則是：**單元/整合測試永遠不能把 device 情境標成 PASS**。
有通過的 harness 測試但仍缺真機驗證 → `PARTIAL`；沒有任何測試 → `NOT_TESTED`。

## 狀態表

| # | 使用者情境 | Test ID | Layer | 目前狀態 | 確切缺口（device-only） |
|---|---|---|---|---|---|
| S01 | 前台接單並執行 | `[S01]` | integration | **PARTIAL** | 需要真機 Android 前台 + 真實 DirectWork 佇列與 DSH Go 引擎；現有測試只驗證插件接線與 dshGo 表面註冊。 |
| S02 | 背景執行 | – | device | **NOT_TESTED** | 需要在真機上退到背景（Doze/背景限制）仍能執行；沒有第二個裝置，也沒有 adb 可腳本化前後台切換。 |
| S03 | 鎖屏執行 | – | device | **NOT_TESTED** | 需要在真機鎖屏狀態下驗證；本機無 adb，無法腳本化鎖屏/喚醒。 |
| S04 | 多對話並發 | `[S04]` | integration | **PARTIAL** | 需要真機同時開多個對話並發執行；現有測試只驗證 fake agents 的並發會話模型。 |
| S05 | 網路斷開/恢復 | `[S05]` | integration | **PARTIAL** | 需要真機斷網/恢復（飛航模式、Wi-Fi→行動網路）；現有測試只驗證 fake DirectWork 的故障注入。 |
| S06 | DSH Go 重啟恢復 | `[S06]` | integration | **PARTIAL** | 需要真機殺掉/重啟 DSH Go 後恢復未完成任務；現有測試只驗證 storageDomain 快照重載。 |
| S07 | 模型配額耗盡 | `[S07]` | unit | **PARTIAL** | 需要真實模型配額耗盡（429/quota）與免費模型切換；現有測試只驗證 fake llm 的錯誤路徑。 |
| S08 | 遠端專案自動建對話 | `[S08]` | integration | **PARTIAL** | 需要真實專案目錄 + 真實 DSH 會話自動建立；現有測試只驗證 harness 記錄了 cwd/preset。 |
| S09 | GitHub 提交與回報 | – | device | **NOT_TESTED** | 需要真實 GitHub 遠端推送與 DirectWork 回報；本機沒有設定遠端憑證，不能偽造。 |
| S10 | DirectWork 全鏈路端到端 | – | device | **NOT_TESTED** | 需要真實 DirectWork 生產佇列 + 真機 DSH Go 端到端；沒有生產憑證與裝置。 |

Summary：`PASS=0  PARTIAL=6  FAIL=0  NOT_TESTED=4`（由 `npm run verify` 產生）。

## 已存在的 harness 測試

| Test ID | 測試名稱 | 檔案 |
|---|---|---|
| S01 | `[S01] plugin registers dshGo strip, panel and action` | `tests/harness/plugin-load.test.mjs` |
| S04 | `[S04] fake agents keeps two conversations isolated and concurrent` | `tests/harness/fakes.test.mjs` |
| S05 | `[S05] fake DirectWork fails offline and recovers without losing the task` | `tests/harness/fakes.test.mjs` |
| S06 | `[S06] storageDomain snapshot survives a simulated restart` | `tests/harness/fakes.test.mjs` |
| S07 | `[S07] fake llm surfaces a quota error and keeps the route pinned` | `tests/harness/fakes.test.mjs` |
| S08 | `[S08] harness opens a project session with cwd, preset and pinned model` | `tests/harness/integration.test.mjs` |

這些測試證明「harness 能模擬該情境」與「插件骨架能載入」，**不證明** Android
上的實際行為。要升級成 PASS，必須在真機上以真實 DirectWork 佇列與 DSH Go
引擎重跑同一情境並留下紀錄。

## 如何重跑

```sh
cd /root/workspace/dsh-directwork-wt/agent-f
npm test          # 17 個 harness 測試
npm run verify    # 印出上面的 PASS/PARTIAL/FAIL/NOT_TESTED 表 + plugin checker
```

`scripts/verify.mjs` 只會把「有測試、全通過、且沒有 device-only 缺口」的情境標成
PASS；任何 device 情境即使 harness 測試全過，也最多是 PARTIAL。
