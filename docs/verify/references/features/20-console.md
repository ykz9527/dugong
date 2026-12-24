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
  - web/src/routes/console/SessionWindow.tsx
  - web/src/routes/console/useOpenCard.ts
  - web/src/components/SessionView.tsx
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

- 侧栏顶栏提供独立「控制台」图标。控制台里不显示左侧任务栏，顶栏自带「返回会话」、切换用户、偏好、浏览文件、AI 助手、报告问题和「+」；完整会话页仍保留左侧栏。
- 顶部导航按使用场景划分一级板块，每个板块首屏带一句话场景导语，不常用的运维项与二级明细收纳到子胶囊切换中：
  - **调度台（`/console`，原 `/console/inbox` 自动重定向至此）**：顶部系统提醒一条一行（机器掉线、登录失效、额度用完、磁盘紧张、问题与部署、定时任务被暂停、额度将尽/读不到、可清理工作区），超过 3 条收起，没有就不显示；其下「数据」三张图（需要你介入、每天工作时长、分布），点图表会筛选下面的列表，可整体收起；然后是按风险排序的「等你处理」待办队列（支持单条快捷合并/接受与低风险批量处理），其下「在干活」默认收成一行，点开才列出；两处的卡点开后在原位展开会话窗（黑色标题栏、占满可视高度、对话在窗内滚动），发送成功、批准/选择完成或接受/打回/合并成功后自动收回一行，失败则保持打开并保留草稿；管理员还会看到「问题报告与进展」直达区块；「细看」是项目×日期、干得多还是等得久（点圆点就地打开任务）、流向三张图；再下面为按工作目录聚合的「项目全景」卡片（展示各项目阶段比例条、活跃任务与直达会话入口）；最底下「所有用户」用量监控只有管理员可见。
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

- 登录失效的提醒可点「不再提醒」，按机器 + agent 记在浏览器 `localStorage`（`dugong.console.mutedSignIns`），换浏览器不同步；在「系统 → 模型配额」点「恢复提醒」撤销。
- 额度读失败时每 3 分钟自动重读，并显示上次读到的数；上次的数只存在 hub 内存里，hub 重启后要先成功读一次才有。
- 图表数据来自 `GET /api/insights`，hub 缓存 5 分钟；工作时长按消息写入时间推算（间隔 30 分钟内算在干活，由人发消息结束的间隔算等人），不读正文。用量各家口径不同且含缓存，只适合看趋势。
- 种子数据里会话很少，图表多半显示「这段时间没有记录」，不是坏了。
- `/console` 与 `/sessions/$id` 共用外层 `SessionsPage` 壳体，控制台里左侧栏只是隐藏、没有卸载，切回会话时滚动位置还在。
- 打开的会话记在网址里（`/console?open=<sessionId>`）：刷新仍打开，手机返回键收回。打开期间卡片固定在原位，即使它已经换了泳道；收回后才归到新的分组。
- 没有会话的卡（未启动）点开的是任务详情，不是会话窗；「暂放」「已完成」的卡从项目全景点开仍进完整会话页。
- 「自动化」一级板块与「经验与技能」中的经验账本/趋势仅对试点用户（`WorkspaceUser.pilot === true`）展示；「模型配额」和 GitHub 触发器仅在 `default` 命名空间可见。
- 面向自测 Agent 的 dugong 仓库 `docs/verify/` 文档不再写死成控制台一级页签，保留在仓库内供自测与每周体检使用。
