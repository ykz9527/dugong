---
id: session-chat
routes:
  - /sessions/$sessionId
components:
  - web/src/components/SessionChat.tsx
  - web/src/components/SessionHeader.tsx
  - web/src/components/SessionActionMenu.tsx
  - web/src/components/Tasks/TaskHandoffBanner.tsx
  - web/src/components/AssistantChat/MarkCorrectionDialog.tsx
  - web/src/components/AssistantChat/messages/UserMessage.tsx
  - web/src/components/ToolCard/ToolGroupCard.tsx
---

# 05 · 会话聊天

## 子功能

- 顶部 `SessionHeader`：标题、agent 图标、机器名、模型、文件/大纲/`⋯` 动作菜单（重命名、导出、报告问题等）。
- 消息流渲染：用户消息、agent 文本/Markdown/代码块/Mermaid 图、推理折叠块、工具调用卡（含 MCP）、计划更新卡（`plan_update`）。
- **自动化消息（B2 / C1）**：带 `meta.sentFrom='automation'` 与 `meta.automation` 的消息靠左渲染在细框内，带 `[data-hapi-automation="<kind>"]` 胶囊标签（`自动 · CI 反馈 / 冲突 / 审阅意见 / 自动审`），不显示成用户灰底气泡。
- **标为纠正（试点用户）**：普通用户消息悬停操作条出现 `[data-testid="mark-correction-button"]`（「标为纠正」，带首次 FUE 红点），点击打开 `MarkCorrectionDialog`（自动请求 `/api/corrections/suggest` 推荐 `lint` / `rule` / `skill` / `memory` 层级，无 runner 时降级手动四选一；`memory` 直写助手记忆并支持一键撤销，`lint`/`rule`/`skill` 在当前仓库开 `backlog` 沉淀卡）。
- 输入框与补全：`/` 斜杠命令、`$` skill、`@` 会话/文件引用、附件上传、草稿持久化、发送失败恢复与「重新打开」按钮。
- URL 查询 `?outline=true` 自动打开消息大纲抽屉。

## 怎么到达

- 在 `/sessions` 点击任意任务卡或直接 `goto /sessions/<sessionId>`。
- 测自动化消息：`--seed pilot-lanes` 后进入 `Pilot: CI Failure Card` 对应会话。
- 测 Codex 推理/MCP/计划卡：`--seed codex-session` 后进入返回的 `/sessions/<sessionId>`。

## 怎么驱动

```bash
bun run verify -- up --seed codex-session
bun run verify -- goto /sessions/<sessionId> --wait-text "Codex verification response"
bun run verify -- assert --text "Verify reasoning block" --text "Inspect event stream" --no-page-errors --no-failed-requests
bun run verify -- screenshot session-chat-codex
bun run verify -- reload
bun run verify -- assert --text "Codex verification response" --no-page-errors
```

## 哪里容易骗人

- 造数往 `messages` 表写 `role: 'user'` 消息时，若 `invoked_at` 为 `NULL`，前端会把它当成**待发送队列（Queued）**显示在底部输入框上方，而不是对话流里；`dugong-verify seed` 已自动把造数消息标为已投递，手写 SQL 造数时切记设 `invoked_at`。
- 无在线 runner 时，标记为 `active: true` 的 Codex 会话打开后会自动调 `GET /api/sessions/:id/codex-models`（RPC 目标不在线返回 500）；纯 UI 验证可改用离线会话（`pilot-lanes`），或在 `codex-session` 上用 `--no-page-errors --no-failed-requests` 代替 `--no-server-errors`。
- 聊天区域组件按需懒加载，且有虚拟滚动/窗口化（`message-window-store.ts`）；长会话需滚到底部再截关键消息。
- 改了 `web/src/chat/**`、`message-window-store.ts` 或 `sessionPatch.ts` 必须跑 `bun run gen:fixtures`，否则 CI `drift-gate` 会红。
- 非活跃会话（`active: false`）顶部有恢复提示条，发消息会触发恢复链路，无在线 runner 时会按预期报恢复失败并保留输入框草稿——这正好用来验证出错恢复分支。
