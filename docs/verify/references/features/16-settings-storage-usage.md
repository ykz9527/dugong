---
id: settings-storage-usage
routes:
  - /settings/storage
  - /console/usage
  - /settings/usage
components:
  - web/src/routes/settings/storage.tsx
  - web/src/routes/settings/usage.tsx
---

# 16 · 设置：存储与用量

## 子功能

- `/settings/storage`：展示 hub SQLite 数据库体积、表记录数统计（会话、消息、任务等）与本地缓存清理入口。
- `/settings/usage`：按时间范围、agent 类型与模型汇总 token 用量统计、会话用量明细及手动刷新；账号额度读失败时显示上次读到的数，未登录的 agent 可在这里关闭或恢复调度台提醒。

## 怎么到达

- 从 `/settings` 分别点击「存储」或「用量」，或直接 `goto /settings/storage`、`/settings/usage`。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
bun run verify -- goto /settings/storage
bun run verify -- assert --url "/settings/storage" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-storage
bun run verify -- goto /settings/usage
bun run verify -- assert --url "/settings/usage" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-usage
```

## 哪里容易骗人

- 刚造数的隔离数据库没有 `usage_events` 记录，`/settings/usage` 应展示干净的零值/空态，而不能出现 `NaN`、`Infinity` 或除以零导致的图表报错。
- 切换时间窗口（如 7 天 / 30 天 / 全部）时必须检查接口返回 200 且图表和数字同步刷新，不能卡在旧缓存。
- `/settings/storage` 展示的是 hub 端 SQLite 大小；不要和浏览器端 `localStorage` 配额混淆。
