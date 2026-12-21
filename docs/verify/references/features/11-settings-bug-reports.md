---
id: settings-bug-reports
routes:
  - /console/reports
  - /console/deploy
  - /settings/bug-reports
components:
  - web/src/routes/console/reports.tsx
  - web/src/routes/settings/bug-reports.tsx
  - web/src/components/BugReport/SidebarBugReports.tsx
  - web/src/components/BugReport/BugReportDetailPanel.tsx
  - web/src/components/BugReport/BugReportList.tsx
  - web/src/components/BugReport/DeployRunList.tsx
---

# 11 · 问题报告进度与管理员控制台

## 子功能

- **提交人左侧栏直达（`SidebarBugReports` + `BugReportDetailPanel`）**：当当前工作区用户存在自己提交的反馈时，主左侧栏直接展示「我的反馈」分区（无反馈时不渲染，不占空间；有进行中反馈默认展开，仅已完结历史反馈默认收起）；点开任意条目滑出右侧详情抽屉，查看 4 步进度、截图、时间线并在未完结状态就地补充回复。
- **管理员控制台（`/console/reports` + `/console` 首页）**：对 `isAdmin === true` 展示专属顶部「问题报告」Tab 与 4 张可点击状态汇总卡（待管理员判断 / 自动处理中 / 待确认部署 / 已完结），支持就地改判分类（如改判 `dugong_bug` 触发自动修复）、回复报告人、查看修复卡与 PR 链接以及联动部署（`DeployRunList`）；同时在 `/console` 首页「需要关注」区块、顶部提醒条、Tab 计数与侧栏控制台红点中给出实时汇总。
- **实时刷新与兼容跳转**：通过 `bug-reports-updated` SSE 事件实时刷新左侧栏与控制台；保留 `/settings/bug-reports?report=<id>` 按角色自动分流跳转（管理员 → `/console/reports?report=<id>`，普通用户 → `/sessions?report=<id>`），`/console/deploy` 自动重定向至 `/console/reports`。

## 怎么到达

- 普通提交人：直接查看 `/sessions` 左侧栏「我的反馈」分区，或访问 `/sessions?report=<id>` 打开详情抽屉。
- 管理员：进入 `/console` 或点击顶栏「问题报告」Tab（`/console/reports`，可选 `?report=<id>`）。
- 兼容入口：历史通知/书签访问 `/settings/bug-reports?report=<id>` 或 `/console/deploy` 会自动跳转到对应角色视图。

## 怎么驱动

```bash
bun run verify -- up --seed bug-reports
bun run verify -- goto /sessions --wait-text "Sidebar filter resets"
bun run verify -- goto /console/reports --wait-text "Sidebar filter resets"
bun run verify -- assert --text "Sidebar filter resets after switching between sessions." --text "Settings page keeps stale badge after reload." --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot console-reports
bun run verify -- reload
bun run verify -- assert --text "Sidebar filter resets after switching between sessions." --no-page-errors
```

## 哪里容易骗人

- 左侧栏「我的反馈」按当前工作区用户 `reporterId` 过滤，若该用户从未提交过报告则整个分区不会渲染（属于刻意避免空占空间的设计，不是漏渲染）。
- 非管理员直接访问 `/console/reports?report=<id>` 或 `/settings/bug-reports?report=<id>` 会按角色自动跳转回 `/sessions?report=<id>` 并打开详情抽屉；管理员访问 `/settings/bug-reports?report=<id>` 会跳转至 `/console/reports?report=<id>`。
- 「部署」区块仅在 hub 配置了 `DUGONG_DEPLOY_CONFIG` 且当前用户是管理员时显示；默认隔离环境不显示该区块不是缺组件。
