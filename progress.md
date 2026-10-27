# 开发进度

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
- 已在独立源群 `oc_97b9a596a27f4a1f1e0a5ed9e44f847d` 使用真实 Codex/model 完成 A/B 两轮，独立卡片和边界均已验证，用户身份读回确认 ACK_ALPHA/ACK_BETA；等待用户回复 ACK_ALPHA 卡片执行 `/fork dev-debug-fork-45231894-branch`。
- 验收脚本独立 typecheck 通过。此阶段无运行时代码变更、无重新部署、无跳过单元测试；完整真实 `/fork` 验收尚未通过，不以准备完成代替功能验收。
