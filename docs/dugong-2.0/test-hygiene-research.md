# AI 生成低价值/冗余测试识别治理调研与 `dugong` 集成设计方案

> **阶段说明**：本文档为第一阶段调研、真实抽样诊断、小范围实测验证与产品级集成设计结论（基线 `93ceef16`），**未修改任何业务或测试代码、未发起删除 PR**。待负责人对第 6 节关键取舍拍板后，再进入第二阶段存量分批治理与 `dugong` 能力集成开发。

---

## 一、核心结论先行

1. **最大反直觉发现——本仓测试膨胀的主要矛盾不是「满屏垃圾测试」，而是「16:1 只增不减导致的结构性复制膨胀 + 局部死代码保活 + 碎片文件拉爆 CI」**：
   - 全仓测试 **867 个文件 / 221,280 行 / 8,870 个用例**，近 200 次提交中测试代码新增 **64,697 行**、仅删除 **4,011 行**（增删比 **16:1**）。
   - 经全仓静态图分析 + 18 个随机分层样本 + 21 个定向深度样本（覆盖近 3 万行测试）逐用例核验：
     - **可直接删除的纯噪声/死代码测试**：约占测试总行数的 **8%–15%（约 1.8 万–3.3 万行）**，集中在「仅被测试调用的死源码保活」「静态常量表/同构映射镜像」「Tailwind CSS 类名钉死」「空壳包装组件」「跨 PR 同分支复制用例」「零断言/自测 mock 假阳性测试」。
     - **不应删除、应合并重构的结构性膨胀**：约占 **20%–30%（约 4.5 万–6.6 万行）**。例如 3 个超大文件（`agyReactiveWakeup.test.ts` 5,697 行、`sessionModel.test.ts` 4,763 行、`cursorAcpRemoteLauncher.test.ts` 1,767 行）里绝大多数场景保护真实竞态与线上回归，但因未复用文件内已有 DSL/helper，单靠抽取共享夹具与参数化表（`it.each`）即可在**零覆盖损失**下削减 **40%–50% 行数（约 5,000–5,500 行）**。
     - **核心必留护城河测试**：约 **55%–68%**（并发/状态机/SSE 缺口自愈/加密协议黄金向量/沙箱安全 fail-closed/文件锁等）。
   - **CI 性能瓶颈实测**：`web/` 332 个测试文件消耗 **9 分 51 秒 CPU**，但真正测试体执行仅占 **11.0%（98.9s / 896s）**，**89.0%（797s）**耗在碎片文件的 jsdom 启动、转译与模块导入上；合并同模块碎片文件（如 6 份 `HappyComposer.*.test.*`、3 份 `SessionList.*.test.*`、12 份 30 行偏好设置模板测试）与 38 份重复建库的迁移测试，对 CI 与维护成本的收益远高于零散删用例。

2. **方法论选型——任何单一方法都会产生严重误报或漏检，最优解是「三段式漏斗 + 四分类裁决 + 护城河保护盾」**：
   - **纯覆盖率约简（HGS/GRE/ILP）不可用于自动删除**：工业界大规模工程实践已证伪纯行覆盖包含度删测（易误删不同边界值/异步交错的回归护城河）。
   - **纯静态规则误报高**（如前端 Testing Library 的 `expect(screen.getByText(...)).toBeTruthy()` 在语法上像弱断言，实则会抛错强校验）；**纯无覆盖过滤的变异测试同样误报高**（实测在 13 个目标 / 123 用例中，无单用例覆盖过滤的 `ZERO_KILL` 误报率高达 **50.0%**，集中于多模块测试采样漏覆盖与原生加密库内部校验）。
   - **推荐流水线**：
     - **Stage 1（零 Token 全仓确定性初筛，实测 6.28s 扫完全仓）**：生产可达性死导出图分析 + AST/`ast-grep` 测试异味 + Git 历史 `fix:` 溯源打标（护城河保护盾）。
     - **Stage 2（定向、单用例覆盖过滤的变异击杀矩阵，仅跑于候选/PR 变更行）**：跳过日志/类型等贫瘠节点（Arid Nodes），计算每个用例的 `uniqueKills`（独占击杀数）；**`uniqueKills > 0` 一票否决禁止删除**；`totalKills === 0` 且覆盖了可变异逻辑行的标记为惰性/伪有效候选；`killed(t2) ⊆ killed(t1)` 标记为合并候选。
     - **Stage 3（证据锚定的跨模型语义裁决）**：将代码 + Stage 1 异味 + Stage 2 击杀矩阵 + Git 溯源一并交给审阅模型，输出四分类裁决——**`REMOVE`（删除）/ `MERGE_REFACTOR`（合并抽 DSL）/ `FIX_TEST`（修复失真断言）/ `KEEP_PROTECTED`（护城河保留）**。在 13 目标实测中，三段漏斗将负对照集（护城河测试）误删率压至 **0%**。

3. **`dugong` 产品级集成路线——零新增配置开关、全部复用现有后台闭环**：
   - **存量持续治理**：接入现有每周园丁巡检（`hub/src/gardener/`，`GARDENER_CHECK_KINDS` 新增第 7 项 `test_hygiene`），零 Token 周扫出趋势与样本，复用现有 `spawn-card` 自动开聚焦清理卡（卡片内跑变异保护门禁后提 PR + `submit_handoff`）。
   - **增量 PR 拦截**：复用现有自动审双通道——确定性 `ast-grep` 规则（C2，`taskAutoReviewRules.ts`，仅报 PR 新增 `+` 行，不扰存量债）+ 跨模型自动审（C1，`taskAutoReviewPrompt.ts`，注入轻量测试静态摘要与测试信噪比清单）+ 可选 Diff 作用域轻量变异探针（复用部署流水线 `reproduceGate` 机制，上限 15 秒，专门拦截「新增测试杀不死任何改动行变异」的伪测试）。
   - **写码源头约束**：在 `AGENTS.md` 与任务交付提示中沉淀 3 条极简行为测试红线，不增加用户配置项。

---

## 二、工业界与学术界成熟方法系统调研与对比

针对「识别并剔除低价值、冗余或 AI 生成的伪有效测试」，工业界、开源生态与软件工程学术界主要沉淀出 **5 类方法论**，各有明确边界：

| 方法族 | 代表理论 / 工具 / 工业实践 | 核心原理 | 检出能力 | 误删风险（精确率） | 回归保护底线 | 耗时与算力/Token 成本 | 跨语言/跨仓通用性 |
|---|---|---|---|---|---|---|---|
| **1. 静态 AST 异味与生产可达性图分析** | `tsDetect` / `PyNose`、`ast-grep`、`knip --production`、测试异味目录（Change-Detector / 断言轮盘 / 过度 Mock） | 解析测试 AST 查结构异味；以生产入口建依赖图，识别「仅被测试引用」的僵尸生产导出（Dead-Code Life-Support） | 高效检出死导出保活、零断言、未断言 spy、CSS 钉死、硬编码版本号、碎片化与睡眠；**查不出语义重复与逻辑 tautology** | 死导出/硬编码/零断言精确率高（>85%）；但弱断言/高 Mock 数单独使用误报高 | 无法直接度量用例真实捉虫能力 | **极低**：0 Token，全仓秒级（本仓实测 **6.28s**） | AST 规则（`ast-grep`）天然多语言；死导出图需按语言适配（TS/JS 用 TS Compiler/`knip`，Py/Go 另有工具） |
| **2. 覆盖率包含度约简（TSM）** | Harrold-Gupta-Soffa（HGS）、GRE、ILP 集合覆盖约简 | 若用例 $T_2$ 覆盖的行/分支集是 $T_1$ 的子集，则视为冗余并剔除 | 仅能发现完全无新增行覆盖的用例 | **误删风险极高**：大量实证表明纯覆盖约简会导致 10%–50% 缺陷检出能力流失（同行不同输入/边界/竞态） | **差**：工业界大规模单仓（如 PTS 预测性测试选择、THEO 动态跳过）普遍**放弃**基于覆盖率的永久删测，改用动态选测 | 低–中：需按单用例采集覆盖率（V8 / Bun coverage） | 高（主流语言均有 lcov/v8 覆盖率） |
| **3. 变异测试与变异包含度** | Stryker（`--incremental` + `perTest`）、PITest、Petrović 等人（TSE 2022 Diff 作用域变异 + Arid Nodes 过滤）、MuTAP / ACH 变异引导加固 | 在生产代码注入非贫瘠逻辑变异（条件反转/边界偏移/返回篡改），构造单用例×变异击杀矩阵 $K(t,m)$，识别零击杀（`totalKills=0`）与严格被包含（`killed(t2)⊆killed(t1)`）用例 | **最诚实的断言效力度量**：直接揭穿覆盖率虚高、mock 回声、同分支重复、跨文件重复测试 | **高（前提：必须做单用例覆盖过滤 + 排除原生库/安全契约）**；无覆盖过滤时多模块测试易误报 | **最强**：`uniqueKills(t) > 0` 提供数学级防误删护栏 | 全仓运行极贵（$O(|M|\times|T|)$）；**Diff/候选作用域 + 单用例覆盖过滤后可控**（Bun 约 40ms/变异，Vitest 需常驻进程避免冷启动） | 概念完全跨语言；执行器按生态适配（TS/JS、Python、Java、Go 均有成熟变异器） |
| **4. 历史演化与成本-收益评分** | 测试变更比（Change-Detector Ratio）、缺陷捕获溯源（`fix:` / Issue 关联 / `reproduceGate` 失败→通过证明）、Flaky & 耗时画像 | 挖掘 Git 与 CI 历史：高频随重构修改却从未捕获缺陷的测试风险高；由线上修复提交诞生且通过红→绿复现门禁的测试赋予高保护权重 | 擅长发现长期维护税重、只添乱不捉虫的高频变更热点（如本仓设置页与迁移测试） | **不可单独判删**（「从未失败」的护城河测试往往在数月后挡住致命回归），仅宜作为优先级排序与**保护盾** | **极佳（正向保护机制）**：显著降低删错真实线上回归用例的风险 | **极低**：纯 `git log` 分析（本仓实测 < 1s），0 Token | **极高**：100% 语言无关、仓库无关 |
| **5. LLM 语义审计与代理重构** | LLM-as-a-Judge、测试重构闭环、规范优先测试生成（Spec-First） | 阅读测试与被测代码，识别语义重复、测试实现细节、断言与标题背离、区分「删除」与「合并抽 DSL」 | **唯一能区分「删除 vs 抽 DSL 合并 vs 修失真断言」的方法**；能识别等价变异与业务契约 | 单独盲扫全仓易产生幻觉、漏看跨文件依赖、给出危险删测建议；**锚定 Stage 1+2 证据后精确率极高** | 依赖上下文完整性，必须受 Stage 2 `uniqueKills` 约束 | 盲扫全仓极贵（22 万行测试需千万级 Token）；**仅审漏斗候选或 PR Diff 时成本极低** | **极高**：天然跨语言、跨框架 |
| **★ 推荐：三段式混合漏斗（1→2→3 + 4 保护盾）** | 静态图分析 + Diff/候选定向变异矩阵 + 证据锚定语义裁决 + Git 保护盾 | Stage 1 秒级圈定高疑候选与保护盾 → Stage 2 对候选做覆盖过滤变异击杀校验 → Stage 3 结合全部证据做四分类裁决 | **全谱覆盖**：死代码、假断言、冗余用例、结构膨胀、失真用例一网打尽 | **极低**（本仓实测负对照误删率 **0%**） | **强**：`uniqueKills > 0` + `fix:` 护城河双保险 | **高性价比**：90% 文件在 0-Token 阶段过滤，变异与 LLM 仅作用在极小候选集或 PR 增量 | **高**：规则/Git/语义层跨语言通用，语言适配层仅占薄封装 |

---

## 三、`dugong` 真实测试集抽样诊断（基线 `93ceef16`）

### 3.1 仓库客观画像与 CI 瓶颈实测

对全仓 **867 个测试文件（221,280 行、8,870 个测试）** 做静态普查与测试运行基准测试，得出以下客观事实：

- **体量极度长尾集中**：
  - `>= 2,000` 行：**9 个文件**占 **31,222 行（14.1%）**；
  - `>= 1,000` 行：**34 个文件**占 **66,035 行（29.8%）**；
  - `>= 500` 行：**96 个文件**占 **109,034 行（49.3%）**；
  - `<= 45` 行碎片小文件：**133 个文件**（大量 1-PR-1-file 或复制模板测试）。
- **只增不减的演化趋势**：近 200 次提交中，测试代码新增 **64,697 行**、删除仅 **4,011 行**（增删比 **16:1**），新增代码占比 **38.5%**。
- **全仓单测耗时基线（本机实测）**：

| 包 | 运行器 | 文件数 | 用例数 | 墙钟耗时 | 用户态 CPU 耗时 | 关键瓶颈诊断 |
|---|---|---:|---:|---:|---:|---|
| `shared/` | `bun test` | 33 | 388 | 1.40s | 0.64s | 极快 |
| `relay/` | `bun test` | 5 | 80 | 0.45s | 0.20s | 极快 |
| `hub/` | `bun test` | 205 | 2,158 | 30.97s | 43.46s | 38 份独立 SQLite 迁移测试各自建库跑全量 57 版迁移 |
| `cli/` | `vitest` | 276 | 3,295 | 43.75s | 2m 27s | **61.5%** 耗时为转译+导入（254s / 424s）；`globalSetup` 每次跑单测都拉起真实 Hub 进程 |
| `web/` | `vitest` (jsdom) | 332 | 3,499 | 27.38s | **9m 51s** | **89.0%（797s / 896s）** 为每文件 jsdom 启动+转译+setup+导入开销，实际测试体仅 **98.9s（11.0%）** |

### 3.2 抽样设计与真实模式分类

为避免只看异常文件导致偏差，本次诊断采用 **「双轨抽样」**：
1. **无偏随机分层样本（18 文件 / 3,354 行）**：确定性种子按 `cli(5) / hub(5) / web(6) / shared(2)` 抽取，逐文件对照源码审阅；
2. **定向深度样本（21 文件 / ~26,200 行）**：覆盖超大文件（Top 巨无霸）、高 Mock 文件、弱断言/CSS 断言文件、极小文件与跨文件重复簇。

归纳出本仓 AI 生成低价值/膨胀测试的 **8 类真实模式**（每类均附具体代码证据）：

| 编号 | 真实模式 | 全仓规模信号 | 代表性代码证据（文件与行号） | 建议处置 |
|---|---|---|---|---|
| **P1** | **死代码保活测试（Dead-Code Life-Support）** | 全仓检出 **4 个整文件彻底无生产调用的死源码+测试（2,384 行）**，以及 **51 个生产文件含仅测试引用的废弃导出** | - `cli/src/agent/runAgentPty.ts`（614L）+ `cli/src/agent/__tests__/runAgentPty.test.ts`（954L、63 mock）：全仓零生产引用<br>- `cli/src/agent/runners/runAgentSession.ts`（231L）+ `runAgentSession.test.ts`（190L）：零生产引用<br>- `cli/src/codex/utils/appServerWrappedEvents.ts`（175L）+ 测试（132L）：零生产引用<br>- `web/src/hooks/useNarrowViewport.ts`（31L）+ 测试（57L）：零生产引用<br>- `web/src/components/Tasks/TaskSwitcher.tsx:70`（`groupTasksForSwitcher`）与 `StatusBar.tsx:204`（`shouldShowCodexFastBadge`）：死导出仅被测试调用 | **直接删除**（连同死导出/死文件一起清理，注意人工排掉 `envelope.ts:decryptEnvelope` 类跨端对称校验辅助函数） |
| **P2** | **静态常量表镜像与数学重言式（Tautology）** | 集中于 `shared/` 与 `web/src/hooks/` 偏好封装 | - `shared/src/models.test.ts:51-67`：对 `CLAUDE_MODEL_PRESETS = Object.keys(CLAUDE_MODEL_LABELS)` 遍历断言 `CLAUDE_MODEL_LABELS[k]` 已定义（100% 数学重言式 + TypeScript 已静态检查）<br>- `shared/src/effort.test.ts`（14L）：被测文件 `effort.ts` 仅 12 行纯常量字典，0 行可执行分支<br>- `shared/src/flavors.test.ts`（154L，测试长度是源码 2.1×）：22 个用例逐一复读 11 个 flavor 静态能力表<br>- `web/src/hooks/useSessionListStatusMode.test.ts`、`useComposerEnterBehavior.test.ts`、`useTerminalToolDisplayMode.test.ts`（各 32L 逐字复制模板） | **直接删除**纯常量镜像与重言式；保留跨表不变量与解析启发式（如 `getClaudeContextWindowTokens`） |
| **P3** | **过度 Mock 与自测 Mock 回声（Mock-Echo）** | 34 个文件含 `>= 5` 个 `vi.mock`，8 个文件 `>= 10` 个；最高 `NewSession/index.test.tsx` 达 **30 个 `vi.mock`** | - `web/src/routes/settings/index.test.tsx`（509L、20 个 `vi.mock`、Git 历史 **7 次提交 0 次 `fix:`**）：L237 把 `VoicePersonaControls` mock 成 `<div>Persona controls</div>`，L480 断言 `getByText('Persona controls')`——典型测自己造的 mock<br>- `cli/src/cursor/cursorAcpRemoteLauncher.test.ts:590-597`：断言的 `harness.backendArgs` 由文件顶部自身 `vi.mock` 硬编码拼装 | **删除**纯回声用例；将重 mock UI 巨文件收口为少量核心行为集成测试 |
| **P4** | **Tailwind CSS 类名与 DOM 链钉死（Change-Detector）** | 全仓检出 **20 处 CSS 类名断言（12 文件）**、3 处 `parentElement.parentElement` | - `web/src/components/SessionList.directory-action.test.tsx:98-135`：断言 `bg-[var(--app-bg)]`、`parentElement.parentElement` 不含 `pt-1`<br>- `web/src/components/Tasks/TaskSwitcher.test.tsx:375-410, 574-587, 883-901`：仅测 `border-current`、`opacity-90`、`text-[var(--app-accent)]`<br>- `web/src/components/AssistantChat/StatusBar.popover.test.tsx:47-60`：断言 `top-px`、`sm:top-0.5` 与跨多个 `<span>` 拼接的裸 `textContent`<br>- `web/src/components/SessionDialogTitleAlignment.test.tsx:19-26`：整文件以 `pr-0`/`px-10`/`top-3`/`h-8` 校验对齐 | **删除**纯样式测试；从行为测试中剥离 Tailwind 类名断言，保留语义/可访问性契约（`role`/`aria-*`） |
| **P5** | **空壳包装与跨层重复测纯函数** | 多个简单展示组件与纯工具的 UI 重复测试 | - `web/src/components/AssistantChat/ScratchlistMigrationBanner.test.tsx`（61L）：为单行 `if (migrationStatus !== 'completed') return null` 写了 5 个渲染测试并硬编码英文文案<br>- `web/src/components/ToolCard/toolDetailDuration.test.tsx`（137L）：用 6 个完整 React 渲染用例重复测 `toolDuration.test.ts`（123L）已穷举的纯函数分支 | **删除**空壳组件测试；UI 层仅留 2–3 个胶水接线用例 |
| **P6** | **失真/空转/名不副实的伪有效测试（False Confidence）** | 全仓检出 **16 个零断言用例** + 多个未断言 spy / 错角色 / 无效复现 | - `cli/src/opencode/utils/opencodeBackend.test.ts:26-36`：「releases the port so it can be reused」仅连调两次 `allocateFreePort` 断言都是数字，哪怕泄露 socket 也会因 OS 分配新端口而绿灯<br>- `cli/src/cursor/cursorAcpRemoteLauncher.test.ts:1436-1488`：标题宣称验证 `keepAlive` 推送，声明 `const keepAlive = vi.fn()` 后**通篇未断言一次**<br>- `web/src/components/Tasks/TaskSwitcher.test.tsx:669`：弹窗角色是 `dialog`，关闭后却断言 `queryByRole('complementary')` 为空（永远通过）<br>- `cli/src/agent/AgentPtyManager.test.ts:169-185`：3 个零 `expect()` 用例，仅写 `// No error should be thrown` | **修复断言或删除**（比无意义测试更危险，会制造虚假安全感） |
| **P7** | **超大文件复制粘贴与缺少测试 DSL（结构性膨胀主因）** | Top 34 巨文件占全仓测试 30%（6.6 万行）；`makeSession`/`createSession`/`makeTask`/`createApp` 在 16–28 个文件中反复手写 | - `cli/src/agy/agyReactiveWakeup.test.ts`（5,697L）：前半部 L767–4763 无 DSL 平均 **117 行/用例**（137 处裸 `JSON.stringify`），后半部用 `startLive()`/`wakeup()` 降至 **32 行/用例**（压缩 **3.7×**）<br>- `hub/src/sync/sessionModel.test.ts`（4,763L）：重复 `new Store(':memory:')` 115 次、`new SyncEngine(` 60 次，且 L2253 与 L2173 几乎逐字重复<br>- `cli/src/cursor/cursorAcpRemoteLauncher.test.ts`（1,767L）：22/48 个用例绕开文件内已有 `makeSession()`，复制 25 行 mock 字面量（多出 ~550 行与 ~130 个 `vi.fn()`）<br>- `web/src/components/Tasks/TaskHandoffBanner.test.tsx:957-1242`：3 组共 282 行用例仅因 `rejected`/`superseded` 同走 `!== null` 分支而整段复制 | **保留逻辑、重构合并**：统一文件内测试 DSL、用 `it.each` 折叠同分支与多 flavor 表，并删掉已确认的逐字重复用例（如 `sessionModel:2253`、`agyReactiveWakeup:5293`、`cursorAcpRemoteLauncher:1325,1490`） |
| **P8** | **跨 PR 碎片化拆文件 & 迁移测试硬编码版本号** | 9 组同模块拆出 3–6 个测试文件；38 份 `migration-v*.test.ts`（4,661L）中 **28 份硬编码 `.toBe(57)`** | - `HappyComposer` 被拆成 6 份测试文件（1,486L）、`SessionList` 拆成 3 份（2,021L，重复 3 遍 `makeSession`）、`shared/src/schemas` 拆成 5 份（含 15–27 行纯字段复读文件 `schemas.clear/goal/metadata.test.ts`）<br>- `hub/src/store/migration-v13..v46.test.ts` 每次 schema 升级触发 20+ 个老文件各改 1 行（全仓提交频次最高的 19 个测试文件**全部**是老迁移测试，各改 17–24 次） | **合并碎片文件**（显著降 `web/` 89% jsdom 启动开销）；老迁移测试统一改为断言 `SCHEMA_VERSION` 并归并到单一迁移测试集 |

> **顺手发现的 2 处真实代码/测试缺陷（供后续修复）**：
> 1. `cli/src/modules/common/handlers/files.ts:94,109,120`：`readFile` 正确做了 `resolve(workingDirectory, data.path)`，但 `writeFile` 遗漏解析直接使用原始 `data.path`（相对路径会写到 `process.cwd()`）。
> 2. `cli/src/agy/agyReactiveWakeup.test.ts:4784-4790`：`startLive()` 直接篡改 `AcpSdkBackend` 静态常量却仅在 `h.finish()` 恢复（无 `try/finally` 或 `afterEach`），前序断言失败会污染后续用例。

### 3.3 必留红线：看似啰嗦/重 Mock 但兜住过真实线上回归的「护城河测试」

抽样同时明确了**绝对不能按行数或 Mock 数误杀**的 6 类高价值测试特征（全仓 Git 历史中有 **169 个测试文件（19.5%）** 直接关联过 `fix:` 回归修复提交）：

| 典型文件 | 表面「嫌疑」 | 真实兜底价值（必须保留） |
|---|---|---|
| `web/src/lib/message-window-store.test.ts`（2,103L，**7 次 `fix:` 提交**） | 体积巨大、43 个 mock | 保护 SSE/REST 游标竞态、epoch 重置失效、配额溢出 `QuotaExceededError` 降级、跳号缺口自愈等核心状态机不变量（刚刚在 `93ceef16` 兜底） |
| `cli/src/agy/agyReactiveWakeup.test.ts`（5,697L）核心集成场景 | 仓库最大测试文件、含 `fs.watch` 与异步模拟 | 保护同名后台命令逆序完成不串输出、跨回合 planner 行去重、Stop 竞态与防 FIFO 错配——**只应抽 DSL 瘦身，严禁删场景** |
| `cli/src/agy/agyAcpRemoteLauncher.bugfix.test.ts`（175L，52 mock 计数） | 看似高 mock | 实为干净构造函数注入（0 个 `vi.mock`），L41–68 保护 **bwrap 沙箱准备失败时 fail-closed 绝不裸奔启动 agent**（安全红线） |
| `cli/src/cursor/runCursor.test.ts`（158L，8 个 `vi.mock`） | 96 行 mock 仅撑 2 个用例 | 两条均兜底真实回归：异常退出不被 `finally` 覆写为 `completed`、启动期模型重映射后后续回合不携带旧模型 |
| `web/src/lib/attachmentRemoval.test.ts`（82L，88% `toHaveBeenCalled`） | 高调用断言比 | 保护慢网络删除时不阻塞 UI 移除芯片、后台删除失败不抛未捕获异常、上传中途取消清理服务端孤儿文件 |
| `hub/src/push-ios/envelope.test.ts`（124L）、`hub/src/socket/guardListeners.test.ts`（48L）、`cli/src/claude/assistantRole.test.ts`（27L）、`shared/src/settingsFileLock.test.ts`（99L） | 有的仅 27 行极小文件、有的含 test-only 导出 `decryptEnvelope` | 分别守护 iOS 端跨平台 AES-256-GCM 黄金向量、Socket 监听器防进程崩溃、提示词注入围栏逃逸（`</task-context>`）、真实多并发文件锁原子性 |

---

## 四、小范围实测验证（只读原型，不改仓库）

为客观验证推荐的「三段式漏斗」在 `dugong` 上的真实效果、耗时与误报率，我们在隔离沙箱中直接运行了原型流水线：

### 4.1 Stage 1 全仓确定性静态与可达性扫描实测

- **范围**：全仓 `cli/ hub/ web/ shared/ relay/` 共 **1,274 个生产文件 + 851 个测试文件（8,737 个用例）**。
- **耗时与 Token**：**6.28 秒**，**0 Token**。
- **实测检出**：
  - 排除 `*ForTests`/`_*`/`/test/` 后，检出 **72 个仅测试引用的生产导出（分布在 51 个生产文件）**，人工复核确认 **4 个整文件彻底死代码（2,384 行 prod+test）** 及多处死导出（如 `groupTasksForSwitcher`、`shouldShowCodexFastBadge`）；误报来源主要是对称测试辅助（如 `decryptEnvelope`）和公共包导出。
  - 检出 **28 份硬编码 schema 版本 `57` 的迁移测试**（精确率 **100%**）。
  - 检出 **16 个零断言测试**、**20 处 CSS 类名钉死（12 文件）**、**12 处未断言 spy 候选**（自动命中人工审计发现的 `cursorAcpRemoteLauncher.test.ts:1442` 失真 `keepAlive` 用例！）、**51 处裸 `setTimeout` 睡眠（18 文件）**、**9 组碎片化多文件测试簇**。
  - **暴露的 Stage 1 误报教训**：`weak-assertions-only`（29 处命中）在前端 Testing Library 的 `expect(screen.getByText(...)).toBeTruthy()` 上误报偏高（因 `getByText` 本身已做强存在性断言），规则落地时必须豁免 `getBy*`/`findBy*` 查询。

### 4.2 Stage 2 单用例变异击杀矩阵实测（13 目标 / 14 测试文件 / 123 个用例）

在独立 `git worktree` 沙箱中对跨越 4 个包（`shared/ hub/ cli/ web/`）与 2 种运行器（`bun:test` + `vitest`）的 **13 组对照目标**（包含已知低价值正对照、混合文件、跨文件包含对照、以及 4 组护城河负对照）跑完 AST 非贫瘠变异与单用例击杀矩阵（6 路并行总墙钟 **127.1s**，0 Token，共评估 **164 个有效变异**）：

| 验证目标 | 角色 | 运行器 | 耗时 | 用例数 | 有效变异 | 变异得分 | `ZERO_KILL` | `STRICTLY_SUBSUMED` | `PROTECTED_UNIQUE` | 核心实测发现 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `shared/effort.test.ts` | 正对照 | bun | 5.9s | 2 | **0** | N/A | **2** | 0 | **0** | 生产文件 0 可变异逻辑，数学证明纯常量复读 |
| `shared/flavors.test.ts` | 正对照 | bun | 6.9s | 22 | 18 | 55.6% | 1 | **17** | **0** | 22 个用例 **0 个独占击杀**，纯静态映射镜像 |
| `shared/models.test.ts` | 混合 | bun | 9.4s | 13 | 28 | 75.0% | **4** | 2 | **7** | **100% 精准分离**：3 个重言式全为 `ZERO_KILL`，3 个上下文窗口启发式全为 `PROTECTED_UNIQUE`（独杀 3–5 变异） |
| `web/useSessionListStatusMode.test.ts` | 正对照 | vitest | 22.3s | 3 | 16 | **31.3%** | **1** | 1 | 1 | 精准标出静态 options 数组为 `ZERO_KILL`，且暴露 hook 主体 11 个变异存活 |
| `web/ScratchlistMigrationBanner.test.tsx` | 正对照 | vitest | 9.7s | 5 | 4 | 75.0% | 0 | **5** | **0** | 全组件仅 4 个变异，5 个用例 **0 独占击杀** |
| `web/AgentFlavorIcon.test.tsx` | 正对照 | vitest | 28.5s | 21 | 12 | 100% | **2** | **16** | 3 | 标出 `className`/`aria-hidden` 为 `ZERO_KILL`，10 个品牌循环 + 重复 `copilot` + 5 个 fallback 全被包含 |
| `web/toolDuration.ts`（跨文件双测） | 跨文件对照 | vitest | 114.2s | 22 | 17 | 88.2% | 2 | **16** | **3** | `toolDetailDuration.test.tsx` **9 个用例 0 独占击杀**（7 被 `toolDuration.test.ts` 严格包含、2 测 JSX 接线）；`toolDuration.test.ts` 独杀 3 关键边界 |
| `cli/effort.test.ts` | 正对照 | vitest | 27.4s | 3 | 6 | **100%** | 0 | 1 | 2 | **关键反例**：4 行极简函数极易拿 100% 变异分，证明变异分只测断言强弱、不测业务复杂度 |
| `cli/opencodeBackend.test.ts` | 混合 | vitest | 50.5s | 4 | 14 | 71.4% | 0 | **2** | 2 | 两个 `allocateFreePort` 用例击杀集合完全相同（`SUBSUMED`），且 `skip-close` 靠句柄泄漏超时暴露而非测试断言本身 |
| `shared/settingsFileLock.test.ts` | **负对照** | bun | 5.9s | 4 | 4 | 75.0% | **0** | 3 | 1 | 0 误标 `ZERO_KILL` |
| `hub/guardListeners.test.ts` | **负对照** | bun | 2.7s | 3 | 5 | 60.0% | 1* | 1 | 1 | 1 误报*：未内置 `...args` 参数透传变异算子 |
| `hub/push-ios/envelope.test.ts` | **负对照** | bun | 7.9s | 14 | 24 | 91.7% | 3* | 7 | 4 | 3 误报*：篡改密文/tag/错密钥由 Node 原生 `crypto` 内部校验，非 TS AST 可变异行 |
| `web/attachmentRemoval.test.ts` | **负对照** | vitest | 46.7s | 7 | 16 | 12.5% | 6* | 0 | 1 | 6 误报*：均匀采样 400 行 `attachmentAdapter.ts` 未做单用例覆盖过滤且未变异第二被测文件 `scratchlistAttachmentAdapter.ts` |

### 4.3 量化精确率与工程耗时结论

1. **三段漏斗精确率演进（基于上述 123 个用例人工全量复核）**：
   - **裸 Stage 2（无单用例覆盖过滤的 `ZERO_KILL`）**：22 个告警中 11 真阳性 / 11 假阳性 → **误报率 50.0%**（主因：缺覆盖过滤导致 `attachmentRemoval` 占 6 误报，原生加密库校验占 3 误报）。
   - **加入单用例覆盖约束（仅当用例实际覆盖 `>= 1` 个被评估变异时才允许判 `ZERO_KILL`）**：立即消除 7 个误报 → 15 个告警中 11 真阳性 / 4 假阳性 → **误报率降至 26.7%**。
   - **叠加 Stage 1 信号 + Git/安全护城河保护盾 + Stage 3 证据锚定语义裁决**：过滤掉 `envelope.ts`（原生加密契约）与 `guardListeners.ts`（透传算子盲区）后 → **11 真阳性 / 0 假阳性（负对照护城河误删率 0%）**。
2. **成本与性能关键工程结论**：
   - **`bun:test` 极适合定向变异**：单变异仅 **35–60ms**，20 个变异 1 秒内完成。
   - **`vitest` 严禁每变异冷启动进程**：实测 `cli/effort.test.ts` 每次冷启动被 `cli/src/test/globalSetup.ts` 拉起真实 Hub 进程，单变异耗 **2.65s**；生产集成必须采用 **Mutant Switching（单次注入全局开关环境变量 + 常驻 worker，类似 Stryker）** 或仅对 PR Diff 跑 **≤ 10 个定向变异**，可将 Vitest 单文件变异压至 **3–8 秒**。

---

## 五、面向 `dugong` 的产品级通用集成设计

### 5.1 核心产品原则

- **后台透明运转、零用户配置负担**：不新增设置页表单、不新增环境变量开关要求用户理解「变异测试」或「异味阈值」；所有能力挂载到 `dugong` 已有的自动审（C1/C2）、每周园丁（F11）与交付单（Handoff）闭环中。
- **增量止血优先于存量爆破**：先关掉持续产垃圾测试的水龙头（源头提示 + PR 自动审），再通过园丁周巡检分批安全消化存量债。
- **宁可合并瘦身、绝不盲目自动删测**：机器只做「打回增量伪测试」和「开出带证据的清理卡片」；存量清理卡片必须经变异保护盾 + 全量测试绿灯 + 人类一键接受交付单才能合并。
- **跨语言/跨仓库通用**：核心框架（Git 溯源保护、`ast-grep` 规则驱动、PR Diff 统计、Gardener 报告模型、跨模型语义审阅）完全语言无关；语言特化能力（死导出图、单用例变异器）作为可插拔 Adapter，按仓库文件特征自动探测、无配置静默降级跳过。

### 5.2 端到端闭环架构

```mermaid
flowchart LR
    subgraph Source["1. 写码期（增量源头防堆积）"]
        A["AGENTS.md / 任务系统指令\n3条极简行为测试红线"]
    end

    subgraph PRGate["2. PR 自动审（增量实时拦截，复用 C1+C2）"]
        B1["C2 确定性 ast-grep\n仅扫 PR 新增 + 行"]
        B2["轻量测试 Diff 画像\n死导出 / mock增量 / 碎片提醒"]
        B3["可选 Diff 轻量变异探针\n<=15s，防 ZERO_KILL 伪测试"]
        B4["C1 跨模型自动审\n结合 B1~B3 证据裁决"]
        B1 & B2 & B3 --> B4
        B4 -->|major 打回返工| Agent["原会话自动精简/修复"]
        B4 -->|minor 展示| Handoff["会话顶部交付单"]
    end

    subgraph Gardener["3. 每周园丁（存量持续治理，复用 F11）"]
        G1["scanner.ts 新增第 7 项\ntest_hygiene（0 Token）"]
        G2["趋势对比 new / persisting / resolved\n展示在 /console/gardener"]
        G3["一键/自动开聚焦清理卡\n[Gardener] 测试治理"]
        G4["卡片 worktree 内执行\n变异护盾(uniqueKills>0禁删) + 合并/删死测试"]
        G1 --> G2 --> G3 --> G4 --> Handoff
    end
```

### 5.3 四大低耦合集成点（对应现有精确模块）

#### 集成点 A：PR 确定性规则拦截（复用 `hub/src/sync/taskAutoReviewRules.ts` + `rules/ast-grep/`）
- **改动面极小**：`taskAutoReviewRules.ts` 已经实现「仅对 PR 改动文件运行 `ast-grep`、仅上报与 Diff `+` 行相交的命中、`error→major` 打回、`warning→minor` 展示」。
- **直接新增测试专用规则集**（作用范围限定 `**/*.test.{ts,tsx}` / `**/*.spec.{ts,tsx}`，零误伤业务代码与存量旧债）：
  - `test-no-zero-expect`（`error`→`major`，排除调用 `expect*`/`assert*` 本地辅助函数与 `.todo`）；
  - `test-no-object-keys-tautology`（`error`→`major`，拦截遍历 `Object.keys` 产物断言原表已定义）；
  - `test-no-hardcoded-schema-version`（`error`→`major`，迁移测试禁止硬编码数字版本，强制用 `SCHEMA_VERSION`）；
  - `test-no-css-class-pinning`（`warning`→`minor`，拦截 Tailwind 视觉类与 `parentElement.parentElement` 钉死）；
  - `test-no-raw-wallclock-sleep`（`warning`→`minor`，提示改用 fake timers / 事件等待）。
- **收益**：`taskAutoReviewRules.ts` 与 `.github/workflows/ast-grep.yml` **一行调度代码都不用改**，加规则 YAML + 规则单测即可同时生效于 PR 自动审与 GitHub CI。

#### 集成点 B：跨模型自动审增强（复用 `hub/src/sync/taskAutoReviewPrompt.ts` + `taskAutoReview.ts`）
- **规则审 + 语义审联动**：在 `TaskAutoReviewService.review()` 调用跨模型审阅前，先用纯确定性静态分析生成一段 ≤ 300 字符的 **`Test Diff Summary`**（例如：`新增测试 +420 行 / 生产 +60 行；新增 vi.mock 7 处；疑似仅测试引用的新导出：fooHelper；疑似未断言 spy：keepAlive`），注入 `buildAutoReviewPrompt` 上下文。
- **提示词增补一条高信噪比审查准则**（仅在 PR 含测试文件变更时生效）：
  - 重点审查「新增测试是否实质验证了行为契约」：若发现纯常量镜像、测试自身 mock 返回值、未断言 spy、同分支整段复制、或为已单测纯函数重复写多套渲染测试，作为 `minor`（重度失真或纯死代码测试为 `major`）输出具体精简/合并建议。
- **可选增量变异探针（第二期按需开启）**：在 `TaskAutoReviewService` 或交付前校验阶段，仅当 PR 同时改了业务代码与单测且非大型重构时，复用 `hub/src/deploy/run.ts` 中 `reproduceGate` 的隔离沙箱思路，对 PR 新增的 **5–12 个覆盖逻辑行**注入变异（总预算硬限 15s，超时自动降级跳过）。若新增测试对变更行变异的击杀数为 **0**，直接以强证据随自动审打回，彻底堵死「AI 改完代码补了个看似绿灯却测不出任何 bug 的测试」。

#### 集成点 C：存量园丁巡检 `test_hygiene`（复用 `hub/src/gardener/` + `shared/src/gardener.ts`）
- **扩展点**：
  1. `shared/src/gardener.ts:17`：`GARDENER_CHECK_KINDS` 增加 `'test_hygiene'`（无需改数据库表结构——`gardener_reports` 存 JSON 快照！）。
  2. `hub/src/gardener/scanner.ts`：新增第 7 项零 Token 检查 `scanTestHygiene(workdir)`，按以下 4 类高置信度维度汇总为结构化 `RawGardenerFinding`（复用现有周趋势 `new`/`persisting`/`resolved` 对比与防重复开卡机制）：
     - `test_hygiene:dead-exports`：仅被测试引用的废弃生产文件/导出（过滤 `*ForTests`/测试辅助）；
     - `test_hygiene:fragmented-suites`：同模块拆出 `>= 3` 份碎片测试文件且高重复 setup；
     - `test_hygiene:bloated-dsl-candidates`：超大测试文件且平均单用例行数过长/高度重复 boilerplate；
     - `test_hygiene:smell-hotspots`：结合 `ast-grep` 测试规则与硬编码迁移版本、裸睡眠热点。
  3. `hub/src/gardener/service.ts`：在 `buildGardenerCleanupPrompt` 为 `test_hygiene` 卡片提供专用清理工作流提示（**强制声明护城河红线**：先识别 `fix:` 溯源与运行定向变异验证，`uniqueKills > 0` 禁止删除、只允许抽 DSL/合并；每个清理 PR 控制在单模块 ≤ 800 行变动，附测试前后对比证据提交 `submit_handoff`）。
  4. `web/src/routes/console/gardener.tsx:146`：仅在 `localizeFindingTitle` 增加 4 行中英文标题映射，**零新增页面、零新增配置项**。
- **跨仓库通用 Adapter 设计**：`scanTestHygiene` 内部按仓库文件自动探测：
  - 通用层（所有语言）：Git 溯源热力、文件体积/碎片化、`ast-grep`（若仓库有规则）；
  - TS/JS Adapter（检测到 `package.json` + `tsconfig.json`）：TS AST 死导出图 + `vitest`/`bun:test` 结构异味；
  - 后续可扩展 Python Adapter（`pytest` + AST）、Go/Java Adapter，零配置自动降级。

#### 集成点 D：源头防堆积规范与信任度量闭环
- **`AGENTS.md`（及通用任务提示）**：将现有「Write necessary tests ONLY.」具体化为 3 条可操作准则：
  1. 测公共行为与状态不变量，不镜像静态常量表/CSS 类名/内部实现调用序；
  2. 不新建单 PR 碎片测试文件，优先追加到对应模块测试文件并复用既有工厂函数/DSL；
  3. 仅导出生产代码真正消费的符号，禁止为凑单测随意 `export` 内部函数（确需暴露的测试钩子统一以 `ForTests` 命名）。
- **信任面板自然承接（`hub/src/trust/metrics.ts`）**：自动审的测试类 `ast-grep` 拦截与清理卡接受率天然进入现有 `autoReviews` 与 `handoffs` 统计，不额外建表。

---

## 六、本仓存量治理分批落地路线图（待确认后启动）

若负责人批准，建议按 **「先止血 → 先低风险高收益 → 再巨文件重构 → 最后接产品能力」** 4 个小 PR 节奏推进（严格遵守单 PR ≤ 2,000 行、每次 `bun typecheck && bun run test` 全绿）：

| 批次 | 内容 | 预计净减代码 / 收益 | 风险等级 |
|---|---|---|---|
| **Batch 1（增量止血 + `dugong` 底座）** | ① 落地测试专用 `ast-grep` 规则（自动进入 C2 自动审 + CI）<br>② `TaskAutoReviewService` 注入轻量 `Test Diff Summary` 与测试信噪比提示<br>③ 落地 Gardener 第 7 项 `test_hygiene`（零 Token 扫描 + 清理卡模板） | 彻底止住新 PR 继续堆积死代码/零断言/样式钉死/硬编码版本 | **极低**（纯新增只读检查，不删存量） |
| **Batch 2（高置信零风险存量清理）** | ① 清理已证实的 **4 个整文件死源码 + 死测试（2,384 行）** 及高置信死导出测试<br>② 28 份迁移测试统一替换硬编码 `57` → `SCHEMA_VERSION`（终结每次升版 28 文件噪音 churn）<br>③ 删除已变异验证的纯常量镜像、空壳组件与修复 3 处已发现的失真断言/prod `writeFile` 路径 bug | 净减 **~3,500–5,000 行** + 消除全仓 #1 变更噪音源 + 修真实 bug | **极低**（100% 确定性证据） |
| **Batch 3（碎片合并 + `web/` CI 提速）** | 合并 `SessionList`（3→1）、`HappyComposer`（6→1~2）、`shared/src/schemas.*`（5→1）及 12 份 30 行 `use*Preference` 模板测试，剥离纯 Tailwind 样式测试 | 净减 **~3,000–4,500 行** + 明显降低 `web/` 89% jsdom 启动开销 | **低**（行为等价合并） |
| **Batch 4（超大文件 DSL 瘦身，按模块逐个推进）** | 依托 Gardener 自动开卡 + 变异护盾，分 PR 重构 `agyReactiveWakeup.test.ts`（预计 5.7k→2.5k）、`sessionModel.test.ts`（4.8k→2.8k）、`cursorAcpRemoteLauncher.test.ts`（1.8k→1.1k）、`TaskHandoffBanner.test.tsx` 等 Top 10 巨文件 | 净减 **~1.5 万–2.5 万行**，**零回归护城河损失** | **中低**（需逐文件跑变异校验与人工复核交付单） |

---

## 七、需负责人拍板的 4 个关键取舍

1. **增量 PR 拦截的「变异探针」是否纳入一期？**
   - **选项 A（推荐）**：一期先上 **零耗时 C2 `ast-grep` 测试规则 + C1 跨模型测试信噪比审阅 + 静态 `Test Diff Summary`**，把 `Diff 作用域轻量变异探针（≤15s）` 放二期验证稳定性后再全量开启。
   - **选项 B**：一期直接将 Diff 轻量变异探针接入 `TaskAutoReviewService`（拦截力最强，但需在 runner 上解决 Vitest 单进程复用/并发控制，开发周期多 1–2 周）。
2. **PR 自动审对「低价值测试」的打回严格度？**
   - **选项 A（推荐）**：确定性硬伤（零断言、`Object.keys` 重言式、硬编码 schema 版本、引入仅测试调用的死导出）定级 **`major` 自动打回返工**；样式钉死、偏重 mock、碎片化等定级 **`minor` 展示在交付单提醒人类/下次改进**，避免过度返工拖慢迭代。
   - **选项 B**：将过度 mock、样式钉死等也升级为 `major` 自动打回（收敛更快，但返工轮次与 Token 消耗会上升）。
3. **存量清理的推进顺序：先做「工具集成进 `dugong`」还是先做「`dugong` 本仓存量瘦身」？**
   - **选项 A（推荐）**：**先落 Batch 1（增量止血 + Gardener `test_hygiene`）+ Batch 2（死代码与迁移版本号零风险快赢）**，再用刚落地的 Gardener 自动给本仓开 Batch 3/4 清理卡「狗粮自测（dogfooding）」，边清本仓边打磨通用能力。
   - **选项 B**：先人工/脚本一次性集中清理 `dugong` 本仓测试，完结后再抽象产品能力集成进 `dugong`。
4. **38 份历史 SQLite 迁移测试（`hub/src/store/migration-v8..v57.test.ts`，4,661 行）的处理策略？**
   - **选项 A（推荐）**：保留真实数据回填/转换迁移用例（如 v20 用量重索引、v54–v57 近期活跃迁移），统一改用 `SCHEMA_VERSION` 消除 28 文件硬编码 churn，并将早期纯加列/加表迁移测试归并入单一 `migrations.test.ts` 复用临时库（砍掉重复建库开销）。
   - **选项 B**：按 `AGENTS.md`「无历史兼容包袱」原则，直接裁撤已无现网实例的早期版本（如 v8–v30）迁移测试，只保留近期关键迁移。
