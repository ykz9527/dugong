---
id: session-files-diff
routes:
  - /sessions/$sessionId/files
  - /sessions/$sessionId/file
components:
  - web/src/routes/sessions/files.tsx
  - web/src/routes/sessions/file.tsx
  - web/src/components/DiffView.tsx
  - web/src/components/SessionFiles/
---

# 06 · 会话文件与 Diff

## 子功能

- `/sessions/$sessionId/files`：两个页签 `directories`（默认，工作区目录树 + 搜索过滤 `?query=`）与 `changes`（git 变更列表：已暂存 / 未暂存 / 未跟踪）。
- `/sessions/$sessionId/file`：按 `?path=&staged=&tab=&query=&origin=` 打开单文件源码或 Diff 视图（语法高亮、增删行对照、返回保留原页签与搜索词）。

## 怎么到达

- 在会话页顶栏点击文件图标，或直接访问 `/sessions/<sessionId>/files?tab=changes`、`/sessions/<sessionId>/file?path=README.md`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /sessions/<sessionId>/files --timeout 20000
bun run verify -- assert --url "/files" --no-page-errors
bun run verify -- screenshot session-files
bun run verify -- goto "/sessions/<sessionId>/file?path=README.md" --timeout 20000
bun run verify -- assert --url "/file" --no-page-errors
bun run verify -- screenshot session-file-single
```

- 有在线 runner 连接到隔离 hub 时，可进一步点击具体改动文件进入 `/file?path=...&staged=false`，断言 diff 内容与返回按钮保留 `tab` 和 `query`。

## 哪里容易骗人

- 文件列表和单文件内容都通过 hub RPC 向在线 CLI/runner 实时拉取；**没有在线 CLI 挂载该会话时，接口会返回 RPC 不可用错误**，页面应展示可读的降级/错误提示而不能白屏或抛未捕获异常。
- 验证单文件页时切勿只看路由跳转成功：要同时测 `staged=true`、`staged=false`、空 `path` 和不存在路径，确认 `DiffView` 不会把二进制或超大文件卡死。
- 从 `/file` 返回 `/files` 时 URL search 中的 `tab` 和 `query` 应保持不变，回归时务必核对。
