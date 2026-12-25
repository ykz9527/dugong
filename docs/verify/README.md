# dugong 验证功能地图

面向人与其他会话的验证入口：新会话只读 [SKILL.md](./SKILL.md) 和对应功能文件，就能用 `dugong-verify` 驱动任意页面并产出证据。

## 功能地图（19 个功能）

| # | 功能文件 | 覆盖路由 / 入口 | 推荐造数预设 |
|---|---|---|---|
| 01 | [登录与鉴权](./references/features/01-auth-login.md) | `/`、`LoginPrompt`、`?token=` | `empty` |
| 02 | [任务侧栏与泳道](./references/features/02-task-sidebar-lanes.md) | `/sessions` | `pilot-lanes` |
| 03 | [新建任务卡](./references/features/03-new-task-dialog.md) | `/sessions` 顶部 `+` 按钮 | `basic` |
| 04 | [卡片详情与自动审](./references/features/04-task-detail-autoreview.md) | `/sessions` 行内 `ⓘ` 按钮 | `pilot-lanes` |
| 05 | [会话聊天](./references/features/05-session-chat.md) | `/sessions/$sessionId` | `pilot-lanes` / `codex-session` |
| 06 | [会话文件与 Diff](./references/features/06-session-files-diff.md) | `/sessions/$sessionId/files`、`/sessions/$sessionId/file` | `basic` |
| 07 | [会话终端](./references/features/07-session-terminal.md) | `/sessions/$sessionId/terminal` | `basic` |
| 08 | [工作区目录浏览](./references/features/08-workspace-browser.md) | `/browse` | `basic` |
| 09 | [任务助理面板](./references/features/09-assistant-panel.md) | 顶栏助理按钮（桌面侧栏 / 手机全屏）、`/settings/weixin` | `pilot-lanes` |
| 10 | [问题报告弹窗](./references/features/10-bug-report-dialog.md) | 顶栏报告图标 / 会话 `⋯` 菜单 | `basic` |
| 11 | [问题报告进度与管理员控制台](./references/features/11-settings-bug-reports.md) | 左侧栏「我的反馈」、`/console/reports`、`/settings/bug-reports` | `bug-reports` |
| 12 | [设置：索引、通用、显示与关于](./references/features/12-settings-general-display.md) | `/settings`、`/settings/general`、`/settings/display`、`/settings/about` | `basic` |
| 13 | [设置：聊天与语音](./references/features/13-settings-chat-voice.md) | `/settings/chat`、`/settings/voice`、`/settings/voice/voices`、`/settings/voice/advanced` | `basic` |
| 14 | [设置：机器与 Runner](./references/features/14-settings-machines.md) | `/settings/machines` | `basic` |
| 15 | [设置：Git 托管平台](./references/features/15-settings-git-host.md) | `/settings/git-host` | `basic` |
| 16 | [设置：存储与用量](./references/features/16-settings-storage-usage.md) | `/settings/storage`、`/settings/usage` | `basic` |
| 17 | [共享落地页](./references/features/17-share-target.md) | `/share`、`/sessions/new` | `basic` |
| 18 | [设置：信任面板](./references/features/18-settings-trust.md) | `/settings/trust`（仅试点用户） | `pilot-lanes` |
| 19 | [设置：技能仓库](./references/features/19-settings-skills.md) | `/settings/skills` | `pilot-lanes` |

## 跨页面旅程

- [5 条核心跨页面旅程](./references/journeys.md)：试点泳道与自动审闭环、双视角切换、会话到文件与终端往返、问题报告提交到设置页复查、设置多子页与刷新恢复。

## 维护规则

1. **新增或修改 `web/src/routes/**`、`web/src/router.tsx` 时**，同步更新对应的 `docs/verify/references/features/*.md`（包括 frontmatter 中的 `routes`）。
2. CI（`.github/workflows/verify-map.yml`）会在 PR 改了路由但未改 `docs/verify/` 时给出提醒；`bun run test:verify` 会校验所有路由是否已被功能地图覆盖、每个功能文件是否具备固定四节。
