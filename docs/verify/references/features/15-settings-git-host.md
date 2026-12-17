---
id: settings-git-host
routes:
  - /settings/git-host
components:
  - web/src/routes/settings/git-host.tsx
---

# 15 · 设置：Git 托管平台

## 子功能

- 配置 GitHub 等托管平台的访问 Token（按 host 分条存储到 hub 的 `settings.json`，仅在默认 owner 命名空间生效）。
- 展示已配置平台的脱敏状态，支持新增、更新与删除，无需重启 hub 即可被 `TaskReviewService` 读取。

## 怎么到达

- 从 `/settings` 点击「Git」/「Git host」分类，或直接 `goto /settings/git-host`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /settings/git-host
bun run verify -- assert --url "/settings/git-host" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-git-host
```

- 测表单验证与保存：使用占位假 token 在隔离环境保存并刷新页面，确认状态变为已配置且响应和页面中不回显明文 token；再删除并确认恢复未配置态。

## 哪里容易骗人

- 切勿在隔离测试中输入真实 GitHub PAT，也不要把任何 token 留在自定义 seed 文件或截图中；`dugong-verify` 会对 hub 自己的 `CLI_API_TOKEN` 脱敏，但不会替表单中手动填入的第三方 PAT 脱敏。
- 非 owner 命名空间（`token:<namespace>` 登录）访问该页应被权限控制限制，不能改写默认命名空间的 git token。
