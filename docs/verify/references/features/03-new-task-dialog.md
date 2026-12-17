---
id: new-task-dialog
routes:
  - /sessions
components:
  - web/src/components/Tasks/NewTaskDialog.tsx
  - web/src/components/Tasks/useNewTaskDialog.tsx
  - web/src/components/Tasks/DirectoryPicker.tsx
  - web/src/components/Tasks/AdoptSessionPicker.tsx
---

# 03 · 新建任务卡

## 子功能

- 通过侧栏右上角 `+` 按钮打开新建任务对话框（移动端不随侧栏隐藏而消失）。
- 填写任务需求（prompt）、可选标题、目标机器、工作目录（`DirectoryPicker`）、隔离方式（`worktree` / `simple`）、agent 类型、模型、权限模式。
- 支持「立即开始」与「放入待办（backlog）」，以及通过 `AdoptSessionPicker` 从已有会话认领成任务卡。

## 怎么到达

- 在 `/sessions` 点击侧栏右上角黑色圆形 `+` 按钮（`title` 为新建任务 / `New task`）。
- 也可从 `/browse` 选中目录后点击发起任务进入（预填 `workdir` 和 `machineId`）。

## 怎么驱动

```bash
bun run verify -- up --seed basic
bun run verify -- goto /sessions --wait-text "Verify Basic Task"
bun run verify -- click --selector "button[title*='task' i], button[title*='任务']"
bun run verify -- assert --selector "[role='dialog']" --no-console-errors --no-page-errors
bun run verify -- screenshot new-task-dialog
bun run verify -- press Escape
bun run verify -- assert --not-selector "[role='dialog']"
```

- 测关闭与取消：按 `Escape` 或点取消按钮，确认对话框关闭且不会误消掉底层页面的 FUE 首次使用提示。
- 测校验失败：空 prompt 直接提交，确认有明确校验拦截且未发无效请求。

## 哪里容易骗人

- 隔离验证环境默认没有在线 runner，因此机器下拉为空，**立即启动**会被拦住或提示无在线机器，但**创建到 backlog**（或只验表单校验/关闭）可在无 runner 下完整验证。
- 对话框渲染在侧栏 DOM 外侧；修改响应式布局时要同时在宽屏和窄屏（`--viewport 390x844`）各截一张图，防止移动端打开对话框瞬间随侧栏一起卸载。
- 曾出过弹窗按 `Escape` 把底层 FUE 气泡一起关掉的回归（PR #37），验证关闭时要顺手确认 FUE 状态未误变。
