---
id: assistant-panel
routes:
  - /sessions
  - /sessions/$sessionId
  - /settings/weixin
components:
  - web/src/components/Assistant/AssistantHost.tsx
  - web/src/components/Assistant/AssistantPanel.tsx
  - web/src/components/Assistant/AssistantChat.tsx
  - web/src/components/Assistant/AssistantMemoryTab.tsx
  - web/src/components/Assistant/AssistantQuestionsTab.tsx
  - web/src/components/Assistant/WeixinChannelDialog.tsx
  - web/src/components/Assistant/WeixinChannelSection.tsx
  - web/src/routes/settings/weixin.tsx
---

# 09 · 任务助理面板

## 子功能

- 每个工作区用户独立的常驻任务助理：桌面端在右侧展开可拖拽宽度的侧栏，手机端为全屏模态抽屉（`Escape` 关闭并还原焦点）。
- 三个页签：
  - **对话（Chat）**：直接向助理发消息，支持切换助理后端 agent 与固定机器；
  - **记忆（Memory）**：按 `user` / `repo` / `task` 范围查看、编辑与一步撤销助理记忆；
  - **待答问题（Questions）**：展示助理先干后问登记的待确认决策（选项、理由、回滚方式），支持确认或改判。
- **微信通道入口与设置（`/settings/weixin`）**：助手面板顶栏提供单色微信药丸按钮（支持 FUE 首次发现提示），弹窗或设置页扫码将个人微信绑定到当前工作区用户的个人助手，配置异常主动汇报事件与防打扰护栏（免打扰时段、冷却时间、每日上限）。
- 未选定工作区用户（处于 `Everyone` 视角）时，引导先选定工作区用户。

## 怎么到达

- 桌面端：在 `/sessions` 点击侧栏顶栏的助理图标按钮（`AssistantHeaderButton`）。
- 手机端（`--viewport 390x844`）：在 `/sessions` 列表右下角点击悬浮助理按钮。
- 微信通道完整设置页：从助手面板微信弹窗点击「完整设置 →」，或从 `/settings` 点击「微信助手」进入 `/settings/weixin`。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
# 1. Everyone 视角：验证引导文案
bun run verify -- goto /sessions --workspace-user none --wait-text "Tasks"
bun run verify -- click --selector ".pw-sidebar-actions button[title*='Assistant' i], .pw-sidebar-actions button[title*='助理']"
bun run verify -- assert --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot assistant-pick-user
# 2. 选定工作区用户：验证三页签切换
bun run verify -- goto /sessions --workspace-user <pilotId> --wait-text "Pilot: CI Failure Card"
bun run verify -- click --selector ".pw-sidebar-actions button[title*='Assistant' i], .pw-sidebar-actions button[title*='助理']"
bun run verify -- screenshot assistant-panel-open
# 3. 微信设置页：验证页面加载与多用户范围提示
bun run verify -- goto /settings/weixin --workspace-user <pilotId>
bun run verify -- assert --url "/settings/weixin" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot settings-weixin
```

## 哪里容易骗人

- 助理数据严格绑定到**当前选中的工作区用户**（`workspaceUserId`）；在 `Everyone` 下打开面板只显示引导提示、没有对话/记忆/问题标签页，容易被误以为面板坏了。
- 微信绑定严格按 `(namespace, workspaceUserId)` 隔离；未选定工作区用户进入 `/settings/weixin` 只显示先选用户提示，且 API 响应绝不回显原始 `botToken` 或 `contextToken`。
- 手机端全屏抽屉是手写 `role="dialog"` + `Escape` 监听；抽屉内部若打开了下拉或补全框，按一次 `Escape` 应只关内层气泡而不关整个抽屉。
- 记忆红点未读计数保存在 `localStorage`（`hapi.assistant.v1.memorySeenAt.<userId>`），切用户后不能串号。
