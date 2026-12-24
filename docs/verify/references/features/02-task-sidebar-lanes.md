---
id: task-sidebar-lanes
routes:
  - /sessions
  - /sessions/
  - /sessions/goals/$goalId
components:
  - web/src/components/Tasks/TaskSwitcher.tsx
  - web/src/components/Goals/GoalSidebarSection.tsx
  - web/src/routes/sessions/goal.tsx
  - web/src/components/Tasks/lanes.ts
  - web/src/components/SidebarHeader.tsx
  - web/src/components/WorkspaceUser/WorkspaceUserPicker.tsx
---

# 02 · 任务侧栏与泳道

## 子功能

- 侧栏顶栏：应用标志、`Tasks` 标题、待关注角标计数（`countAttentionTasks`）、目录浏览入口（有 `workspaceRoots` 时出现）、Star 按钮（宽栏展示胶囊，中栏展示图标，`< 380px` 窄栏隐藏以保核心按钮不溢出）、助理开关、问题报告图标、控制台图标、设置图标、新建卡 `+` 按钮。
- 工作区用户选择器（`WorkspaceUserPicker`）：按目录前缀筛选任务与会话。
- 分组视图：
  - 试点用户（`WorkspaceUser.pilot === true`）：按泳道分组（`Needs you` / `In review` / `Working` / `Ready to merge` + 默认折叠的 `Parked` + `Done`）。有进度或 PR/证据状态的卡自动拆成两行（第一行标题 + 行尾 `ⓘ` 详情按钮，第二行与标题左对齐展示完整状态/进度及右对齐百分比）；无状态小字的卡保持单行；泳道视图中行内不再显示旧列下拉框，改列统一在 `ⓘ` 详情面板内操作。
  - 非试点用户与 `Everyone`：保持经典 6 列分组（`Blocked`、`Review`、`Running`、`Ready`、`Backlog`、`Done`）与行内快速改列选择器。
- 归档折叠区。
- 目标（仅试点用户）：泳道上方的 `Goals` 组，每个进行中的目标一行（标题、状态小字、`做完/总数`、进度细线），下面只缩进列出在干活或需要你的卡；目标里的其他卡不进泳道。点目标行进 `/sessions/goals/$goalId`：状态、刻度尺、卡列表；草稿和未开始的卡可就地改标题、提示词、完成规则、顺序，`开始` / `暂停` / `继续` / `验收` / `取消目标`。设计见 `docs/dugong-2.0/goals-design.md`。

## 怎么到达

- 登录后默认落在 `/sessions`。
- 切试点视角：用 `pilot-lanes` 造数后，通过顶栏下拉选 `verify-pilot`，或在 `goto` 时传 `--workspace-user <pilotUserId>`。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
# 取 seed 输出中的 verify-pilot id
bun run verify -- goto /sessions --workspace-user <pilotId> --wait-text "Pilot: CI Failure Card"
bun run verify -- assert --text "Needs you" --text "In review" --text "Working" --text "Ready to merge" --text "Done" --no-console-errors --no-page-errors --no-failed-requests
bun run verify -- screenshot sidebar-pilot-lanes
```

- 测经典列视图：切到 `verify-user` 或 `--workspace-user none`，断言 `Regular User Card` 可见且 `Ready to merge` 不存在。
- 测空态：用 `--seed empty` 启动并打开 `/sessions`，确认空列表无崩溃。

## 哪里容易骗人

- 泳道只在 `DUGONG_PILOT_USERS` 命中**当前选中的工作区用户**且位于默认命名空间时显示；选 `Everyone` 即使 `DUGONG_PILOT_USERS` 已配，也故意保持 6 列，不要误判为 bug。
- 仅在 `running` 列且含 `task_runs.status='running'` 的造数行会被 hub 启动时的 `reconcileOrphanedRuns` 扫到 `blocked`；验证 `Working` 泳道时注意不要给离线造数卡挂未结束的 `task_runs`。
- 手机窄屏下选中会话后侧栏会隐藏，桌面宽屏（默认 `1440x900`）才左右分栏同时可见。
- 侧栏宽度可拖至最小 `300px`：改动侧栏顶栏按钮或间距后，必须在 `300px` / `329px` / `330px` / `379px` / `380px` / `449px` / `450px` 宽度的真实浏览器下校验 `header.scrollWidth <= header.clientWidth` 且 `+` 按钮 `right <= header.right`（防止按钮越过右侧竖线溢出）。
