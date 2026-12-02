# 上游 HAPI 同步调研（2026-12）

这份文档回答三个问题：上游 [HAPI](https://github.com/tiann/hapi) 从分叉点到现在做了什么，哪些值得、也有办法合进 dugong，按什么顺序合。本次只调研，没有合并或摘取任何提交。数字和判断都对应 2026-12-01 的两边代码：上游 `origin/main` 是 `b95e8d1e`，dugong 是 `521feae1`。

## 结论

- 不做整体合并，按批次挑提交摘。dugong 公开仓库的历史在 2026-11 改写过，和上游没有共同祖先；以分叉点 `f5a86a8d` 为基做一次三方试合并，除 iOS/Android 外有 316 个文件冲突，`docs/divergence.md` 列的冲突热区几乎全在里面。
- `git cherry-pick` 不需要共同祖先：它拿被摘提交的父提交当合并基。把上游拉成一个引用之后，可以直接在本仓库里逐个摘。
- 第一批是安全修复和能直接摘的小修复，一到一天半；之后依次是 hub 稳定性、agy 换用上游的 ACP 实现、Claude 的 Steer 和压缩、runner 回收孤儿进程。全部 A 档加上主要的 B 档，估计 3 到 4 周。

## 数字

| 项目 | 数值 |
|---|---|
| 分叉点 | 上游 `f5a86a8d`（2026-08-23，`v0.28.0-140`，介于 v0.29.0 和 v0.29.1 之间） |
| 上游领先 | 656 个提交，48 位作者，发版 v0.29.1 到 v0.36.7（2026-11-24），之后又有约 40 个提交 |
| 最近两个月的提交 | 10 月以来 515 个，11 月以来 316 个 |
| 上游改动（不含 iOS/Android） | 2108 个文件，+336 175 / -52 856 |
| dugong 相对分叉点（不含 iOS/Android） | 980 个文件，+60 638 / -16 283：新增 365、修改 554、删除 58、改名 3 |
| 三方试合并冲突 | 594 个文件，其中 iOS/Android 以外 316 个 |
| 数据库版本 | 两边共享到 v25；dugong 到 v35，上游到 v37 |
| 合回来的上游提交 | 0。旧 pitwall 历史（`ykz9527/pitwall` 的 `main`）和上游的合并基仍是 `f5a86a8d`，没有一条提交标题和上游相同 |

复现：

```bash
# 上游只加一个引用，不改 remote 配置
git fetch https://github.com/tiann/hapi.git main:refs/remotes/hapi-upstream/main
git rev-list --count f5a86a8d..hapi-upstream/main
git diff --shortstat f5a86a8d HEAD -- . ':!ios' ':!android'
git merge-tree --write-tree --name-only --no-messages \
    --merge-base=f5a86a8d HEAD hapi-upstream/main | tail -n +2 | wc -l
```

## 上游这段时间做了什么

按提交标题的前缀统计（不含合并提交）：web 修复 103、web 新功能 52、CLI 修复 35、Codex 修复与功能 32、hub 修复 27、Claude 修复 13、agy 修复与功能 16、性能 17；iOS 和 Android 约 135 个，和 dugong 无关。

主要方向，大致按时间：

| 时间 | 版本 | 主要内容 |
|---|---|---|
| 09 月 | 0.29.1–0.30.7 | Codex 终端和网页共用一个 app-server（shared sessions）；CLI 去掉默认 Claude、加 agent 选择器；一批权限、AskUserQuestion、草稿的网页修复 |
| 10 月 | 0.31–0.33 | 消息队列和心跳的性能修复；runner 回收孤儿进程、重启后恢复会话；Claude 的权限模式修复；会话标题、按用户输入排序；hub 记录每轮用量（`session_turns`） |
| 11 月上旬 | 0.34–0.35 | Claude 运行中 Steer、不重启切换 effort；peer 投递模式；agy 改走 `agy acp`；会话列表排序筛选、未读；会话 job 和长任务进度条；账号额度显示 |
| 11 月中下旬 | 0.35.1–0.36.7 | 网页 passkey 登录；SSE 和 `/cli` 负载压缩、广播优化；Claude 按消息 fork 和 rewind；agy 的工具卡片、提问、后台唤醒、MCP 桥；输入翻译；依赖安全补丁（`ws`、`katex`）；空 Bash 前缀放行一切的权限漏洞 |
| 11-28 以后 | 未发版 | agy MCP 桥和技能发现；会话文件第三栏；Queue 或 Steer 全局偏好；job 列表标出过期项 |

上游没有 CHANGELOG 文件，GitHub release notes 就是 PR 标题列表，和提交一一对应，所以下面直接按提交归类。

## 逐项对照

档位：A 是值得合、能直接摘（源码部分对 dugong `git apply --check` 通过，测试文件可能要手补）；B 是值得合、要改造；C 是不合。"dugong 现状"一栏能对上代码位置的都写了位置。

价值按 dugong 的实际用法判断：两台 Linux 主机各跑 hub 和 runner，用网页和手机 PWA，agent 用 Claude Code、Codex、agy，看板在 worktree 里跑任务，每个工作区用户有个人助手。没在用的：原生 App、Windows、macOS 桌面端，以及 Cursor、OpenCode、Pi、Kimi、DSH、Copilot、Grok 这些 agent（代码还在，没人用）。

### 安全和依赖

| 内容 | 上游提交 | dugong 现状 | 档 |
|---|---|---|---|
| 权限规则 `Bash(:*)` 前缀为空时放行所有命令 | `4627a70a` #2538 | 没修。`cli/src/claude/utils/permissionHandler.ts:313` 仍是 `command.startsWith(prefix)`，没有判空。一次"本会话允许"就可能放行 `rm -rf` | A，源码 5 行，测试手补 |
| `ws` 升到 8.21.0、`katex` 升到 0.18.2 | `a9024c0e` #2361 | 没做。`bun.lock` 里 hub 的 Socket.IO（engine.io、socket.io-adapter）用 `ws@8.17.1`，`katex` 是 0.16.27 和 0.16.45；根 `package.json` 没有 `overrides` | B，约 15 分钟手改：加 `overrides`、改 `web/package.json`、重新生成 lock，再确认 `rehype-katex` 能用 0.18 |

### hub 稳定性和性能

| 内容 | 上游提交 | dugong 现状 | 档 |
|---|---|---|---|
| SSE 客户端在 gzip 输出缓冲时断开，hub 进程退出 | `eb84dfa0` #2314 | 没修。`hub/src/web/sseCompression.ts` 没有对已结束流的保护。手机断网就可能触发 | A |
| 按 hub 收到的时间判断存活，不信 runner 的时钟 | `6b3912dc` #2089 | 没有。两台主机时钟不一致时会话会在活跃和离线之间跳 | A |
| 思考中的会话离线判定多给宽限 | `bce61e50` #1877 | 没有 | A |
| 常规 agent-state 更新不再刷新 `updatedAt` | `57d09c97` #2210 | 没有。空闲会话显示"刚刚"并被排到前面 | A |
| 没带 localId 的用户消息由 hub 补一个；含糊的取消保持未定 | `7b5beee6` #2069、`6bad0761` #1750 | 没有 | A |
| settings 锁文件先建父目录 | `c7e156f0` #2544 | 没有 | A |
| SSE 慢客户端的写入上限，重放不重复扇出 | `e733dffe` #2223 | 部分：有重放队列，没有字节上限，溢出不断开。手机网络差时内存会涨 | B，约 1 小时，`sessionHandlers.ts` 一处冲突 |
| SSE 广播优化、事件流 gzip、SQLite 实时尾部；`/cli` 负载压缩和心跳合并 | `351e6e53` #2480、`cde0b355` #2477 | 没有。37.2 那台磁盘慢，受益明显 | B，约半天，接在 #2223 后面 |
| prepared statement 缓存、关闭前释放语句；settings 读缓存；会话枚举和模型列表 RPC 合并请求 | `d14683a4` #1851、`8ee8c6f6` #2240、`3eadf65f` #2122、`ad136956` #2032、`e360c88e` #2301 | 没有 | B，合计约 1 天 |
| runner 子进程退出就把会话设为不活跃 | `ce6d074a` #2351 | 没有，死掉的会话会一直显示活跃 | B，约半天，13 个文件，含 `cli/src/runner/run.ts` |
| 按"有没有在干活"判断存活，长时间自主运行不再显示成等待 | `a9e4d445` #2470、`88c2c137` #2616 | 没有。和看板的运行判断（后台任务时保持 running）有重叠，要先对照 | B，约 1 天 |
| 会话结束时只清理排队中的用户消息 | `07de54b6` #2352 | 没有 | B，约 1 小时 |
| 会话删除事件带 namespace；machine 连接时补发 alive | `deaaec18` #2464 | 没有 | B，约 20 分钟 |
| 502/504 改 503，让 Cloudflare Tunnel 保留 JSON 错误体 | `020b313a` #2423 | 没有 | 只有 hub 走 Cloudflare Tunnel 时才值得，B，约 1 小时 |
| 消息队列两个部分索引（v26、v27） | `e8fd2c0d` #1745、`4d137acd` #1949 | 没有 | B，约 1 小时，作为一个新迁移步骤 |

### Claude Code、CLI 和 runner

| 内容 | 上游提交 | dugong 现状 | 档 |
|---|---|---|---|
| runner 读空子进程 stdout，避免管道写满卡死 | `1303ee03` #2698 | 没有。`cli/src/runner/run.ts:715` 用 `pipe` 起子进程 | A |
| 远程会话里降级权限模式真正生效；把会话的权限模式传给本地 TUI | `fc7f53fb` #2158、`9a963028` #2159 | 没有。dugong 只改过"报告实际模式" | A |
| 已失效的"需要授权"状态被清掉 | `cca38a4a` #2415 | 没有，会卡在等授权 | A |
| fork 子进程在 SessionStart:fork 钩子上卡住 | `b85c72f0` #1671 | 没有。`/btw` 用 fork，是否命中没验证 | A |
| 交给本地子进程前释放 stdin | `db4ee82c` #1932 | 没有，影响本地和远程切换、接管终端会话 | A |
| `service_tier` 为 null 的 API 错误记录被丢弃 | `d3473f9e` #2087 | 没有 | A |
| Bun JSC 更早回收、编译成字节码 | `0eeb4be2` #2546 | 没有 | A，需要实际编译一次确认 |
| 工具调用的输入在整个会话里一直留在内存 | `d254ce1e` #2545 | 没有。个人助手会话很长，Write/Edit 的内容会越积越多 | B，约 1 小时手移植 |
| 运行中 Steer、不重启切换 effort、运行中切换权限模式、Steer 时拒绝挂起的授权 | `7bb2eb91` #2259、`bb4b136f` #2262、`40070a56` #2173、`6a19189c` #2432 | 没有。`MessageQueue2.ts` 里的 steer 是分叉时的旧机制 | B，整组 1 到 2 天，要按顺序摘 |
| 压缩开始时提示、compact 和 clear 时保持 Claude 进程、压缩摘要卡片 | `9e5d8487` #2190、`201042a6` #2551、`328ddb0e` #1691、`20878e31` #2374 | 部分：只有 `/compact` 失败捕获 | B，约 1 天，和 Steer 一组 |
| 每轮的费用、token 和生成速度 | `5636dc82` #2575、`9bf39c1f` #2583、`ac82d2d8` #2367 | 没有 | B，半天到 1 天，网页也要配合 |
| 归档或丢失跟踪时回收孤儿进程 | `86c88df9` #1911、`c3e33835` #2004、`d2e29453` #2592 | 没有 `runner/orphanReap.ts`。worktree 会话归档频繁，孤儿进程会累积 | B，约 1 天 |
| 主机重启后恢复会话 | `97224c9d` #2169 | 部分：dugong 自己修过重启后的陈旧 PID 锁，没有恢复会话 | B，约半天 |
| 空闲时降低扫描、监视和 agy 轮询频率 | `4c2c7cac` #2522 | 没有 | B，约 2 小时 |
| peer 投递模式、自动 Steer、等待回复 | `2a75984b` #2197、`5ce30b20` #2298、`f34ff13f` #2167 等约 10 个 | 没有 | B，约 1 天，必须在 Steer 之后 |
| Claude 模型列表 | `3f8686e6` #2153、`cd0b8e35` #1948、`013ace8e` #2245 | 自己做了：`claudeModels.ts` 按 Claude Code 自己的列表标版本 | C |
| 后台任务快照 | `4254942a` #2102、`fe2fbb88` #2177 | 自己做了：`OutgoingMessageQueue.ts` 放行快照，`backgroundTasks.ts` 有看板用的保持逻辑 | C。将来合到相关文件时保留 dugong 的逻辑 |
| 每个 Claude 对话一个固定会话 id、按消息 fork 和 rewind | `926eac70` #2388、`97e95bd5` #2417 | 没有 | C，先不做：要新表和大量网页改动 |
| `hapi set-mode`、主机地址轮换、额度查询、按需加载命令模块 | `1488be15`、`eff515e2`、`d01acf99`、`72b341fd` 等 | 没有 | C：dugong 在编辑框里切权限模式，每台 hub 只有一个地址 |

### agy 和 ACP

上游从 11-09 起把 agy 改走 `agy acp`（#2319），之后又做了约 25 个提交：工具卡片、提问卡片、后台命令结束后自动唤醒、运行中 Steer、`/swarm`、MCP 桥和技能发现。dugong 在 11-27 自己把 agy 换到了 ACP（`db1efddb`），又接了 MCP 桥（`03e73190`）、把个人助手放到 agy 上（`107975ef`）。两边是各自独立的实现：dugong 的 `cli/src/agy` 约 1.2k 行，上游的非测试代码约 8k 行。

| 内容 | 上游提交 | dugong 现状 | 档 |
|---|---|---|---|
| agy 会话 id 在稀疏的 metadata 写入后丢失 | `54f71b12` #2580 | 同样的问题：`hub/src/store/sessions.ts:56` 的 `SIMPLE_RESUME_TOKENS` 没有 `agySessionId`，影响 agy 恢复 | A，加一行 |
| ACP stdin 流出错时不崩 | `d391324e` #2403 | 没有 | A |
| 只有文本的一轮，最后一段文本要等下一条提示才发出 | `b49c5d1d` #1898 | 没有，agy 看起来像卡住 | A，只摘 `AcpMessageHandler` 部分 |
| 工具输入缺失时保留权限状态 | `d332cd59` #1782 | 没有；`AcpPermissionHandler` dugong 改过 | A，摘完重跑这个文件的测试 |
| agy 工具卡片、提问卡片、后台唤醒、Steer、`/swarm` | `d784f1f7` #2319、`38b6540b`、`7de3fdc4`、`0bea8967`、`e24ccf5e`、`37446bcf` 等 | 没有。个人助手的提示词现在写着"没有 AskUserQuestion 工具，在回复里问"（`cli/src/agy/assistantPrompt.ts:8`）；后台命令在本轮结束后才完成时，agy 会话不再出声 | B，换用上游的 agy 实现，见下 |
| runner 关闭时断开 ACP agent | `07e933ae` #2488 | 没有。重启 runner 可能留下 `agy acp` 孤儿进程 | B，约 3 到 4 小时，只取核心 |
| ACP 工具调用各用独立 id；hub 把同一 callId 的重复更新合成一行 | `451ef3fc` #2487、`523decdf` #2350 | 没有。agy 会复用 `question:0` 这类 id | B，约 1 天 |
| 旧的 headless 传输、其他 ACP agent 的修复 | `5fcd4a06`、`f8e55fb9`、`83088aae` 等约 30 个 | dugong 已删掉 headless，其他 agent 没在用 | C |

agy 建议换用上游的 `agyAcpRemoteLauncher` 这套实现，不继续扩 dugong 自己的启动器。上游那套新文件多，大部分能直接加进来；冲突集中在共用的 ACP 基础设施：`AcpSdkBackend.ts`、`agent/types.ts`、`AcpPermissionHandler`、`buildHapiMcpBridge`、`startHappyServer`。要搬过去的 dugong 功能约 300 行：

1. 个人助手的工具闸门 `assistantToolGate.ts`，以及 `startHappyServer` 的确认钩子和 stdio 桥的 175 秒超时。上游 #2562 把 `enabledTools` 限成"服务端安全"的工具，要确认没把助手工具筛掉。
2. 助手提示词 `assistantPrompt.ts` 并进上游的 `systemPrompt.ts`，两边都用 ACP `_meta` 追加，删掉"没有提问工具"那句。
3. `AcpPermissionHandler` 里"本会话允许"按类型和命令记住、先记录决定再回复、always-proceed 钩子。
4. `runAgy` 里的助手角色、`metadataOverrides`（`521feae1`）、任务上下文前缀、`--add-dir`。
5. 助手压缩读 ACP 上下文用量、上限 512k 的逻辑（`107975ef`）。

上游的 `legacyStreamJson/` 回退不要：dugong 没有这条路，主机上的 agy 版本也高于上游要求的 1.5.10。工作量 3 到 5 天，包括 hub 和网页配套、`gen:fixtures`、在真机上跑 agy。

### Codex

上游在 09-12 把 Codex 改成终端和网页共用一个 app-server（`0c4abcb3`，111 个文件），之后几乎每个 Codex 提交都改 `cli/src/codex/shared/`。dugong 没有这个目录，还有自己的 Codex 改动：Auto Review 模式（`ddfce5b1`）、把 Codex 会话接到看板（`a6983abb`）、独立 app server（`2dad8ed4`）、助手跑在 Codex 上。整套 shared sessions 定为 C：工作量 1 到 2 周，和上面这些冲突，而 dugong 用户主要从网页和看板起会话，终端共用的价值小。

能单独摘的：

| 内容 | 上游提交 | 档 |
|---|---|---|
| 断开时忽略 app-server 迟到的写入 | `f4553dd1` #1748 | A |
| 远程会话保留 context 配置 | `97b1dd4c` #1633 | A |
| 本地一轮结束后发 ready 通知 | `e2518b6f` #1802 | A |
| 活跃会话拒绝历史同步，避免接管时写坏正在跑的会话 | `b6849c1d` #1895 | A |
| 远程会话加载用户自己配置的 MCP server | `5c5c8b3a` #1789 | B，3 到 5 小时，先确认独立 app server 怎么读配置 |
| `autoReview` 权限模式、去掉 `safe-yolo` | `878ca205`、`ffd950a2` | C，dugong 有自己的 Auto 模式 |

### 网页

dugong 在 11 月重做了前端（侧栏任务列表、一个设置面板、底部停靠 shell、自己的性能优化、工具步骤折叠），上游的侧栏、搜索筛选、未读、设置、快捷键等约 100 个提交都建立在旧界面上，定为 C。下面是 dugong 很可能也有的 bug：

| 内容 | 上游提交 | dugong 现状 | 档 |
|---|---|---|---|
| 子 agent 跑得久，Agent 工具调用被裁出消息窗口后，子 agent 的消息全部隐藏 | `a7022370` #2243 | 没修，`message-window-store.ts` 裁剪时不保留 Agent 调用 | A，要重新生成 fixtures |
| 手机 PWA 在后台被杀，编辑框草稿丢失 | `2f72a801` #1883 | 没修，`web/src/hooks/useComposerDraft.ts` 只在卸载时保存（第 26 行注释） | A |
| AskUserQuestion 的草稿答案切换会话后丢失 | `ed005174` #1853 | 没修 | A |
| `/?token=` 登录链接后白屏 | `63361bab` #2605 | 没修，`web/src/router.tsx:1078` 仍是 `<Navigate>` 重定向 | A，手改约 10 行 |
| 浏览器翻译页面后提交按钮崩溃（`removeChild`） | `21e3dae8` #2448 | 没修，两个提问底栏都有 | A，手改约 10 行 |
| 中文粗体后面紧跟标点或括号时，`**` 原样显示 | `d667c00a` #2358 | 没修，`web/package.json` 没有 `remark-cjk-friendly` | B，约 30 分钟：加依赖、改 4 处插件数组 |
| 粗体和标题在安卓系统字体下和正文看不出差别 | `9d953815` #2689 | 没修 | A，e2e 截图基线要更新或去掉 |
| 删除附件要等服务端删除完成 | `097a6933` #2128 | 没修，`attachmentAdapter.ts` 里 `await deleteUpload` | A |
| 挂起的授权没有卡片，会话卡住 | `2fb408e6` #1903 | 没修 | A，要重新生成 fixtures |
| 流式 reasoning 块的 id 在快照间变化，面板闪 | `3873e584` #1741 | 没修 | A，去掉原生 App 部分，fixtures 金样会变 |
| 粘贴非图片文件到编辑框；@提及标签省略号 | `5d8deb20` #2026、`2a947824` #1678 | 没有 | A |
| 纯 HTTP 下复制路径失败却显示已复制 | `92dd99f8` #2557 的一部分 | `SessionList.tsx` 的 `CopyPathButton` 直接调 `navigator.clipboard`；`lib/clipboard.ts` 已有安全版本 | A，手改 3 行 |
| 网络失败时不要求重新输 token | `6989fd0a` #2519 | 没有 | B，约 1 天，只取错误分类和 15 秒超时 |

### 功能大件

| 内容 | 上游提交 | 价值 | 档 |
|---|---|---|---|
| 网页 passkey 登录 | `809967b7`、`8735877f`、`87be592a` | 手机和网页不用再保管 access token | B，约 1 天，需要 `passkey_credentials` 表和 `@simplewebauthn` |
| 已读状态跨设备同步 | `5ef4304a`、`6ed83eda`、`3aac283b` | 网页和手机都用，已读互相不同步 | B，约 1 天，需要已读相关列 |
| 大附件分块上传 | `30835911` #2429 | 手机传大文件 | B，约 1 天 |
| 账号额度和限速 | `31cb262e` #2389 | 在设置里看 Claude、Codex 的额度 | B，约 1 天 |
| 会话 job 和长任务进度条 | `ee73f3a8` #1424 等 | 和看板的运行状态有重叠 | B，约 2 天，依赖 `session_turns` 和 3 张表的改动 |
| 消息全文搜索 | `82c5c00a` #1598 | 搜历史对话 | B，约 2 天，需要 FTS 表 |
| 输入翻译成英文 | `e065a7f8` 等 4 个 | 视用户需要 | B，约 1 天 |
| 会话状态按"有没有在干活"判断 | `a9e4d445` #2470 | 长自主轮次里有工具在跑时不再显示成等待；和看板的后台任务保持（`hub/src/sync/backgroundTasks.ts`）要先对照 | B，约 1 天，10 个文件，试摘冲突 |
| 无标题会话用首条输入命名 | `9c6639c3` #2252 | worktree 和临时会话不再是一排无名项；纯 hub 逻辑，不调模型 | B，约半天，试摘冲突在 `sessions.ts`、`syncEngine.ts` 等 |
| 机器健康显示磁盘占用 | `5732105a` #2606 | 37.1 的 `/home` 只剩约 11 GB，worktree 会越堆越多 | B，约半天，6 个文件 |
| 文件预览换行开关 | `66ea3596` #1754 | 手机看长行文件 | A，1 个文件，手补 |
| GitHub PR 感知 | `e55d29c0` #1163 | dugong 已经按任务管 PR（`taskReview.ts`、`gitHost/`） | C |
| 原生 App、推送中继、APNs、FCM、官网、文档、CI、发版 | 约 150 个 | dugong 已删除或有自己的流程 | C |

## 数据库迁移

两边共享到 v25。dugong 的 v26 到 v35 已在两台主机的线上库里，上游的 v26 到 v37 内容完全不同：

| 上游版本 | 内容 | 依赖它的功能 |
|---|---|---|
| v26、v27 | 消息队列的两个部分索引 | 心跳重放和定时队列性能 |
| v28 | `session_turns` | 每轮用量、消息搜索、job |
| v29 | `sessions.last_user_message_at` | 按最近输入排序 |
| v30 | 已读修订号等列 | 已读同步 |
| v31 | 消息 FTS | 消息搜索 |
| v32–v34、v37 | `session_jobs` 及其列、回填 | 会话 job |
| v35 | `session_redirects` | 固定会话 id（#2388） |
| v36 | `passkey_credentials` | passkey |

做法：dugong 的 v26 到 v35 不动，上游的迁移按合入顺序从 v36 往后接，每个功能一个步骤，函数重新命名（上游的 `migrateFromV26ToV27` 这类名字和 dugong 的重名）。不合的功能不占版本号。正文用 `IF NOT EXISTS` 和 `PRAGMA table_info` 检查写成可重复执行，`createSchema` 直接建最终结构，保留现有"新建和升级结果一致"的测试。上游 `migration-vNN.test.ts` 的改动只是改版本常量，不搬，每个新步骤写一个测试。版本号只能往上走：比线上库版本低的 hub 会拒绝启动，部署顺序和备份照旧。

## 怎么摘

```bash
git fetch https://github.com/tiann/hapi.git main:refs/remotes/hapi-upstream/main
git cherry-pick -x <upstream-sha>     # 合并基是被摘提交的父提交，不需要共同祖先
```

- 只摘源码、测试冲突时手补：上游的测试经常依赖更早的测试改动。
- 每批摘完压成一个同步提交（`sync: upstream HAPI ...`），作者和提交者都是 Kai Yu，正文逐条列上游提交号、标题和原作者名。不保留上游作者、不写 Co-authored-by、不 @ 人，免得上游作者进仓库的贡献者名单；原作者的署名靠正文和 `NOTICE`。
- 每个提交摘完都把上游代码里新出现的 `HAPI_*` 环境变量、`~/.hapi`、`hapi` 命令名改成 dugong 的名字。分叉后上游新增的代码里出现了 159 个不同的 `HAPI_*` 变量名，大部分在测试里。
- 改了 `web/src/chat/**`、`web/src/lib/message-window-store.ts`、`web/src/lib/sessionPatch.ts` 的批次，要跑 `bun run gen:fixtures` 并提交结果。
- 每批跑 `bun typecheck && bun run test`；`cli` 的 `src/claude` 测试在上游自己的 `main` 上也有失败，先对照再判断。

### 试摘结果（2026-12-01）

在 `/tmp` 的临时工作树里，从 dugong `main`（521feae1）出发，按时间顺序摘了第 2 批的 39 个提交：

- 26 个直接干净地应用。
- 7 个只在测试、文档、CI 或 e2e 截图上冲突，源码干净：`097a6933`、`7b5beee6`、`9a963028`、`cca38a4a`、`4627a70a`、`63361bab`、`9d953815`。
- 6 个源码冲突，要手补：
  - `3873e584`：`hub/src/sync/titleSuggestion.ts`
  - `d667c00a`：中文粗体，`markdown-text.tsx` 和新依赖
  - `a9024c0e`：依赖升级，重新生成 lock
  - `21e3dae8`：`RequestUserInputFooter.tsx`
  - `92dd99f8`：复制按钮，`SessionList.tsx` 等 3 个文件
  - `54f71b12`：`hub/src/store/sessions.ts` 里加一行 `agySessionId`

33 个提交摘进去以后（共 92 个文件，+3527/−283），还要三处适配才能通过类型检查和测试：

1. `63361bab` 删掉了 `Navigate` 的导入，dugong 的 `/sessions/new` 还在用，要留下。
2. `6bad0761` 用了上游语句缓存的 `prepareCached`，第 7 批之前改回 `db.prepare`。
3. `cca38a4a` 的测试假定权限处理器对找不到的请求抛错，dugong 只记日志，测试按 dugong 的行为改。

适配之后：
- `bun typecheck` 通过。
- 测试：cli 2616 个通过、1 个失败；hub 1702、web 3063、shared 352、relay 80 个全部通过。
- cli 那个失败是 `cli/src/modules/common/agySessions.test.ts` 的排序用例。它在干净的 dugong `main` 上也失败，和这批提交无关，要单独修。
- `bun run gen:fixtures` 跑完没有差异。

需要的几个小功能（`66ea3596`、`5732105a`、`9c6639c3`、`a9e4d445`）试摘全部冲突，都是因为上游在这些文件上已有更新的改动。它们按功能手工移植，不直接摘。

## 建议顺序和工作量

| 批次 | 内容 | 工作量 |
|---|---|---|
| 1 | 安全：空 Bash 前缀、`ws` 和 `katex` 升级 | 半天，含重新生成 lock 和构建 |
| 2 | 能直接摘的小修复：hub 的 A 档（SSE 崩溃、存活判断等 7 个）、Claude 和 runner 的 A 档（8 个）、agy 和 ACP 的 A 档（4 个）、Codex 的 A 档（4 个）、网页的 A 档（约 12 个） | 1 到 1.5 天；试摘 33 个能直接进，6 个手补 |
| 3 | hub 稳定性：SSE 写入上限、子进程退出就标为不活跃、会话结束清理、内存泄漏 #2545、会话状态按是否在干活判断（`a9e4d445`） | 2 天 |
| 4 | agy 换用上游的 ACP 实现，连同 ACP 工具调用 id、runner 关闭时断开 agent | 3 到 5 天 |
| 5 | Claude 的 Steer、effort、权限模式切换和压缩，之后是 peer 投递 | 2 到 3 天 |
| 6 | runner：孤儿进程回收、重启后恢复会话、空闲降频 | 1.5 到 2 天 |
| 7 | hub 性能：SSE 广播和压缩、语句缓存、settings 缓存、RPC 合并、两个索引（第一个新迁移步骤） | 1.5 到 2 天 |
| 8 | 小功能：磁盘占用、文件预览换行、首条输入当标题 | 共约 1 天 |
| 9 | 按需要选：passkey、已读同步、分块上传、额度、中文粗体、网络恢复 | 每项约 1 天 |
| 以后 | 会话 job、消息搜索、翻译、每轮费用 | 每项 1 到 2 天 |

1 到 3 批一周左右，1 到 8 批 3 到 4 周。每批一个分支、一个 PR，合完在一台主机上部署观察，再上另一台。

## 负责人的决定（2026-12-01）

1. 第 1、2 批合入，只收不影响现有功能的。
2. agy 换用上游的实现。
3. 第 9 批不要 passkey；已读同步、分块上传、额度显示要。
4. 两台 hub 是否走 Cloudflare Tunnel 还没定，#2423 先不动。

## 第 1、2 批合入记录

39 个提交合入 38 个，按上游时间顺序摘，压成一个同步提交 `sync: upstream HAPI fixes, batches 1 and 2`，正文列出每个上游提交和原作者。

没合的：`9d953815`（粗体和标题改成 700、标题放大）。`web/DESIGN.md` 只用 400、500、600 三档字重，这个改动会改变现有排版。

和试摘一样，冲突按下面的办法处理：

- 只拿 dugong 有对应代码的部分。`3873e584` 里夹带的标题生成改动、原生 App 文件，`92dd99f8` 里的分支对话框和配对页，`a9024c0e` 里的官网依赖、CLI 直接依赖 `ws` 和 vitest 升级，都没拿。
- `a9024c0e` 只加根 `overrides`（`ws` 8.21.0、`katex` 0.18.2）和 `web` 的 `katex`，lock 重新生成；`d667c00a` 加 `remark-cjk-friendly`，只放进 dugong 现有的插件数组。
- 上游测试依赖 dugong 没有的功能时只留和本提交有关的用例：`9a963028`、`4627a70a`、`cca38a4a`。`63361bab` 的路由测试、`92dd99f8` 的会话列表复制测试、`097a6933` 的 e2e 用例和 CI 改动没拿；`92dd99f8` 的 `bannedApis.test.ts` 留下，它在 dugong 代码里没查出问题。
- 适配：`63361bab` 保留 `Navigate` 导入；`57d09c97` 的 `prepareCached` 改回 `db.prepare`；`cca38a4a` 的测试按 dugong 记日志、不抛错的行为写；`21e3dae8` 的测试按 dugong 用按钮显示选项的写法改。

另外修了 dugong 自己的一个测试：`agySessions.test.ts` 的排序用例依赖当天日期，2026-11-27 之后每次都失败。

验证：`bun typecheck` 通过；cli、hub、web、shared、relay 测试全部通过；`gen:fixtures` 无差异；`build:exe` 编出的二进制（新加 `--splitting --minify --bytecode`）能启动 hub。

## 第 4 批合入记录：agy 换用上游实现

dugong 自己的 `agyRemoteLauncher` 删掉，agy 改走上游的 `agyAcpRemoteLauncher`，连同它依赖的 ACP 基础设施（工具调用各用独立 id、`generationClock`、`settleStaleRequests`、`agentLaunchCommand`）。压成一个同步提交 `sync: upstream HAPI agy on the ACP launcher, batch 4`，正文列出用到的上游提交和原作者。

agy 会话现在有的：

- 工具调用显示成标准工具卡片；提问走 ACP 表单，网页显示提问卡片（可跳过、可自由填写）。
- 运行中 Steer（`agyProtocol: 'acp'`）；四种权限模式（`request-review`、`acceptEdits`、`plan`、`always-proceed`）。
- 后台命令结束后自动唤醒，`/swarm` 和 agy 自带的斜杠命令，agy 原生标题，首条输入当临时标题。
- 每轮的回复页脚：token、缓存、耗时、轮数、tok/s。

搬到上游启动器上的 dugong 功能：

- 个人助手：工具闸门（`createAssistantToolGate`，`ping_peer` 等确认后才执行）、助手提示词经 ACP `_meta` 追加、`--add-dir`、本轮结束后保留待确认的 hub 工具请求、"本会话允许"的记忆、任务上下文前缀。
- 助手提示词里"没有 AskUserQuestion 工具"那句改成用 `ask_question` 工具提问。
- 上游只在页脚显示 agy 的用量，不发上下文大小。dugong 的助手压缩要读它，所以每轮结束、`ready` 之前另发一条只带 `contextTokens` 的 `token_count`。
- `/swarm` 的团队条：上游把 swarm 标题映射成 `TeamCreate`，但 worker 不带 `team_name`，团队条一直是 "0 members"。现在启动器记住本会话的 swarm 标题，`add` 和 `kill` 带上它；hub 的团队面板把带 `team_name` 的 `close_agent` 当作成员关闭、任务完成（codex 的 `close_agent` 不带 `team_name`，不受影响）。团队条的任务数原来显示成 `2/{tasks.length}`，模板串少了 `$`，上游也一样，一并改了。

没拿的：

- `change_title` 和手动标题标记（`acpManualTitle`）：dugong 用 agy 原生标题。
- 依赖 dugong 没有的功能的部分：会话 job、`spawn_peer`、`link_pr`、OpenCode 提问和重构、新建会话的原生权限下拉、网页的模型和 effort 拆分。
- `legacyStreamJson/` 回退，以及 headless 时代的 `83088aae`、`f8e55fb9`。
- `f18c90fb` 里的技能发现重写；只加了 agy 的技能目录。
- `86c88df9` 的 `runAgy` 孤儿回收放到第 6 批。`07e933ae` 只管 copilot、cursor、grok、kimi；agy 的新启动器在 kill 时自己断开 ACP。

验证：

- `bun typecheck` 通过；hub、shared、web 测试全过，`gen:fixtures` 已提交。
- cli 只有 scanner 的 7 个失败，在 dugong `main`（`602a0744`）上同样失败。difftastic 和 ripgrep 在 `/tmp` 检出里缺 `cli/tools/unpacked` 时也会失败，与本批无关。
- 真机：用 agy 1.5.16 起一个隔离的 hub（独立 `DUGONG_HOME` 和端口）。依次跑了：
  - 对话；MCP 工具 `list_peers` 自动放行。
  - 系统提示词追加生效。
  - 页脚、原生标题、Steer、提问卡片、停止。
  - 助手会话的 `ping_peer` 确认卡片，批准后送达。
  - 上下文大小上报（agy 报 1M 窗口，hub 按 512k 算）。
  - 经隔离 runner 起会话：杀掉 CLI 后从 hub 恢复，agy 记得之前的对话，消息不重放，模型保持；切换模型；图片附件；`/swarm`。
  - 浏览器里看了网页：提问卡片、页脚弹窗、上下文条、swarm 工具卡片，桌面和手机宽度都正常。
  - `/swarm` 两个 worker：团队条从 0 到 2 个成员 active，关掉后变成 shutdown，任务 2/2 完成。
- 旧启动器测试里 dugong 自己的用例搬到了新代码上："本会话允许"的记忆、助手会话放行 hub 工具、确认类工具的请求在本轮结束后保留。

注意：

- 37.1 上 agy 的共享设置是 `toolPermission: always-proceed`，所以 `request-review` 下 agy 不会来要批准。这和换实现无关。
- 后台命令结束后的唤醒轮会多一个页脚，耗时 0 秒。这是上游的行为。

## 第 3 批合入记录：hub 稳定性

5 个上游提交，压成一个同步提交。前 3 个直接摘，只有小冲突；后 2 个按功能手工移植，因为上游在同一批文件上已有 dugong 没有的改动。

| 上游提交 | 内容 | 怎么合的 |
|---|---|---|
| `e733dffe` #2223 | SSE 慢客户端的写入上限；CLI 重放已存的消息时不再重复广播 | 摘。`sessionHandlers.ts` 冲突只留去重那两行；测试里去掉 dugong 没有的 `onAgentProgress` |
| `07de54b6` #2352 | 会话结束时只清理排队中的用户消息，不再把带 localId 的事件行当成消息 | 摘。导入行冲突，dugong 没有 `hasUnreadMessageContent` |
| `d254ce1e` #2545 | CLI 的权限处理器不再整段会话保留每个工具调用的输入（内存泄漏） | 摘。`reset()` 冲突，去掉 dugong 没有的 `steerDenied` |
| `ce6d074a` #2351 | runner 的子进程意外退出时立即告诉 hub，会话马上变成不活跃，不用等 30 秒 keep-alive | hub 和 shared 部分照搬；`cli/src/runner/run.ts` 手工移植：主动停止的进程不上报，只保留这次停止真正杀掉的 pid。另外从上游拿了 `hostStartMarker`：CLI 在 runner 起的会话的 metadata 里记下进程启动时间，hub 用它确认上报的是当前这一代进程 |
| `a9e4d445` #2470 | 按"有没有没结束的工具调用"判断会话在干活，自主运行的轮次不再显示成等待；CLI 在自主轮次开始输出时重新置 `thinking` | 手工移植，见下 |

`a9e4d445` 的适配：

- 上游的判断依赖它的工具调用"同一行原地更新"，dugong 每次更新都是新的一行。所以 dugong 里一个调用的 `completed` 或 `failed` 更新行也算结束，`ready` 事件（agent 报告本轮结束）之前的调用都算结束。这样被停止、没等到结果的调用不会让会话一直转圈。
- 上游的会话 job dugong 没有，那部分不拿。
- `derivedToolWork` 只影响显示：会话列表的转圈和"运行中"分组。任务看板的列不看它，仍按 `thinking`、后台 agent 和等待中的后台任务判断。
- 重新置 `thinking` 会影响看板：后台命令结束后 agent 自己开始的一轮，任务会回到"运行中"，这一轮结束再回到 review。看板的注释本来就是这么假设的。
- 上游在 keep-alive 超时时还清零后台任务数，没拿：会话只是短暂断线时，重连后 CLI 不一定重发后台任务快照，看板会过早把任务放到 review。

没拿的：

- `88c2c137` #2616（agent 通过 MCP 声明自己在等待）：dugong 已有 `await_background_task`，作用相同。
- `deaaec18` #2464 不在这一批的范围里。

验证：

- `bun typecheck` 通过；hub、web、shared 测试全过，`gen:fixtures` 无差异。cli 只有 scanner 的 7 个失败，`main` 上同样失败。全量跑时 hub 的 `migration-v9` 和 cli 的一个启动失败恢复测试各超时过一次，单独重跑通过。
- 移植的测试：上游的 `getLiveToolWork`、`sessionCache.derivedWork`、`syncEngine.derivedWork`、`sessionChildExited`、`childExitNotice` 测试，按 dugong 的存储方式改写；另加了"多行更新"和"`ready` 结束调用"两个用例。`run.intentionalStop.test.ts` 留了两个用例（pid 被复用后的意外退出要上报；主动停止的不上报），共享 Codex wrapper 那个用例依赖 dugong 没有的代码，没搬。去掉主动停止的判断或去掉释放逻辑，各有一个用例失败。
- 真机：隔离的 hub 和 runner，起一个 agy 会话后 `kill -9` 它的 CLI 进程，hub 0.45 秒后把会话标为不活跃（原来要 30 秒）。之后从 hub 恢复正常；归档走正常的停止流程，没有被当成意外退出。

## 第 9 批合入记录：额度显示和分块上传

3 个上游提交，压成一个同步提交。没有改数据库结构版本；passkey 按决定不拿；已读同步暂缓，见下。

| 上游提交 | 内容 | 怎么合的 |
|---|---|---|
| `31cb262e` #2389 | 设置 → 用量页显示各 CLI 账号的额度和限速窗口；hub 新增 `GET /api/usage/quotas`，经机器 RPC 向 runner 取；CLI 从 Codex、agy 和主 agent 读额度 | 摘，冲突手工解。网页部分按 `web/DESIGN.md` 重写，见下。按机器查额度的路由网页不用，没拿。上游的 `agentAvailability` dugong 没有，只补了"命令在不在 PATH 上"这一个函数。`HAPI_HOME` 改成 `DUGONG_HOME` |
| `d01acf99` #2451 | 主 agent 的套餐额度按需读取（`get_usage`），并从会话的 `initialize` 应答里记下账号 | 摘，跟着 `31cb262e` 一起合 |
| `30835911` #2429 | 大附件分块上传：网页按 4 MiB 一块发，hub 转给 CLI 写盘；上限从 50 MB 提到 512 MiB（`DUGONG_MAX_UPLOAD_BYTES` 可调，最高 10 GiB） | 摘。CLI 端去掉上游的 `retainedUploadDirs`，会话清理上传目录时一并关掉未完成的分块上传。老 CLI 没有新 RPC 时 hub 回 503 `rpc_target_missing`，网页对 50 MB 以内的文件退回单次上传 |

额度页的适配：

- 用设置页现有的部件：分组标题、账号台账行、右对齐的胶囊"刷新"按钮。只用黑、白、灰，不加新颜色。
- 每个窗口一行：左边"名称 · 重置时间"，右边"剩余 N%"，下面 4px 的进度条。剩余 ≤ 20% 文字用警告色；剩余 ≤ 5% 文字和进度条用红色。
- 手机宽度下账号邮箱单独一行，不挤掉套餐名。
- 刷新失败时保留上次的数据，只加一行红色提示。
- 文案按 DESIGN.md §8：短词，中文不用"您"和感叹号。
- agy 的 `agy -p /usage` 在 37.1 上要 7 秒左右，上游 5 秒超时会报错。改成 15 秒，仍在 hub 20 秒的 RPC 期限内。

用量统计的修正（随 `31cb262e`）：

- hub 解析 agy 每轮汇总里的 token 数。原来 agy 的用量不计入。
- `usage_scan_state` 加 `parser_version` 列。hub 第一次启动时发现版本变了，清空扫描进度，重扫一遍会话文件。数据库结构版本不变（仍是 35）。

已读同步（`5ef4304a`、`6ed83eda`、`3aac283b`）暂缓，等负责人再定：

- 上游用它在多个客户端之间同步会话列表的未读标记。dugong 的主界面是任务列表，会话列表组件没有挂出来，未读只出现在 @ 会话的提示里，看得见的收益很小。
- 代价大：数据库迁移（`sessions` 加 4 列、`messages` 加 `content_revision`）、新接口 `PUT /api/sessions/:id/read-state`、网页的发送队列，消息分页也要改，聊天管线快照要重新生成。

验证：

- `bun typecheck` 通过；hub、web、shared 测试全过。cli 全量 3172 个，只有 `sessionScanner` 1 个失败（`main` 上同样失败）；另有 3 个启动类测试在全量跑时超时，单独重跑通过。
- 新测试：额度页两个用例（红色和警告阈值、老 runner 提示、刷新失败保留数据），上游的 `agentQuotas`、分块上传的 CLI、hub、shared 测试。
- 真机，隔离的 hub 和 runner：
  - 额度：Codex、agy（4 个窗口）、主 agent 三个账号都读到，约 9 秒。浏览器里看了桌面、手机，浅色、深色。
  - 分块上传：API 传 20 MB、网页附件传 60 MB，落盘大小和 sha256 都一致；跳块回 400，中止后再提交回 404 且临时文件删掉，超过 512 MiB 回 413。

部署前注意：

- 额度和分块上传都要新的 CLI。runner 和会话没重启前，额度页显示"runner 版本过旧"，大于 50 MB 的附件仍会被拒。
- hub 第一次启动会重扫一遍用量，会话文件多时要一会儿，扫完之前用量页的数字不全。
