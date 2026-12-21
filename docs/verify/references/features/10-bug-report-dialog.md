---
id: bug-report-dialog
routes:
  - /sessions
  - /sessions/$sessionId
components:
  - web/src/components/BugReport/BugReportDialog.tsx
  - web/src/components/BugReport/BugReportHost.tsx
  - web/src/components/BugReport/BugReportIcon.tsx
  - web/src/lib/bugReportOpener.ts
---

# 10 · 问题报告弹窗

## 子功能

- 多入口唤起：侧栏顶栏的报告图标（首次使用带 `useFue('bug-report')` 脉冲小红点）、会话页 `⋯` 菜单、红色错误提示旁的快捷「报告」链接。
- 表单字段：「哪里不对」必填描述、最多 3 张截图（≤5 MB/张，自动压缩 `shrinkScreenshot`）、可选勾选「附带最近会话正文」。
- 「将附带的信息」折叠区：展示自动采集的路由、构建版本、连接状态、前端报错环形缓冲区与会话结构快照，提交前透明可查。
- 提交到 `POST /api/bug-reports` 后提示「已收到」并关闭弹窗。

## 怎么到达

- 在 `/sessions` 点击顶栏问题报告按钮（`aria-label` / `title` 为 `Report a problem` / `报告问题`）。
- 在 `/console/reports` 点击页面顶部的报告按钮。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /sessions --wait-text "Verify Basic Task"
bun run verify -- click --selector "button[aria-label*='problem' i], button[aria-label*='报告']"
bun run verify -- assert --selector "[role='dialog']" --no-console-errors --no-page-errors
bun run verify -- screenshot bug-report-dialog
bun run verify -- fill "[role='dialog'] textarea" "Verify bug report submission from dialog."
bun run verify -- click --selector "[role='dialog'] button[type='submit']"
bun run verify -- assert --not-selector "[role='dialog']" --no-server-errors
```

## 哪里容易骗人

- 隔离验证 hub 默认设置了 `DUGONG_BUGFIX_DISABLED=1`，所以提交报告后会稳定停在 `received` 状态、不会私自触发外部模型分诊或开修复卡——这能干净验证提交和持久化，若要测分诊状态变化需用造数预设。
- 首次点击顶栏报告图标会立即消除 `bug-report` FUE 小红点（写入 `localStorage`）；刷新后小红点不应再亮起。
- 空描述直接提交必须在前端拦住，不能发出 400 请求；提交成功后在左侧栏「我的反馈」与管理员 `/console/reports` 中必须能立即看到刚提交的条目。
