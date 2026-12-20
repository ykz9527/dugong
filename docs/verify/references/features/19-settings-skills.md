---
id: settings-skills
routes:
  - /console/skills
  - /settings/skills
components:
  - web/src/routes/settings/skills.tsx
  - web/src/components/settings/SettingsNav.tsx
---

# 19 · 设置：技能仓库（团队与个人隔离）

## 子功能

- 在设置导航中展示「技能仓库」入口（带首次发现红点 `useFue('skill-repos')`，首次打开后持久消除）。
- `/settings/skills` 分为两个账本区块，按 `项目本地 > 个人仓库 > 团队仓库` 优先级合并进会话 `$` 自动补全与 `skill_lookup` 工具：
  - **团队仓库**：工作区内全员共享，支持登记 Git URL 或本机路径、一键填入 `obra/superpowers` 预设、手动同步、启用/停用、展开查看同步出的 `$skill` 列表与移除。
  - **个人仓库**：严格绑定当前选中的工作区用户（`WorkspaceUser`），其他用户不可见；同名 skill 优先覆盖团队仓库。未选工作区用户（Everyone 视角）时显示选择提示且隐藏新增按钮。

## 怎么到达

- 点击侧栏右上角设置齿轮进入 `/settings`，在导航栏点击「技能仓库 / Skills」，或直接 `goto /settings/skills`。

## 怎么驱动

```bash
bun run verify -- up --seed pilot-lanes
# 1. 选中工作区用户视角：查看团队仓库与个人仓库两栏
bun run verify -- goto /settings/skills --workspace-user <pilotUserId> --wait-text "Team repositories"
bun run verify -- assert --url "/settings/skills" --text "Personal repositories" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
bun run verify -- screenshot settings-skills-user

# 2. Everyone 视角：仅显示团队仓库，个人仓库提示先选工作区用户
bun run verify -- goto /settings/skills --wait-text "Select a workspace user"
bun run verify -- assert --url "/settings/skills" --text "Select a workspace user" --no-console-errors --no-page-errors --no-failed-requests --no-server-errors
```

## 哪里容易骗人

- 切到 Everyone（未选用户）或切换另一个工作区用户时，必须确认请求带上对应 `workspaceUser` 参数且不会残留上一个用户的个人仓库列表。
- 同步失败（如无效分支或不可达仓库）时仓库条目仍应保留并展示红色错误文本，而不是静默吞掉或导致整页报错；停用后该仓库下的 skill 必须立即从 `$` 补全和 `skill_lookup` 中消失。
- 同名 skill 同时存在于项目本地、个人仓库与团队仓库时，必须严格遵守 `项目本地 > 个人 > 团队` 优先级，且跨用户会话绝不能解析到其他用户的个人 skill。
