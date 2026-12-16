# dugong 2.0 交接文档

写于 2026-12-16，主线 `fcbf4dd8`。接手的人先读本页，再按需打开 `README.md` 列的设计文件。

## 1. 一句话现状

闭环和自动审的框子已经合进主线：试点开关、PR 认领和轮询、CI / 冲突 / 审阅意见回灌、侧栏泳道、另一个模型自动审 PR。**全部没有部署**，线上 hub 还是旧版本。剩下 C2（规则检查）、A1 / A2（验证工具、功能地图）、交付单、部署。

## 2. 已合并的 PR

| 步骤 | PR | 主线提交 | 内容 |
|---|---|---|---|
| PR 0 | #25 | `1c12beee` | 试点开关 `DUGONG_PILOT_USERS`，`WorkspaceUser.pilot` |
| B1 | #26 | `7766131f` | 卡认领 agent 自己开的 PR，每 30 秒轮询，PR 快照加字段 |
| B2 hub | #27 | `f01744d1` | CI 失败、冲突、要求修改回灌原会话；`task_feedback` 表（schema 39） |
| B2 web | #28 | `32bbec7a` | 试点用户的侧栏泳道、每行状态小字、会话里的「自动 · …」标签 |
| 修主线 | #30 | `ee70526d` | 另一张卡的 #29 让网页一打开就报错（浏览器里没有 `process`），一行修复 |
| C1 hub | #31 | `1f1d3625` | 另一个模型审 PR，重大问题打回；`task_auto_reviews` 表（schema 42） |
| C1 web | #33 | `fcbf4dd8` | 卡片详情（ⓘ）里的「自动审」一栏 |

## 3. 怎么搭的

### 3.1 试点开关（PR 0）

- `hub/src/pilot.ts`：`readPilotUsers(env)`、`createPilot(workspaceUsers, entries)`，返回 `enabled`、`includesUser`、`includesTask`。
- `DUGONG_PILOT_USERS` 填 owner 命名空间（`default`）里工作区用户的 id 或名字，逗号分隔。不填就是 2.0 全关。
- 卡属于谁：卡的 `workdir` 或 `worktreePath` 落在该用户的 `paths` 下（`isOwnedByWorkspaceUser`）。
- 网页通过 `GET /api/workspace-users` 返回的 `pilot: boolean` 决定是否显示泳道。
- 2.0 的每条新路径都先问 `pilot`。范围外的用户、卡、Everyone 视图和以前完全一样。

### 3.2 PR 认领和轮询（B1）

- `hub/src/sync/taskPrSync.ts`，类 `TaskPrSync`，在 `startHub.ts` 里创建，只在试点打开时启动。
- **认领**：agent（不是人）输出里单独一行的 PR 链接，就是 `gh pr create` 打印的那种（`extractPullRequestUrls`）。
  - 交给 `TaskReviewService.adoptPullRequest` 核对。
  - 不认领的情况：PR 开在卡创建之前、已被别的卡认领、卡上已有一个开着的 PR。
- **轮询**：每 30 秒按编号逐个读试点卡上开着的 PR（不读列表，刚合并的也能对上账）。
  - 被 GitHub 限流时暂停到限流解除，快照不动。
- **快照新增字段**（`shared/src/task.ts` 的 `TaskPullRequestSchema`）：`headSha`、`mergeState`、`reviewDecision`、`failingChecks`、`openedAt`。
- **改动**：
  - `findPullByHead` 改成 `state=open`，同名分支的旧 PR 不会被认到。
  - 只有 `checkedAt` 变了的刷新不再广播给浏览器。

### 3.3 反馈回路（B2 hub）

- 规则在 `hub/src/sync/taskFeedback.ts`，触发在 `taskPrSync.ts` 的 `sendFeedback`。
- 三种反馈，每种按「问题 + 提交」只发一次，记在 `task_feedback` 表：
  - `ci:<sha>`：CI 失败，附失败的 check 名和链接。
  - `conflict:<sha>`：`mergeState === 'dirty'`。
  - `review:<sha>`：GitHub 上有人要求修改。
- 同一轮有多个问题，合成一条消息。先发，送达了才记账；没送达下一轮再试。
- **CI 返工上限 5 轮**（决定 Q3）：到了就停，推送通知一次；CI 转绿后计数清零。
- 卡在「已完成」列不发。
- **送达**（`startHub.ts` 的 `deliverFeedback`）：
  - 会话在跑：直接 `sendMessage`。
  - 会话已结束：`taskOrchestrator.continueTask(..., { origin: 'followup' })` 重开后再发。
  - 消息带 `sentFrom: 'automation'` 和 `automation: <kind>`，`sessionActivity.ts` 不把它算成人的活动。
- **上报**：只走推送（`notificationHub.notifyTaskSummary`），不改列。改列会被 `syncColumnFromSession` 覆盖。

### 3.4 泳道（B2 web）

- `web/src/components/Tasks/lanes.ts`：`laneForTask`、`noteForTask`、`groupTasksIntoLanes`，纯前端推导，hub 没有新状态。
- 泳道规则，按顺序：
  1. 已完成列 → 已完成。
  2. blocked 或有待批准请求 → 需要你。
  3. 开着的 PR 有问题（CI 失败、冲突、要求修改），且没在干活 → 需要你。
  4. running / ready / backlog → 在干活。
  5. 可合并（非草稿、没有要求修改、CI 通过或没有 CI、`mergeState === 'clean'`）→ 可合并。
  6. 其余 → 审阅中。
- `TaskSwitcher.tsx`：选中的工作区用户 `pilot === true` 才分泳道，否则还是 6 列。
- `UserMessage.tsx`：`custom.automation` 有值时，消息靠左放在细框里，加胶囊标签「自动 · CI 反馈 / 冲突 / 审阅意见 / 自动审」。
- 颜色和组件按 `web/DESIGN.md`，§11 进度表里有两行记录。

### 3.5 自动审（C1）

- **服务**：`hub/src/sync/taskAutoReview.ts`，类 `TaskAutoReviewService`。
  - 由 `TaskPrSync` 每次读完 PR 后调用 `consider(task, pull)`，传入的是重新读过的卡。
  - 后台执行，不挡轮询。
- **什么时候审**：同时满足以下条件。
  - 试点卡在 review 列；
  - PR 开着、不是草稿、有 `headSha`；
  - 这个提交还没审过（`task_auto_reviews` 主键是卡 + 提交）。
- **怎么审**：
  1. `TaskReviewService.readPullDiff` → `getPullDiff`（GitHub 的 diff 接口）。
  2. `taskAutoReviewPrompt.ts` 准备输入：去掉锁文件和 `shared/fixtures/`，标上新文件行号，超过 6 万字符的文件只列名字。卡的标题、描述和 PR 标题一起包在 `<untrusted-pr>` 里。
  3. 发到 hub 本机的 runner，走一次性提问通道（`engine.oneShotPrompt`，和问题分诊同一条路，所有工具关闭，临时目录）。
  4. 模型只回一段 JSON：总结加至多 6 条意见，每条有 `severity`（major / minor）、文件、行、标题、原因。解析失败重问一次，还不行记为 failed。
- **谁来审**（决定 Q2，`reviewModelFor`）：
  - 永远不是写代码的模型。Codex、agy 等其他 agent 的卡用 `opus`；主力 agent 的卡，作者是 opus 就用 `sonnet`，反之亦然。
  - `DUGONG_AUTO_REVIEW_MODEL` 可覆盖。
- **结果去哪**：
  - 重大意见：作为 `automation: 'autoreview'` 消息打回原会话，每个提交一次；卡回到在干活，下个提交重新审。
  - 打回最多 5 轮，到了推送通知一次；一次没有重大意见的审阅清零计数。计数和 CI 共用 `task_feedback` 表（键 `autoreview:<sha>`、`autoreview-limit`）。
  - 次要意见只留在卡上（决定 Q1：先不发到 GitHub）。
- **失败处理**：
  - 没有在线 runner 或模型调用失败：暂停 10 分钟。
  - GitHub 不给 diff（太大、仓库没了、没权限）：记为 failed，这个提交不再试。
  - 网络错误、限流：下一轮再试。
- **接口和网页**：
  - `GET /api/tasks/:id/auto-reviews` 返回卡的审阅记录，新的在前。
  - 网页 `TaskDetail.tsx` 的 `AutoReviewSection` 显示最新一次。PR 开着时每 30 秒重读一次。没有记录就什么都不显示。

### 3.6 新增的表、环境变量、接口

| 类型 | 名称 | 说明 |
|---|---|---|
| 表 | `task_feedback`（schema 39） | 已发的反馈键，随卡删除 |
| 表 | `task_auto_reviews`（schema 42） | 每个卡 + 提交一条审阅，随卡删除 |
| 环境变量 | `DUGONG_PILOT_USERS` | 试点用户；不填 = 2.0 全关 |
| 环境变量 | `DUGONG_AUTO_REVIEW_MODEL` | 覆盖审阅模型，可不填 |
| 接口 | `GET /api/tasks/:id/auto-reviews` | 审阅记录 |
| 字段 | `WorkspaceUser.pilot` | 网页据此显示泳道 |

schema 40、41 是另一张卡（bug 报告自动修复）占的。迁移只加表、不改表，旧二进制也能读新库。

## 4. 实现时改动或新定的事

和 `borrow-plan.html` 原计划不一样的地方，接手时别当成 bug：

1. **没有 `submit_review` 工具。** 审阅模型直接答一段 JSON，和问题分诊一样。模型没有任何工具，PR 内容里夹了指令也让它做不了别的事。
2. **审阅只看 diff，不读整个仓库。** 和 pr-agent 的 `/review` 一样。好处是快（每个 PR 7–23 秒）、便宜、安全；代价是看不到 diff 之外的代码。
3. **审阅模型只能在 opus 和 sonnet 之间选。** 一次性提问通道现在只支持主力 agent。要让 Codex 来审，得给 CLI 加一个一次性提问的实现，并且要重启 CLI 会话。
4. **打回只在卡处在 review 列时做。** 卡在干活时不打断它，等它回到 review 再说。
5. **上报只推送，不改列。** 原因见 3.3。
6. **泳道全在前端推导。** 「需要你」由「PR 有问题且没在干活」得出，hub 不存泳道。
7. **每一步拆成 hub、web 两个 PR**，hub 先合。

## 5. 回放验收（C1）

计划要求：回放 10 个历史 PR，有用意见过半。

- 回放了 #10、#12–#19、#22，用 sonnet、同一份提示词。#11 是 7 千行的上游同步，#20、#21、#23 也太大，都没选。
- 结果：10 个都能解析，共 12 条意见（1 重大、11 次要），5 个 PR 没挑出问题。
- 对照代码核了其中 9 条：5 条是真问题，3 条是边缘情况或猜测。
  - 真问题：#10 工具调用缺 call id 时结束不了，#14 带附件发送不显示「恢复中」，#17 自定义发送不受超时控制，#18 `/goal clear` 成功后没提示，#22 被拒的报告会堵住转发队列。
  - 这几个问题都没修，可以开卡处理。
- 做法：一个 bun 脚本对每个 PR 执行下面几步，脚本在 `/tmp`，没有提交进仓库。
  1. 用 `gh pr view` 取标题和描述，用 `gh pr diff` 取 diff。
  2. 用 `buildAutoReviewPrompt` 拼成提示词。
  3. 在空目录里用本机主力 agent 的 CLI 单轮作答：模型 sonnet，系统提示是 `AUTO_REVIEW_SYSTEM_PROMPT`，关掉所有工具和 MCP，不保存会话，提示词从 stdin 传入。参数和 hub 的一次性提问通道一样。
  4. 用 `parseAutoReview` 解析回答。

## 6. 已知缺口

- **每行状态小字还缺「换模型审阅中」**：侧栏拿不到审阅记录，要在任务列表接口里带上审阅摘要。
- **交付单还没做**：会话页顶部的那一块，含改动、验收项、证据、自动审结论，加接受 / 打回 / 合并并部署三个按钮。它依赖 A（证据），见 `handoff-explained.html`。
- **自动审结论还没进交付单**：现在只在卡片详情里。
- **审阅失败时**，卡片详情只写「这个提交没审成」，原因只在 hub 日志里（`[TaskAutoReview]`）。
- **本机跑不了仓库的 e2e**：Playwright 要的浏览器版本本机没有，按卡规则不装，靠 CI。

## 7. 下一步

| 步骤 | 内容 | 验收 | 卡点 |
|---|---|---|---|
| 部署 | 把主线部署到 37.1 hub，设 `DUGONG_PILOT_USERS=kzz` | 试点用户看到泳道；用 `gh` 开的 PR 一分钟内出现在卡上 | 要负责人点头（会重启 hub）。2.0 只改了 hub 和网页；主线上另一张卡改了 CLI，部署主线会一起带上 |
| C2 | ast-grep 规则（从演讲的「纠正」里来，例如组件里禁止写死颜色），只报改动行，结果并进卡上的自动审 | 规则自带测试用例；只在改动行报 | 要在本机装 ast-grep，卡规则不许装外部代码，要负责人点头。因为 Q1，用不着 reviewdog |
| A1 | `dugong-verify`：up / down / doctor / seed / goto / click / screenshot / assert / evidence | 一条命令一分钟内起好隔离的 hub 和网页，不碰线上；down 后不留进程 | 无。只学 poteto 的结构，不抄代码 |
| A2 | 功能地图：首批 17 个功能文件、5 条跨页面旅程，加 CI 提醒 | 新会话只看功能文件就能驱动任意 3 个页面截图 | 依赖 A1 |
| 交付单 | 会话页顶部，见 `frontend-changes.html` 第 3 处 | 见 `borrow-plan.html` | 依赖 A1（证据） |

另一张卡（bug 报告自动修复，`bug-report-autofix-design.md`）计划在第二期直接用 C1 的自动审。它要的是 `TaskAutoReviewService` 和 `taskAutoReviewPrompt.ts`，不用另写。

## 8. 工作约定

- 一次一个 PR，不叠 PR。CI（`test`、`integration`）全绿后用快进合并：`git push <仓库> <PR 头提交>:main`，GitHub 会把 PR 标成已合并。
- 另一张卡也在往主线推，经常要变基。变基后跑 `bun typecheck` 和受影响包的测试，再等一次 CI。
- schema 号先看主线上最新的，再往后加一。两张卡撞过号。
- 提交说明、PR 描述、文档里不出现 AI 工具或公司的名字；提交说明结尾写 `via [dugong](https://github.com/ykz9527/dugong)`。
- 本机跑测试：
  - `TMPDIR=~/.cache/dg-tmp bun run test`。`/tmp` 下有一个不属于本项目的空 `.git`，会让 `cli/src/modules/common/skills.test.ts` 失败。
  - 机器负载高时，CLI 的 3 个 launcher 测试会超时，单独跑能过。
- 起临时 hub 看界面时，先去掉会话环境里指向线上的变量：
  - 命令：`env -u DUGONG_API_URL DUGONG_HOME=/tmp/... DUGONG_LISTEN_PORT=<空闲端口> CLI_API_TOKEN=... DUGONG_PILOT_USERS=<用户>`。
  - 网页：`VITE_HUB_PROXY=http://127.0.0.1:<端口> bunx vite --port <端口>`。
  - 停进程时按进程号停，不要用按命令行匹配的 `pkill`。它会连自己的 shell 一起杀掉。
- 线上 hub（3006 / 3008）的数据只读，不改卡和会话，不改线上配置，不重启服务。部署要先问负责人。
