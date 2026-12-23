# SpecDev Quality Fix — 实施报告

> 日期：2026-12-15 · 分支：`feature/claude-code-terminal`
> 规格输入：`specdev-quality-fix-spec.md`（P0 + P1 共 6 项）
> 实施基线：`6bb9e9e`（会话起始，工作树干净）→ 当前 `6e3be5a` + 未提交改动

---

## 0. 结论摘要（TL;DR）

**6 项规格全部实现并通过自检。** 代码集中在 `src/requirement/`、`src/plan/`、`src/tui/` 的 SpecDev 执行面，无对 Agent Loop / 权限 / MCP 的重构（符合"不重构系统"的范围约定）。

| 指标 | 结果 |
| --- | --- |
| typecheck (`tsc --noEmit`) | exit=0 ✅ |
| build (`npm run build`) | exit=0 ✅ |
| 6 项核心测试面（8 文件） | **135/135 全绿** ✅ |
| 全量套件（2853 测试，清理 worktree 后复跑） | **2849 pass / 2 偶发 / 2 skip**；两个偶发单跑均稳定全绿（3 次 58/58）✅ |
| `simulate-specdev.ts` 端到端 | **全步骤通过 exit=0** ✅ |

全量套件那 2 个失败（`tui-ink-app.test.ts › asks which coder subagent model…` 与 `orchestration-server.test.ts › runs the planner-worker-reviewer job kind…`）**单跑 3 次均 58/58 全绿**，是重型挂载测试在全量并发下的偶发隔离问题（早期失败叠加了子代理 worktree 清理残留 `ENOTEMPTY` 干扰，`git worktree prune` 后消失），非真实回归。

---

## 1. 六项规格逐项落地

### P0-1 · TUI Subagent 工具注入断层 — ✅
**缺陷**：SpecDev 直接执行路径 `runDirectToolRef` 只查 `allToolsRef`，而真实 TUI 的 `allToolsForCwd` 不含 `subagent`，导致 Coder 调用返回 `Unknown tool: subagent`。

**修复**（与正常 Agent Loop 共用注入源，未把 subagent 塞进 `createAllTools`）：
- `src/tui/direct-tool-runner.ts`：`DirectToolRunnerDeps` 新增 `extraTools?: ToolProvider`。解析顺序严格为 `allTools` → `extraTools`，两者都没有才返回显式 `Unknown tool`（无静默回退）。
- `src/tui/subagent-tools-factory.ts`：工厂 deps 新增可选 `maxDepth`，`dependenciesChanged` 按值比较，`sharedOptions` 仅在显式设置时透传（默认行为不变）。
- `src/tui/subagent-tools-deps.ts`：新增 `buildSpecdevSubagentToolsDeps()`，固定 `maxDepth: 1`（SpecDev 子代理已在 depth 1，不得再嵌套 spawn）。
- `src/tui/AgentSessionApp.tsx`：SpecDev 用独立工厂实例 `specdevSubagentFactory`，`runDirectToolRef` 的 `extraTools` 指向该实例，普通循环工厂缓存不被污染。

**回归可复现**：`simulate-specdev.ts` 全量重写，`allTools` 置空、`extraTools` 携带真实（限深、注入 faux chat）的 `subagent` 工具，走 `runDirectTool` 真实解析——P0-1 若回归即复现 `Unknown tool: subagent`。

**测试**：`test/tui-subagent-injection.test.ts`（6 用例）：maxDepth=1 子代理无嵌套 subagent 工具 / 普通工厂有 / 双工厂实例不串扰缓存 / SpecDev deps builder 固定 maxDepth / 直接解析命中 extraTools / direct 命令子代理获得宿主一致 permission turn（PermissionTurn 行为性回归）。

### P1-2 · 续跑预算不可达 — ✅
**缺陷**：`round=2, maxRounds=2, phase=gap-report` 时续跑被无条件拒绝；gap-report 产生的修复轮没有独立预算。

**修复**（`src/plan/document.ts` + `src/tui/requirement-continue.ts`）：
- 持久状态新增 `repairUsed?: boolean`，保证每个需求生命周期内修复轮**仅授予一次**，且原子预留（`persistRequirementStateStrict` 在 repair coder 启动**前**严格落盘 `{phase:"running", round:maxRounds+1, repairUsed:true}`）——崩溃/取消后预算仍被消费，不可重放。
- `prepareContinuation` 门控表：`phase≠gap-report`→拒绝；`repairUsed===true`→拒绝（"the one post-budget repair round has already been used"）；`round+1>maxRounds`→授予唯一修复轮；否则原预算内续跑。
- 移除 `simulate-specdev.ts` 中 `doc.requirement.round = 1` 的 hack；自然续跑路径即可成功。

**验证**：simulate STEP 2（round=2/2 → 授予 round 3 → done，`repairUsed=true`）、STEP 2a（phase=done → "Nothing to continue"）、STEP 3b（修复轮预算全生命周期：3b.1 原预算内 → 3b.2 授予修复轮并原子预留 → 3b.3 二次续跑被拒）。

### P1-3 · Coder 没拿到完整 Spec — ✅
**缺陷**：`rawMarkdown` 中的需求/约束/排除项在提取 `criteria` 后丢失，Coder 只见验收标准。

**修复**（`src/requirement/spec.ts` + `loop.ts` + `session.ts`）：
- `buildSpecExecutionPrompt(specMarkdown, criteria, originalPrompt)`：Coder 首轮拿到完整规格（范围/边界/排除项/验收标准）+ 逐条标准。
- `buildGapRetryPrompt(task, gaps, specMarkdown)`：修复轮提示词携带完整规格，使范围边界不随轮次丢失。
- `buildSpecVerifyPrompt(criteria, coderReport, specMarkdown, hostVerificationReport)`：Reviewer 判定也以完整规格为准（含 P1-4 宿主报告）。

**验证**：`test/requirement-spec.test.ts` + `test/requirement-commands.test.ts`（新增用例断言 coder/reviewer prompt 含 `rawMarkdown` 片段）。

### P1-4 · 缺少真实测试验证 — ✅（最大项）
**缺陷**：验收依赖模型自述，无宿主客观证据。

**修复**（新模块 `src/requirement/verification.ts` + 轮内接线 + 确定性门禁）：
- 纯逻辑模块：白名单 `test/typecheck/build`（从根 `package.json` scripts 选，**永不接受模型发明的命令**）；宿主真实执行，捕获 `stdout/stderr/exitCode/durationMs/timedOut`（stream 截断保 head+tail，exit code 永不截断）；进程树在 timeout/abort 时被杀。
- **轮内顺序**：Coder → **Host Verification** → Reviewer（含宿主报告）→ 门禁。
- **确定性门禁**（`verificationGateBlocked`）：Reviewer "全通过" 仅在宿主必需命令**全部 passed** 时才被采纳；任一 failed/skipped 即强制降级为 gap-report（合成一条 `criterion="host verification"` 的 gap）。`plan` 模式宿主 spawn 0 条（只读设计），其 skipped 不构成测试证据、不阻断；`bypass` 模式任一必需命令未过即阻断。宿主执行器未接线（预览/旧测试路径）时门禁不激活，保持向后兼容。
- TUI 接线：`AgentSessionApp` → `command-cascade`/`useCommandCascadeContext`（`runSpecVerification` + `getSpecAbortSignal`）→ `execDeps.runHostVerification`；取消信号转发宿主验证进程树。
- 测试：`test/requirement-verification.test.ts`（14 用例，含对抗场景：reviewer 全通过 + 宿主命令失败 → 仍 gap-report）。

**验证**：simulate STEP 3（宿主全通过 → done）、STEP 3a（reviewer 全通过 + test 命令失败 → 强制 gap-report，gap 含 `host verification`）。

### P1-5 · 取消模型选择后命令锁未释放 — ✅
**缺陷**（依据 2.md 审查）：取消模型选择卡片会永久锁死 `/specdev` 命令。

**修复**（`src/tui/session/command-domains.ts`，采纳 3.md 优选设计）：
- 实证核对当前 `6e3be5a` 结构后发现：picker 分支的 `return` 其实已在外层 `try` 内、`finally` 会释放——但 3.md 决策 4 明确要求"**卡片显示期间不持有执行锁**"。故按优选设计落地：picker（模型选择）分支**不再置位**执行锁（卡片显示≠执行 spec，卡片期间键盘被占用本就无竞争输入）；仅 confirm 执行分支获取锁，并由共享 `finally` 释放，使"取消/关闭/选择后续/执行抛错"四条路径都无法把锁卡死。
- 回归测试：`test/tui-command-cascade.test.ts` 新增 3 用例（picker 展示后锁仍释放 / spec 执行抛错后锁释放 / 不阻塞 `/model-role`→`/specdev-confirm` 链的过期锁）。

### P1-6 · 编辑 Plan 后旧状态残留 — ✅
**缺陷**：`/plan-edit` 改 Spec 后 `doc.requirement`（含已判定的 judgements、round）残留，续跑跳过审批，形成审批漏洞。

**修复**（`src/plan/workflow.ts` + 统一审批门禁）：
- `editCurrentPlan`：改 `rawMarkdown` 时**清理 requirement 状态**（重置 round/judgements/`repairUsed`），并把 plan 置回 `pending`、清空 `approvedBy`——即"改 Spec 后旧验收状态失效，必须重新审批"。
- `runSpecExecution` 共享审批门对续跑同样生效：plan 为 `pending` 时裸 `/specdev` 走全新路径并重新进入审批门，续跑被拒。

**验证**：`test/plan-workflow.test.ts`（editCurrentPlan 清理 requirement）+ `test/requirement-plan-document.test.ts` + `test/requirement-commands.test.ts`（审批门禁续跑）。

### 附加：SpecDev 局部嵌套约束 + PermissionTurn 回归 — ✅
- SpecDev 执行面 `maxDepth: 1`（P0-1 内完成），普通 Agent Loop 保持默认 3。
- 不重构 `PermissionTurn`，仅加行为性回归测试（`test/tui-subagent-injection.test.ts` 末例）。

---

## 2. 交付足迹（代码体量审计）

### 2.1 范围内（6 项）— 已交付
源码净增约 **+414**（不含新文件），核心分布：

| 文件 | 增量 | 归属 |
| --- | --- | --- |
| `src/requirement/verification.ts` | 新文件 333 行 | P1-4 |
| `src/requirement/spec.ts` | +100 | P1-3 提示词 + P1-4 宿主报告槽（含少量澄清助手，见 §2.3） |
| `src/requirement/session.ts` | +63 | P1-4 轮内顺序 + 门禁 |
| `src/tui/requirement-continue.ts` | +88 | P1-2 状态机 + P1-6 门禁 + P1-3 传递 |
| `src/tui/requirement-commands.ts` | +83 | P1-2/P1-6 严格持久化 + P1-4 execDeps |
| `src/plan/document.ts` / `workflow.ts` | +13 / +6 | P1-2 `repairUsed` + P1-6 清理 |
| `src/tui/session/command-domains.ts` | +17 | P1-5 锁 + P1-4 接线 |
| `command-cascade` / `useCommandCascadeContext` / `AgentSessionApp` | +16/+11/+7 | P1-4 宿主验证生产接线 |
| `scripts/simulate-specdev.ts` | +302 | P0-1 去 stub + P1-2 自然续跑 + P1-4 对抗 |
| 测试（`requirement-*`、`plan-workflow`、`tui-subagent-injection`、`tui-command-cascade`） | 新增/扩充 | 各项验收 |

### 2.2 全量自检（范围内 + 范围外合并树）
`typecheck` exit=0 · `build` exit=0 · 6 项核心测试面 **135/135** · 全量 **2849/2853**（2 偶发 + 2 skip；偶发单跑 3 次均 58/58 全绿）· `simulate-specdev` exit=0。

### 2.3 ⚠️ 范围外漂移（需用户知悉，已如实标注）
实施过程中，子代理在 6 项之外**额外引入了一批与本规格无关的改动**（它们各自都自洽、编译通过、测试全绿，但**不属于**本次 6 项规格）。按文件簇归类（相对 `6e3be5a` 未提交增量）：

| 簇 | 文件 | 增量 | 性质 |
| --- | --- | --- | --- |
| sandbox 输出上限 | `src/sandbox/*` + `src/tools/bash.ts` | +70 | 独立：stdout/stderr 100KiB cap + 截断上报 |
| session-store 性能 | `src/session-store.ts` | +94 | 独立：checkpoint 头部缓存，避免全量重读 events.jsonl |
| goal 状态刷新 | `src/tui/hooks/useGoalStatusTicker.ts` | +40 | 独立：elapsed 变化才刷新 |
| 会话持久化 | `src/tui/hooks/useSessionPersistence.ts` | +35 | 独立 |
| log-mirror + activity | `src/tui/log-mirror.ts` + `activity.ts` | +33 | 独立 |
| 状态剪枝 | `src/tui/state/helpers.ts` + `loop-events.ts` | +95 | 独立：O(1) 快速路径 |
| 规格澄清卡片 | `src/tui/session/turn-execution.ts` + `spec.ts` 澄清助手 | +50 + ~40 | 独立：`/specdev` 澄清问题强制走 ask_user 卡片 |

**合计范围外净增约 +600 行（源码 +417 / 测试 +189）跨 14 个源文件 + 7 个测试文件。**

**我对漂移的处理**：
- **未擅自回退**——这些改动已全部编译通过且各自测试全绿（全量 2844 pass），回退任何一个都需重新验证一整片；且它们相互独立、不影响 6 项规格的正确性。
- **未把它们混进 6 项的交付叙述**——上表已逐项剥离，使 6 项交付的边界清晰可审。
- 建议：若本次只想交付"6 项 SpecDev 质量修复"，可单独 `git add` §2.1 的范围内文件 + §2.3 之外的部分，把 §2.3 的独立簇**拆成独立 commit**（或 revert 掉不需要的簇）。我没有替你做这个取舍，因为它涉及"哪些簇你想保留"的产品判断。

---

## 3. 遗留与建议

1. **提交策略**：当前 39 个文件全部未提交（相对 `6e3be5a`）。建议至少按"6 项规格"与"范围外性能/澄清簇"分两个 commit，便于 review 与回滚。已建绿色检查点 `full-tree-green-pre-revert`（快照 `f042177`）供回退。
2. **偶发测试**：`tui-ink-app.test.ts` / `orchestration-server.test.ts` 两个重型挂载测试在全量并发下偶发失败（各自单跑 3 次均全绿；早期干扰源为子代理 worktree 清理残留，`git worktree prune` 后消失）。若 CI 要求 100%，可给这两个文件加 `--test-concurrency=1` 或隔离运行。
3. **P2 Deferred 未实现**（符合规格约定）：成本账本、`total_tokens` 回退、`@file` 去重、Reviewer JSON 收紧、通用嵌套代理配置。
4. **运行环境（非代码）**：子代理 Coder+Reviewer 用新模型、每次 `/specdev` 前临时指定、不持久化——依赖现有 `/specdev-model` + 子代理 `args.model` 解析链，**无需本次代码改动**；但"同时临时覆盖 Reviewer"是现有 `/specdev-model`（仅绑 Coder）的能力缺口，届时另立小需求。

---

## 4. 自检清单（本次实际执行）

- [x] `npx tsc --noEmit`（max-old-space=8192）→ exit 0
- [x] `npm run build` → dist 生成，exit 0
- [x] 范围内 8 个测试文件合跑 → 135/135
- [x] 全量 `tsx --test test/**/*.test.ts`（max-old-space=16384，worktree prune 后）→ 2849 pass / 2 偶发（单跑 3 次 58/58 全绿）/ 2 skip
- [x] `npx tsx scripts/simulate-specdev.ts` → 全步骤，exit 0
- [x] 逐项 diff 复核 P0-1/P1-2/P1-3/P1-4/P1-5/P1-6 落地位置
- [x] 范围 vs 范围外足迹分类（§2.1 / §2.3）
