---
id: share-target
routes:
  - /share
  - /sessions/new
components:
  - web/src/routes/share/index.tsx
  - web/src/components/ShareSeedConsumer.tsx
  - web/src/components/NewSession/
  - web/src/router.tsx
---

# 17 · 共享落地页

## 子功能

- `/share`：承接 PWA Web Share Target（Service Worker 拦截 `POST /share` 写入 IndexedDB 后 303 跳转 `/share?id=<transferId>`）或深链 fragment（`/share#url=&text=&title=`），让用户选择把分享内容送入已有会话或新建会话。
- `/sessions/new`：仅在携带 `?shareTransferId=` 时渲染新建会话页；无该参数（旧书签或直接访问）自动重定向回 `/sessions`。

## 怎么到达

- 直接访问 `/share`（测试无参数空态）、`/share?error=ingest`（测试 SW 写 IDB 失败错误态）、`/share#title=Demo&text=Hello&url=https://example.com`（测试深链预填）。
- 直接访问 `/sessions/new`（验证自动重定向回 `/sessions`）。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /share
bun run verify -- assert --url "/share" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot share-empty
bun run verify -- goto "/share#title=VerifyShare&text=SharedPayload&url=https://example.com"
bun run verify -- assert --text "SharedPayload" --no-page-errors
bun run verify -- screenshot share-fragment
bun run verify -- goto /sessions/new
bun run verify -- assert --url "/sessions" --not-text "Not Found" --no-page-errors
```

## 哪里容易骗人

- 无文件附件时，预览区按 `text || url || title` 优先级只展示第一个非空字段；同时传入 `title` 与 `text` 时页面展示的是 `text` 而不是 `title`。
- 分享文本和链接特意通过 URL fragment（`#...`）而非 query 传入深链，避免敏感分享内容进入 HTTP 请求行和代理日志；验网络日志时要确认没有把分享正文打到 `/api/*` 查询参数里。
- 完整的 `POST /share` 附件拦截依赖已编译并激活的 `sw.ts`（需 `--mode built` 下实测）；开发模式下可用 fragment 参数和 `?error=ingest` 覆盖大部分 UI 路径。
- `/sessions/new` 在没有 `shareTransferId` 时直接 `<Navigate to="/sessions" replace />`，不要误以为 `/sessions/new` 路由坏了——普通新建对话一律走侧栏 `+` 打开的任务卡对话框。
