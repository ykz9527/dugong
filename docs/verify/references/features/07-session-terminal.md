---
id: session-terminal
routes:
  - /sessions/$sessionId/terminal
components:
  - web/src/routes/sessions/terminal.tsx
  - web/src/components/Terminal/
  - web/src/components/QuickKeys/
  - web/src/components/AgentTerminal/
---

# 07 · 会话终端

## 子功能

- 基于 `@xterm/xterm` 的远程交互式终端（独立懒加载 `vendor-terminal` chunk，不阻塞首屏）。
- 顶部返回会话按钮、连接状态指示、字号/换行/复制操作、移动端快捷按键栏（`QuickKeys`：Ctrl、Tab、Esc、方向键等）。
- 宽屏与窄屏自适应 resize（`@xterm/addon-fit`）。

## 怎么到达

- 在会话页顶栏菜单进入终端，或直接 `goto /sessions/<sessionId>/terminal`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /sessions/<sessionId>/terminal --timeout 20000
bun run verify -- assert --url "/terminal" --no-page-errors
bun run verify -- screenshot session-terminal
```

- 测移动端快捷按键栏：起应用时传 `--viewport 390x844`，再打开终端页截图核对键盘工具栏未遮挡底部输出区。

## 哪里容易骗人

- 终端 WebSocket 依赖 Socket.IO 连接到在线 CLI 会话；在纯 SQLite 造数无 live CLI 时，终端会处于未连接/错误提示态，这是正常预期，重点核对壳层渲染、返回导航和无 `pageerror`。
- xterm 使用 canvas 渲染，DOM 里不一定能用 `--text` 搜到终端内部字符；测终端换行保真和复制请结合仓内既有的 `e2e/terminal-wrap-fidelity.spec.ts` 与截图人工/像素复核。
- 修改 `terminal.tsx` 时容易漏掉卸载时的 Socket 监听清理，反复在聊天页与终端页之间来回跳转后检查控制台是否出现重复连接或内存警告。
