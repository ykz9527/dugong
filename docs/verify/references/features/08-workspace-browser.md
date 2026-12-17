---
id: workspace-browser
routes:
  - /browse
components:
  - web/src/components/WorkspaceBrowser.tsx
  - web/src/router.tsx
---

# 08 · 工作区目录浏览

## 子功能

- 按机器列出 runner 声明的 `--workspace-root` 根目录，支持逐级进入子目录、返回上级与新建目录。
- 选中目录后点击发起任务，直接打开 `NewTaskDialog`（预填 `workdir` 和 `machineId`）；若携带 `?shareTransferId=`，则导向 `/sessions/new` 以承接分享内容。
- 仅当至少一台机器上报了 `workspaceRoots` 时，侧栏顶栏才显示文件夹入口图标。

## 怎么到达

- 当存在上报了 `workspaceRoots` 的机器时，点击侧栏顶栏文件夹图标；或直接 `goto /browse`（可选 `?machineId=<id>`）。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /browse --timeout 20000
bun run verify -- assert --url "/browse" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot workspace-browser-empty
```

- 测有机器场景：配合在线 runner（带 `--workspace-root`）启动，点击子目录进入并点击发起任务按钮，断言打开新建任务弹窗且目录已预填。

## 哪里容易骗人

- 侧栏顶栏的文件夹图标是**条件渲染**的（`machines.some(m => m.metadata?.workspaceRoots?.length > 0)`），无在线 runner 时看不到这个按钮不是回归。
- `/browse` 的目录列表通过机器 RPC 实时读取，刷新页面应保留 `?machineId=` 选择而不是默默回落到另一台机器。
- 若从 `/sessions/new?shareTransferId=...` 跳转来挑目录，必须保留 `shareTransferId`，否则选完目录会走新建卡路径把待分享附件丢掉。
