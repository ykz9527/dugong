---
id: settings-general-display
routes:
  - /settings
  - /settings/
  - /settings/general
  - /settings/display
  - /settings/connections
  - /settings/about
components:
  - web/src/routes/settings/layout.tsx
  - web/src/routes/settings/index.tsx
  - web/src/routes/settings/general.tsx
  - web/src/routes/settings/display.tsx
  - web/src/routes/settings/connections.tsx
  - web/src/routes/settings/about.tsx
---

# 12 · 设置：索引、通用与外观、连接与系统及关于

## 子功能

- `/settings`：设置导航总览页（精简为 4 个分类：通用与外观、对话与语音、连接与系统/外部连接、关于；桌面端左侧常驻分类栏且默认展示通用与外观，移动端先看列表再进子页）。
- `/settings/general`：通用与外观（账号、密码、工作目录、外观主题、字体大小、语言；终端字号、自定义主题配色、会话列表细项、顶栏元数据开关与摘要协议折叠在「高级选项」中）。
- `/settings/display`：历史路由，重定向至 `/settings/general#appearance`。
- `/settings/connections`：连接与系统（主入口为微信通道；管理员同页下方分组展示用户管理、Git 托管与存储用量；普通成员严格不展示管理员区块；`/settings/weixin`、`/settings/users`、`/settings/git-host`、`/settings/storage` 均重定向至此）。
- `/settings/about`：官网、GitHub Star、当前网页版本号（`__APP_VERSION__`）、hub 协议版本与问题反馈快捷入口。

## 怎么到达

- 在 `/sessions` 点击侧栏底部工具条中的「设置」进入 `/settings`，或直接 `goto /settings/general`、`/settings/chat`、`/settings/connections`、`/settings/about`。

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
