# SpecDev Quality Fix — 正式需求规格

> 状态：**已实施**（2026-12-15；依据 `2.md` 深度审查 + `3.md` 四项决策 + 源码交叉验证定稿）
> 分支：`feature/claude-code-terminal`
> 本次实施范围：**P0 + P1 共 6 项**。P2 项仅记录于 Deferred，不在本次实现。

## 实施完成度（2026-12-15）

| 项 | 状态 | 落地位置 |
| --- | --- | --- |
| P0-1 Subagent 工具注入断层 | ✅ 完成 | `src/tui/direct-tool-runner.ts`（`extraTools` 解析链）、`subagent-tools-deps.ts`（`buildSpecdevSubagentToolsDeps`，`maxDepth: 1`）、`AgentSessionApp.tsx`（双工厂实例） |
| P0 附加 · simulate 去 stub | ✅ 完成 | `scripts/simulate-specdev.ts` 全量重写：经 `runDirectTool` + 真实（限深）`subagent` 工具执行，`allTools` 置空使 "Unknown tool" 回归可复现；移除 `round = 1` hack |
| P0 附加 · 嵌套约束测试 | ✅ 完成 | `test/tui-subagent-injection.test.ts`（6 用例：maxDepth=1 无嵌套工具 / 普通工厂有 / 双工厂不串扰 / SpecDev deps 固定 / 直接解析 / 权限上下文） |
| P0 附加 · PermissionTurn 回归 | ✅ 完成 | `test/tui-subagent-injection.test.ts` 末例（direct 命令子代理获得宿主一致的 permission turn） |
| P1-2 续跑预算状态机 | ✅ 完成 | `src/plan/document.ts`（`repairUsed`）、`requirement-continue.ts`（`prepareContinuation` 门控表 + 原子预留 `persistRequirementStateStrict`） |
| P1-3 完整 Spec 传递 | ✅ 完成 | `src/requirement/spec.ts` + `loop.ts` + `session.ts`：`buildSpecExecutionPrompt(specMarkdown, criteria, originalPrompt)`、gap-retry 与 review prompt 均携带 `rawMarkdown` 完整规格 |
| P1-4 Host Verification | ✅ 完成 | 新模块 `src/requirement/verification.ts`（白名单选择 / 宿主执行 / 确定性门禁 / 报告）+ `session.ts` 轮内 Coder→宿主验证→Reviewer 顺序 + 门禁降级；TUI 接线 `AgentSessionApp.tsx`→`command-cascade`→`execDeps`；测试 `test/requirement-verification.test.ts`（14 用例） |
| P1-5 命令锁释放 | ✅ 完成 | `command-domains.ts`：picker 卡片分支不再置位执行锁（卡片显示≠执行），仅执行分支获取并由共享 finally 释放；4 路径回归测试（`test/tui-command-cascade.test.ts` +3） |
| P1-6 审批状态联动 | ✅ 完成 | `src/plan/workflow.ts`（`editCurrentPlan` 清理 requirement 状态 + 重新 pending）+ 统一审批门禁（续跑亦须 `approved`） |
| P2 Deferred | ➖ 不实现 | 见第四节 |

自检结果：typecheck exit=0；build exit=0；6 项核心测试面 135/135；全量套件 2844/2847（1 偶发 + 2 skipped）；`simulate-specdev.ts` 全步骤通过（exit=0）。

---

## 背景与目标

SpecDev（`/specdev`）当前执行链路尚未闭环：

- P0 缺陷导致真实 TUI 中 `/specdev` 找不到 `subagent` 工具，Coder 子代理根本无法启动（阻断级）。
- 续跑预算机制使 gap-report 产生后的正常修复续跑不可达。
- Coder/Reviewer 拿不到完整 Spec（范围边界与排除项丢失）。
- 验收依赖模型自述，缺少宿主执行的客观测试证据。
- 取消模型选择会永久锁死 `/specdev` 命令。
- 编辑 Plan 后旧 requirement 状态残留，续跑跳过审批，形成审批漏洞。

本规格的目标：修复以上六项，使 SpecDev 满足——**需求能正确传递、Agent 能真实执行、测试有客观证据、Reviewer 能可靠验收、失败后能够继续修复**。

---

## 一、需求 — 要做什么、范围边界、不做什么

### 1.1 本次必须完成（6 项）

#### P0-1 · 修复 TUI Subagent 工具注入断层

- SpecDev 直接执行路径（`runDirectToolRef`，`src/tui/AgentSessionApp.tsx:701-708`）必须能在真实 TUI 工具集合中解析到 `subagent` 工具并成功执行，消除 `Unknown tool: subagent`。
- 现状证据：`ink-main.tsx:233` 的 `allToolsForCwd` 仅含 `createAllTools` + bg tools + MCP；Subagent 工具只通过 `turn-execution.ts:361` 的 `getSubagentTools(turnLlm)` 注入正常 Agent Loop。`runDirectTool`（`src/tui/direct-tool-runner.ts:34`）对找不到的工具直接返回 `Unknown tool` 错误结果，导致 Coder 调用失败、SpecDev 进入取消状态。
- 方案约束：为 SpecDev 建立专门的 Subagent 执行入口，工具集必须来自 `SubagentToolsFactory`（即 `getSubagentTools(llmRef.current)`），与正常 Agent Loop 共用同一注入源；**不得**把 Subagent 工具塞进 `createAllTools()`。
- 同步修正 `scripts/simulate-specdev.ts`：不得再整体 stub `runDirectToolRef`，必须经过真实工具解析路径，使此类缺陷在模拟中可被复现。

#### P1-2 · 重构 Gap Continuation 预算机制

- 现状证据：`requirement-continue.ts:71-74`，`startRound > maxRounds` 即拒绝；`round=2, maxRounds=2, phase="gap-report"` 的续跑被无条件拦截；`scripts/simulate-specdev.ts` 需手动把 `round` 改回 1 才能模拟续跑成功。
- 目标状态机：
  - 初始执行占用 round 1..maxRounds（默认 2）。
  - 首次 gap-report 授予恰好 **1 个独立修复轮**（round = maxRounds + 1）。
  - 修复轮再次失败产生 gap-report 后，再次续跑被拒绝并展示预算耗尽提示。
- 实现约束：
  - Requirement 持久状态新增"修复轮已使用"标记（如 `requirement.repairUsed: boolean`），保证每个需求生命周期内修复轮只能授予一次。
  - 移除 `scripts/simulate-specdev.ts` 中手动回写 `round = 1` 的 hack：自然续跑路径（不篡改状态）即可成功。
  - 更新 `test/requirement-commands.test.ts` 中现有 "round=2/maxRounds=2 必须拒绝" 用例为新的状态机语义。

#### P1-3 · Coder/Reviewer 使用完整 Spec

- 现状证据：`requirement-commands.ts:432` `requirement = document.prompt`；`buildSpecExecutionPrompt`（`src/requirement/spec.ts:45`）只拼原始 prompt + criteria 数组；`rawMarkdown` 中范围边界、排除项、文件约定等澄清后内容全部丢失。续跑（`requirement-continue.ts:70`）同样只用 `document.prompt`。
- 目标：Coder 与 Reviewer 的任务提示词必须携带完整 `SpecDocument`（`rawMarkdown`，含 `## 需求`、范围边界、排除项、`## 验收标准`），而非仅 `document.prompt` + criteria 数组。
- 实现约束：`buildSpecExecutionPrompt` 等构造函数改为以完整 Spec 文本为输入；gap-report 修复轮的 retry 提示词同样携带完整 Spec；续跑路径（`runSpecContinueCommand`）同步修改。

#### P1-4 · 宿主 Verification 阶段（Host Verification）

- 每轮执行顺序固定为：

  ```
  Coder → Host Verification → Reviewer → Approved | Gap Report
  ```

- 职责划分：
  - **Coder**：只负责实现，不宣布测试通过。
  - **Host Verification**：宿主主流程运行白名单验证命令，生成真实执行报告，不依赖模型自述。
  - **Reviewer**：基于 Spec + 代码 + 验证报告判断验收；**未运行或跳过的测试不得视为通过**。
- 命令白名单：由宿主根据项目 `package.json` scripts 选择实际存在的 `test`、`typecheck`、`build`（及其等价脚本名）；**模型不得自由构造 Shell 命令**。
- 报告结构（每个命令一条，至少包含）：

  ```typescript
  interface VerificationResult {
    command: string;
    status: "passed" | "failed" | "skipped";
    exitCode: number | null;
    stdout: string;
    stderr: string;
    durationMs: number;
    reason?: string; // skipped 时必填说明
  }
  ```

- 执行约束：
  - `npm test` 等会执行项目脚本，不天然属于安全只读操作，必须走现有权限审批机制；建议隔离工作区执行（现有 git-worktree 机制）。
  - stdout/stderr 必须做长度截断（保留头尾，超出部分以截断标记替换）；exitCode/durationMs 不得截断。
  - plan 模式下验证阶段整轮标记 `skipped` 并给出 `reason`，不触发任何写操作。
  - 脚本缺失、依赖缺失（无 `node_modules` 等）时对应条目 `skipped` + `reason`，Reviewer 报告中必须可见。
- 判定规则：**任一非 skipped 验证命令 failed 时，Reviewer 的 verdict 不得整体 PASS；skipped 不得被当作通过。**

#### P1-5 · 取消模型选择后释放前台命令锁

- 现状证据：`src/tui/session/command-domains.ts:593` 置位 `ctx.foregroundCommandRunningRef.current = true` 后，picker 分支在 `:622` 提前 return，跳过 `:641` 的 `finally`；`usePendingQuestion.ts` 对空 action 仅派发 `CLEAR_QUESTION`；全 `src/` 中除初始化外再无置 `false` 路径。后果：Cancel、键盘关闭、**甚至选择任意非取消项**后，后续 `/specdev` 均被 `:576` 守卫永久拦截，直到 TUI 重挂载。
- 目标：模型选择卡片在以下**全部**路径释放锁：
  - 用户选择 Cancel；
  - 键盘关闭/取消问题卡片（dismiss）；
  - 选择后续命令项（如 `/specdev-model`、`/specdev-confirm`）；
  - 命令执行过程中抛出异常。
- 实现约束：锁的置位与释放必须成对（命令状态机或 finally 语义），不得依赖"用户总会选择某个后续命令"。

#### P1-6 · 编辑 Plan 后清理旧 Requirement 状态

- 现状证据：`src/plan/workflow.ts:95-114` 的 `editCurrentPlan` 重置 status/approvedBy/rawMarkdown/steps/files，但**不触碰** `doc.requirement` 与 `doc.prompt`；`requirement-continue.ts:56-64` 的续跑入口 `requireApproval: false`，且 `requirement-commands.ts:413-418` 在该值为 false 时完全跳过 `document.status` 检查，路由仅由 `requirement.phase` 驱动（`command-domains.ts:592`）。攻击/误操作路径：旧 Spec 执行 → gap-report → `/plan-edit` 修改 Spec（计划回 pending）→ 裸 `/specdev` 走 continuation → 跳过审批，旧 gap-report 代表新 Spec 已获批。
- 目标：
  - `editCurrentPlan()` 修改 Spec 时同时清除/重置 `doc.requirement`，使下一次裸 `/specdev` 走全新执行路径（`runSpecCommand`，强制审批门禁）。
  - 续跑入口（`runSpecContinueCommand`）执行前必须校验计划仍为 `approved`；计划为 `pending` 时续跑被拒绝并提示重新审批。
  - 原则：修改 Spec 后旧验收状态失效，必须重新审批。

#### 附加 · SpecDev 局部嵌套代理约束（随 P0-1 落地）

- 现状证据：`src/subagent/tool.ts:704` `canSpawnChildren = depth < maxDepth && profile?.readOnly !== true`；嵌套 `subagent` 工具在 `:716-747` 绕过 `allowedTools` 白名单直接追加。`coderProfile`（`src/subagent/profiles.ts:91`）无 `readOnly`，深度 1 < 默认 3，**当前 Coder 可以递归委派**。P0-1 修复后 Coder 可真实启动子代理，将引入额外的隐性模型调用成本。
- 目标：
  - SpecDev 的 Coder 和 Reviewer 默认**不允许**再创建子代理。
  - Reviewer 保持 `readOnly: true`。
  - 普通 Agent Loop 场景的嵌套代理行为**保持不变**。
- 实现约束：优先利用现有 `maxDepth`/深度机制表达；若现有接口无法精确表达，允许增加**最小范围内部参数**（如 `createSubagentTool` 构造选项 `allowChildren`）；**不得**扩展 `SubagentProfile` 全局配置体系（`allowChildSubagents`/`maxChildAgents` 属后续独立需求）。

#### 附加 · PermissionTurn 回归测试（行为性，不重构）

- 3.md 决策 3 已确认 5.1 原判断不成立：TUI 恒注入 `getBackgroundPermissionTurn`（`AgentSessionApp.tsx:187-190`），`childPermissionTurn = backgroundPermissionTurn ?? getPermissionTurn?.() ?? permissionTurn`（`tool.ts:685-686`）在 SpecDev 直接路径下仍能解析到合法 `PermissionTurnContext`。
- 目标：
  - 从修复清单**移除**"统一执行上下文传递"重构；不修改现有 PermissionTurn 传递机制。
  - 增加一条回归测试：Direct Command（如 SpecDev）启动 Subagent 时，子代理获得的 `PermissionTurnContext` 非空，且权限模式与宿主一致。只断言行为，不约束实现方式。防止 P0-1 修复时意外破坏权限传递。

### 1.2 不做什么（本次范围外，记录防丢失）

- 通用 DAG / Swarm / Debate 多 Agent 架构。
- 全局 `SubagentProfile` 嵌套授权配置体系（`allowChildSubagents`/`maxChildAgents`）、递归深度与嵌套成本控制。
- 完整成本账本与跨 Agent 美元统计（含 `src/llm/chat.ts:72` `totalTokens` 缺失 fallback、SpecDev 级账单、`MINI_AGENT_GLOBAL_TOKEN_BUDGET` 默认化）。
- `@file` 重复引用展开缺陷（`src/at-refs.ts:113` `continue` 跳过 cursor 推进，同路径第二次引用残留于输出）。
- 4.2 Prompt/Parser 标题格式不一致（`spec.ts:16` `## 验收标准 — 每条一行...` vs `spec.ts:31` 严格相等比较）。
- 4.3 Reviewer JSON 协议收紧（强制 evidence 非空、Findings 独立结果维度、`formatGaps` 静默丢弃未关联条目）。
- 不修改现有 PermissionTurn 传递机制本身。

---

## 二、验收标准

- [ ] 真实 TUI 调用链（非 stub）中 `/specdev` 能解析到 `subagent` 工具并成功启动 Coder 子代理，不再出现 `Unknown tool: subagent`
- [ ] `scripts/simulate-specdev.ts` 经真实工具解析路径执行通过；删除整体 stub 后该脚本与测试仍绿
- [ ] Coder 子代理可写文件，Reviewer 子代理不可写文件（工具白名单行为保持）
- [ ] SpecDev 的 Coder/Reviewer 子代理任务列表中不存在 `subagent` 工具，无法再创建子代理；普通 Agent Loop 嵌套代理行为不变
- [ ] 首轮执行失败（round 2/2 产生 gap-report）后，`/specdev` 续跑能启动恰好 1 个修复轮（round 3）并正常完成
- [ ] 修复轮再次失败产生 gap-report 后，再次 `/specdev` 被拒绝并展示预算耗尽提示；每个需求生命周期内修复轮仅授予一次（持久状态可复验）
- [ ] 移除 `simulate-specdev.ts` 中手动回写 `round = 1` 的 hack 后，自然续跑路径仍成功
- [ ] Coder 首轮提示词中完整包含 Spec 的范围边界与排除项（`rawMarkdown` 内容），不再仅有 `document.prompt`；续跑/修复轮提示词同样包含完整 Spec
- [ ] Reviewer 提示词中完整包含 Spec 全文与本轮验证报告（command、status、exitCode、stdout/stderr 摘录）
- [ ] 每轮 Coder 完成后宿主自动执行白名单验证命令，报告符合 `VerificationResult` 结构，stdout/stderr 有长度截断且 exitCode/durationMs 完整
- [ ] 验证命令失败或 skipped 时，Reviewer verdict 不得为整体 PASS（skipped 不得视为通过）
- [ ] plan 模式下 SpecDev 执行时验证命令标记 skipped + reason，不触发任何写操作
- [ ] 取消 Coder 模型选择、键盘关闭卡片、选择任意选项、命令抛异常——四条路径后再次输入 `/specdev` 均不被 `foregroundCommandRunningRef` 守卫拦截
- [ ] `/plan-edit` 修改 Spec 后 `document.requirement` 被清除/重置，下次 `/specdev` 走全新执行路径且必须重新审批；计划 `pending` 状态下续跑被拒绝
- [ ] Direct Command 启动 Subagent 的回归测试通过：子代理 `PermissionTurnContext` 非空且权限模式与宿主一致
- [ ] `npm test`、`npm run typecheck`、`npm run build` 全部真实执行并通过（不得以"模拟成功"替代）

---

## 三、预计涉及文件

- `src/tui/AgentSessionApp.tsx`、`src/tui/direct-tool-runner.ts`、`src/tui/subagent-tools-factory.ts` — Subagent 注入断层修复（P0-1）
- `src/tui/requirement-commands.ts`、`src/tui/requirement-continue.ts` — 续跑预算状态机、完整 Spec 传递（P1-2、P1-3、P1-6）
- `src/requirement/loop.ts`、`src/requirement/spec.ts`、`src/requirement/session.ts` — 轮次决策、提示词构造、验证判定规则
- `src/plan/workflow.ts` — `editCurrentPlan` 清理 requirement 状态（P1-6）
- `src/tui/session/command-domains.ts`、`src/tui/hooks/usePendingQuestion.ts` — 命令锁释放（P1-5）
- `src/subagent/tool.ts`、`src/subagent/profiles.ts` — 最小范围嵌套限制参数（局部约束）
- 新增：宿主验证模块（建议 `src/tui/requirement-verification.ts`，或按现有目录惯例归入 `src/requirement/`）
- 测试：`test/requirement-commands.test.ts`、`test/plan-workflow.test.ts`、`test/tui-use-pending-question.test.ts`、`test/tui-command-cascade.test.ts`、`test/requirement-session.test.ts` 及新增的验证阶段/续跑状态机/嵌套约束/PermissionTurn 回归测试
- `scripts/simulate-specdev.ts` — 去除整体 stub 与 round 回写 hack

---

## 四、Deferred（P2，记录不实现）

| 项 | 证据位置 | 说明 |
| --- | --- | --- |
| `total_tokens` 缺失时 totalTokens 归零 | `src/llm/chat.ts:72` | 建议 `raw.total_tokens ?? prompt + completion` 回退 |
| SpecDev 级完整成本账本 | `src/subagent/tool.ts:942-954` | 按 `specRunId` 归集 planning/coder/reviewer/nested 成本 |
| 全局 SubagentProfile 嵌套授权配置 | `src/subagent/tool.ts:704` | `allowChildSubagents`/`maxChildAgents` 通用设计 |
| 同文件重复 @file 引用残留 | `src/at-refs.ts:113` | `seen.has` 跳过不推进 cursor，建议改内容缓存 |
| Prompt 标题与 Parser 严格匹配不一致 | `src/requirement/spec.ts:16` vs `:31` | 明确"标题不得带后缀"或 Parser 支持后缀 |
| Reviewer JSON 协议收紧 | `src/requirement/loop.ts:52-57`、`spec.ts:88-93`、`requirement-commands.ts:184` | 强制 evidence 非空；Findings 独立维度；`formatGaps` 不再静默丢弃 |

---

## 五、实施顺序建议

1. P0-1 工具注入断层（阻断级，其余全部依赖它）
2. P1-6 审批状态联动 + P1-2 续跑预算（同一状态机面，一并改）
3. P1-3 完整 Spec 传递（纯提示词面）
4. P1-4 Host Verification（新模块 + 轮内插入）
5. P1-5 命令锁释放（独立 TUI 状态面）
6. 局部嵌套约束 + PermissionTurn 回归测试（随 P0-1 合入）
7. 全量 `npm test` + `typecheck` + `build` 真实执行

---

## 六、运行环境说明（非规格范围，仅记录决策）

以下为用户确认的运行时配置意图，**不构成本规格的需求或验收标准**，代码实施阶段不实现：

- SpecDev 的 Coder 与 Reviewer 子代理将使用一个**尚未接入的新模型**（模型接入属独立的环境/Provider 配置工作，另行处理）。
- 指定方式为**每次 `/specdev` 执行前临时指定**，不写入持久绑定（即不通过 `~/.mini-agent/models.json` 的 `/model-role` 持久化）。
- 该配置依赖现有机制：`/specdev-model`（Coder 临时绑定）与子代理 `args.model`/角色 LLM 覆盖解析链（`src/subagent/tool.ts:643-660`）；新模型接入后即可使用，无需本次代码改动支撑。
- 注意：若临时指定需要同时覆盖 Reviewer 且现有 `/specdev-model` 仅绑定 Coder，属于现有机制的能力缺口，届时作为独立小需求评估，不纳入本规格。



#### 这是更新的建议

## 我对照了 `feature/claude-code-terminal` 当前源码，又审了一遍这份规格。

**结论：整体设计已经比较完整，但还没有达到可以无歧义地交给 Agent 一次性开发的程度。** 六项主需求的目标和范围基本明确，真正需要补的是实现契约，尤其是 Host Verification 和修复轮状态机。

我认为有 **6 个必须补充的地方，另外还有 3 个建议明确的边界**。不需要推翻原文，直接增加几个小节就能完善。

## **一、必须补充的 6 个问题**

### **1. P0-1 与嵌套代理限制之间存在设计冲突**

这是目前规格中最容易被忽略的架构问题。

当前代码有两个独立的工具注入入口：

- `AgentSessionApp.tsx` 中的 `getSubagentTools()` 来自 `SubagentToolsFactory`。
- `runDirectToolRef()` 只把 `allToolsRef.current` 交给 `runDirectTool()`。

也就是说，正常 Agent Loop 可以使用 Subagent 工具，但 SpecDev 的 Direct Tool 路径没有使用同一个工具提供源。

参考：[AgentSessionApp.tsx](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/AgentSessionApp.tsx?utm_source=chatgpt.com)、[direct-tool-runner.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/direct-tool-runner.ts?utm_source=chatgpt.com)

更重要的是，当前 `SubagentToolsFactory` 只有一个缓存工具集合，而它创建的 Subagent Tool 默认使用全局 `maxDepth`。

你要求同时满足：

1. SpecDev 能使用 Subagent Factory 创建的真实工具。
2. SpecDev 的 Coder/Reviewer 不允许继续创建子代理。
3. 普通 Agent Loop 的嵌套代理行为不能改变。

如果直接修改共享 Factory 的 `maxDepth`，可能会影响普通 Agent Loop。

当前 `tool.ts` 还有一个容易踩坑的细节：子代理工具先通过 `allowedTools` 过滤，但随后 `canSpawnChildren` 为真时，会再次主动追加 nested `subagent` 工具。因此，仅仅从 Coder 的 `allowedTools` 删除 `subagent` 不够。

参考：[subagent/tool.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/subagent/tool.ts?utm_source=chatgpt.com)、[subagent-tools-factory.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/subagent-tools-factory.ts?utm_source=chatgpt.com)

**建议增加以下实现约束：**

- 普通 Agent Loop 保留原有 `subagentFactory`。
- 单独建立 SpecDev 专用的工具提供实例，仍然复用 `SubagentToolsFactory` 的实现。
- SpecDev 专用实例使用 `maxDepth: 1` 或等价的内部 `allowChildren: false` 约束。
- `runDirectToolRef("subagent")` 只在该调用路径中补充 SpecDev 专用工具。
- 不修改 `createAllTools()`，不改变普通 Agent 的默认递归行为。

这里的关键不是一定采用哪一个参数名，而是必须保证**普通 Subagent Factory 和 SpecDev 受限 Factory 的生命周期及缓存互不影响**。

建议在验收标准中再增加：

```
1. SpecDev Direct Tool 使用独立的 Subagent 工具配置。
2. Coder/Reviewer 子代理无法创建 subagent、subagent_batch 或其他子代理管理工具。
3. 普通 Agent Loop 仍然可以按照原有 maxDepth 创建嵌套代理。
4. 两个 Factory 的工具配置互不污染，切换执行入口后不发生缓存串用。
```

### **2. P1-2 续跑状态机还缺少持久化保证**

你提出了：

```
repairUsed: boolean;
```

这个方向是对的，但只有字段并不能真正保证“每个需求生命周期仅有一次修复轮”。

当前 `PlanRequirementState` 没有这个字段，而且 `persistRequirementState()` 是 best-effort：发生持久化异常会被吞掉。

参考：[plan/document.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/plan/document.ts?utm_source=chatgpt.com)、[requirement-commands.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/requirement-commands.ts?utm_source=chatgpt.com)

假设发生下面的情况：

**可能出现的重复执行问题**

1. 第一次 gap-report，用户启动修复轮。
2. 程序准备设置 `repairUsed = true`。
3. 状态持久化失败，但异常被吞掉。
4. Coder 实际已经开始执行。
5. 程序崩溃，重新打开后状态仍然显示 `repairUsed = false`。
6. 用户再次输入 `/specdev`，第二次修复轮又被允许启动。

因此需要补充一个很重要的规则：

**修复轮预算预留属于强一致性操作，不允许 best-effort。**

建议将状态定义补充为：

```
interface PlanRequirementState {
  task: string;
  criteria: string[];
  round: number;
  maxRounds: number;
  phase: RequirementPhase;

  repairUsed: boolean;

  judgements?: CriterionJudgementSnapshot[];
  verificationHistory?: VerificationRound[];
}
```

对历史 Plan 文件兼容：

```
const repairUsed = state.repairUsed ?? false;
```

修复轮启动之前，先完成持久化：

```
{
  phase: "running",
  round: maxRounds + 1,
  repairUsed: true
}
```

只有持久化成功才允许启动 Coder。失败就停止，不允许先执行再尝试保存。

我建议采用以下状态规则：

| 当前状态                                   | 是否允许续跑          |
| -------------------------------------- | --------------- |
| 初始 gap-report，round=2，repairUsed=false | 允许              |
| 已启动修复轮，round=3，repairUsed=true         | 不允许再次续跑         |
| 修复轮成功，phase=done                       | 不允许续跑           |
| 修复轮再次 gap-report，repairUsed=true       | 不允许续跑           |
| 新 Spec 生命周期                            | 重置为 false       |
| 编辑 Plan 后                              | 清空旧 requirement |

另外，应该明确：修复轮一旦预留并启动，即使中途取消或异常，也消耗这一次预算。这是防止崩溃重放重复消耗 Agent 资源的最稳妥规则。

### **3. P1-4 Host Verification 是目前最不完整的部分**

目前这部分只有流程、结果接口和白名单概念，还缺少真正的执行机制。

我认为这里至少有四个问题。

**第一，当前 Bash 工具不能直接满足 VerificationResult 的数据结构。**

现在的 `createBashTool()` 存在这些特征：

- 默认前台等待预算只有 15 秒，之后可能转为后台任务。
- 输出会合并，而不是分别提供 stdout 和 stderr。
- exitCode 主要通过文本后缀呈现。
- 没有直接提供符合 `VerificationResult` 的结构化结果。

参考：[src/tools/bash.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tools/bash.ts?utm_source=chatgpt.com)

好消息是，项目的 `ToolResult` 已经有 `structuredContent`，现有 `SandboxRunner.execute()` 也能提供独立的 stdout、stderr、exitCode 和 timedOut 信息。

参考：[tools/types.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tools/types.ts?utm_source=chatgpt.com)、[sandbox/types.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/sandbox/types.ts?utm_source=chatgpt.com)

因此我建议不要简单地在 SpecDev 中调用通用 Bash，然后解析文本。

**新增专用 Host Verification Runner，通过现有 ToolExecutionBroker / PermissionTurn 做权限控制，底层调用 SandboxRunner，返回结构化执行结果。**

这样宿主才能准确判断命令是否真正通过，而不是从输出文本猜测。

**第二，PermissionMode 必须定义清楚。**

这里的“plan 模式”容易与 PlanDocument 的 `status` 混淆。

实际上有两个不同概念：

- `document.status === "approved"`：Spec 是否已经获得用户审批。
- `permissionManager.getMode() === "plan"`：当前执行权限模式是只读计划模式。

建议明确写成：

```
当 PermissionManager 的当前模式为 plan 时，
Host Verification 不执行命令，
每个适用的验证项记录为 skipped。

当模式为 ask 时：
必须通过已有 PermissionTurn / ToolExecutionBroker
请求用户批准实际的验证命令。

当模式为 bypass 时：
允许执行白名单中的验证命令。
```

还有一个执行顺序问题：当前 Coder 执行期间会切换为 `bypass`，Reviewer 执行期间会切换为 `plan`。

因此 Host Verification 必须使用 SpecDev 启动之前保存的原始权限模式，不能继承 Coder 的临时 `bypass` 权限。

执行过程应该是：

```
保存原始 PermissionMode
    ↓
Coder：bypass
    ↓
Host Verification：恢复原始 PermissionMode
    ↓
Reviewer：plan
    ↓
恢复最初的 PermissionMode
```

**第三，缺少验证命令选择规则。**

建议第一版明确采用以下规则：

| 验证类别      | 固定候选脚本                                 |
| --------- | -------------------------------------- |
| Test      | `test`、`test:ci`                       |
| Typecheck | `typecheck`、`type-check`、`check:types` |
| Build     | `build`、`build:ci`                     |

按优先顺序选择每一类中第一个存在的脚本，不允许模型提供命令名称或参数。

还需要明确：

- 优先采用 `package.json` 的 `packageManager` 字段。
- 没有该字段时根据 lockfile 判断。
- 出现冲突的 lockfile 时不猜测，记录 skipped。
- 第一版只检测仓库根目录 `package.json`，暂不自动遍历所有 workspace。
- 不自动执行 `npm install`、`pnpm install` 或其他依赖安装命令。
- 命令启动后返回非零退出码，应当记为 failed；不能根据错误文字随意改写成 skipped。

这里还有一个产品决策需要固定：**缺少脚本时 skipped 究竟阻断整体 PASS 吗？**

你的原文要求 skipped 不得视为通过。按这个规则，建议第一版采用严格策略：三个验证类别都是 required；缺少脚本也不能自动批准。后续如需支持不要求 Build 或没有测试脚本的项目，再通过明确的验证策略配置增加豁免，而不是让 Reviewer 自己判断是否可以忽略。

**第四，缺少确定性的通过门禁。**

这是最重要的一点。

即使 Reviewer 收到了 failed 的测试报告，模型仍然可能返回全部 criteria `passed: true`。

因此，仅在 Reviewer Prompt 中要求它不能 PASS 是不够的。

必须在宿主代码中增加确定性判定：

```
const verificationPassed = verificationResults.every(
  result => result.status === "passed"
);

const specPassed = verdictCoversAll(
  judgements,
  criteria
);

const canApprove = specPassed && verificationPassed;
```

这里仅作规则示意，实际还应该按照 required 验证类别过滤，并处理空数组。

最终状态由宿主控制：

```
Reviewer PASS + Verification 全部 passed
    => Approved

Reviewer PASS + 任意 failed
    => 不允许 Approved，形成修复 Gap

Reviewer PASS + 任意 skipped
    => 不允许 Approved，形成未解决 Gap
```

失败的命令和截断后的输出还必须进入下一轮 Coder 的修复提示词。否则 Coder 即使知道有问题，也不知道具体哪里失败。

**额外需要补充：每轮验证结果的存储和进程管理。**

建议每轮报告保存到 `requirement.verificationHistory`，每个命令有超时、取消处理、输出大小上限。比如每条命令最多 10 分钟，stdout/stderr 各保留头尾 8KB，进程取消时终止整个子进程树。

这样既能防止测试卡死，也能保证审核依据可追溯。

### **4. P1-5 取消锁的修复时机还要明确**

当前问题不只是 Cancel。

现在 `command-domains.ts` 在显示模型选择卡片前就把：

```
foregroundCommandRunningRef.current = true;
```

置为 true。

但 `usePendingQuestion.ts` 在处理选项时，会先清理卡片，再逐条执行 actions。

因此，用户选择已保存的模型时，实际上会先执行：

```
/model-role coder xxx
/specdev-confirm
```

如果没有在处理选项时释放锁，后面的 `/specdev-confirm` 仍可能被前面的锁拦截。

参考：[command-domains.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/session/command-domains.ts?utm_source=chatgpt.com)、[usePendingQuestion.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/hooks/usePendingQuestion.ts?utm_source=chatgpt.com)

**我更推荐将模型选择界面与实际执行锁分开。**

- 展示模型选择卡片时，不持有长时间运行的 foreground lock。
- 用户选择模型后，由 `/specdev-confirm` 真正获取锁。
- Cancel、Dismiss 只需要关闭卡片，不需要执行释放一个尚未获取的执行锁。
- 确认执行之后统一用 `try/finally` 释放锁。

这样比在通用 `usePendingQuestion` 中加入越来越多 SpecDev 专用回调更简单。

如果决定保留“选择卡片期间也锁定”的设计，就必须给该问题卡片绑定明确的释放回调，并在命令串执行之前释放。

### **5. P1-6 应直接重新启用统一审批门禁**

当前 `runSpecContinueCommand()` 显式设置：

```
requireApproval: false
```

这就是原来的审批漏洞来源之一。

现在的 `runSpecExecution()` 已经有统一的：

```
document.status === "approved"
```

检查。

所以不需要另建一套审批判断，而应该直接：

- 移除 continuation 的 `requireApproval: false`。
- 所有执行入口默认经过审批门禁。
- 续跑必须同时满足 `phase === "gap-report"` 和 `document.status === "approved"`。
- 编辑 Plan 后清除 `requirement`，并保持 `status === "pending"`。
- 只有重新 `/plan-approve` 后才可以启动新一轮 SpecDev。

参考：[requirement-continue.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/requirement-continue.ts?utm_source=chatgpt.com)、[requirement-commands.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/tui/requirement-commands.ts?utm_source=chatgpt.com)、[plan/workflow.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/src/plan/workflow.ts?utm_source=chatgpt.com)

另外建议在规格中明确：

`document.prompt` 是用户最初输入的原始请求，`document.rawMarkdown` 才是经过澄清、审批的正式 Spec。

后续 Coder、Reviewer、retry prompt 全部使用 `rawMarkdown`，避免改 Plan 后仍然把旧的 prompt 当成执行依据。

### **6.&#x20;**`simulate-specdev.ts`**&#x20;的验收定义需要拆分**

现在脚本通过 `buildDeps()` 整体 stub 了 `runDirectToolRef`，没有走真实工具查找和执行路径；同时还人为修改 `round` 来制造续跑成功场景。

参考：[simulate-specdev.ts](https://github.com/Chrischen996/mini-agent-loop/blob/feature/claude-code-terminal/scripts/simulate-specdev.ts?utm_source=chatgpt.com)

你的新规格要求移除这些 hack，这是正确的。

不过还需要明确一个边界：

**模拟脚本不等于真实 TUI 端到端测试。**

建议拆成两类测试：

| 测试                                      | 主要验证内容                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `simulate-specdev.ts`                   | 使用真实 `runDirectTool()` 查找工具、调用工具执行器；模型和文件操作仍然可使用测试替身                      |
| TUI Subagent Injection Integration Test | 验证真实 TUI 依赖组装中，`SubagentToolsFactory` 创建的工具确实进入 `/specdev` Direct Tool 路径 |

第二个测试才真正能够防止 P0 再次发生。

## **二、建议直接追加到原规格的补充内容**

下面这段可以作为原文的 **第 1.3 节：实现契约补充**，不需要重写前面的六项需求。

**建议新增的规格约束**

可直接并入开发文档

**1.3.1 SpecDev Direct Subagent Provider**

- SpecDev 专用 Subagent 工具集合必须由独立的 SubagentToolsFactory 实例创建。
- 普通 Agent Loop 的 Factory、工具集合和 maxDepth 配置不得被修改。
- SpecDev 专用 Factory 必须禁止子代理递归委派。
- Direct Tool 执行器只在 `toolName === "subagent"` 时解析 SpecDev 专用工具集合。
- 如果工具缺失、Factory 初始化失败或权限上下文缺失，必须返回明确错误，不能静默降级。
- 新增 TUI 工具注入集成测试，验证普通 Agent 与 SpecDev 两套工具集合互不污染。

**1.3.2 Repair Budget 原子预留**

- `repairUsed` 是每个 Spec 生命周期的持久化预算标记。
- 历史 Plan 缺少此字段时按 `false` 兼容。
- 启动修复轮之前，宿主必须先持久化 `repairUsed=true`、`round=maxRounds+1` 和 `phase=running`。
- 预算预留失败时禁止启动 Coder。
- 一旦修复轮启动，即使中途取消、异常或进程崩溃，也消耗唯一修复轮。
- 完成修复轮后不得重置此字段。
- 新建 Spec 或编辑 Spec 并创建新生命周期时才重置预算。
- 预算标记不得通过 best-effort persistence 写入。

**1.3.3 Verification Runner**

- Host Verification 必须使用宿主专用同步执行器，不允许调用后台执行后将“已启动”误认为“已完成”。
- 执行器必须返回独立的 stdout、stderr、exitCode、durationMs 和 timedOut 状态。
- 执行权限必须经过现有 PermissionTurn / ToolExecutionBroker。
- 验证命令由宿主从根目录 package.json 的固定脚本白名单中解析，模型不能提供命令文本。
- 第一版只处理仓库根目录，不递归执行任意 workspace 脚本。
- Test、Typecheck、Build 三类均为必需验证类别；脚本缺失或依赖目录缺失时记录 skipped，且不能自动 PASS。
- 命令启动后出现非零退出码、超时或执行失败均不能自动 PASS。
- 执行过程中必须支持取消，并终止相关子进程树。
- 每个输出流最多保存 16KB，采用头尾保留策略。
- 验证报告必须按轮次持久化，Reviewer 和修复 Coder 都必须能够读取对应报告。

**1.3.4 Deterministic Verification Gate**

- Reviewer 只负责代码验收判断。
- Host Verification 结果由宿主独立判定。
- 只有 Reviewer 全部验收标准通过且所有必需验证命令均为 passed，才能产生 `done`。
- Reviewer 不得覆盖 Host Verification 的 failed/skipped 结果。
- failed 和 skipped 必须进入 gap 报告。
- failed 命令的错误信息必须进入下一轮 Coder 的 retry prompt。
- skipped 命令必须显示明确解决方式，不得被格式化报告静默丢弃。

**1.3.5 PermissionMode 与 Plan Approval 区分**

- `document.status === "approved"` 是 Spec 审批条件。
- `PermissionMode === "plan"` 是验证命令禁止执行的只读权限条件。
- 两者不得混用。
- Host Verification 使用 SpecDev 启动前保存的 PermissionMode，不得继承 Coder 临时的 bypass 权限。
- plan 权限模式下，验证命令全部记录为 skipped，不启动任何验证进程。

**1.3.6 Direct Command Lock Lifecycle**

- 模型选择卡片显示期间不应占用长时间执行锁，或必须拥有明确的卡片生命周期释放机制。
- 所有选择、取消、dismiss 和命令串执行路径都必须正确处理锁。
- 实际 `/specdev-confirm` 启动时才获得执行锁。
- 执行锁只允许实际执行者释放，使用 `try/finally` 保证异常退出也能释放。
- 选择保存模型后的命令串必须可以顺利从 `/model-role` 执行到 `/specdev-confirm`。

## **三、还需要调整的测试验收标准**

目前二、验收标准已经比较细了，但我建议增加以下情况。它们比普通的 happy path 更能发现架构缺陷。

| 模块                | 必须覆盖的场景                                     |
| ----------------- | ------------------------------------------- |
| Direct Tool       | 通过真实工具解析启动 Subagent；不存在 `Unknown tool`      |
| Factory           | SpecDev 禁止递归，普通 Agent 仍允许递归                 |
| PermissionTurn    | Direct Command 下子代理上下文非空，权限模式与宿主一致          |
| 修复轮               | 第一次 gap-report 能启动 round 3                  |
| 修复轮               | `repairUsed=true` 持久化失败时，Coder 不得启动         |
| 修复轮               | 修复轮中断后不可重放                                  |
| 修复轮               | 第二次 gap-report 后不得再次续跑                      |
| Host Verification | Reviewer 全部 PASS，但测试 failed，最终仍不得 Approved  |
| Host Verification | Reviewer 全部 PASS，但测试 skipped，最终仍不得 Approved |
| Host Verification | 脚本不存在、依赖缺失、命令超时、用户取消                        |
| Host Verification | 输出截断后仍保留 exitCode 和真实执行状态                   |
| Host Verification | plan 权限模式下没有任何命令执行                          |
| Spec 修改           | 编辑后旧 requirement 被删除，审批必须重新进行               |
| Lock              | Cancel、Dismiss、Esc、保存模型、配置新模型、已绑定模型确认、执行异常  |

还有一个非常重要的测试：

**模拟 Reviewer 故意返回所有标准 PASS，但 Host Verification 返回 failed。**

这条测试必须通过，否则所谓的客观验证门禁仍然是依赖模型配合，而不是真正由程序控制。

## **四、实施顺序建议调整**

我建议将你当前的实施顺序调整成下面这样：

1. **P0-1：Direct Subagent Provider**

   同时完成 SpecDev 专用 Factory、局部递归限制和 PermissionTurn 回归测试。
2. **P1-2 + P1-6：统一 Requirement 状态机**

   先扩展状态结构，再实现审批门禁、修复轮预留和严格持久化。
3. **P1-3：完整 Spec 传递**

   明确 rawMarkdown 是执行上下文的唯一正式来源。
4. **P1-4：Host Verification**

   先实现独立 Runner 和结构化结果，再接入主循环与 continuation。
5. **P1-5：TUI 锁生命周期**

   单独测试模型选择卡片和命令级锁的释放。
6. **Integration Tests + 全量验证**

   先跑针对性测试，再执行 npm test、npm run typecheck、npm run build。

## **最终判断**

| 规格部分                   | 当前成熟度                     |
| ---------------------- | ------------------------- |
| P0 工具注入目标              | 已明确，Factory 隔离方案还需补充      |
| P1-2 续跑预算              | 状态目标明确，持久化语义不足            |
| P1-3 完整 Spec           | 基本到位                      |
| P1-4 Host Verification | **尚未达到可直接实现的程度**          |
| P1-5 命令锁               | 目标明确，锁所有权设计不足             |
| P1-6 Plan 审批           | 需要明确移除 continuation 的审批绕过 |
| 测试范围                   | 基本完整，需要新增集成与对抗性测试         |

我最想强调的是：**不要把 Host Verification 简单当成一个&#x20;**`npm test`**&#x20;的执行函数。** 它实际上是一个拥有权限控制、进程生命周期、结构化证据、持久化和确定性审批能力的宿主组件。

另外，修复轮预算不能依靠 best-effort persistence，SpecDev 专用子代理也不能和普通 Agent 共用一份被修改过的递归配置。

把上述补充并入后，这份规。就比较适合进入真正的开发阶段了。现阶段我没有修改仓库代码，也没有提交任何变更。