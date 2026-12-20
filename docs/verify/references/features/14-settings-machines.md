---
id: settings-machines
routes:
  - /console/machines
  - /settings/machines
components:
  - web/src/routes/settings/machines.tsx
  - web/src/components/RunnerVersionSkewBanner.tsx
  - web/src/components/MachineHealthIndicator.tsx
---

# 14 · 设置：机器与 Runner

## 子功能

- 列出已注册到 hub 的全部机器（在线 / 离线状态、主机名、自定义别称、runner 版本、工作区根目录与能力标记）。
- 修改机器显示别称（保存在 hub 设置中）以及查看版本偏移提醒横幅（`RunnerVersionSkewBanner`）。
- 无机器注册时展示空态引导说明。

## 怎么到达

- 从 `/settings` 点击「机器」分类，或直接 `goto /settings/machines`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /settings/machines
bun run verify -- assert --url "/settings/machines" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-machines
bun run verify -- reload
bun run verify -- assert --url "/settings/machines" --no-page-errors
```

## 哪里容易骗人

- 纯隔离验证 hub 默认不连真实 runner，因此 `/settings/machines` 为空态是预期表现；要测在线机器卡片和版本偏移横幅，需往隔离 DB 的 `machines` 表造数或拉起一个指向隔离 hub 的测试 runner。
- 机器别称改动通过 `PUT /api/hub-settings` 持久化，刷新页面后仍需保持新别称，不能只改前端状态。
- 离线机器保留在列表中以供查看历史会话和上次模型列表，不能误把离线机器当成已删除。
