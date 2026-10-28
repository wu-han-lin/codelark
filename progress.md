# 开发进度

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
