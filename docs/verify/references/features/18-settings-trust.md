---
id: settings-trust
routes:
  - /console/trust
  - /settings/trust
components:
  - web/src/routes/settings/trust.tsx
  - web/src/components/settings/SettingsNav.tsx
---

# 18 · 设置：信任面板（试点）

## 子功能

- 仅对试点工作区用户（`WorkspaceUser.pilot === true`）在设置导航中展示「信任」入口（带首次发现红点 `useFue('trust-dashboard')`，首次点开后持久消除）。
- `/console/trust`（旧链接 `/settings/trust` 自动重定向）：按 `7d` / `30d` / `all` 三个时间窗口汇总并刷新 4 项核心信任指标（交付接受率与证据率、自动审无重大比例与规则命中数、每任务人工干预中位数/均值、自动返工次数与触限升级任务数），下方列出明细账本、按仓库切分的指标行，以及「经验沉淀账本」（展示沉淀总数、仓级规则占比、4 级分布及最近 20 条记录与 PR 落地状态，带会话的沉淀卡可直接点击跳转）。
- 非试点用户或 Everyone 视角直接访问 `/settings/trust` 时显示「仅限试点用户」提示，且不触发 `/api/trust/summary` 请求（避免 403 噪音）。

## 怎么到达

- 切换到试点工作区用户（如 `verify-pilot`），点击侧栏设置图标进入 `/settings`，在导航栏点击「信任」，或直接 `goto /settings/trust --workspace-user <pilotUserId>`。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
# 1. 试点用户视角：验证入口、KPI、时间窗口切换与刷新恢复
bun run verify -- goto /settings --workspace-user <pilotUserId> --wait-text "Trust"
bun run verify -- click --text "Trust"
bun run verify -- assert --url "/settings/trust" --text "Handoff acceptance" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-trust-30d
bun run verify -- click --text "7 days"
bun run verify -- assert --text "7 days" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- reload
bun run verify -- assert --url "/settings/trust" --text "Handoff acceptance" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors

# 2. 非试点用户视角：导航隐藏入口，直达路由仅显示试点提示且无 403/5xx
bun run verify -- goto /settings/trust --workspace-user <regularUserId> --wait-text "Pilot only"
bun run verify -- assert --text "Pilot only" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
```

## 哪里容易骗人

- 窗口内无已决交付单或无完成自动审时，对应比率必须显示 `—` 而不能出现 `NaN%`、`Infinity` 或除以零错误。
- `sentFrom: 'automation'` 的系统自动反馈、定时任务会话与开卡首条 prompt 均不计入人工干预次数；若改坏过滤逻辑，中位数会被系统消息虚高。
- 切换 `7d` / `30d` / `all` 时必须确认接口重新请求对应 `window` 参数且页面数字随之更新；点击一次入口后红点应持久化消失，刷新后不再亮起。
- 非试点用户视角绝不能发出 `GET /api/trust/summary`（即使后端返回 403 也会污染网络日志），必须在前端就拦在请求前。
