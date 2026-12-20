---
id: console-workspace
routes:
  - /console
  - /console/inbox
  - /console/triggers
  - /console/gardener
  - /console/map
components:
  - web/src/routes/console/layout.tsx
  - web/src/routes/console/index.tsx
  - web/src/routes/console/inbox.tsx
  - web/src/routes/console/inboxScoring.ts
  - web/src/routes/console/triggers.tsx
  - web/src/routes/console/gardener.tsx
  - web/src/routes/console/map.tsx
  - web/src/routes/console/tabs.ts
---

# 20 · 控制台工作台与验证功能地图

## 子功能

- 侧栏顶栏新增独立「控制台」切换图标，桌面端保留左侧任务泳道常驻，仅在右侧画布切换工作台视图；再次点击可切回最近打开的任务会话，移动端全屏展示并带返回按钮。
- 顶部胶囊导航集中承接高频运营与运维入口：总览、用量、信任（试点）、技能、机器、部署与报告、功能地图（试点），右上提供直达瘦身版「偏好设置（`/settings`）」按钮。
- `/console`（工作台总览）：聚合实时信任接受率、机器磁盘水位与可回收 worktree 数、已启用技能数、待处理部署与报告数，以及审阅收件箱计数入口。
- `/console/inbox`（审阅收件箱，试点）：汇总所有 `needs-you`、`in-review`、`mergeable` 任务，按风险从高到低排序（待审批/受阻/CI 失败/冲突/自动审重大/待拍板/无证据置顶，绿灯干净 PR 靠后），用极简小胶囊标识风险，支持单条快捷合并/接受，以及仅限低风险卡的勾选批量处理。
- `/console/triggers`（事件触发器，试点 + 默认命名空间）：内网只读轮询 GitHub Issue 标签或主线 CI 失败，按仓库白名单 + 去重账本自动创建 worktree 任务卡（默认先放待办，可选自动开跑），支持一键「立即检查」、启停切换、模式切换以及点击触发记录直达对应会话。
- `/console/gardener`（园丁每周巡检，试点）：零 Token 定期扫描已登记仓库的 `ast-grep` 规则违规、文档失效链接与功能地图组件漂移、可回收 worktree、待升级的仓级反馈记忆及超 7 天滞留审阅卡，与上次巡检结果对比新增/已消除数量，并支持按单项或打包一键创建待办清理卡。
- `/console/map`（验证功能地图）：直接读取并展示仓内 `docs/verify/references/features/*.md` 与 `journeys.md`，支持按名称/路由/坑点筛选，并逐条展开核对验收要点与易骗人提示。

## 怎么到达

- 点击左侧边栏顶栏的「控制台」图标（或访问 `/console`）。
- 从瘦身后的 `/settings` 底部「前往控制台」入口跳转，或访问旧链接 `/settings/usage`、`/settings/trust`、`/settings/skills`、`/settings/machines`、`/settings/bug-reports` 自动重定向进入对应 Tab。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
bun run verify -- goto /console --workspace-user <pilotId> --wait-text "工作台总览"
bun run verify -- assert --text "总览" --text "功能地图" --no-console-errors --no-page-errors --no-failed-requests
bun run verify -- screenshot console-overview
bun run verify -- goto /console/map --workspace-user <pilotId> --wait-text "验证功能地图"
bun run verify -- screenshot console-feature-map
```

## 哪里容易骗人

- 桌面宽屏下 `/console` 与 `/sessions/$id` 共用外层 `SessionsPage` 左侧任务栏壳体，切到控制台时左侧栏不会卸载重载；窄屏（`< split`）则隐藏侧栏并全屏显示控制台。
- 「信任」和「功能地图」Tab 仅对试点用户（`WorkspaceUser.pilot === true`）展示；「用量」仅在 `default` 命名空间可见。
- 功能地图内容通过 Vite 虚拟模块 `virtual:verify-feature-map` 在构建期直接打入懒加载 chunk，单文件二进制运行时不依赖源码目录在磁盘上存在。
