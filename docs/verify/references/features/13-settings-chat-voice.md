---
id: settings-chat-voice
routes:
  - /settings/chat
  - /settings/voice
  - /settings/voice/voices
  - /settings/voice/advanced
components:
  - web/src/routes/settings/chat.tsx
  - web/src/routes/settings/voice.tsx
  - web/src/routes/settings/voice-voices.tsx
  - web/src/routes/settings/voice-advanced.tsx
  - web/src/routes/settings/useVoiceSettings.ts
---

# 13 · 设置：聊天与语音

## 子功能

- `/settings/chat`：发送快捷键偏好、推理块/工具卡默认展开方式、草稿与展示开关。
- `/settings/voice`：实时语音与语音转文字后端选择、凭据配置状态（env 锁定只读 vs settings 可编辑脱敏提示）。
- `/settings/voice/voices`：音色列表与试听/选择。
- `/settings/voice/advanced`：高级语音提示词、情感对话与底层参数。

## 怎么到达

- 在 `/settings` 侧栏点击「聊天」或「语音」，或直接 `goto /settings/chat`、`/settings/voice`、`/settings/voice/voices`、`/settings/voice/advanced`。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /settings/chat
bun run verify -- assert --url "/settings/chat" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot settings-chat
bun run verify -- goto /settings/voice
bun run verify -- assert --url "/settings/voice" --no-console-errors --no-page-errors --no-server-errors
bun run verify -- screenshot settings-voice
bun run verify -- goto /settings/voice/voices
bun run verify -- assert --url "/settings/voice/voices" --no-page-errors --no-server-errors
bun run verify -- goto /settings/voice/advanced
bun run verify -- assert --url "/settings/voice/advanced" --no-page-errors --no-server-errors
```

## 哪里容易骗人

- 语音凭据在服务端有两层优先级（进程环境变量锁定 > `settings.json`）；通过环境变量注入的 key 在 UI 中应显示只读锁定，不可保存覆盖，也不得把明文 key 回传给浏览器。
- 隔离验证 hub 故意剥离了宿主机所有 API key，因此语音后端默认显示未配置；验证保存配置时只写入隔离的 `<stateDir>/hub-home/settings.json`，绝不影响线上。
- `/settings/voice/voices` 与 `/settings/voice/advanced` 是 `/settings/voice` 的嵌套子路由，刷新后左侧分类栏仍应高亮「语音」。
