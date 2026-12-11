# R01-F — 整合測試骨架、打包與十項驗收矩陣

Agent F（integration testing / productization）· branch `rd/f-product` · 2026-12-11

本輪把 repo 變成「可安裝、可測試」，並對使用者的十項 Android 情境給出誠實的
驗收矩陣。程式碼提交：`a99fe5e`（本報告在其上再提交）。

## 1. 交付內容

| 交付 | 路徑 | 狀態 |
|---|---|---|
| npm manifest（name/type/engines/scripts） | `package.json` | PASS |
| Cordis patch row | `cordis.patch.yml` | PASS |
| 插件入口骨架 + extension points | `src/index.mjs` | PASS（骨架） |
| dshGo strip / panel 宣告式視圖 | `src/ui/status-strip.mjs`, `src/ui/status-panel.mjs` | PASS |
| 測試 harness（fake services + loader） | `tests/harness/` | PASS |
| 十項驗收矩陣 | `docs/acceptance/10-scenarios.md` | PASS（矩陣本身） |
| PASS/PARTIAL/FAIL/NOT_TESTED 表 | `scripts/verify.mjs` | PASS |
| 打包腳本 | `scripts/pack.mjs` | PASS |

## 2. 安裝 / 更新 / 移除指令

原生 dsh-go 插件是 `$DSH_HOME/dsh-go/plugins/` 下的 npm 套件目錄，用 profile
`web` 安裝：

```sh
# 安裝（目錄形式）
dsh plugin --profile web add /root/workspace/dsh-directwork-wt/agent-f

# 或安裝打包後的 tarball（npm run pack 產生 dist/dsh-directwork-0.1.0.tgz）
npm run pack
dsh plugin --profile web add ./dist/dsh-directwork-0.1.0.tgz

# 更新：改完 src/ 後重啟引擎；manifest 變更會自動重讀
# 移除（先 remove，再刪目錄；直接刪目錄會讓 profile 壞掉）
dsh plugin --profile web remove dsh-directwork
```

注意：`src/` 的程式碼變更需要使用者在 App「引擎」頁重啟引擎才生效；`package.json`
的 manifest 變更會自動重讀（見 `docs/research/F-r01-packaging-audit.md` R1/R2）。

## 3. 什麼是真的、什麼是佔位

**真的（可執行、已驗證）**

- `package.json` / `cordis.patch.yml` / `src/index.mjs` 能被 dsh-go plugin checker
  載入：`plugin checker: PASS`（`node $DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs . --load`）。
- `apply(ctx)` 在沒有 dshGo bridge 的宿主上不會報錯；有 bridge 時註冊
  `dispatch-status` strip、`dispatch` panel、`open-dispatch` action。
- 5 個 fake services（agents、agentTeams、llm、storageDomain、dshGo）＋
  DirectWork fake，全部可在 `node --test` 下載入，不需要 live app、網路或引擎。
- 17 個 harness 測試全過（`npm test`）。
- `npm run verify` 會跑測試、印出十項矩陣，並在 checker 存在時一起跑。
- `npm run pack` 產出可安裝的 `.tgz`（`dsh-directwork-0.1.0.tgz`）。

**佔位 / 尚未實作（由其他 owner 的模組接上）**

- `src/index.mjs` 只提供 extension points（`directwork` / `native` / `dispatch` /
  `android` / `longtask`）與狀態廣播；claim loop、DirectWork client、session/team
  orchestration、recovery、checkpoint 都還是 TODO，等 A/B/C/D/E 的模組合併。
- strip 顯示的是 runtime 佔位狀態（online / activeTasks / capacity），還沒接到
  真實佇列計數。
- `docs/acceptance/10-scenarios.md` 中沒有任何 device 情境被標成 PASS；S01/S04–S08
  是 harness 層級的 PARTIAL，其餘是 NOT_TESTED。

## 4. 證據（實際命令與輸出）

### 4.1 `npm test`

```text
$ npm test
ℹ tests 17
ℹ suites 0
ℹ pass 17
ℹ fail 0
ℹ duration_ms 298.99
```

### 4.2 `npm run verify`

```text
dsh-directwork acceptance matrix
host: linux/arm64  node v24.22.1

ID   LAYER        STATUS      SCENARIO
---- ------------ ----------- ------------------------------
S01  integration  PARTIAL     前台接单并执行 (Foreground dispatch)
S02  device       NOT_TESTED  后台执行 (Background execution)
S03  device       NOT_TESTED  锁屏执行 (Lock screen)
S04  integration  PARTIAL     多对话并发 (Multiple conversations)
S05  integration  PARTIAL     网络断开/恢复 (Network loss and recovery)
S06  integration  PARTIAL     DSH Go 重启恢复 (DSH Go restart recovery)
S07  unit         PARTIAL     模型配额耗尽 (Model quota exhausted)
S08  integration  PARTIAL     远程项目自动建对话 (Remote project auto-conversation)
S09  device       NOT_TESTED  GitHub 提交与回报 (GitHub commit and report)
S10  device       NOT_TESTED  DirectWork 全链路端到端 (Full DirectWork end-to-end)

summary: PASS=0  PARTIAL=6  FAIL=0  NOT_TESTED=4
harness tests: 17/17 passed
plugin checker: PASS
```

### 4.3 `npm run pack`

```text
$ npm run pack
npm notice name: dsh-directwork
npm notice version: 0.1.0
npm notice filename: dsh-directwork-0.1.0.tgz
npm notice package size: 3.9 kB
npm notice unpacked size: 9.6 kB
npm notice total files: 6
```

## 5. 與契約 / 環境的偏差

- **目錄命名**：`docs/INTEGRATION-CONTRACT.md` v1 寫的是 `lib/index.js`、`test/**`；
  本輪任務指定的是 `src/index.mjs`、`tests/harness/`。本分支照任務指定實作，Lead
  合併前需要統一兩者（或更新契約）。
- **Node 24 的 `node --test <dir>`**：會噴 `ERR_UNSUPPORTED_DIR_IMPORT`；因此
  `package.json` 的 test script 用 glob `node --test "tests/harness/*.test.mjs"`。
- **多裝置 / 真機**：本機只有一支 Android 手機、沒有 adb；S02/S03/S09/S10 無法在
  這裡驗收，矩陣中保持 NOT_TESTED，沒有用模擬結果冒充。

## 6. 下一步

1. Lead 合併 A/B/C/D/E 的模組後，把 adapter 接進 `EXTENSION_POINTS`，讓 strip
   顯示真實佇列數字。
2. 在 `web` profile 做第一次真機安裝 + 觀察 UI（需排維護窗口）。
3. 之後每輪把新增的 harness 測試掛到 S01–S10 的 tag 上，`npm run verify` 會自動
   更新矩陣；device 情境仍必須真機驗收才能從 PARTIAL 升級 PASS。
