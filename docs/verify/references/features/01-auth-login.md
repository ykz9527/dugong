---
id: auth-login
routes:
  - /
  - /settings/users
components:
  - web/src/components/LoginPrompt.tsx
  - web/src/components/ForcePasswordChangeScreen.tsx
  - web/src/routes/settings/users.tsx
  - web/src/hooks/useAuth.ts
  - web/src/hooks/useAuthSource.ts
  - web/src/hooks/useServerUrl.ts
---

# 01 · 登录、鉴权与用户管理

## 子功能

- 根路径 `/` 自动重定向到 `/sessions`（保留 `?token=` / `?hub=` / `?activate=` 查询参数直到鉴权消费完毕再清理 URL）。
- 未登录时展示 `LoginPrompt`：支持用户名 + 密码登录、首次初始化管理员引导（由 `CLI_API_TOKEN` 一次性解锁，支持认领已有工作区用户）、一次性激活/重置密码链接（`/?activate=<token>`）、Hub 地址配置弹窗与语言切换。
- 临时密码账号首次登录后进入 `ForcePasswordChangeScreen` 强制改密；普通用户在 `/settings/general` 可查看当前账号、在线修改密码并退出登录（服务端即时吊销 Better Auth session）。
- `/settings/users`（仅管理员可见）：管理团队账号列表、新建/编辑用户（角色 `admin`/`member`、Pilot 开关、工作区目录白名单）、生成 7 天一次性激活/重置密码链接、强制踢下线、停用/启用与删除用户。

## 怎么到达

- 直接访问 `/`：已登录自动跳 `/sessions`；未登录展示 `LoginPrompt`。
- 模拟未登录态：在隔离浏览器中清空 `localStorage` 后 `reload`，或访问 `/settings/users` 验证管理员账号管理界面与普通成员 403 隔离。
- 携带激活链接访问：`/?activate=<oneTimeToken>`，验证设置密码后自动登录并从地址栏清除 `activate` 参数。

## 怎么驱动

```bash
bun run verify -- up --seed empty
bun run verify -- goto / --wait-text "Tasks"
bun run verify -- assert --url "/sessions" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot auth-redirect
bun run verify -- goto /settings/users
bun run verify -- assert --url "/settings/users" --no-console-errors --no-page-errors --no-server-errors
```

- 测退出与重登：进入 `/settings/general` 点击退出登录，断言出现登录表单；输入错误密码提交，断言出现错误提示；再输入正确用户名密码提交，断言回到 `/sessions`。

## 哪里容易骗人

- `dugong-verify` 的 driver 默认通过 `addInitScript` 预注入了 `hapi_access_token::<webUrl>`（未激活密码账号的空库仍允许该兼容路径）；若需验证真实密码登录与初始化流程，需清空 `localStorage` 后走 `/api/auth/status` + `LoginPrompt`。
- 根路径重定向和 URL 参数清理曾发生过竞态（见 `router.tsx` `indexRoute.beforeLoad`）：验直达链接或激活链接时必须同时断言「页面非空白」和「最终 URL 不含 `token=` / `activate=`」。
- 密码账号激活后，服务端立即拒绝旧共享 `CLI_API_TOKEN` 换取 Web JWT 与历史 HS256 JWT，仅保留 CLI/Runner 通道使用 `CLI_API_TOKEN`。
