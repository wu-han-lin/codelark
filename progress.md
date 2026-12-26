# 开发进度

## 修复 ACP 流式卡顿半句误封 DONE 与重启重连缺失 `[done]` / `@用户`（2026-12-26）

- **透传 `usage_update` 防半句话误封卡**：`unified-provider.ts` 新增对 ACP `usage_update` 的解析与 `context_usage` SSE 转发；`sdk-stream-events-controller.ts` 为 `agy acp` 开启 `requireContextUsageAfterText`，要求在最近正文输出之后收到 `usage_update` 单次推理结算信号才启动静默封卡，彻底杜绝上游流式卡顿 6 秒以上时把半句话误封为 `DONE`（并同时为 Antigravity 卡片补齐上下文用量显示）。
- **补齐 ACP 重连轮次的 `onTurnSettled`**：`manager.ts` 的 `reattachPersistentAcpTurns` 补传 `onTurnSettled: notifyTurnCompleted` 以及 `syntheticMsg.address.{chatKind,userId}`，修复热更新重连后的 ACP 会话卡片已标 `DONE` 却永远不把群名从 `[running]` 切回 `[done]`、也不发送 `@用户 已完成` 的遗漏。

## 修复 ACP 后台任务/定时等待未封卡与按波次精准 @ 提醒（2026-12-26）

- **瞬时完成工具不再假装 `running`**：`src/runtime/acp/unified-provider.ts` 处理 `tool_call` 时若事件本身已带终态 `status`（`completed` / `failed` / `cancelled`），立即同步发出 `tool_result` 并标记完成，避免 `agy acp` 的 `edit_file` 等工具永远卡在 `running`。
- **统一支持所有 ACP 后台任务等待态自动封卡**：`sdk-stream-events-controller.ts` 在 ACP 轮次开启 `allowBackgroundToolWaitSettle`，无论后台挂着 `Run schedule`、后台 `run_command`（`Shell`）还是 `subagent`，只要最近一次工具调用与思考之后模型已输出新正文并静默 6 秒，就自动封卡标 `DONE`、停心跳并切回 `[done]`；同时在重新进入思考（`onStatusNote` 含「正在思考」或 `onThinkingNote`）时重置 `hasTrailingAssistantText`，防止发完引子后长时间思考被误封卡；后台任务/定时器结束事件本身不再触发空卡，待真实模型活动到来再开新卡。
- **第一性原理 @ 提醒策略**：`runner.ts` 按波次维护 `waveHumanInputIds`：仅真人发消息开启或中途插话（steer）的波次完结时才向 `onTurnSettled` 传入对应真人消息 ID 触发 `@用户 已完成`；定时器/后台任务自动唤醒的巡检波次完结时传空 `inputMessageIds`，照常封卡标 `DONE`、群名切回 `[done]`，但不 `@用户` 打扰。

## 后台 `schedule` 定时等待自动封卡标 DONE 并触发 @ 提醒（2026-12-26）

- **进入定时等待自动结卡**：`sdk-stream-events-controller.ts` 仅在最近一次工具调用之后已收到新的正文输出（`hasTrailingAssistantText`）且静默 6 秒、同时仅剩 `schedule` / `Run schedule` 处于 `running` 时触发 `onScheduleWaitSettled`；移除无正文的 15 秒自动结卡，彻底杜绝旧定时器在后台时模型调完工具思考期间被误封为空 `DONE` 卡。
- **封卡、变 `[done]` 与 `@你 已完成`**：`stream-ui-controller.ts` 的 `settleScheduleWaitWave` 停掉 5 秒心跳、将卡片封卡为灰色已完成态并贴 `DONE`（彻底解除流式模式对飞书往上滑/选字的干扰）；`runner.ts` 使用按波次隔离的 notice key 触发 `onTurnCompleted`，走标准 `@你 已完成` 与群名 `[done]` 逻辑（仅真人轮次和追问轮次触发 `@你`，定时自动巡检波次只变 `[done]` 不刷屏）。
- **定时器唤醒或用户追问自动新开卡**：后台定时器触发并出现真实模型活动（或用户中途追问）时，自动调用 `resumeAfterScheduleWait` 在下方新开一张干净卡片、群名切回 `[running]` 并恢复「停止」按钮与心跳，不覆写上面已封卡的旧汇报；若等待期间被 `/stop` 取消，也不覆写已封好的灰色完成卡。
- **验证**：`tsc --noEmit`、`npm run build`、新增 `schedule-wait-settlement.test.ts` 与核心回归 61/61 全通过。

## ACP 中途插话新开回复卡与清除残留「正在思考…」（2026-12-25）

- **中途插话在下方新开回复卡**：在 `InteractiveTaskState` 新增 `onSteerInputAccepted`，当 `manager.ts` 的 ACP `steerHandler`（含排队排空 steer）送入追问后，自动向 `streamState` 写入带 `inputMessageId` 的用户边界项，调用 `adapter.onInputAccepted` + `adapter.onStreamInput` 冻结上方旧卡并在用户新消息下方开启新流式卡片、继承会话头与「停止」按钮，同时登记完成通知与 card checkpoint。
- **清除残留「正在思考…」并识别后台定时等待**：`sdk-stream-events-controller.ts` 在模型输出正文或执行普通工具时清除残留的「正在思考…」提示；检测到 `schedule` / `Run schedule` 工具处于 `running` 时，底部状态明确显示 `等待后台定时任务触发…`，且 `stream-state.ts` 不会因长等待将其误判为超时卡住。
- **验证**：`tsc --noEmit`、`npm run build` 及 5 组核心测试套件 86/86 全通过。

## 修复 Antigravity (agy) ACP 中途追问导致空卡提前 DONE 与回复丢失（2026-12-25）

- **根因**：`agy acp` 在第一条 `session/prompt` 运行中收到第二条并发 `session/prompt` 时，会立即在 ~15ms 内以 `end_turn` 返回第一条 RPC，并将真实执行与最终回答移交给第二条 RPC。此前 `AcpUnifiedProvider.steer()` 通过原始 `host.sessionRpc` 绕过 `acp-host` 轮次管理发第二条 prompt，导致第一条返回时 `acp-host` 立刻判定本轮结束、发空卡 `DONE` 并丢弃后续全部输出。
- **修复**：在 `acp-host` 新增托管 RPC `turn/steer`，在 `ManagedAcpTurn` 上维护 `inFlightPrompts` 引用计数，仅在所有挂起 prompt 都返回后才调用 `finishTurn`；直连模式同步改为循环等待最新 `promptPromise`；对接尚未升级的旧版 `acp-host` 时自动回退返回 `false` 走排队，避免触发提前收尾。
- **验证**：`tsc --noEmit`、`npm run build`、新增 `concurrent-prompt-steer.test.ts` 与 ACP 恢复回归 18/18 全通过；真实 `agy acp` + `acp-host` 端到端中途追问实测通过（`STEERED: true`，`ACTIVITY_500MS_AFTER_STEER: active`，`FINAL_TEXT: "ALPHA_111\nBETA_222"`，`RESULT_COUNT: 1`）。

## 修复长回复卡片卡顿、重启卡死 107 秒与排队消息丢失（2026-12-25）

- **流式卡片 600 秒超时后自动续开**：收到飞书 `200850` / `300309` 时先通过 `card.settings` 原地重新开启 `streaming_mode: true`（上限 48 次），保持逐字增量更新；仅在续开失败或超限时退回普通整卡刷新。dev-debug 真实飞书 630 秒端到端实测通过（`200850` 后续开 `code=0`、继续增量更新 `code=0`、临时群已解散）。
- **重启对账提速且不阻塞事件循环**：Codex 镜像首次恢复改用尾部优先窗口（初始 1 MB，不足按 4 倍扩大，确保包含最近 `task_started` 与游标签名/水位），并在 `reconcile-batch` 每次对账前让出事件循环（`setImmediate`）。104 个真实 Codex 会话压测总耗时从 107 秒降至 7.8 秒。
- **重连轮次可正常 steer 与排队取消显式告知**：重启后已由 live runner 重新接上的 ACP 轮次放行原生 steer，不再卡在 `pendingAcpRecoveries` 变成排队柠檬；`/stop` 取消排队消息时在群里明确列出未交给 Agent 的真人消息，避免静默丢失。
- **重启空窗补发消息不误杀**：新增持久化入站消息账本 `inbound-message-ledger.json`（保留 2 小时、最多 5000 条），接受本实例启动前后 5 分钟空窗创建、启动后 30 分钟内到达且未处理过的飞书补发消息，防止重启期间消息被 5 分钟阈值丢弃或重复处理。
- **验证**：`tsc --noEmit`、`npm run build`、针对性 5 个测试套件 170/170 全绿；全量回归 2927 项（2888 通过，6 项为既有关联无关失败）。

## /fork 选择目标 Runtime，与 /handoff --new 合并（2026-12-25）

- `/fork` 无参数弹出 Runtime 选择卡；`/fork <runtime> [群名]`、`/fork -r <runtime> [群名] [--limit N] [-- 首条指令]` 直接执行。Codex → Codex 仍走原生 thread 分叉；其它组合（含非 Codex 同 Runtime）复用跨 Runtime 续接的历史提取 + 首轮注入。
- `/handoff <target> --new` 改为调用同一实现，`/handoff` 选择卡的「新群」按钮改发 `/fork -r`。新群邀请原群非机器人成员（飞书 chatMembers，单次 ≤50，失败时明确提示仅邀请操作者），转发分叉锚点前 10 条消息（无卡片 checkpoint 时以 /fork 命令为锚点且不转发命令本身）；同一选择卡同一目标防重复建群。
- `/runtime <target>` 新建空白会话且原会话有历史时，卡片提供「携带原会话上下文」（`/handoff <target> --from <原会话>`），复用刚建的空白会话承接，不留孤儿会话；`--from` 只接受本群记住的 Runtime 会话。
- 验证：tsc、build 通过；新增 `fork-cross-runtime.test.ts` 8 项 + 原 fork/handoff 测试全绿。全量 2923 项中 6 项失败，其中 command-dispatch 4 项（`claudeDefaultModel` 字段、tmux 尖括号）在未改动基线上同样失败，agy 真实握手与 ui-service-routes 为环境/偶发，与本改动无关。
- dev-debug 真实验收：真实飞书建群、成员读取（自动排除机器人）、历史定位与转发（3 条，不含 /fork 命令），真实 Antigravity 首轮答出注入的验证代号。dev-debug 已热更新（Bridge PID 113934 connected，UI 4783 HTTP 200）。验收脚本把群主设为用户导致机器人无法解散 2 个临时群，已修正脚本。
- 本地提交 13c4a1d3，未 push/merge。

## Codex 启动及 Fork 修复（2026-11-17，已发布）

- Codex TUI 新输入符 `»` 不再被误判为启动未就绪，同时兼容旧 `›`；提交前稳定等待、菜单识别和错误正文边界保持一致，登录和加载仍不会判为就绪。
- Fork 卡片边界映射只读取原会话到所需边界，避免后续损坏 JSONL 阻断已成功创建的分支。边界内损坏、缺失或不唯一仍明确失败，不修改原始历史。
- 真实故障原记录回放已通过：源 thread 后续第 8960 行的 JSON 截断不影响已选边界；已有分支的 5 个卡片边界唯一映射成功。最终 typecheck/build 及完整回归 2235 pass、6 skip、0 fail。
- dev-debug 真实 Codex 启动、关闭专属测试终端后恢复同 thread、公开 /fork 及分支续聊均通过；用户身份读回源群两张结束卡、分支转发历史及新回复。公开 relay 测试不冒充真人 WebSocket 入站。
- 01:31 标准 `bash scripts/hot-update-bridge.sh --skip-tests` 重启正式 Bridge，无 pull，复用同批完整回归。PID 1342019，61 个绑定、64 个 runtime 及原有 70 个 pane 保留；其他 Bridge 未被该次更新重启。非交互 `node dist/cli.mjs run` 恢复工作台并复用 Bridge，4781 HTTP200；两个启动入口均指向当前 worktree。
- 真实故障分支收到用户新输入 om_x100b6087ada524a4b3a7dd6159064fb，01:32:39 开始恢复、01:32:40.987 恢复成功，01:32:41.987 输入提交成功；现场仍为 `»` 提示符且正在执行用户请求。未代用户重发任务正文，原 thread 保留。
- 已向现有分支群 oc_5f4861f5693dcbe1e8ba05c4f99ef4ef 补传 11/11 条历史并逐条回读，5 个卡片 checkpoint 同步保存，未创建替代群。两个专属测试群已解散并由用户身份回读 dissolved，测试绑定/session 和终端已清理；dev 原有 11 个绑定/runtime 不变。
- 更新日志 /home/tiger/.codelark/logs/hot-update-20261117-013143.log，运行日志 /home/tiger/.codelark/logs/bridge.log；验收、补传及清理证据保存在本 worktree 的 .agent/。本地提交，不 push/merge。

## Bridge 完成通知策略（2026-11-15，已发布）

- 通知按 Bridge 已接受且本轮实际消费的飞书输入 ID 决定；自动轮次只更新卡片，真人追加保留完成艾特。多个发言人在同轮合并通知。
- Codex 原生 goal 事件与托管 goal 工具的结构化结果保留原生身份及更新时间；仅持久化的 active → complete 触发一次通知，同轮与真人完成合并。
- 通知状态及重试队列持久化，恢复时独立于卡片投递水位检查未发送义务；首次见到历史 complete 只作基线。缺少 goal 身份的旧事件不猜测、不触发通知。
- Provider 边界：各 runtime 的真人回执与自动输入适用统一规则；目前只有 Codex JSONL/TUI 路径提供上述 goal 状态。app-server 生命周期尚未输出可靠 goal 事件，Claude/Kimi/Cursor/ZCode 也无对应事件，均不从回复文本补齐。
- 构建、typecheck、全量回归通过：2234 项、2228 通过、6 跳过、0 失败。测试需优先使用 Node 24 原生 bin，避免 ~/.local/bin/codex 包装器依赖真实 HOME。
- dev-debug 已从本 worktree 热更新，执行 `bash scripts/hot-update-bridge.sh --skip-tests`，无 pull；17:14 首次加载新策略，17:36 再次重启验证持久化。当前 PID 41235，原有 11 个绑定/runtime 保持不变，正式 PID 3529557 及 Air/dev-v2 未变。
- 专属群 `notification-policy-1115-15db69` 的真实飞书回放通过：human、goal-auto、every、human-append、goal-complete、merged、replay、restart 共 8 张最终灰色卡，艾特累计为 1/1/1/2/3/4/4/5。机器人身份读取实际消息，内容与目标用户的 mention 均核对通过；重启后的新 goal 完成与追加输入仍合并为一次，重放不重复。
- 测试使用受控 native JSONL 和已接受输入回执回放，未冒充真人 WebSocket 入站或实际定时器发起；路由与定时器另由工作流/端到端回归覆盖。用户重新授权后，18:06 用户身份完整读回 13 条消息：8 张终态卡及 5 条完成通知均符合预期，验收证据保存在 .agent/live-user-evidence.json。
- 18:07 按标准 `bash scripts/hot-update-bridge.sh --skip-tests` 热更新正式 Bridge，无 pull，复用同批已通过完整回归。PID 1664387，App ID cli_aa1034b07878dcdd，实际加载当前 worktree；55 个群绑定、58 个 session 的 runtime、65 个原生终端均保留，其他 Bridge PID 不变。正式启动入口同步当前 worktree。
- 标准 stop/start 仅恢复 Bridge，另用非交互 `node dist/cli.mjs run` 恢复工作台并复用已运行 Bridge：UI PID 2187762，4781 HTTP200；飞书 WebSocket connected，当前会话持续更新成功。初次 card.create 超时已恢复，后续未见 ERROR。
- 更新日志 /home/tiger/.codelark/logs/hot-update-20261115-180708.log；运行日志 /home/tiger/.codelark/logs/bridge.log。专属测试群已解散且用户身份回读 chat_status=dissolved，测试 session/binding/rollout 已移除，dev 原有 11 个绑定/runtime 不变。本地提交，不 push/merge。

## Cursor Agent 新群启动排查（2026-11-06）

- 已核对上游 `huiyeruzhou/codelark` 到 `c5734d9`；没有可直接合并且能解决当前 Cursor 启动问题的补丁，保留本分支已经验证的回合生命周期修复。
- 修复 Cursor tmux 启动时清除父 tmux 的 `TMUX`/`TMUX_PANE`，并显式传递 `NODE_OPTIONS`。真实复现确认旧代理 `10.8.3.10:8118` 会让 Cursor Node 请求报 TLS `wrong version number`；dev-debug 已切换到 `sys-proxy-rd-relay.byted.org:8118`。
- dev-debug 已按新构建重启；build、typecheck、Cursor 定向测试和完整回归通过（2225 项，2219 通过、0 失败、6 跳过）。生产 Bridge 尚未更新，等待 dev 的实际 Cursor 回合验收。

## 流式卡片偶发丢失 header（2026-11-05，修在正在运行的分支上）

- 正式 Bridge 18:24 群 `oc_fb5e7c8820e139085cb9e00e100d2f1a`（`[codelark][running]agentic-midtrain-summary`）的回复卡没有标题栏，也没有 `codex` / `effort` / `model` 标签。对照卡是 `[codelark]tbs-tts` 那种蓝条加 `bridge_id`、`mirror`。
- 正在跑的 dev-debug（PID 680250）和正式 Bridge（PID 692582）都是 `codelark-cursor-followup` 的 `fix/cursor-turn-lifecycle`。输入回执卡创建时没有顶层 header；带 header 的 mirror 卡因为输入交接被丢弃，旧逻辑发现输入卡已存在就直接返回，标题没有抄过来。
- 重复的 `onInputAccepted` 会把后到的 title 或 tags 补上并整卡刷新。空调用不覆盖已有标题。用户 prompt 仍锁在原卡上。
- 修复在正在运行的 `fix/cursor-turn-lifecycle`。全量测试在热更新里跑。typecheck 在上一轮通过。
- 18:48 只热更新了 dev-debug，未 pull，没有跳过测试。当时 Bridge PID 1286569，应用 `cli_aa361b62033adbe8`，WebSocket connected，TERM=`xterm-256color`；工作台 PID 1290625，4783 HTTP 200。正式 Bridge PID 692582、Air 3423804、dev-v2 3423819 未重启。日志 `~/.codelark-dev-debug/logs/hot-update-20261105-184624.log`。
- 18:50 用户在验收群 `oc_97ee7b8d8115e95f46f40df980e4d6a9` 发送了 hi。机器人回的是 Codex 启动失败卡，最后一屏是更新菜单，回复卡没有创建，标题栏不能算通过。正式 Bridge 仍不更新。19:14 的热更新在测试阶段停止，没有重启 dev-debug。
- 11-06 00:37 正式进程仍是 12:36 的 PID 692582。群 `oc_558897e51753298ef811996dcd3f9277`、`oc_7be4117f02b38495008d77e64ef156a9` 的输入卡创建哈希仍是 `45776799ce14`，最终整卡刷新也没有顶层 header。同一时刻本会话卡 `7704727198355606560` 有标题，因为会话标题在建卡前已经存在。
- 00:38 用 `bash scripts/hot-update-bridge.sh --skip-tests` 热更新正式 Bridge，未 pull。同批 header 修复的全量测试已在 18:46 通过；19:14 失败的两项不是这条 header 回归。新 PID 3529557，应用 `cli_aa1034b07878dcdd`，WebSocket connected，TERM=`xterm-256color`。工作台 PID 3557649，4781 HTTP 200。dev-debug 1286569、Air 3423804、dev-v2 3423819 未重启。日志 `/home/tiger/.codelark/logs/hot-update-20261106-003808.log`。已经发出的无标题卡不会补标题。新消息的用户身份回读还没有做。

## Cursor CLI 回合生命周期（2026-11-05，已发布）

- 修复 CLI 追加输入误走 bypass 导致 busy；Desktop steer 保持原行为。
- 按本次用户输入读取完整 JSONL 快照并去重，避免重写历史引起工具续卡刷屏、旧终态提前完成。
- 兼容 2026.10.22 CLI 不输出 turn_ended：独立最终文本加稳定空闲编辑器确认终态。运行中不因 JSONL 静默误杀进程，观察超时保留 tmux。
- 原群首轮恢复验收暴露输入阶段问题：逐行粘贴缺字且 Enter 未提交。改为底部真实编辑器识别和 Cursor 专用整块粘贴；30行中文在新建/重启恢复中的原生逐字回读通过，Working 动画也纳入运行检测。
- 最终全量 2224 项：2218 通过、0 失败、6 跳过，typecheck/build通过；真实 Cursor 工具调用、长操作和重启恢复同一 chat 通过。测试需清除生产 CODELARK_CODEX_CLI_PATH，避免覆盖测试自带的 Codex stub。
- 第二轮dev-debug PID680250，标准 --skip-tests、无 pull，日志 hot-update-20261105-123153.log。真实飞书两条输入均 completed，第二条排队95.1s，同native8855368f，无旧工具回放、0 flush failures，用户身份完整回读通过。
- 正式Bridge已更新为PID692582/UI693337，36个原有runtime绑定保持不变；命令 `bash scripts/hot-update-bridge.sh --skip-tests`，未pull，更新日志 `/home/tiger/.codelark/logs/hot-update-20261105-123644.log`，运行日志 `/home/tiger/.codelark/logs/bridge.log`。原群69f2c8ad冷恢复验收通过，输入含完整来源头及换行，单张completed/grey卡，无旧工具回放，用户身份回读成功。两轮测试群均已核对并解散，证据保留在work。真实飞书输入使用公开CLI relay，本轮未代替用户做WS入站发送。改动本地提交，未push/merge。

## 群名运行状态与 concise 默认关闭（2026-11-05，dev-debug 首轮验收未完成）

- Bridge 在飞书群回合开始时把群名写成 `[codelark][running]任务`，完成提醒成功 @ 任务 owner 后改成 `[codelark][done]任务`，停止或失败只去掉状态标记。bot 前缀保持在前；没有前缀的群先补当前 bot 名称。Agent 不维护。单聊和云文档不改名。
- 未设置的 concise 默认关闭；显式 on/off 仍按会话保存，并被 `/new`、`/clear`、`/fork` 继承。
- 全量 2218 项：2205 通过、7 失败、6 跳过。这 7 个失败都是 local-e2e 在 `TERM=dumb` 下 Codex TUI 拒绝启动，与群名逻辑无关。同一代码用 `TERM=xterm-256color` 重跑 local-e2e：15 通过、0 失败、6 跳过。typecheck 通过。
- dev-debug 已用 `bash scripts/hot-update-bridge.sh --skip-tests` 更新，未 pull。Bridge PID 3595077，应用 `cli_aa361b62033adbe8`，WebSocket connected；工作台 PID 3622182，4783 HTTP 200。正式 Bridge PID 2951757、Air PID 3423804、dev-v2 PID 3423819 未动。日志 `~/.codelark-dev-debug/logs/hot-update-20261105-010303.log`。
- 验收群 `oc_2318abe0daffe49ace69b6c5f3686a2a` 已由用户身份创建，bot 已在群内。当前用户令牌没有 `im:message.send_as_user`，不能代发触发消息。
- 06:55 用户在该群发送「好」。用户身份回读群名仍是 `clk-activity-1105`，bot 回复「Codex tmux 启动失败」。原因是热更新工人继承了 `TERM=dumb`，Codex 拒绝启动 TUI，回合没有开始，所以没有走到群名改写。这条不是验收通过。正式 Bridge 仍不更新。
- `buildCodexTuiEnv` 在 `TERM` 为空或 `dumb` 时改为 `xterm-256color`。dev-debug 已于 07:41 重新热更新，未 pull，`--skip-tests`。当时 Bridge PID 4147359，工作台 PID 4153634。日志 `~/.codelark-dev-debug/logs/hot-update-20261105-074059.log`。
- 用户确认状态标记放在 bot 前缀后面，例如 `[codelark][running]`、`[codelark][done]`。定向测试通过，typecheck 通过。dev-debug 于 07:51 按新顺序热更新，Bridge PID 60146，工作台 PID 65211。日志 `~/.codelark-dev-debug/logs/hot-update-20261105-075150.log`。
- 07:43 旧顺序那轮成功：用户身份读到 `@吴翰林 已完成`，群名被改成 `[done]clk-activity-1105`。07:57 再发「hi」时 Codex 0.165 停在 `enter continue · esc skip` 更新菜单，旧识别规则不认这个页脚，启动超时后清掉 tmux，群名没有再改。已把该页脚视为更新选择。定向 6 项通过，typecheck 通过。dev-debug 于 08:02 热更新，未 pull，`--skip-tests`。Bridge PID 146020，应用 `cli_aa361b62033adbe8`，WebSocket connected，TERM=`xterm-256color`；工作台 PID 167599，4783 HTTP 200。正式 Bridge PID 2951757、Air PID 3423804、dev-v2 PID 3423819 未重启。日志 `~/.codelark-dev-debug/logs/hot-update-20261105-080202.log`。正式 Bridge 仍不更新。

## Cursor 子目录启动兼容（2026-11-04，已发布）

- codelark-dev-cursor实际已登录并执行模型任务，但chat元数据按cwd存放，transcript按Git根存放，旧查找逻辑误报JSONL超时。补齐最近Git根候选路径，兼容worktree的.git文件和旧cwd路径，保持实际工作目录及会话身份不变。
- 显式传递Bridge代理环境，避免继承旧tmux代理；等待输入框稳定后发送，提交确认须看到输入框，避免重绘时误报已接收。
- Cursor定向31/31、全量2207通过/0失败/6跳过，typecheck/build通过。代理环境下原生CLI的WritableIterable is closed通过专用配置network.useHttp1ForAgent=true解决；不强制修改所有用户/全局配置，原hooks、策略及聊天目录共享。
- dev-debug标准热更新PID2917065/UI200；全新群真实Grok新建、续聊、停止本测试独占tmux后恢复同chat三轮完成，用户身份回读答复逐字正确、灰色终态、flushFailures=0。证据work/cursor-first.json、cursor-second.json、cursor-resume.json。旧异常chat仍有原生JSONL额外文本，明确记录失败未作为验收证据；该原生历史问题不宣称已修复。
- 正式Bridge于23:42更新为PID2951757，35个原有runtime/群绑定、当前Codex PID3417918和其他Bridge保持，WS/UI200正常；使用bash scripts/hot-update-bridge.sh --skip-tests（同批全量已通过，无pull），日志~/.codelark/logs/hot-update-20261104-234239.log及~/.codelark/logs/bridge.log。
- 原codelark-dev-cursor群通过公开/t接回native69f2c8ad（新Bridge ID b6b8e2c0），恢复群名，实际Cursor PID2953151使用专用HTTP/1配置。用户身份回读最终卡om_x100b6181786064a4dd6275fe3bf9113，正文精确为“Cursor连接已恢复”，零flush错误；用户后续真人消息已进入同chat，正在进行其新任务，未打断。证据work/cursor-original-verified.json。
- 两个本任务测试群均以创建它们的bot身份解散，并由user身份回读dissolved，专属测试tmux已停止；全局Cursor网络设置保持原值，临时隔离登录配置已删除。启动入口~/.codelark/run.sh及~/.codelark-dev-debug/run.sh保留专用配置与当前部署路径。代码仅本地提交，未push/merge。

## Concise 原生容量窗口（2026-11-04，已发布）

- 用户在回滚3KB版本后，要求恢复过程窗口并扩大到飞书消息卡原生容量，给goal等信息留足空间。官方CardKit update/create Markdown原文确认30KB、JSON2.0最多200元素/组件。
- 恢复固定窗口逻辑，整卡30,000字节/200组件，正文选择额外预留2,048字节/8组件；prompt/goal各4,096字节预览，全部元信息计入实测整卡预算。运行/续卡冻结/终态检查统一使用concise预算，完整模式仍保持18KB阈值。
- 添加超过18KB最终答复与长goal/prompt的单卡和完整续卡回归；已按dev-debug真实验证、再更新当前Bridge的顺序发布。
- 全量2203通过/0失败/6跳过，typecheck/build通过。真实dev-debug CardKit边界测试：40次创建/更新零错误，最大27933字节，过程增长保持单卡并正确淘汰，完整历史与goal尾部保留在详情；13089字节最终正文连同超长goal/prompt单卡送达，82889字节/1500行答复6张卡逐行完整。该临时群已解散，证据work/concise-native-live.json。
- dev-debug于01:02更新为PID1107114，UI1107378/HTTP200；日志~/.codelark-dev-debug/logs/hot-update-20261104-010206.log。真实模型100行最终答复单卡完整送达，流式最大14079字节，更新零失败；用户身份回读通过，模型测试群也已解散，证据work/concise-native-model-readback.json及concise-native-model-cleanup.json。
- 当前Bridge于01:06更新为PID1110905，使用bash scripts/hot-update-bridge.sh --skip-tests，未pull，同批全量已提前通过。40个原生进程、29个session/runtime和群绑定全部保持；其他Bridge未变，WS connected、工作台HTTP200。热更新日志~/.codelark/logs/hot-update-20261104-010624.log，运行日志~/.codelark/logs/bridge.log。
- 用户身份回读当前卡om_x100b619505f9e0a4c099d70ef8dfa9f，过程窗口出站已达6822字节，超过旧3KB限制，部署后日志无ERROR。证据work/concise-native-production-verified.json及concise-native-production-card.json；本地提交，未push/merge。

## 代理 CONNECT 530 重试已发布（2026-11-03）

- cdc2661为可重放的飞书HTTP请求增加有限退避重试，仅当代理CONNECT明确返回530时触发；保持原请求及uuid，不重放源站错误和上传流。
- 用户确认更新后，完整回归2187通过、0失败、6跳过；先dev-debug再默认Bridge按标准脚本--skip-tests发布，无pull。保留运行中的健康代理10.8.3.10:8118及所有会话环境。
- dev PID693318、生产PID696132，工作台和飞书连接正常；36个原生Codex进程、全部runtime/群绑定及非目标Bridge保持。默认Bridge更新后44次消息/CardKit请求全部成功。
- 两应用真实建群、读取成功，dev测试群已解散。生产测试群oc_0f8d89149f22799a524905f7b9157074清理受阻：应用cli_aa1034b07878dcdd的tenant身份缺少im:chat:delete，HTTP400/code99991672，待开通后清理。
- 生产热更新日志~/.codelark/logs/hot-update-20261103-155009.log，运行日志~/.codelark/logs/bridge.log；完整备份与验收记录deployment/{dev,production}。

## Concise 固定容量过程窗口（2026-11-04，已发布）

- 00:28真人验收通过：用户测试a/b的WebSocket事件明确来自dev-debug应用，两条分别于约1.86s/1.76s建卡。B在A运行中到达，A封口为灰色续接卡，最终“收到测试b。”仅在B卡；用户身份回读确认A及此前模型完成卡未被覆盖。证据work/concise-human-verified.json。
- 00:31正式Bridge已用bash scripts/hot-update-bridge.sh --skip-tests更新（未pull，同批完整回归已通过），新PID1035043。当前原生进程3417918保持，29个session/runtime及群绑定保持，其他三个Bridge未变；飞书WS connected、工作台4781 HTTP200。日志~/.codelark/logs/hot-update-20261104-003120.log及~/.codelark/logs/bridge.log。
- 正式群新卡om_x100b61948837b8a0df297057f2b9f04已用用户身份回读，工具/过程随窗口覆盖、出站最大2743字节。本次真人验收群已解散并回读dissolved；证据work/concise-production-card.json、concise-production-verified.json及concise-human-cleanup.json。本地提交，无push/merge。
- 发布核对边界：全局ps快照40个codex进程中39个保持，另PID1028518退出，发布前未保存该PID命令/归属，不能断言全部40个均保持或归因于发布。已单独确认当前原生进程、29个绑定及所有现存绑定tmux的Codex进程未重启。

- 2026-11-04 00:25最新状态（下方为此前阶段记录）：本地功能提交已基于e88d141保留cdc2661代理重试修复。完整回归2208项，2202通过/0失败/6跳过，typecheck/build通过；未push/merge。
- 真实3k CardKit及用户身份完整卡片回读通过：窗口淘汰、详情全文、超大预览、200并发工具汇总、600行最终答复完整分布于11张续卡、超过十分钟原卡恢复与灰色终态。证据work/concise-live-f40cd808，最大出站2743字节，耗时617747ms，测试群已解散。
- 受控Mirror输入加真实CardKit另验收精简/完整各5种来源，共10场景30张卡，确认两条被接受输入分别预建卡、重复ID去重、最终答复归属最新消费输入，旧卡冻结；测试群已解散。证据work/concise-live-boundaries.log。此项不冒充真人WebSocket测试。
- dev-debug于00:15使用bash scripts/hot-update-bridge.sh --skip-tests更新，未pull，同批完整回归已通过；Bridge PID1024232，UI PID1025402，端口4783恢复。日志~/.codelark-dev-debug/logs/hot-update-20261104-001503.log及logs/bridge.log。
- 新部署真实模型6次工具调用通过，单卡15次刷新零失败，最大2741字节、终态2595字节；用户身份回读确认最后过程/工具及完整最终答复，灰色且显示已结束。证据work/concise-model-final-card.json。
- 当前正式Bridge尚未更新。真人连续输入待用户在[验收群](https://applink.feishu.cn/client/chat/open?openChatId=oc_4b8017463b83835e55ba64bb76b84ff9)发送；最新用户身份消息列表尚无真人输入。保留该群直到此项完成，再清理并推进正式发布。

此前阶段记录：

- 默认展示过程说明和工具，保留最终答复；按用户查看样例后的确认，concise整卡3,000字节/26组件，完整单元淘汰、运行项保护、超大预览与并发汇总。详情保留完整过程并分页；不改模型上下文或 fork。
- 已覆盖 SDK/Mirror 过程保留、工具晚到、旧内容不复活、窗口 handoff、超长中文、终态续卡、用户输入分卡和 goal/user_goal 分类。第一轮完整回归仅两项旧 final-only 断言失败，已更新；定向 113 项及新增卡片/状态 41 项通过，后续修改需完整复跑。
- dev-debug 首轮真实回读发现增量批次留下旧工具，已将窗口变化改为整卡覆盖。第二轮窗口、详情全文回看、灰色终态真实回读通过，跨十分钟恢复仍在运行，尚未宣称完整验收或部署。证据保存在 work/concise-live-*；失败轮测试群已清理。
- 当前正式 Bridge 仍使用此前构建；本功能未提交或发布。后续完成全量回归、真实超大最终答复及运行中追加输入、dev-debug 部署验证后再更新当前 Bridge。
- 2026-11-04：3k最终实现完整回归2202项，2196通过/0失败/6跳过；typecheck通过。小预算暴露流式答复挤出最后工具的问题，终态将最终答复独立后一次重选最近过程，之后重试保持窗口。真实3k窗口/详情/超大工具/并发汇总/完整长答复续卡已回读通过，十分钟恢复待收尾。部署前发现现行Bridge来自e88d141代理修复基线，需保留该修复后再发布。

## 飞书代理故障恢复（2026-11-03）

- 用户截图 `/new new-api-tts` 返回 HTTP 530。日志确认 15:10 创建群聊失败；卡片更新也同时收到代理返回的 `530 Origin DNS Error`。
- 同一代理域名 `sys-proxy-rd-relay.byted.org` 的节点对比：`10.8.6.104:8118` 无法建立飞书 CONNECT 隧道，`10.8.3.10:8118` 正常返回飞书 API 响应。本机直连超时。
- 恢复方案：保持现有构建和会话，先在 dev-debug 切换至正常代理节点并真实创建/读取/解散群，再恢复当前 Bridge。此为运行环境故障，无需修改建群业务逻辑。
- 已完成：dev-debug 测试群创建、读取和解散均成功；实例 PID 646410 已连接飞书。当前 Bridge PID 648268 于 15:19:56 恢复连接，真实消息发送及卡片更新成功，工作台 4781 返回 HTTP 200。Air 和 dev-debug-v2 未重启。
- 本次是故障节点隔离：目标实例 HTTP(S) 代理固定至同一代理池的正常节点，不修改全机代理或上游 DNS。原代理配置已保存在目标 home 的 runtime/proxy-recovery-before.json；后续若用旧环境手动重启，应先复查代理节点，避免恢复故障路由。

## 当前验收状态（2026-10-29）

- 用户认可后，22:23正式Bridge已热更新本版分卡、自动输入计数、模型标签及终态样式，PID2996247，当前会话/native进程不变，其他三个Bridge不变。完整回归2170通过、0失败、6跳过；工作台4781已恢复HTTP200、飞书WS connected。使用标准热更新脚本，未pull、未跳过测试；运行中真人A/B仍未单独实测，不将版本认可记为该场景通过。

- 新独立测试应用已启动为 dev-debug-v2，真人 hi/hello 无需 @ 均实际到达新 Bridge；各自新建回复卡（约1.28秒/0.86秒），用户身份回读确认旧卡未覆盖、模型标签正确。运行中追加消息仍待验收，正式实例尚未更新。
- 终态视觉已部署 dev-debug-v2：正常完成卡片使用灰色标题栏，底部显示“已结束”及“耗时”；冻结续接卡同样变灰并保留续接提示，运行态及失败/停止的明确状态保留。224项定向回归、typecheck/build通过；真实模型回复后以用户身份回读完整卡片，确认template=grey及终态文案。正式Bridge仍待运行中追加消息验收后更新。

- 20:52 dev-debug 已更新入站诊断（PID 2930990），真实 SDK 回调确认 WebSocket connected；入站日志可关联 Event ID、应用/租户、消息 ID 与接收进程。补丁飞书适配器测试128/128、typecheck/build通过。此项补齐定位能力，不等于未知来源登录失败已解决，仍待真人连续输入验收。
- 用户已恢复部署并取消 commit 前人工 review；Agent 自行端到端审阅、验证及本地提交，仍按 dev-debug 先验收、再更新当前 Bridge 的顺序。
- 完整回归 2168 pass / 0 fail / 6 skip，typecheck/build 通过。追加工具详情绑定竞态修复后，22 项定向回归及 typecheck/build 通过。dev-debug 已部署最新构建（PID 2774097），当前 Bridge 保持旧版本。
- 已核验 dev-debug 应用、机器人及吴翰林用户身份。用户明确无法申请 im:message.send_as_user，停止申请，真人入口由用户手动发送验证。
- 真实模型 relay 基线已完成；精简/完整各运行 /every、/then，四场景用户身份回读通过，真实原生日志重放均为零真人输入。完成后已取消本任务定时输入，恢复精简模式；证据 work/bridge-live/automation.json、native-replay.json。
- 用户17:46手动消息收到同应用的 Codex 登录页失败卡，但该消息/thread 不在本机 dev-debug 的日志与会话目录；本机随后真实模型正常。失败响应来源尚未定位，需排查同应用其他实例，再完成真人连续输入验收。当前 Bridge 不更新，测试群保留供验收。

## 长会话模型标签（2026-10-29，dev-debug 验收中）

- 模型名读取不再受日志末尾 2 MiB 限制，采用逆向分块查找及追加缓存，避免长工具输出导致标签退回“跟随线程”。
- 处理跨块记录、半行追加和日志替换/截断；不修改实际模型设置。
- 相关测试 52/52、typecheck、build 通过。只读当前真实日志返回 gpt-6-astra/high，首次查询约 17 ms、缓存查询约 0.4 ms；线上卡片实测尚未完成。

## 自动触发与真人消息分卡（2026-10-29，dev-debug 验收中）

- 修复 concise 将零真人消息误算作一条，以及终态漏分第一条真人消息的问题。
- /every、/then 在全部运行时入口保留来源；共享展示层将定时输入及带 codelark_source 的 relay/条件监控归为 system，不消耗真人消息边界。goal 原生内部上下文继续隐藏。
- 真人输入携带消息 ID；app-server、tmux、Desktop、PTY 在提交成功后预建卡，SDK 在任务接收后预建卡。原生历史按相同 ID 接续，重复投递及历史补齐不再额外分卡。
- 连续输入先分别建卡，输出归属于运行时已消费的对应输入，待消费输入不抢前一回复。旧卡按已展示内容冻结，终态答案、完成提醒及 fork 检查点使用正确卡片；同一原生轮次仍共享工具详情。
- 覆盖创建/更新在途、延迟消费、相同正文不同 ID、重复投递、过时快照、终态早于创建、Adapter handoff、原生 JSONL 来源重放与仅终态携带答案。SDK 历史中的真人追加也走统一来源识别。
- dev-debug 应用隔离 API 验收通过：精简/完整各5场景，共30张真实卡，用户身份回读确认预建、归属和最终内容；两个本任务测试群均已解散。此为受控 Mirror 事件加真实 CardKit，不等同于真人 WebSocket/真实模型自动调度验收。
- dev-debug 已部署，正在完成真人入口和模型调度验收；当前 Bridge 尚未更新。

## 流式超时原卡恢复（2026-10-28）

- 修正200850/300309超时或关闭被当成内容超限的问题：原卡重开流式并最多重试一次当前更新；200860真实体积超限仍分页。
- 保留恢复期间的最新输入，终态关闭后禁止异步重开。修正concise续接旧卡恢复为Thinking的布局查找问题。
- typecheck/build及完整回归通过：2143 pass/6 skip/0 fail。dev-debug部署后两种模式均实测超过11分钟，收到平台真实200850后在原card/message上重开，最终答复和完成提醒送达。
- concise全程1卡；full在原卡恢复后因工具详情接近预算正常分成2卡，游标推进及分页日志已核验，未因超时新开卡。通过公开relay运行真实模型，用户身份回读；非真人WS输入测试。两测试群均已解散，证据work/stream-reopen-live。
- 已热更新当前Bridge（PID2229263），当前session/thread/native进程及其他Bridge未变，工作台HTTP200。命令`bash scripts/hot-update-bridge.sh --skip-tests`，未pull，同批完整测试已通过；日志`/home/tiger/.codelark/logs/hot-update-20261028-221701.log`，Bridge日志`/home/tiger/.codelark/logs/bridge.log`。本地提交，未push或merge。
## 完成后自动 @（2026-10-28）

- Mirror与SDK正常交付完成后，回复结果卡片发送一条原生“@用户 已完成”；读取群绑定最新用户，支持执行期间补充输入，保留原有卡片样式。
- 按会话/轮次持久去重并携带飞书uuid。停止/失败/active goal/单聊/云文档/无有效用户不提醒；mirror接管结果的情况下由mirror独占完成通知，避免SDK重复。
- 最终typecheck/build及完整回归通过：2136 pass/6 skip/0 fail。dev-debug真实模型concise/full、用户身份读取原始mentions和parent_id、重启去重验收通过，两轮测试群均已解散。输入通过公开relay注入，非真人WS消息；手机通知弹窗不在本次可观察范围内。
- 已于20:52按授权热更新当前Bridge（PID2169257），当前session/thread/native进程不变，其他Bridge不变，工作台HTTP200。实际命令`bash scripts/hot-update-bridge.sh --skip-tests`，未pull，同批完整测试已通过；更新日志`/home/tiger/.codelark/logs/hot-update-20261028-205205.log`，Bridge日志`/home/tiger/.codelark/logs/bridge.log`。本地提交，未push或merge。

## 测试群清理（2026-10-28 20:01，已完成）

- 用户已开通dev-debug应用im:chat:delete，应用scope阻塞解除，但机器人解散仍返回232017群角色拒绝，管理员身份也不足。入口群临时增加的bot管理员已撤回，未留权限变更。
- 用户确认授权后完成im:chat:delete增量登录，以群主用户身份成功解散13个已用完测试群，逐个GET回读chat_status=dissolved。清单另1群此前已解散，合计14群全部关闭，pending=[]，cleanup.exit=0。
- 创建证据、身份/租户/群主及live session idle检查、删除结果和回读均保存在work/test-group-cleanup。当前工作群未改动，Bridge未重启。

## 上游 PR 准备（2026-10-28）

- 已在隔离副本基于上游 main77387fc 整理消息分卡及 /fork，23 文件；排除本机记录和独立修改。候选补丁 work/upstream-pr-review.patch，说明 work/upstream-pr-description.md。
- typecheck/build/docs:build 通过；完整测试 2209 通过、6 跳过、1 失败。唯一 Claude 升级负对照失败在未修改上游也复现，PR 说明如实记录。
- 现有 GitHub 凭据返回 401 Bad credentials，需有效登录；提交仍待用户 review。未 commit/push/创建 PR，未部署此上游集成副本。concise 尚在行为讨论阶段。
- 用户随后提供新 PAT，已验证账号 wu-han-lin 及两个仓库可读；写权限/跨 fork PR 创建尚未实测。提交仍待上一份审阅补丁的确认。
- 用户已确认 review；提交 23f7d8e 已推送 wu-han-lin/codelark 的 feat/feishu-card-fork。上游创建 PR 被 PAT 权限拒绝（403 Resource not accessible by personal access token），尚无 PR 编号。后续只需有效的跨 fork PR 认证或网页创建，无需重复 review；当前 Bridge 未变。
- 用户提供 classic PAT 后，已创建 [上游 PR #25](https://github.com/huiyeruzhou/codelark/pull/25)，标题 feat(feishu): fork Codex conversations from message cards。已回读验证分支、提交23f7d8e、正文与目标main，状态open/非draft，无合并冲突。测试限制已如实写入 PR；尚未合并，当前 Bridge 未变。

## 分叉转发窗口与权限提示（2026-10-28）

- 新群只逐条转发所选卡片及之前最近 10 条有效消息，最多 11 条；直接 /fork 与回复卡片均适用。Agent 仍继承截至分叉点的完整原生历史。
- 读取按卡片时间倒序查询，精确定位 ID 后收集窗口即停止，覆盖同秒、跨页、删除/系统消息及 810 条历史回归。
- 修复快速转发后分支立即续聊的 active writer 冲突：对刚创建的空闲分支 archive/unarchive 释放占用，源会话不变。原生验证确认完整历史不变且立即可恢复。
- dev-debug 真实验证通过：用户身份读回 11 条内容/顺序一致，API 仅读一页，立即续聊正确回答未转发的更早 ALPHA/BETA，源历史不变，成员包含用户和目标机器人。证据 work/fork-window-live-verified/state.json；本轮使用公开 CLI relay，非新的用户 WS 入站测试。
- dev-debug 与当前 Bridge 的 group_authorized 均为 true，关闭后续“群聊消息权限确认”提示；真实新群未出现提示，已有历史提示未撤回。dev-debug 关闭 Codex 启动升级检查，避免升级弹窗阻挡恢复。
- typecheck/build 通过，完整回归 2119 通过、6 跳过、0 失败。dev-debug gate 通过后已更新默认 Bridge1686349，UI1686735/4781 HTTP200；App/session/thread/群绑定不变，当前群卡片请求成功，dev-debug/Air 未重启。
- 部署执行 bash scripts/hot-update-bridge.sh --skip-tests，无 pull；同批完整测试已通过，更新中不重复运行。日志 /home/tiger/.codelark/logs/hot-update-20261028-160908.log，运行日志 /home/tiger/.codelark/logs/bridge.log，验证证据 work/fork-window-default-update/verification.json。改动等待用户 review 后提交，未 commit/push/merge。

## 已完成

- 基于 `39944a6` 保留每次用户输入独立分卡逻辑，运行部署及当前群消息读取已核实。
- 回复卡片发送 `/fork [新群名]`，持久保存已封口卡片的历史边界，使用 Codex 原生分叉创建独立 thread、飞书群及绑定。
- 保留原会话；继承配置和工作目录；明确拒绝缺失边界、未封口卡片、记录中间分页及不支持的 runtime。
- 隔离真实 Codex 运行验证：恢复和续聊请求保留 A、排除 B，原历史不变。模型响应使用本地模拟服务。
- 全量测试 2104 通过、6 跳过；最后调整后的针对性回归 122 通过。最终 typecheck、build、diff 格式检查通过。
- 真实飞书测试完成 A/B 独立分卡、第一张卡边界分叉、新群及独立绑定创建、分支说明发送；通过 bot 完整卡片回读确认 A/B 分离。

## 验证边界

- 用户身份未登录，当前只有已验证 bot 身份；用户端视觉效果仍需用户查看。
- 成员列表回读返回 99991672，bot 缺少 `im:chat.members:read` 等任一所需 scope；建群请求包含操作者且成功，但未完成成员列表二次核验。
- 测试群使用隔离状态；生产 Bridge 未加载 fork 功能。此前按用户消息分卡功能已在线，最新消息的分卡约有 13 秒延迟。

## 部署进度

- 用户已授权删除提交前 review 要求、提交并部署；上级 AGENTS.md 对应规则已删除并提交为 `0c6487c`。
- 纳入当前部署副本已有的 `/new` 表单默认目录、群元数据缺失时避免误归档及测试启动器隔离修复。部署前完整回归 2105 通过、6 跳过，typecheck 通过。
- 使用 `bash scripts/hot-update-bridge.sh --skip-tests` 部署本分支，继承当前默认 Bridge 的实际环境；不 pull，测试已在更新前执行。
- 不推送远端、不合并主分支。

## 分页历史分叉修复

- 已用原生 Codex thread/start 和两轮对话复现 stale path；临时快照沿用源 thread 身份会与已登记的分页存储路径冲突。
- 快照改用独立身份和自包含 rollout，保留到卡片边界的原生内容。真实续聊请求已验证保留 A、排除 B，原会话仍可继续。
- 默认测试 Bridge 为 `dev-debug`，App ID `cli_aa361b62033adbe8`。用户提供凭据后已启动，飞书 SDK 确认 `ws client ready`；独立目录 `~/.codelark-dev-debug` 和 `~/.codex-codelark-dev-debug`，工作台端口 4783，HTTP 200。未重启默认 Bridge 或 Air。
- typecheck、build 和完整回归通过：2107 项通过、6 项跳过、0 失败；原生回归确认选中边界之前的用户消息和 Agent 回复进入续聊请求，后续消息被排除。
- 原生历史有效性已通过文件和实际模型请求验证；本地模拟模型不代表外部模型验证，用户身份视觉验收未完成。
- 实例入口：`bash /home/tiger/.codelark-dev-debug/run.sh start`；直接加载本修复分支构建，不切换全局 CLI。日志位于 `~/.codelark-dev-debug/logs/bridge.log`。未配置开机自启；目标机器人真实群 `/fork` 验证仍待进行。

## dev-debug 真实分叉验收

- 新增 `scripts/verify-feishu-card-fork.ts`，固定 dev-debug App/profile，检查实际进程目录和用户身份，支持保留证据与恢复测试；未完整授权时在写操作前失败。
- 用户身份已验证为目标企业应用中的吴翰林。`im:message.send_as_user` 未授予，实际发送返回 missing_scope；按用户要求不再申请，改用 `--manual-fork`：通过公开 CodeLark CLI 准备对话，用户亲自回复卡片触发 `/fork`，随后自动验证分支续聊及原会话隔离。
- 已在独立源群 `oc_97b9a596a27f4a1f1e0a5ed9e44f847d` 使用真实 Codex/model 完成 A/B 两轮，独立卡片和边界均已验证，用户身份读回确认 ACK_ALPHA/ACK_BETA。用户实际回复 B 卡创建分支 `oc_14eb10910087b9db6d0b873d7e68a685`；该分支预期保留 A/B，不能按 A 截断场景宣称 B 被排除。

## 默认分叉与群历史转发

- 直接 `/fork [新群名]` 选择当前 session/thread 最近 completed 卡片；显式回复仍精确选择原卡片，失败、中断、继续分页不作为默认候选。
- 新群按时间顺序逐条原生转发至选定卡片（含），系统/已删除消息除外；读取失败不建群，部分失败报告已转发数量及新群链接。
- 转发卡片的原生边界通过 record type/payload 精确匹配到新 thread，适配 Codex 对 timestamp/ordinal 的重写，允许继续从分支历史卡片分叉。原生 mirror 不重复回放已转发历史。
- 已为用户现有 B 分支补齐 A/B 卡片，用户身份读回成功，成员确认含用户与目标机器人。真实续聊验证 A/B 保留、分支 GAMMA 不进入原会话；原会话继续正常响应。
- 默认分叉先通过公开 CLI relay 验证；随后用户 19:39 亲自发送不回复卡片的命令，创建群 `oc_c08cbc95b5f839f6f7472959b47c7038`，实际飞书入站正常，选中最新 completed 卡片，逐条转发 8 条消息。用户身份完整读回确认内容和顺序与原群截至边界完全一致。
- 用户 19:40 回复 B 卡创建 `alpha-only` 群 `oc_08e0780cc1aa029832419421074fae1a`，转发 A/B 两条，排除之后的第三轮。两个新 thread 的完整对话 payload 与对应原生前缀精确相同，checkpoint 有效，成员、工作目录、配置继承通过，源历史未变。群名不决定边界；本次不是回复 A 的测试。审计证据：`work/fork-live/actual-user-final-audit.json`。
- 带 @ 的默认/回复命令真实入口均已验收；最初无 @ 的 unknown-command 不在本机入站日志中，来源仍未定位，不宣称无 @ 路径已验证。
- 修复续聊后 activeRuntime 缺省导致 Codex 误拒绝，沿用有效 runtime 解析。最新 typecheck/build 通过，完整回归 2114 通过、6 跳过、0 失败。仅更新 dev-debug，Bridge PID1228024 / UI PID1227945，4783 HTTP200；默认和 Air 未变。无 pull，未省略本批完整测试。
- 本轮用户重新提供的 AGENTS.md 含提交前 review 要求，已提出具体 review 请求；修改尚未提交，未推送或合并。

## 当前聊天 Bridge 更新（2026-10-28）

- 用户明确授权更新承载当前聊天的默认实例，已部署与 dev-debug 验收一致的 fork 修复、默认最新完成边界和逐条转发功能。保留 App ID `cli_aa1034b07878dcdd`、当前 session/thread 与群绑定。
- 执行 `bash scripts/hot-update-bridge.sh`，未 pull、未跳过完整测试：2114 通过、6 项既有跳过、0 失败，构建成功。默认 Bridge PID1563784，工作台 PID1568021 / 4781 HTTP200，当前群卡片更新成功；dev-debug 和 Air 未重启。
- 更新日志 `/home/tiger/.codelark/logs/hot-update-20261028-151806.log`，运行日志 `/home/tiger/.codelark/logs/bridge.log`。权限自动检测仍只是已讨论的改进方案，未包含在本次部署。
# 默认 Concise 展示

## 每卡 Prompt 与 Goal

- concise 主卡携带对应用户 prompt；收到消息时预建卡并固定原文，后续输入、心跳和过时历史不能覆盖归属。Mirror 与 SDK 的运行和结束卡共用元信息，长 prompt/goal 复用折叠组件保留全文。
- goal 显示实际目标及状态，支持清除；自动续跑与 relay 不补造用户 prompt。兼容 Codex 原生 goal 事件以及当前工具返回的结构化 goal 结果，结果需匹配本 rollout 的线程身份。
- 341 项定向测试、typecheck/build 通过；完整回归 2177 通过、0 失败、6 跳过。新独立测试应用真实 CardKit 的 8 个阶段由用户身份完整回读，覆盖排队 A/B、冻结旧卡、goal 更新和清除、长文本；临时验收群已解散。
- 真实模型公开 relay 验收通过：同卡显示 Goal Active 到 Complete，结束变灰、保留最终答复，无伪造用户 prompt。证据 `work/new-app/concise-model/evidence.json`。此项是模型/relay 验证，A/B 是受控 Mirror + 真实 CardKit，不冒充新增真人 WebSocket 验收。
- 2026-10-29 23:10 执行 `bash scripts/hot-update-bridge.sh --skip-tests`，无 pull，复用同批已通过完整回归；正式 Bridge 更新为 3059109，WS connected，原生 pane 479418、会话和其他 Bridge 不变。单独恢复工作台 UI 后 4781 HTTP200。更新日志 `/home/tiger/.codelark/logs/hot-update-20261029-231007.log`，Bridge 日志 `/home/tiger/.codelark/logs/bridge.log`；当前群用户身份回读已确认 concise_goal 可见。新输入卡使用新展示，未批量回填升级前历史卡片。

- 空的 mirror 占位卡不再标成“已续接到下一条”。输入卡已经接管时，没有 prompt、goal、工具或正文的占位消息会被撤回；已有正文的旧卡仍保留续接标记。

## 工具详情按需查看

- 用户选择独立详情卡：主卡灰色工具计数旁提供入口，第一次点击才回复详情，翻页/刷新复用同一张卡。
- mirror/SDK 在过滤展示前保存规范化工具快照；按轮次、通道和群隔离，完成及重启后可读。阅读快照固定，刷新回到最新快照第一页。
- 复用既有工具渲染和容量分页，包括超长单工具输出；按钮操作不进入 Agent 路由、不影响完成 @。
- 修复 concise 隐藏用户正文导致运行中追加消息不分卡：独立记录输入边界，连续输入及立即收尾都逐张推进；工具状态刷新和查看详情不分卡。
- 类型检查、构建及完整回归通过（2151 pass、6 skip、0 fail）。dev-debug 真人查看/前后翻页、450行 API 分页、400行真实模型输出和更新后复用均通过；真实模型运行中追加输入生成第二张主卡，最终回复在最新卡，同轮共享详情。
- 两个本任务测试群已逐个用户身份解散并回读确认；证据保留在 work/tool-details-live 与 work/tool-details-api。
- 2026-10-29 00:33 已执行 `bash scripts/hot-update-bridge.sh --skip-tests`，无 pull，跳过的是同批已通过的完整回归。默认 Bridge PID2347270，原生 Agent PID1789046、会话/绑定及其他 Bridge 不变，UI4781 HTTP200；验收器 exit0。更新日志 `/home/tiger/.codelark/logs/hot-update-20261029-003250.log`，Bridge 日志 `/home/tiger/.codelark/logs/bridge.log`。

- 默认开启 `/concise`，执行中同一卡片以灰色小字更新“工具调用 · N (concise模式, 不可展开, /concise off切回)”，结束后保留该汇总及最终答复。
- 运行中与终态共用汇总文案，首次建卡占位也保持一致；正常最终答复不受灰色字号影响。此次修正 typecheck/build 和完整回归通过，2133 pass/6 skip/0 fail。
- dev-debug 真实模型运行中1/2次工具计数及最终答复均用户身份读回通过，同卡更新、旧文案消失、模型标签和状态栏保留。证据 work/concise-bridge-live-v2/release-running-display.json；复用已有测试群，未新增群。
- 19:31 新文案已更新当前 Bridge2092046；验收也捕获到运行中0次计数。原生进程、会话与群绑定不变，UI HTTP200。执行 bash scripts/hot-update-bridge.sh --skip-tests，无pull，同批完整回归已通过；日志 /home/tiger/.codelark/logs/hot-update-20261028-193052.log，运行日志 /home/tiger/.codelark/logs/bridge.log。13个已用完测试群仍等待dev-debug应用开通im:chat:delete，未宣称已删除。
- `/concise off` 恢复完整展示；配置按会话持久化，下一轮生效。
- 用户补充：精简仅针对中间正文，保留 runtime/effort/model 标签和完整状态栏；终态显示“工具调用 · N (concise模式, 不可展开, /concise off切回)”，不包含可展开详情。测试结束解散本次 concise 创建的验收群。
- 已实现命令、镜像/SDK 展示过滤、工具计数和最终卡片；保留原生日志、分叉历史、提问、授权、附件及错误。
- 类型检查、构建及完整回归通过（2133 通过、6 跳过）；覆盖默认单卡计数、最终答复、完整模式、错误/中断、模式切换、失败恢复及非飞书通道隔离。
- 用户已确认其他开发停止，并授权复用 dev-debug；入口与配置已备份，继续 concise 整桥模型验收。
- 独立真实卡片验收已通过：dev-debug 应用、用户身份回读确认同一消息 0/1/2 工具计数、最终替换、错误、中断、完整模式及恢复精简后的心跳；修复初始 Thinking/处理中占位闪现。验收群：https://applink.feishu.cn/client/chat/open?openChatId=oc_99755c8d5bb6110b8d5c7d7747c9d5b7。
- 整桥真实模型验收通过：同卡 0/1/2 计数和心跳、最终答复、off/on、重启保持、原生 fork 隐藏历史及记忆回忆、源会话隔离、/stop、附件与提问；公开 relay 输入，用户身份回读。证据 work/concise-bridge-live-v2。
- 最终文案和灰色小字号已在 dev-debug 再次真实读回，保留 runtime/effort/model、完整 Context/token 状态栏；无展开控件及工具详情。完整回归 2133 通过、6 跳过，最终文案和样式另有定向回归通过，构建通过。
- 已按 dev-debug 先验收、再更新当前 Bridge 的顺序部署。执行 `bash scripts/hot-update-bridge.sh --skip-tests`，未 pull；完整回归已通过，最后文案/灰色样式另跑 8 项相关测试通过。默认 Bridge PID2063898、4781 HTTP200，当前 session/thread/原生进程均保持不变，dev-debug 与 Air 未被本次默认部署重启。
- 更新日志 `/home/tiger/.codelark/logs/hot-update-20261028-191348.log`；运行日志 `/home/tiger/.codelark/logs/bridge.log`；部署核验 `work/concise-default-update/verification.json`。当前会话 concise 解析值为 true，当前卡片继续更新成功。
- 用户授权清理本次和此前已用完的测试群，已将后续自动清理偏好写入 AGENTS.md。当前 dev-debug 用户身份缺少 im:chat:delete 授权，bot 身份返回应用未申请该 scope（99991672）；已给直接开通链接，未将 API 失败表述为用户无权限。
- 创建证据和真实群信息共确认 14 群，其中原 fork 源群已被解散，剩余 13 群待权限后清理；未把已有解散状态冒充本轮删除。清单与可恢复清理脚本位于 work/test-group-cleanup/manifest.json 和 work/cleanup-owned-feishu-tests.mjs，已核对 owner、tenant、群名及空闲状态。
