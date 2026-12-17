---
id: task-detail-autoreview
routes:
  - /sessions
  - /sessions/$sessionId
components:
  - web/src/components/Tasks/TaskDetail.tsx
  - web/src/components/Tasks/TaskDetailPanel.tsx
  - web/src/components/Tasks/TaskHandoffBanner.tsx
  - web/src/components/Tasks/TaskScheduleSection.tsx
---

# 04 · 卡片详情与自动审

## 子功能

- 侧栏每张任务卡悬停或选中后右侧显示 `ⓘ` 图标，点击打开 `TaskDetailPanel` 抽屉/弹窗。
- 展示并编辑任务标题、prompt、列状态、目录/分支/worktree、运行历史（`task_runs`）、操作按钮（启动/取消/归档/删除）。
- PR 快照区：PR 编号与链接、状态、CI 汇总、手动刷新。
- **自动审区（C1 / C2）**：从 `GET /api/tasks/:id/auto-reviews` 读取，展示审阅模型、提交 SHA、结论（`重大 n` 红色 / `无重大` + `次要 n`）、总结及每条意见的 `file:line` 与理由（含 ast-grep 改动行规则命中）；无审阅记录时整块隐藏。
- **顶部交付单（`TaskHandoffBanner`）**：仅对试点用户在 `review` 状态的卡于会话头下方展示三栏交付单（改动与相对上版 diff、验收项 `✓`/`?`/`✗`、证据缩略图与 ZoomableLightbox 预览 + 自动审折叠摘要），配「接受」「打回…」「合并 PR / 合并并部署」与「收起」按钮。
- 定时计划区（`TaskScheduleSection`）：cron 表达式可读说明、时区、重叠策略、启用/暂停。

## 怎么到达

- 在 `/sessions`（推荐 `--seed pilot-lanes` 并选中 `verify-pilot`）点击 `Pilot: Auto Reviewed Card`，然后点击该行右侧 `ⓘ` 信息按钮。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
bun run verify -- goto /sessions --workspace-user <pilotId> --wait-text "Pilot: Auto Reviewed Card"
bun run verify -- click --text "Pilot: Auto Reviewed Card"
bun run verify -- click --selector "button[aria-label*='detail' i], button[aria-label*='详情'], button[title*='detail' i], button[title*='详情']"
bun run verify -- assert --text "No major issues" --text "scripts/verify/evidence.ts" --no-console-errors --no-page-errors
bun run verify -- screenshot task-detail-autoreview
```

- 测无自动审记录的卡：点开 `Pilot: Merged Card` 的 `ⓘ`，断言详情面板正常打开且不显示自动审区块。
- 测失败记录：自定义 seed 写入 `outcome: 'failed'`，确认展示失败文案而不崩溃。

## 哪里容易骗人

- `TaskDetailPanel` 是按需懒加载 chunk（含 `cronstrue`），首次点击 `ⓘ` 会先闪现加载态再拉 `/api/tasks/:id/auto-reviews`，断言时必须等待具体内容出现再截图。
- 卡片行内 `ⓘ` 按钮在未选中行上可能默认降低透明度或仅悬停可见；先点击选中该行或用显式 aria-label 定位更稳。
- 只有带 `pullRequest.state === 'open'` 的卡会每 30 秒轮询自动审；排查网络日志时不要把 30 秒定时重读误当成无限请求循环。
