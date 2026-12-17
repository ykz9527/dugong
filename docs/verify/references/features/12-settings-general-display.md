---
id: settings-general-display
routes:
  - /settings
  - /settings/
  - /settings/general
  - /settings/display
  - /settings/about
components:
  - web/src/routes/settings/layout.tsx
  - web/src/routes/settings/index.tsx
  - web/src/routes/settings/general.tsx
  - web/src/routes/settings/display.tsx
  - web/src/routes/settings/about.tsx
---

# 12 · 设置：索引、通用、显示与关于

## 子功能

- `/settings`：设置导航总览页（桌面端左侧常驻分类栏，移动端先看列表再进子页）。
- `/settings/general`：界面语言切换（中/英）、推送通知开关与订阅状态、退出登录按钮。
- `/settings/display`：浅色/深色/跟随系统主题切换、配色主题与聊天区域外观偏好。
- `/settings/about`：当前网页版本号（`__APP_VERSION__`）、hub 协议版本与提交信息。

## 怎么到达

- 在 `/sessions` 点击侧栏顶栏齿轮图标进入 `/settings`，或直接 `goto /settings/general`、`/settings/display`、`/settings/about`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /settings --wait-text "General"
bun run verify -- screenshot settings-index
bun run verify -- goto /settings/general
bun run verify -- assert --url "/settings/general" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- goto /settings/display
bun run verify -- assert --url "/settings/display" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot settings-display
bun run verify -- goto /settings/about
bun run verify -- assert --url "/settings/about" --no-console-errors --no-page-errors --no-server-errors
```

## 哪里容易骗人

- 桌面宽屏下访问 `/settings` 会显示左右分栏，部分测试在窄屏下才需要点返回箭头；修改 `settings/layout.tsx` 需同时在宽屏（`1440x900`）和窄屏（`390x844`）验收。
- 主题和语言存在 `localStorage` 里，切换后必须 `reload` 确认首屏初始化（`initializeTheme`）生效且不闪白/不回退默认语言。
- 浏览器无头模式下 Web Push 权限不是 `granted`，通知开关处于不可用或待授权态属于正常，不应当抛出未捕获异常。
