---
id: settings-bug-reports
routes:
  - /console/deploy
  - /settings/bug-reports
components:
  - web/src/routes/settings/bug-reports.tsx
  - web/src/components/BugReport/BugReportList.tsx
  - web/src/components/BugReport/DeployRunList.tsx
---

# 11 · 设置：问题报告与部署

## 子功能

- 顶部「报告问题」按钮可直接唤起报告弹窗。
- 「我的报告」列表：按当前选定工作区用户（`reporterId`）展示自己提交的报告、状态胶囊、展开查看时间线（`bug_report_events`）与补充回复框（`needs_info` / `cannot_reproduce` 状态）。
- 管理员视图（`isAdmin === true`）：额外显示「全部报告」区块（含报告人列、修改状态/分类、重新分诊、跳转到修复卡和 PR 链接）以及「部署」区块（`DeployRunList`，一键确认部署 / 不部署）。
- 支持 `?report=<id>` 深链自动展开指定报告。

## 怎么到达

- 从 `/settings` 点击「问题报告」分类，或直接 `goto /settings/bug-reports`（可选 `?report=<id>`）。

## 怎么驱动

```bash
bun run verify -- up --seed bug-reports
bun run verify -- goto /settings/bug-reports --wait-text "Sidebar filter resets"
bun run verify -- assert --text "Sidebar filter resets after switching between sessions." --text "Settings page keeps stale badge after reload." --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-bug-reports
bun run verify -- reload
bun run verify -- assert --text "Sidebar filter resets after switching between sessions." --no-page-errors
```

## 哪里容易骗人

- 列表中「我的报告」按当前工作区用户 `reporterId` 过滤；如果选中的工作区用户与造数报告的 `reporterId` 不同，在非管理员视角下「我的报告」会为空（属于预期行为）。
- 曾出现过中文下「我的报告」标题与「全部报告」重名的文案 bug（PR #36）；切换中文语言后需确认两个分节标题明确区分。
- 「部署」区块仅在 hub 配置了 `DUGONG_DEPLOY_CONFIG` 且当前用户是管理员时显示；默认隔离环境不显示该区块不是缺组件。
