# 跨页面验证旅程（5 条）

单页测试只看静止画面，跨页面旅程用来验证路由切换、工作区视角缓存、刷新持久化和状态同步。

---

## 旅程 1：试点卡全链路（泳道 → 自动反馈消息 → 自动审详情）

**验证目标**：`DUGONG_PILOT_USERS` 生效后，试点用户的泳道分组、聊天里的自动化消息框与卡片详情自动审展示三处口径一致。

1. `bun run verify -- up --seed pilot-lanes`
2. `bun run verify -- doctor`
3. 读取 `verify-pilot` 的用户 ID，进入侧栏：`bun run verify -- goto /sessions --workspace-user <pilotId> --wait-text "Pilot: CI Failure Card"`
4. 断言泳道：`bun run verify -- assert --text "Needs you" --text "In review" --text "Working" --text "Ready to merge" --text "Done"`，截图 `j1-lanes`
5. 点击 `Pilot: CI Failure Card`，断言聊天内出现 `[data-hapi-automation="ci"]` 与 `PR #101 CI failed`，截图 `j1-auto-msg`
6. 点击 `Pilot: Auto Reviewed Card` 行内 `ⓘ` 详情按钮，等待自动审片段加载（`No major issues` / `scripts/verify/evidence.ts`），截图 `j1-autoreview`
7. `bun run verify -- reload`，断言刷新后仍停留在同一会话且无控制台/页面错误。

---

## 旅程 2：试点视角 ↔ 非试点 / Everyone 视角切换

**验证目标**：切人时旧用户的任务和会话缓存必须清干净，非试点用户与 Everyone 保持经典 6 列，不能误显泳道。

1. `bun run verify -- up --seed pilot-lanes`
2. 先以 `verify-pilot` 打开 `/sessions`，断言可见 `Pilot: Ready To Merge Card` 与 `Ready to merge`，且不可见 `Regular User Card`（`--not-text "Regular User Card"`）。
3. 切到 `verify-user`（通过顶部下拉选择器点击或 `--workspace-user <regularId>`），断言可见 `Regular User Card` 且不再显示试点泳道名 `Ready to merge`（`--not-text "Ready to merge"`）。
4. 切回 `Everyone`（`--workspace-user none`），断言试点卡与普通卡均在经典列视图中可见。
5. 截图 `j2-regular-columns` 与 `j2-everyone`，执行 `reload` 确认视角选择持久化在 `localStorage`。

---

## 旅程 3：会话聊天 → 文件列表 → 终端页 → 返回与刷新

**验证目标**：会话子路由（聊天、文件、终端）切换不丢上下文，懒加载 chunk 正常，在无 live runner 时降级提示清晰、不白屏崩溃。

1. `bun run verify -- up --seed codex-session`
2. 打开造数返回的 `/sessions/<sessionId>`，断言 Codex 回复、推理块、MCP 工具卡和计划卡均可见，截图 `j3-chat`。
3. 导航到 `/sessions/<sessionId>/files`，断言页面正常渲染且无未捕获 `pageerror`（无在线 runner 时应展示明确提示而非白屏），截图 `j3-files`。
4. 导航到 `/sessions/<sessionId>/terminal`，断言终端壳层加载且无未捕获 `pageerror`，截图 `j3-terminal`。
5. 返回 `/sessions/<sessionId>` 并执行 `reload`，断言消息列表完整恢复且 `assert --no-page-errors` 通过。

---

## 旅程 4：问题报告入口 → 提交 → 左侧栏「我的反馈」与控制台复核

**验证目标**：从顶栏按钮发起的问题报告能携带上下文写入隔离 hub，在左侧栏「我的反馈」及管理员 `/console/reports`（含旧链接 `/settings/bug-reports` 分流）可立即查到，刷新不丢。

1. `bun run verify -- up --seed bug-reports`
2. `bun run verify -- goto /sessions --wait-text "Tasks"`
3. 点击顶栏报告问题按钮，在弹窗输入框填写一句测试描述并提交，断言弹窗关闭且无 5xx 错误。
4. 在左侧栏「我的反馈」或管理员 `/console/reports` 中断言新提交的报告与预置的 `Sidebar filter resets` 同时可见，截图 `j4-reports`。
5. `bun run verify -- reload`，再次断言两条报告仍在列表中且无 `pageerror`。

---

## 旅程 5：设置多子页遍历、主题/语言持久化与共享落地页

**验证目标**：设置布局侧栏与子路由懒加载全部可达，本地偏好刷新不丢，`/share` 缺失参数时能给出清晰空态而不是报错。

1. `bun run verify -- up --seed basic`
2. 依次遍历 `/settings` → `/settings/general` → `/settings/display` → `/settings/chat` → `/settings/voice` → `/settings/machines` → `/settings/git-host` → `/settings/storage` → `/settings/usage` → `/settings/about`，每页执行 `assert --no-console-errors --no-page-errors --no-server-errors`。
3. 在 `/settings/display` 切换一项外观设置并 `reload`，确认变更持久化。
4. 导航到 `/share`，确认无 `shareTransferId` 时渲染友好引导页而非白屏，截图 `j5-share`。
5. 导航到 `/sessions/new`（无 `shareTransferId`），断言自动重定向回 `/sessions`（`assert --url "/sessions"`）。
