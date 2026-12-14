# dugong 2.0 调研：离「米其林厨房」还差什么

2026-12-14 · 讨论稿，待负责人审

对照材料：Lauren（poteto）关于「信任」的演讲，中文全文在 `~/.pitwall-local/handoff/poteto-trust-talk-2026-12-14.md`。

## 结论先行

1. **dugong 已经能跑很多 agent，但我们的用法还停在「盯着 1–5 个」这一档。** 本机 hub 近 8 周的数据：每张卡的会话中位数有 15 条人工消息，101 个会话里有 98 个人中途插过话。插话里有 106 次是「可以 / 继续」这类放行，88 次是「进度咋样了」这类追问，43 次是「我合并了」这类人工同步。卡不会自己交代进度，交付的东西也拿不出证据。
2. **缺的不是并行能力，而是信任的三样东西：**
   - 验证：dugong 里没有「证据」这个概念。
   - 沉淀：纠正过的东西只记在助理的个人记忆里，任务会话看不到。
   - 闭环：dugong 自带的 PR 流程 98 张卡一次都没用过，合并、CI 结果都要人手动带回来。
3. **最该先做的三件事：**
   - 验证证据上卡，加一份结构化的「交付单」（阶段 1）。
   - PR / CI 闭环：自动审、CI 失败自动回到原会话返工、合并后自动归档（阶段 2）。
   - 把「纠正」按五级沉淀，规则和记忆要下发到任务会话（阶段 2）。

   外部事件触发、园丁、多机调度都排在这之后。在信任起来之前就放大并行，只会多出一堆没人看的卡。
4. **最值得借鉴的三个仓库：**
   - poteto/verification-skill-example：验证 skill 加功能地图的目录结构，出自演讲者本人。
   - OrchestratorInc/agent-orchestrator：按 PR、CI、review 状态自动分泳道，把 CI 失败和 review 意见回灌给原 worker。
   - The-PR-Agent/pr-agent 配 reviewdog：自动审 PR，并把 lint 结果贴成行级评论。两者都是 MIT，可以直接集成。

---

## 0. 真实使用情况（本机 hub 只读统计）

数据来源：本机 hub `127.0.0.1:3008`，只读接口 `GET /api/tasks?includeArchived=true`、`/api/tasks/:id/runs`、`/api/sessions/:id/messages/user-turns`、`/api/assistant/*`。时间范围 2026-10-21 至 2026-12-14。

| 指标 | 数值 | 说明 |
|---|---|---|
| 卡 | 98 张（done 75 / review 18 / running 4 / blocked 1；归档 8） | agent：主力 agent 77、Codex 15、agy 6；worktree 隔离 72，直接在原目录跑 26 |
| run | 175 次：用户发起 102、定时 73 | 有 2 张卡带定时，分别跑了 28 次和 46 次 |
| 用户发起的会话 | 101 个 | 人工消息中位数 15 条，均值 32.8，最多 231；≥10 条的 60 个；只有 3 个会话一句话就做完 |
| 首条之后的人工消息 | 3 212 条 | 见下面的分类 |
| ├ 放行（「可以」「继续」「好的」「改吧」） | 106 | agent 停下来等批准 |
| ├ 追问进度（「进度咋样了」「跑完了吗」「卡了吗」） | 88 | 卡没有主动汇报 |
| ├ 同步合并（「我合并了」） | 43 | PR 状态靠人带回 |
| ├ 「部署吧」 | 14 | 部署也靠人点头 |
| ├ 手动 `/compact` | 20 | 上下文管理靠人 |
| ├ 明确纠正（「不对」「错了」「我说的是」「改回」「不喜欢」等关键词） | ≥89 | 关键词匹配，是下限；抽样看，大量纠正藏在长消息里 |
| └ 带问号的追问（让 agent 解释「为什么这么做」） | 698 | 信任靠人工盘问建立 |
| run 时长 | 中位数 67 小时，P75 301 小时 | 会话一挂就是几天，run 不等于一次交付 |
| run 结束状态 | 成功 83、取消 54、孤儿 36、失败 1 | 「取消 / 孤儿」多半是 hub 重启或手动收尾，不反映交付质量 |
| dugong 自带的 PR 流程 | 0 / 98 张卡用过 | PR 都是 agent 自己用 `gh` 开的，hub 不知道 |
| 公开仓库 ykz9527/dugong 的 PR | 合并 12，关闭 3 | 仓库里没有 revert 提交 |
| 助理 | 记忆 42 条（全是 user 范围，repo 和 task 范围为 0）；待答问题 8 个（确认 5、改判 1、撤回 2）；常驻授权 1 条 | 记忆没有按仓库沉淀 |

几点观察：

- 卡的种类很杂：写代码，也有论文、PPT、标注分析、方案讨论。信任度量不能只看「PR 合没合」，还要有「交付被接受」这个口径。
- 「一张卡 = 一个长会话」是我们的主流用法。演讲里「上百个 agent」的前提是一张卡一次交付、交完就走。2.0 要定一个「交付」单位（见第 4 节的拍板项）。
- 放行、追问进度、同步合并这三类加起来占 237 条，不需要更聪明的模型，补齐产品功能就能消掉。

---

## 1. dugong 现在有什么

图例：✅ 已有　🟡 部分有　❌ 没有。代码位置以 `dugong-public/main`（59e8bed9）为准。

### 1.1 跑 agent 的底座

| 演讲环节 | 状态 | dugong 现状 | 代码位置 |
|---|---|---|---|
| 多个 agent 并行（任务、会话） | ✅ | 一张卡就是 prompt、目录、agent 三样，hub 每次 run 起一个会话。列有 backlog、ready、running、blocked、review、done 六种，由会话信号驱动。 | `shared/src/task.ts:25`；`hub/src/sync/taskOrchestrator.ts:228`（`columnForLiveSession`）、`:296`（`columnForFinishedRun`）、`:590`（`startTask`）、`:969`（`handleEvent`） |
| run 历史 | 🟡 | `task_runs` 记录状态、来源（user / followup / reconcile / scheduled）、baseRef 和 baseCommit。没有返工次数，也没有交付结果（接受、打回）。done 只能手动拖。 | `hub/src/store/index.ts:144`；`shared/src/task.ts:116`；`hub/src/web/routes/tasks.ts:485`（move）、`:778`（runs） |
| 工作区隔离 | 🟡 | 每张卡一个 git worktree 和分支，删卡前先探测脏文件，只删已合并的分支。没有进程沙箱、网络限制和磁盘配额，也没有回收器。 | `cli/src/runner/worktree.ts:162`（create）、`:314`（teardown）；`hub/src/sync/taskWorktree.ts:51` |
| 定时任务 | ✅ | cron 加时区；错过的触发在宽限期内补跑；重叠时 skip 或 queue_one；连续失败 3 次暂停；可选每次新开会话或续上一次。 | `hub/src/sync/taskScheduler.ts:113`；`shared/src/taskSchedule.ts:28`、`:122` |
| 多机 runner | 🟡 | 多台机器注册到同一个 hub。卡在哪台机器跑由人选；没有队列、并发上限、按负载放置，也没有故障转移。唯一的并发保护是「一张卡同时只有一个 run」。 | `hub/src/web/routes/machines.ts:68`；`hub/src/sync/taskOrchestrator.ts:321`（`already-running`） |
| 卡与卡互发消息 | ✅ | `ping_peer`、`inspect_peer`、`list_peers` 三个 MCP 工具；另有 work-graph 事件账本，记录事件之间的因果链接。 | `cli/src/claude/utils/startHappyServer.ts:348`、`:387`、`:426`；`cli/src/modules/pingPeer/pingPeer.ts:458`、`:664`；`hub/src/web/routes/workGraph.ts:29` |
| 通知 | 🟡 | Web Push、Telegram、ServerChan、iOS 推送都有，按工作区用户只推给本人。通知由会话事件触发，不跟卡的列变化走；卡在 review 放久了没有提醒。 | `hub/src/notifications/notificationHub.ts:7`；`shared/src/task.ts:31`（`TASK_ATTENTION_COLUMNS`） |

### 1.2 信任三要素：验证、skill、代码库

| 演讲环节 | 状态 | dugong 现状 | 代码位置 |
|---|---|---|---|
| 验证 CLI（可复现地驱动应用、收集证据） | ❌ | 只有展示通道：`display_image`、`display_video`、`display_media` 能把文件贴进聊天，但不挂到卡上，也不进 PR。dugong 自己的 e2e 在 CI 里只跑两个 spec。 | `cli/src/claude/utils/startHappyServer.ts:257`；`cli/src/modules/common/generatedImages.ts:323`；`.github/workflows/test.yml` |
| 功能地图 | ❌ | 没有。`docs/guide/` 是写给人看的，没有「功能 → 入口 → 怎么驱动 → 哪里容易骗人」这样的条目。 | — |
| 证据附在卡上，先看证据再审 | ❌ | 卡详情只显示 PR 号、状态和 CI 汇总标签，没有 diff、测试输出和截图。 | `web/src/components/Tasks/TaskDetail.tsx:533`；`hub/src/gitHost/github.ts:101`（`rollUpChecks`） |
| 教 agent 像工程师干活的 skill | 🟡 | 能列出和解析**本机**已装的 skill，网页里可用 `$` 补全。没有团队共享的 skill 仓，不会把 skill 下发到各台机器，也不按仓库启用。 | `cli/src/modules/common/skills.ts:336`、`:357`；`hub/src/web/routes/sessions.ts:1636` |
| 规则（rules） | 🟡 | 每个会话都会追加一段固定的系统提示：标题、展示媒体、后台任务这几条约定。仓库里的 AGENTS.md 靠 agent 从 worktree 自己读到，hub 不管理按仓库或按卡的规则。 | `cli/src/claude/utils/systemPrompt.ts:41`；`cli/src/claude/claudeRemote.ts:194` |
| 静态分析 / CI | 🟡 | dugong 仓库本身有 typecheck、单元测试、fixtures 漂移检查，**没有 lint**：根目录和各包都没有 eslint、biome、oxlint，也没有 pre-commit。卡看不到 CI 结果，PR 的 checks 要手动刷新才会更新。 | `.github/workflows/test.yml`、`fixtures.yml`；`hub/src/sync/taskReview.ts:185`（`refreshPullRequest`） |
| 自动审 PR（Bugbot 类） | ❌ | `.github/prompts/codex-pr-review.md` 等三个提示词没有任何 workflow 引用，内容还是 HAPI 时代的（写的是 `server/`）。 | `.github/prompts/` |
| 风格指南 | 🟡 | 有 `web/DESIGN.md` 和 AGENTS.md，只是文档，没有检查。 | `web/DESIGN.md` |
| 代码库对 agent 友好（以 dugong 自己为例） | 🟡 | 有 AGENTS.md、fixtures 生成链、「状态规则只住在 orchestrator 里」这类单一出口。没有 lint 防反模式，没有园丁。 | `AGENTS.md`；`docs/divergence.md` |

### 1.3 记忆、纠正和外循环

| 演讲环节 | 状态 | dugong 现状 | 代码位置 |
|---|---|---|---|
| 记忆 | 🟡 | 助理记忆分 user、repo、task 三个范围，有来源记录、人工编辑和一步撤销。**只注入给助理**，任务会话拿不到。实际 42 条全是 user 范围。 | `hub/src/store/index.ts:211`；`hub/src/sync/assistantService.ts:363`（`formatMemoryIndex`）；`web/src/components/Assistant/AssistantMemoryTab.tsx` |
| 纠正后沉淀到五级 | 🟡 | 唯一的闭环在待答问题：人改判时，`reworkPrompt` 让助理撤销、重做，并记一条 feedback 记忆。任务会话里的纠正不做任何记录，也不会变成 lint、规则或 skill。 | `hub/src/sync/assistantService.ts:409`；`hub/src/web/routes/assistant.ts:343` |
| agent 先做再问，不卡住 | ✅ | 助理遇到拿不准的决定，先按自己的选择做下去，同时登记一个「待答问题」，附选项、理由和回滚办法。 | `cli/src/claude/utils/assistantTools.ts:37`；`hub/src/store/index.ts:250` |
| 助理当「外循环大脑」 | 🟡 | 每个工作区用户有一个常驻助理，能列卡、开卡、停卡、移卡、代答权限，按工具给常驻授权。没有外部连接器，看不到 CI、diff 和 PR。 | `cli/src/claude/utils/assistantTools.ts:26`；`shared/src/assistant.ts:266`；`hub/src/web/routes/cliAssistant.ts` |
| 事件触发任务 | 🟡 | 只有 cron。没有 webhook 入口，没有 GitHub、CI、飞书、监控告警接入；创建卡只能走带鉴权的 `POST /api/tasks`。 | `hub/src/sync/taskScheduler.ts`；`hub/src/web/routes/tasks.ts` |
| 自动复现 bug、自动提 PR | 🟡 | hub 能开 PR、读 PR 状态、汇总 checks，但没有轮询和 webhook，合并后也不会自动改状态。实际 0 张卡用过这个流程。 | `hub/src/sync/taskReview.ts:98`、`:105`；`hub/src/gitHost/github.ts:125` |
| 园丁 | ❌ | 没有。 | — |
| 信任度量 | ❌ | 只有 token 统计，按会话、agent、模型汇总，不归到卡上。没有合并率、返工率、人工干预次数。 | `hub/src/sync/usageService.ts:365`；`hub/src/web/routes/usage.ts:19` |
| 资源与磁盘配额、排队 | ❌ | 没有。「quota」只指 agent 账号的额度。 | `hub/src/web/routes/usage.ts:38` |

---

## 2. 缺的功能清单（按信任曲线排）

每一档先说卡在哪，再列功能。工作量粗估：S 不到 1 周，M 1–3 周，L 3 周以上（一人加 agent）。

### 档 1：盯着 1–5 个 agent → 卡在「看不见」

证据：每张卡中位 15 条人工消息，其中 106 次放行、88 次追问进度、698 次「为什么」。人得一直在场，因为 agent 交出来的只有一段话，没有证据。

**F1 验证证据上卡** · M
- 解决的信任问题：审阅时先看证据，再看代码，不再靠盘问。
- 用户怎么用：
  - 卡详情新增「证据」区，列出截图、录屏、测试结果、trace、命令输出，每条都标明由哪个命令产生、对应哪个 commit。
  - review 列的卡片上加一个小标记：有证据或没证据，测试通过几项、失败几项。
- 大致实现：
  - 新增 MCP 工具 `attach_evidence(kind, path | text, command, commit)`，复用 `display_*` 的文件读取和 MIME 判断。
  - hub 新增 `task_evidence` 表，blob 复用 generatedMedia 的存储。
  - 系统提示加一条：交 review 前必须附证据。
  - PR 描述自动附上证据摘要，参考 showboat 的格式：命令、输出、截图穿插。

**F2 交付单（完成定义）** · S
- 解决的信任问题：一句话看懂「做了什么、怎么验证的、还有什么没定」，也消掉「我合并了 / 部署吧」这类来回。
- 用户怎么用：卡进 review 时自动生成一张交付单，含改动摘要、验收项逐条对照、证据链接、待拍板项。卡片上的按钮是「接受 / 打回（附理由）/ 合并并部署」。
- 大致实现：
  - 新增 `submit_handoff` 工具，由 agent 填结构化字段。
  - orchestrator 只有收到交付单才把卡推进 review；会话只是闲着时，算「等待中」，不算 review。
  - 「打回」走 followup run，打回理由同时作为纠正记录（接 F7）。

**F3 进度自报和列变化通知** · S
- 解决的信任问题：人不用再追问「进度咋样了」。
- 用户怎么用：卡片上显示 agent 最近一次自报的进度（一行字加百分比）。进入 review 或 blocked 时推送；在 review 放了 N 小时还没人看，就提醒。
- 大致实现：
  - `report_progress` 工具写到 task 上。
  - NotificationHub 订阅列变化，不再只订阅会话事件。

**F4 dugong 自己的验证 skill 和功能地图（自用示范）** · M
- 解决的信任问题：给 dugong 仓库本身建一套「CLI + 功能地图」，当作 2.0 其他功能的验证底座，也给其他仓库做样板。
- 用户怎么用：agent 改了 web 端，按功能地图找到对应功能，用 `dugong-verify drive <feature>` 起一个隔离的 hub 加 web，用 Playwright 走一遍，截图附到卡上（接 F1）。
- 大致实现：
  - 目录结构照抄 poteto/verification-skill-example：`SKILL.md` 写 launch、doctor、drive、prove、clean up 五步；`references/features/*.md` 每个功能一个文件，回答四个问题：有什么、用户怎么到达、怎么驱动、哪里容易骗人。
  - CLI 基于仓库已有的 `@playwright/test` 和 `web/e2e-fixtures`。
  - CI 里加一道检查：改了 `web/src/routes` 却没改功能地图，就提示。

### 档 2：5–20 个 → 卡在「每张都要人收尾」

证据：dugong 自带的 PR 流程 0 次使用，「我合并了」43 次，done 全部手动拖。

**F5 PR / CI 闭环** · M
- 解决的信任问题：CI 红了 agent 自己修，合并了卡自己归档，人只在需要拍板时出现。
- 用户怎么用：
  - agent 用 `gh` 开的 PR 也自动挂到卡上。
  - CI 失败时，自动把失败日志摘要发回原会话返工，最多 N 次，超了进 blocked。
  - 合并后卡自动进 done，worktree 自动回收。
- 大致实现：
  - hub 定时轮询带 PR 的卡（hub 在内网，GitHub webhook 进不来，先轮询；见拍板项 D5）。
  - 发现分支对应的 PR 就自动关联（`findPullByHead` 已有）。
  - 拉失败 job 的日志尾部，作为 followup 消息发回。

**F6 自动审 PR（Bugbot 类）** · M
- 解决的信任问题：人看 PR 之前，已经有人逐行看过；风格指南从靠人执行，变成机器执行。
- 用户怎么用：卡进 review 时自动起一个「审阅卡」，用另一个 agent 或模型审 diff，按严重度出意见。重大问题直接打回原会话，次要问题列在交付单上。lint 和 ast-grep 的结果用 reviewdog 贴成行级评论。
- 大致实现：
  - 审阅是一种特殊的任务模板：只读、无写权限。
  - 审阅清单放在仓库里，比如 `.dugong/review.md`，把现在没人用的 `.github/prompts/codex-pr-review.md` 更新后移过去。
  - 可选直接用 pr-agent 的 `/review` 和 `/describe`（MIT）。

**F7 把「纠正」沉淀到五级** · L（v1 为 M）
- 解决的信任问题：同一个错误不犯第二次。纠正从个人记忆升级到代码库和 lint，团队共享。
- 用户怎么用：
  - 在聊天里给一条消息标「这是纠正」，或者打回交付单时填理由。dugong 给出建议的落点：代码库重构、lint 规则、仓库规则（AGENTS.md）、skill、记忆，各附一句理由。
  - 点一下就开一张「沉淀卡」，产出对应改动（lint 规则带测试用例），走 F6 审阅后合并。
  - 设置页里有「纠正账本」：每条纠正落到哪一级、之后同类问题是否复发。
- 大致实现：
  - v1：人工标记，加一个分类 prompt 给建议，再生成沉淀卡。
  - v2：自动识别纠正类消息（第 0 节的分类可以当训练种子），定期把重复出现的纠正聚类，提醒升级到更低的级别（记忆 → 规则 → lint）。
  - lint 规则优先用 ast-grep 的 YAML 规则：好写、好测，agent 写起来也稳。

**F8 规则和记忆下发到任务会话** · S
- 解决的信任问题：现在助理记得的东西，干活的 agent 不知道。
- 用户怎么用：repo 范围的记忆和团队规则，在开卡时自动带进任务会话；卡详情里能看到这次带了哪些。
- 大致实现：
  - 开卡时把 repo 和 task 范围的记忆索引拼进 `appendSystemPrompt`，现在只有助理这么做。
  - 正文通过只读的 `memory_read` 工具按需读取。
  - 原则上，能落到仓库文件的就别留在记忆里（F7 的升级方向）。

**F9 团队 skill 仓** · M
- 解决的信任问题：资深工程师的做法写成 skill，所有机器、所有卡都能用；演讲里 Pstack 的角色。
- 用户怎么用：
  - 设置里登记一个 skill 仓（git 地址加分支），所有 runner 自动同步。
  - 每张卡可以勾选启用哪些 skill，默认按仓库配置。
  - skill 和功能地图的修改也走 PR、审阅。
- 大致实现：runner 定期 `git pull` 到 `~/.dugong/skills/<repo>`，开会话时用 `--add-dir` 或 skills 目录链接进去；格式用 SKILL.md 开放格式。可参考 vercel-labs/skills 的安装约定。

### 档 3：20–100 个 → 卡在「活从哪来、谁来看」

**F10 外循环事件触发** · M（框架）+ 每个来源 S
- 解决的信任问题：活不再只从人和 cron 来。bug 报告、CI 失败、告警能自动变成「已复现」的卡。
- 用户怎么用：
  - 给一张「模板卡」配触发器：GitHub issue 打标签、PR 评论 @dugong、main 上 CI 失败、飞书群里 @机器人、监控告警 webhook。
  - 触发后按模板开卡，第一步固定是「复现并附证据」（接 F1）。
  - 复现失败就在原处回复「无法复现」并附证据，演讲里「已复现，但 main 上已修复」的回复就是这个形态。
- 大致实现：
  - 统一的 `task_triggers` 表和 `POST /api/hooks/:triggerId`，签名校验，同一事件只触发一次（复用 schedule 的 slot 唯一性设计）。
  - 内网收不到 webhook 的来源，用轮询适配器：GitHub 用 `gh api` 轮询；飞书用长连接（参考第 3 节 B 类 joewongjc 的飞书桥接仓库）。
  - 触发器写成 markdown 加 frontmatter（参考 github/gh-aw）：触发条件、prompt、权限写在一个文件里，放进仓库。

**F11 园丁** · M
- 解决的信任问题：反模式扩散之前就掐掉，代码库一直保持「被 agent 照抄你也乐意」的状态。
- 用户怎么用：
  - 每周定时跑一张园丁卡：用 ast-grep 规则集、knip（死代码）、jscpd（重复代码）扫一遍，和上周对比。
  - 新冒出来的反模式先写 lint 规则止血，再开清理卡，每张卡一个小 PR。
  - 园丁报告挂在仓库页，列出本周新增和消除了哪些模式。
- 大致实现：主要是一个定时任务模板，加一个「扫描结果 → 批量开卡」的工具，依赖 F6（审阅）和 F12（度量）。

**F12 信任度量** · M
- 解决的信任问题：用数字回答「现在能放手多少」，让信任曲线可以测量。
- 用户怎么用：设置页加一个「信任」面板，按卡、仓库、agent 种类、模型、触发来源分组，看：
  - 交付接受率：交付单一次被接受的比例。
  - 返工率：被打回、CI 失败返工的次数。
  - 回滚率：合并后被 revert 或紧跟着修 bug 的比例。
  - 人工干预：每次交付的人工消息数，分放行、追问、纠正三类。
  - 证据覆盖率。
  - 每次交付的 token 成本。
- 大致实现：
  - 先补数据：交付单（F2）、纠正标记（F7）、PR 结果（F5）。
  - 消息分类沿用第 0 节的规则，后续可换成模型分类。
  - token 用量归到 run 上：`usage_events` 加 run_id。

**F13 审阅收件箱** · M
- 解决的信任问题：几十张卡同时进 review 时，人的注意力花在风险最高的那几张上。
- 用户怎么用：一个审阅队列，按风险排序（无证据、自动审有重大意见、改了敏感目录、改动量大），低风险的卡可以批量接受。
- 大致实现：在 F1、F2、F6 的数据上做排序和批量操作。界面按负责人偏好，用小标记表示风险，不用整行色条和区域底色。

### 档 4：上百个 → 卡在「机器和磁盘」

**F14 多机调度和排队** · L
- 解决的信任问题：开 100 张卡时，不用人去挑机器，也不会把一台机器压垮。
- 用户怎么用：开卡时机器选「自动」；每台机器设并发上限和标签（GPU、内网、某仓库已克隆）；超出上限的卡进排队列，界面显示排第几。
- 大致实现：
  - hub 加一个调度器：按标签过滤机器，再按负载选；机器掉线时，未开始的卡换一台。
  - runner 上报并发数、CPU、内存、磁盘。
  - 现在 `machineId` 必填，要改成可空。

**F15 磁盘配额和 worktree 回收** · S–M
- 解决的信任问题：37.1 上 /home 只剩约 11 GB，上百个 worktree 会直接撑爆。
- 用户怎么用：每台机器设磁盘下限，低于下限就不再开新 worktree；已完成的卡 N 天后自动回收 worktree（只回收干净的或已合并的）；设置页显示每台机器的 worktree 占用。
- 大致实现：runner 定期 `statfs` 并上报；回收复用 `teardownWorktree` 的安全规则。

**F16 进程沙箱** · M
- 解决的信任问题：外部事件触发的卡（F10）可能带不可信输入，要限制它能写哪些目录、能访问哪些网络。
- 用户怎么用：卡上选隔离级别：worktree（现状）、进程沙箱、microVM。外部触发的卡默认用沙箱。
- 大致实现：runner 拉起 agent 时包一层进程级文件和网络限制，不需要容器。候选是一个 Apache-2.0 的轻量沙箱运行时（见第 3 节 C 类的说明）。更强的隔离再看 microsandbox。

---

## 3. 可参考的开源仓库

所有数据都是 2026-12-14 用 `gh api repos/<owner>/<repo>` 实测的。**许可证注意：dugong 继承上游 HAPI，许可证是 AGPL-3.0**（见仓库 `LICENSE`）。所以 MIT、Apache-2.0、BSD、ISC 的代码都能并入；AGPL 的代码许可证上也兼容，但会增加以后同步的负担。没写许可证（none）的仓库只能借鉴思路，不能拷代码。

「直接集成」指作为依赖、外部 CLI、MCP 服务或独立服务接进来；「借鉴思路」指只学设计。

### A. agent 看板和编排

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) | 15 834 / 2026-12-14 / Apache-2.0 | 按 agent、PR、CI、review 状态自动分泳道（Working、Needs you、In review、Ready to merge）。CI 失败、review 意见、合并冲突回灌给负责该分支的 worker。主 agent 拆任务，每个 worker 一个 worktree。对应 F5、F13。 | 借鉴思路（桌面应用） |
| [openai/symphony](https://github.com/openai/symphony) | 28 431 / 2026-09-15 / Apache-2.0 | 盯着 Linear 看板，为每个任务起隔离的 run，交付「工作证明」（CI、review）。`SPEC.md` 是一份可读的编排规范，可以对照 dugong 的状态机。对应 F2、F10。 | 借鉴思路（Elixir 实现） |
| [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | 28 990 / 2026-12-05 / Apache-2.0 | 在 diff 上行内评论，直接回灌给 agent；内置浏览器预览；AI 生成 PR 描述。**README 已声明 sunsetting**。 | 借鉴思路 |
| [ParadevAI/Paradev](https://github.com/ParadevAI/Paradev)（原 superset） | 17 418 / 2026-12-14 / MIT | 远程机器上的并行工作区，形态接近 dugong runner；agent 通过 CLI 和 MCP 驱动应用、编排其他 agent。 | 借鉴思路 |
| [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands) | 95 540 / 2026-12-14 / MIT | 成熟的 agent 平台，参考它的部署形态（docker、helm）和沙箱化运行时。 | 借鉴思路 |
| smtg-ai 的 tmux 多 agent 管理器（仓库名含规定不写的字样，链接讨论时补） | 8 973 / 2026-11-13 / AGPL-3.0 | tmux 加 worktree 的终端多 agent 管理，dugong 的终端接管可以对照。 | 借鉴思路 |
| [coder/xum](https://github.com/coder/xum)（原 mux） | 2 083 / 2026-12-14 / AGPL-3.0 | Local、Worktree、SSH 三种 runtime 抽象；各工作区相对 main 的分叉总览。对应 F14。 | 借鉴思路 |
| [generalaction/emdash](https://github.com/generalaction/emdash) | 6 372 / 2026-12-13 / Apache-2.0 | 同类桌面并行 agent 应用，可作 UX 对照。 | 借鉴思路 |

### B. 事件触发和自动修复

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [langchain-ai/open-swe](https://github.com/langchain-ai/open-swe) | 11 310 / 2026-12-14 / MIT | 多个入口（GitHub issue 和 PR 对话、Slack、Linear、定时）进同一线程，复用沙箱；`/baby-sit` 盯 PR 的 CI，只对有证据的 flaky job 重跑；PR 自动审，并学习仓库偏好。依赖 LangSmith 托管，作者声明不接受外部贡献。对应 F5、F10。 | 借鉴思路 |
| [github/gh-aw](https://github.com/github/gh-aw) | 5 835 / 2026-12-14 / MIT | 用 markdown 加 YAML frontmatter 声明「触发器 + prompt + 权限」，在 Actions 里安全执行。F10 触发器的配置格式可以照这个来。 | 借鉴思路（也能直接用在 CI 一侧） |
| [openai/codex-action](https://github.com/openai/codex-action) | 1 326 / 2026-12-07 / Apache-2.0 | 官方 GitHub Action：PR 或 issue 里评论就能触发 agent。可以当 dugong 触发层的行为对照，也可以在 CI 里直接用。主力 agent 厂商也有同类官方 Action，同样是 MIT、2026-12 仍活跃（名字含规定不写的字样，讨论时补充）。 | 直接集成（限 CI 场景） |
| [terragon-labs/terragon-oss](https://github.com/terragon-labs/terragon-oss) | 266 / 2026-02-10 / Apache-2.0 | 和 dugong 最像的完整产品（已停运，这是停运时的源码快照）：Automations（定时加 issue/PR 事件）、Slack 和 GitHub @ 触发、本地 CLI 接管、MCP 开任务。**超过 6 个月没有推送**。 | 借鉴思路（可读源码） |
| [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect) | 16 650 / 2026-12-14 / 无（API 未识别 LICENSE 文件） | 把本地 coding agent 桥接到飞书、Telegram 等 IM 的适配层，Go 实现。 | 借鉴思路（许可证不明） |
| joewongjc 的飞书桥接（仓库名含规定不写的字样，链接讨论时补） | 167 / 2026-04-14 / MIT | 飞书 WebSocket 长连接收消息，不需要公网回调，正好适合 hub 在内网的情况。超过 6 个月没有推送。 | 借鉴思路 |
| [SWE-agent/SWE-agent](https://github.com/SWE-agent/SWE-agent) | 20 979 / 2026-12-08 / MIT | 从 issue 到补丁的流程，以及评测式验证。 | 借鉴思路 |

### C. 沙箱和资源

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| 主力 agent 厂商的轻量进程沙箱运行时（名字含规定不写的字样，讨论时补充） | 7 514 / 2026-12-02 / Apache-2.0 | 不用容器，就能对任意进程强制文件系统和网络限制；runner 拉起 agent 时包一层即可。对应 F16。 | 直接集成 |
| [superradcompany/microsandbox](https://github.com/superradcompany/microsandbox) | 9 441 / 2026-12-14 / Apache-2.0 | 本地 microVM，给不可信任务用的强隔离。 | 直接集成（要评估开销） |
| [e2b-dev/E2B](https://github.com/e2b-dev/E2B) | 15 239 / 2026-12-14 / Apache-2.0 | 沙箱 SDK 的接口设计（创建、执行、文件、销毁），可以作为 runner 的可插拔后端。 | 直接集成（自托管较重） |
| [dagger/container-use](https://github.com/dagger/container-use) | 4 117 / 2026-12-07 / Apache-2.0 | 「每个 agent 一个容器加一个分支」的模型，可回看命令历史。**README 已声明停止维护**。 | 借鉴思路 |

### D. 自动审 PR

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [The-PR-Agent/pr-agent](https://github.com/The-PR-Agent/pr-agent)（原 qodo-ai/pr-agent） | 17 056 / 2026-12-07 / MIT | `/review`、`/describe`、`/improve` 三个命令，可接自己的模型。F6 可以直接调用它，或参考它的 prompt 和意见分级。 | 直接集成 |
| [reviewdog/reviewdog](https://github.com/reviewdog/reviewdog) | 9 799 / 2026-12-14 / MIT | 把任何 linter 的输出（rdjson、SARIF）贴成 PR 行级评论。是 F6、F11 的输出通道。 | 直接集成 |
| [openqodex/openqodex](https://github.com/openqodex/openqodex) | 1 635 / 2026-12-14 / Apache-2.0 | 作者 agent 和审阅 agent 分开，push 前由独立 reviewer 先审。F6「审阅卡」的形态。 | 借鉴思路 |
| [kodustech/kodus-ai](https://github.com/kodustech/kodus-ai) | 1 725 / 2026-12-14 / AGPL-3.0（另有 ee 目录） | 用自然语言写团队审查规则（Kody Rules），并有审查质量的反馈闭环。对应 F7 的「规则」一级。 | 借鉴思路 |

### E. 应用和浏览器验证

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [poteto/verification-skill-example](https://github.com/poteto/verification-skill-example) | 303 / 2026-07-30 / 无 | **演讲者本人的示例**：`SKILL.md`（launch、doctor、drive、prove、clean up）加 `references/features/*.md`，每个功能一个文件，回答四个问题：有什么、用户怎么到达、怎么驱动、哪里容易骗人；`README` 给出全量回归扫描的顺序。F4 的蓝本。 | 借鉴思路（无许可证，只学结构） |
| [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | 41 020 / 2026-12-14 / Apache-2.0 | 基于无障碍树驱动浏览器，可以输出 trace 和截图。 | 直接集成 |
| [microsoft/playwright-cli](https://github.com/microsoft/playwright-cli) | 16 022 / 2026-12-14 / Apache-2.0 | 给 agent 用的 Playwright CLI，比 MCP 省 token，录下的操作可以重放。适合 F4 的 drive 和 prove。 | 直接集成 |
| [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | 63 612 / 2026-12-14 / BSD-3-Clause | 性能 trace、Lighthouse、控制台和网络日志，演讲里性能验证那条路的现成工具。 | 直接集成 |
| [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | 56 266 / 2026-12-14 / Apache-2.0 | 轻量的浏览器自动化 CLI，agent 在 worktree 里用 shell 调用即可。 | 直接集成 |
| [simonw/showboat](https://github.com/simonw/showboat) | 1 271 / 2026-03-14 / Apache-2.0 | 「可执行文档」：命令、输出、截图穿插写成 markdown，还能重新执行校验。F1 证据摘要的格式参考。 | 借鉴思路（也可直接用） |

### F. skill 和规则共享

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [obra/superpowers](https://github.com/obra/superpowers) | 337 672 / 2026-12-12 / MIT | 一套「像工程师一样干活」的 skill：先 brainstorm 和计划、TDD、系统化调试、完成前先验证。相当于开源版 Pstack，可以当 F9 的默认 skill 包。 | 直接集成 |
| [vercel-labs/skills](https://github.com/vercel-labs/skills) | 43 651 / 2026-12-14 / MIT | `npx skills` 安装和分发 skill。F9 可以直接用它，也可以照它的仓库约定来。 | 直接集成 |
| [agentsmd/agents.md](https://github.com/agentsmd/agents.md) | 26 014 / 2026-09-10 / MIT | AGENTS.md 开放格式，支持嵌套、就近优先。dugong 已经在用，F7 的「规则」一级就落在这里。 | 借鉴思路 |
| [poteto/noodle](https://github.com/poteto/noodle) | 958 / 2026-03-19 / MIT | 演讲者的另一个项目：以 skill 为单位编排 agent，Go 实现。 | 借鉴思路 |
| [PatrickJS/awesome-cursorrules](https://github.com/PatrickJS/awesome-cursorrules) | 41 236 / 2026-05-30 / CC0-1.0 | 按框架整理的规则模板，CC0，可以随便拿。 | 借鉴思路 |

### G. 园丁和自定义 lint

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [ast-grep/ast-grep](https://github.com/ast-grep/ast-grep) | 17 153 / 2026-12-14 / MIT | 结构化搜索和 lint，规则用 YAML 写并带测试，最适合「纠正 → lint 规则」由 agent 来写。F7、F11 的主力。 | 直接集成 |
| [ast-grep/agent-skill](https://github.com/ast-grep/agent-skill) | 918 / 2026-12-10 / 无 | 官方的「教 agent 写 ast-grep 规则」skill。 | 借鉴思路 |
| [biomejs/biome](https://github.com/biomejs/biome) / [oxc-project/oxc](https://github.com/oxc-project/oxc) | 26 445 / 23 924，都是 2026-12-14；Apache-2.0 / MIT | dugong 仓库本身还没有 lint，二选一补上；Biome 可以用 GritQL 写自定义规则。 | 直接集成 |
| [webpro-nl/knip](https://github.com/webpro-nl/knip) | 12 842 / 2026-12-13 / ISC | 找没用到的文件、依赖、导出，园丁的死代码检测。 | 直接集成 |
| [kucherenko/jscpd](https://github.com/kucherenko/jscpd) | 6 696 / 2026-12-14 / MIT | 复制粘贴检测，输出 SARIF，可以接 reviewdog。「绕过方案被到处复制」正好用它来抓。 | 直接集成 |
| [semgrep/semgrep](https://github.com/semgrep/semgrep) | 18 332 / 2026-12-14 / LGPL-2.1 | 规则生态大；作为外部 CLI 调用。 | 直接集成（外部 CLI） |

### H. 可观测和度量

| 仓库 | 星 / 最近推送 / 许可证 | 能借鉴 dugong 哪一块 | 集成 |
|---|---|---|---|
| [open-telemetry/semantic-conventions](https://github.com/open-telemetry/semantic-conventions) | 704 / 2026-12-14 / Apache-2.0 | GenAI 和 agent 的 span 约定。F12 的数据模型对齐 `gen_ai.*`，以后可以导出到任何后端。 | 直接集成（作为规范） |
| [langfuse/langfuse](https://github.com/langfuse/langfuse) | 38 590 / 2026-12-14 / MIT 核心，ee 目录另有许可 | 自托管的 trace 和评测；评分可以作为信任指标。 | 直接集成（外部服务，可选） |
| disler 的多 agent hook 可观测仓库（仓库名含规定不写的字样，链接讨论时补） | 1 590 / 2026-02-08 / 无 | 用 hook 事件流拼出多 agent 时间线。超过 6 个月没有推送。 | 借鉴思路 |

**没找到的：** 演讲里的 Pstack 和 Dune 都没有公开仓库（`poteto/dune` 返回 404，poteto 账号下也没有 pstack）。poteto 公开的相关仓库是上面的 verification-skill-example、noodle 和 how。

---

## 4. 2.0 分阶段建议

原则：**先让信任可见，再闭环，再放大。** 每一阶段都用第 0 节的同一套统计口径复测，用数字决定能不能进下一阶段。

### 阶段 0：设计定稿（1–2 周）

- **目标**：把下面五份设计写清楚，负责人审过再动手。
- **包含**：
  1. 「交付」单位和交付单字段（F2）：卡、run、交付三者是什么关系。
  2. 证据模型（F1）：种类、存储位置、保留多久、怎么进 PR。
  3. 纠正分级规则（F7）：五级各自的判断标准，生成的改动长什么样。
  4. 触发器格式（F10）：一个 markdown 文件写清触发、prompt、权限、去重键。
  5. 信任度量口径（F12）：每个指标的定义和数据来源，先在现有数据上回算一遍，作为基线。
- **验收**：五份设计文档合入 `docs/dugong-2.0/`；负责人逐条批复第 4.6 节的拍板项；基线数字入档。

### 阶段 1：看得见（3–4 周）

- **目标**：审阅时先看证据，不用再追问进度。
- **包含**：F1 证据上卡、F2 交付单、F3 进度自报和列变化通知、F4 dugong 自身的验证 skill 和功能地图（覆盖 web 主要页面）、F12 的最小版（只算干预次数和交付接受率）。
- **验收**：
  - 新开的代码卡，≥80% 进 review 时带证据和交付单。
  - 和基线比，每次交付的「追问进度」「放行」两类消息各降 50%。
  - F4：任挑 3 个 web 功能，新会话里的 agent 只看功能地图就能驱动到并截图。

### 阶段 2：闭环（4–6 周）

- **目标**：卡自己收尾；同一个错误不犯第二次。
- **包含**：F5 PR / CI 闭环、F6 自动审 PR、F7 纠正沉淀 v1（人工标记加建议，一键开沉淀卡）、F8 规则和记忆下发、dugong 仓库补上 lint（Biome 或 oxlint）加 ast-grep 规则目录。
- **验收**：
  - 带 PR 的卡 100% 自动关联；合并后自动进 done。
  - CI 失败自动返工，≥50% 不需要人介入就转绿。
  - 自动审对至少 10 个历史 PR 回放，人工评估有用意见占比 ≥50%。
  - 这一阶段产出的纠正，≥30% 落到 lint 或规则，而不是记忆。
  - 「我合并了」这类消息趋近 0。

### 阶段 3：外循环和园丁（4–6 周）

- **目标**：活自动进来，代码库自动变干净。
- **包含**：F10 触发框架，先接 GitHub（issue、PR 评论、CI 失败，用轮询）和飞书（长连接）；F9 团队 skill 仓；F11 园丁周任务；F12 完整信任面板；F13 审阅收件箱。
- **验收**：
  - 一条带标签的 GitHub issue，能自动产出一张带复现证据的卡。
  - 园丁连续 4 周产出清理 PR，且被接受。
  - 信任面板能按仓库、agent、触发来源切分。
  - 同时有 20 张卡在跑时，人工消息总量不超过阶段 1 结束时 5 张卡的水平。

### 阶段 4：规模（4–6 周）

- **目标**：上百张卡不压垮机器，也不压垮人。
- **包含**：F14 多机调度和排队、F15 磁盘配额和 worktree 回收、F16 进程沙箱（外部触发的卡默认开）、token 成本归到每张卡。
- **验收**：
  - 压测 100 张卡排队跑完，没有机器磁盘低于下限，没有卡因选错机器失败。
  - 外部触发的卡在沙箱里没法写 worktree 以外的目录。

### 4.6 需要负责人拍板的取舍

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| D1 | 一张卡对应长会话，还是一次交付？ | a. 保持长会话，交付单只是会话里的一个检查点；b. 改成「一卡一交付」，后续需求开新卡 | 先 a：兼容现在的用法。度量按交付单算，不按 run 算 |
| D2 | 没有证据能不能进 review？ | a. 硬性门槛；b. 允许，但标「无证据」 | b：研究、PPT 这类卡不一定有可执行的证据；代码卡默认要求 |
| D3 | 自动审用什么模型？结果拦不拦？ | 同模型 / 异模型；只提示 / 重大问题拦截 | 异模型。重大问题打回原会话，但不拦合并按钮 |
| D4 | 纠正默认落到哪？ | 个人记忆 / 仓库文件（AGENTS.md、lint） | 能进仓库就进仓库；记忆只放个人偏好。符合「代码库就是记忆」 |
| D5 | 外部事件怎么进内网 hub？ | 轮询 / 公网 webhook 中转 / GitHub Actions 回调 hub | 先轮询加飞书长连接，不暴露 hub；relay 的稳定性另议 |
| D6 | dugong 仓库本身加哪个 lint？ | Biome（GritQL 自定义规则）/ oxlint / eslint | Biome：规则和格式化一套搞定，自定义规则 agent 好写 |
| D7 | 看板要不要回来？ | 侧栏列表 / 泳道看板（11 月删过） | 阶段 3 的审阅收件箱按泳道组织（参考 agent-orchestrator），不恢复旧看板 |
| D8 | 隔离强度 | worktree / 进程沙箱 / microVM | 内部卡用 worktree，外部触发的卡用进程沙箱，microVM 暂不做 |
| D9 | 研究和文档类卡算不算进信任度量？ | 算 / 只算代码卡 | 算，用「交付接受率」和「干预次数」；PR 类指标只算代码卡 |

---

## 附：统计口径

- 「人工消息」取自 `GET /api/sessions/:id/messages/user-turns`。首条是开卡 prompt，不计入插话。定时 run 的 user-turns 里混着每次定时注入的 prompt，所以只统计 origin=user 的 run。
- 消息分类用的是关键词和长度规则，属于粗分：
  - 放行：≤40 字，且以「可以 / 继续 / 好的 / 改吧 / 没问题 / 开始吧」等开头。
  - 追问进度：含「进度 / 跑完 / 跑多少 / 卡了吗」。
  - 纠正：含「不对 / 错了 / 我说的是 / 改回 / 不喜欢 / 你理解错」等。
  
  纠正的召回率偏低，数字是下限。
- 「0 / 98 用过 PR 流程」逐张调了 `GET /api/tasks/:id`，`pullRequest` 字段全为空。
- 统计全程只读，没有改任何卡和会话。
