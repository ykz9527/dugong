---
id: auth-login
routes:
  - /
components:
  - web/src/components/LoginPrompt.tsx
  - web/src/hooks/useAuth.ts
  - web/src/hooks/useAuthSource.ts
  - web/src/hooks/useServerUrl.ts
---

# 01 · 登录与鉴权

## 子功能

- 根路径 `/` 自动重定向到 `/sessions`（保留 `?token=` / `?hub=` 查询参数直到鉴权消费完毕再清理 URL）。
- 未登录时展示 `LoginPrompt`：Access Token 输入框、Hub 地址配置弹窗、语言切换、错误提示。
- 成功鉴权后缓存 JWT（`dugong_session::<baseUrl>`）与 Access Token（`hapi_access_token::<baseUrl>`），并在 `/settings/general` 支持退出登录。

## 怎么到达

- 直接访问 `/`：已登录自动跳 `/sessions`；未登录展示 `LoginPrompt`。
- 模拟未登录态：在隔离浏览器中清空 `localStorage` 后 `reload`，或传错误 `?token=invalid` 验证 401 报错。
- 携带直达链接访问：`/?token=<isolatedToken>`，验证自动登录并从地址栏清除 `token` 参数。

## 怎么驱动

```bash
bun run verify -- up --seed empty
bun run verify -- goto / --wait-text "Tasks"
bun run verify -- assert --url "/sessions" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot auth-redirect
```

- 测退出与重登：进入 `/settings/general` 点击退出登录，断言出现登录表单；输入错误 token 提交，断言出现错误提示；再输入正确 token 提交，断言回到 `/sessions`。

## 哪里容易骗人

- `dugong-verify` 的 driver 默认通过 `addInitScript` 预注入了 `hapi_access_token::<webUrl>`；如果只靠 `goto /` 不清 `localStorage`，永远测不到真正的未登录 `LoginPrompt` 分支。
- 根路径重定向和 URL 参数清理曾发生过竞态（见 `router.tsx` `indexRoute.beforeLoad`）：验直达链接时必须同时断言「页面非空白」和「最终 URL 不含 `token=`」。
- `dugong_session::` 缓存了 4 小时 JWT，若重启隔离 hub 且更换了 `jwt-secret.json`，旧 JWT 会触发一次 401 自动刷新；需确认不会陷入死循环。
