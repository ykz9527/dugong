---
id: console-workspace
routes:
  - /console
  - /console/inbox
  - /console/automation
  - /console/knowledge
  - /console/triggers
  - /console/gardener
components:
  - web/src/routes/console/layout.tsx
  - web/src/routes/console/index.tsx
  - web/src/routes/console/projectOverview.ts
  - web/src/routes/console/inboxScoring.ts
  - web/src/routes/console/automation.tsx
  - web/src/routes/console/knowledge.tsx
  - web/src/routes/console/triggers.tsx
  - web/src/routes/console/gardener.tsx
  - web/src/routes/console/tabs.ts
---

# 20 · 控制台四板块工作台（调度台 / 自动化 / 经验与技能 / 系统）

## 子功能

- 侧栏顶栏提供独立「控制台」切换图标，桌面端保留左侧任务泳道常驻，仅在右侧画布切换工作台视图；移动端全屏展示并带返回按钮。
- 顶部导航按使用场景划分一级板块，每个板块首屏带一句话场景导语，不常用的运维项与二级明细收纳到子胶囊切换中：
  - **调度台（`/console`，原 `/console/inbox` 自动重定向至此）**：仅在磁盘紧张、存在待管理员处理/待发布问题报告或可回收 worktree 时顶部出现系统提醒条；上半区为按风险排序的「等你拍板」待办队列（支持单条快捷合并/接受与低风险批量处理）；管理员还会看到「问题报告与进展」直达区块；下半区为按工作目录聚合的「项目全景」卡片（展示各项目阶段比例条、活跃任务与直达会话入口）。
  - **问题报告（`/console/reports`，仅管理员可见，原 `/console/deploy` 自动重定向至此）**：集中展示全服问题报告状态筛选卡（待管理员判断 / 自动处理中 / 待确认部署 / 已完结）、部署任务与就地改判/回复操作，待处理或进行中数量会显示在顶栏 Tab 徽标与侧栏控制台图标红点上。
  - **自动化（`/console/automation`，试点）**：用 3 张人话场景卡片（主分支 CI 挂了自动修 / 新 Issue 贴标签自动开工 / 每周自动做一次仓库体检）引导启用，下方统一列出运行中的 GitHub 触发器与每周体检规则及一键操作；顶部子胶囊可进入 `/console/triggers`（GitHub 监听明细）与 `/console/gardener`（每周体检明细）。
  - **经验与技能（`/console/knowledge`）**：统一汇总团队/个人 Skill 技能仓库、试点用户的沉淀经验账本以及近 30 天省心度趋势（无数据时不铺满空白 `—` 格子）；顶部子胶囊可进入 `/console/skills` 与 `/console/trust`。
  - **系统（`/console/machines`、`/console/usage`）**：低频运维统一收拢（机器与磁盘 / 模型配额），磁盘异常时在顶栏「系统」旁标红 `!`。

## 怎么到达

- 点击左侧边栏顶栏的「控制台」图标（或访问 `/console`）。
- 从瘦身后的 `/settings` 底部「前往控制台」入口跳转，或访问旧链接 `/settings/usage`、`/settings/trust`、`/settings/skills`、`/settings/machines`、`/settings/bug-reports` 自动重定向进入对应子页。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
bun run verify -- goto /console --workspace-user <pilotId> --wait-text "调度台"
bun run verify -- assert --text "调度台" --text "自动化" --text "经验与技能" --text "系统" --no-console-errors --no-page-errors --no-failed-requests
bun run verify -- screenshot console-dispatch
bun run verify -- goto /console/automation --workspace-user <pilotId> --wait-text "挑一个场景启用"
bun run verify -- screenshot console-automation
```

## 哪里容易骗人

- 桌面宽屏下 `/console` 与 `/sessions/$id` 共用外层 `SessionsPage` 左侧任务栏壳体，切到控制台时左侧栏不会卸载重载；窄屏（`< split`）则隐藏侧栏并全屏显示控制台。
- 「自动化」一级板块与「经验与技能」中的经验账本/趋势仅对试点用户（`WorkspaceUser.pilot === true`）展示；「模型配额」和 GitHub 触发器仅在 `default` 命名空间可见。
- 面向自测 Agent 的 dugong 仓库 `docs/verify/` 文档不再写死成控制台一级页签，保留在仓库内供自测与每周体检使用。
