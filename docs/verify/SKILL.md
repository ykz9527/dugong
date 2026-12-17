---
name: dugong-verify
description: Drive an isolated local dugong hub + web instance with dugong-verify, reproduce bugs, verify UI changes along real user paths, and produce an evidence.json bundle.
---

# dugong 验证指南（SKILL）

用 `dugong-verify` 在隔离的临时环境里验证前端和 hub 改动，产出可复核的截图、断言、网络与控制台日志。全程不碰线上 hub（`3006` / `3008`）和用户数据目录（`~/.dugong`、`~/.pitwall*`）。

## 五步流程

### 1. 起应用（Launch）

```bash
bun run verify -- up --seed pilot-lanes
```

- 按需替换预设：`empty`、`basic`、`pilot-lanes`、`codex-session`、`bug-reports`，或传入 `--file <custom.json>`。
- 需要验编译产物时传 `--mode built`（会检查 `web/dist/index.html`）。
- 需要同时跑多个 worktree 时默认已按仓库路径哈希隔离，也可用 `--instance <name>` 显式分组。

### 2. 体检（Doctor）

```bash
bun run verify -- doctor
```

确认以下检查全部 `PASS` 再继续：
- `isolation-ports` / `isolation-data-dir`：未连到 3006 / 3008，数据目录落在临时目录内；
- `freshness-hub-source` / `freshness-web-build`：运行中的 hub 进程与静态构建不落后于源码；
- `hub-health` / `web-health` / `driver-health`：hub 鉴权、网页首屏和浏览器驱动均正常。

### 3. 驱动（Drive）

先到 [功能地图目录](./README.md) 找到本次改动对应的功能文件（`references/features/*.md`），按「怎么到达」和「怎么驱动」走真实用户路径：

```bash
bun run verify -- goto /sessions --wait-text "Pilot: CI Failure Card"
bun run verify -- click --text "Pilot: CI Failure Card"
bun run verify -- fill "<selector>" "<value>"
```

- 切工作区用户视角：点侧栏顶部选择器，或在首跳传 `--workspace-user <id>`（`none` 回到 Everyone）。
- 运行中换造数：`bun run verify -- seed <preset> --reset`（会自动 park 浏览器并原端口重启隔离 hub 刷新 `SessionCache`）。

### 4. 取证（Prove）

每个验收点都要留下可复核证据：

```bash
bun run verify -- screenshot <name>
bun run verify -- assert --text "<期望文案>" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- network-log --failed
bun run verify -- evidence
```

**证明标准**（缺一项都不算验完）：
1. **走真实用户路径**：优先用可见文案 / ARIA role 点击和输入，不靠改内存状态绕过交互。
2. **五种状态覆盖**：正常成功、取消/关闭、出错提示、空状态、**刷新（`reload`）后仍成立**。
3. **日志干净**：常规路径下控制台无 `error`、无未捕获 `pageerror`、无网络失败和 5xx；若刻意测试出错分支，需在 `assert` 中显式断言错误提示出现且无 `pageerror`。
4. **证据落地**：最终必须执行 `evidence` 写出 `evidence.json`，确认 `summary.ok === true`，截图文件非空且与断言对应同一页面状态。

### 5. 收尾（Clean Up）

```bash
bun run verify -- down
```

- 若要保留截图和 `evidence.json` 供交付单或复核使用，传 `down --keep-evidence`（或起应用时显式指定 `--evidence-dir <dir>`）。
- 禁止用按命令行匹配的 `pkill` 停进程；`down` 会按精确 PID / 进程组回收 driver、web 与 hub。

## 全量回归顺序

改了公共布局、路由、鉴权或状态同步时，按依赖从底到顶走一遍：

1. [01 登录与鉴权](./references/features/01-auth-login.md)
2. [02 任务侧栏与泳道](./references/features/02-task-sidebar-lanes.md)
3. [03 新建任务卡](./references/features/03-new-task-dialog.md)
4. [04 卡片详情与自动审](./references/features/04-task-detail-autoreview.md)
5. [05 会话聊天](./references/features/05-session-chat.md)
6. [06 会话文件与 Diff](./references/features/06-session-files-diff.md)
7. [07 会话终端](./references/features/07-session-terminal.md)
8. [08 工作区目录浏览](./references/features/08-workspace-browser.md)
9. [09 任务助理面板](./references/features/09-assistant-panel.md)
10. [10 问题报告弹窗](./references/features/10-bug-report-dialog.md) → [11 设置：问题报告](./references/features/11-settings-bug-reports.md)
11. [12–16、18 设置各子页](./README.md#功能地图18-个功能)
12. [17 共享落地页](./references/features/17-share-target.md)
13. [跨页面旅程（5 条）](./references/journeys.md)
