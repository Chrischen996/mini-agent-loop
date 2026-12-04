# Mini Agent Loop — 六维度架构完成度评估与修复方案

> 评估日期：2026-12-03
> 维度：感知工具 / 执行工具 / 协作工具 / 事件触发工具 / 用户沟通工具 / 工具调用基础设施
> 方法：目录结构梳理 + 历史评估文档比对 + 源码搜索定位 + 关键文件逐行通读核验

---

## 一、六维度完成度总览

| 维度 | 完成度 | 代码证据 |
|---|---|---|
| 感知工具 | ~90% | `src/tools/read.ts`、`read-spill.ts`、`quick-outline.ts`、`batch-search.ts`、`workspace-snapshot.ts`、`src/codebase/`；共 13 个感知类工具，覆盖分片读取、符号大纲、全文搜索、工作区快照 |
| 执行工具 | ~90% | `src/tools/write.ts`、`document-edit.ts`、`apply-edits.ts`、`bash.ts`、`shell.ts`、`git.ts`；`src/bg-tasks/`（backend/manager/process/runner/tmux）；均经统一 schema 校验 |
| 协作工具 | ~80% | `src/mcp/`（client/catalog/config/runtime/tool-adapter/approval）；`src/subagent/`（6 个任务工具 + worktree 隔离 + 合并）；缺预检校验、成本追踪、批量预算协调 |
| 事件触发工具 | 内部 ~70% / 外部 ~5% | 子 agent 完成后可在 TUI/server/CLI 三入口自动开启新一轮（含去重、租约重试）；后台 shell 任务仅 TUI 覆盖；**无 cron、webhook、文件监听、邮件等外部事件源** |
| 用户沟通工具 | ~55% | `request_permission_mode`（权限模式切换确认）、`todo_write`、MCP 审批白名单（`mcp/approval.ts`）；**无通用的"向用户提问并等待回答"工具**，确认逻辑分散在 TUI 层 |
| 工具调用基础设施 | ~90% | `src/tools/index.ts`、`types.ts`、`validation.ts`；实测 43 个工具统一 schema 校验，`FIXME`/`not implemented` 零命中 |

## 二、关键设计取舍（现状记录）

1. **读取即消费**：`subagent_output` / `subagent_wait` 读取子 agent 结果后会关闭后续自动唤醒（标记 `completionConsumed`），避免重复提醒，但代价是读过一次就不会再被动提醒更新。
2. **目标循环期间唤醒被永久抑制**：`claimAutoWake` 在目标循环（goal loop）激活时把任务标记 `wakeSuppressed = "goal_active"` 且 `wakeDelivered = true`，结束后不会补发——结果仍在注册表里，但需要主动查询。
3. **结果不会自动注入上下文**：核心循环（`src/loop.ts`）不读取 `pendingWakeups`，完成提示词的拼装全部在客户端层（如 TUI 的 `subagent-prompts.ts`），server/CLI 的等价实现较薄。
4. **server 的唤醒队列重试是完整的**：释放会话租约（`releaseSession`）、drain 的 `finally` 微任务重试、启动失败回滚（`releaseAutoWake`）三处共同保证不会漏唤醒。

## 三、修复方案（按维度，含代码架构）

### 3.1 事件触发工具（最高优先级，当前外部覆盖 ~5%）

**问题**：系统目前是纯"主动发起→工具执行→结果回填"闭环，没有任何外部事件可以在无人触发的情况下启动一轮 agent 执行。

**目标架构**：

```
src/triggers/
  index.ts        # TriggerManager：注册 / 卸载 / 生命周期管理
  types.ts        # TriggerSource, TriggerEvent, TriggerHandle
  cron.ts         # CronTrigger：轮询式调度（比较下一次触发时间，避免系统级 crontab 依赖）
  webhook.ts      # WebhookTrigger：挂载到 server.ts 的 HTTP 路由，复用现有鉴权中间件
  file-watch.ts   # FileWatchTrigger：基于 chokidar，复用 workspace 路径白名单
  mail.ts         # （可选）MailTrigger：IMAP/轮询邮箱
  bus.ts          # EventBus：统一发布订阅，对接现有唤醒机制
```

**设计要点**：

1. `TriggerManager` 不新起一套唤醒逻辑，而是与 `src/subagent/task-registry.ts` 现有的 `claimAutoWake` / `pendingWakeups` 打通——把"事件触发"当作第三种唤醒来源（现有两种是"子 agent 完成""后台 shell 任务完成"），复用已有的去重、租约、重试基础设施，而不是另起炉灶。建议把 `enqueueServerSubagentWakeup` 抽象为通用的 `enqueueWakeup(source: 'subagent' | 'bg-task' | 'trigger', payload)`。
2. **webhook**：路由挂在 `server.ts`，必须复用现有鉴权；收到请求后生成 `TriggerEvent` 并走统一 `enqueueWakeup`。需要额外设计"谁能注册 webhook"的权限模型（避免任意外部请求触发本地 agent 执行——这是新增的最大攻击面）。
3. **cron**：轮询实现，状态持久化可复用 `bg-tasks/store.ts` 的文件存储模式，避免引入额外系统依赖。
4. **file-watch**：必须复用 `workspace-snapshot.ts` 已有的路径白名单与权限校验（broker），防止监听越权路径绕过沙箱边界。
5. 新增工具 `trigger_create` / `trigger_list` / `trigger_delete` / `trigger_pause`，归入"协作/事件触发"类，按 `src/tools/validation.ts` 现有 schema 校验模式接入。
6. TUI、server、CLI 三端都要接入；TUI 已有后台任务展示 UI，可直接复用来展示触发器状态。

**迁移步骤**：
- Phase 1：`TriggerManager` + cron（无外部依赖，风险最低）→ 补单测。
- Phase 2：webhook（需先定稿 server.ts 的鉴权与注册权限模型）。
- Phase 3：file-watch（需与沙箱边界对齐，防越权监听）。
- Phase 4（可选）：mail trigger。

### 3.2 用户沟通工具（当前 ~55%）

**问题**：没有通用的"向用户提问并等待回答"工具；现有确认逻辑（权限模式切换、MCP 审批）各自为政，且主要在 TUI 层实现，server/CLI 路径薄弱；子 agent 无法主动向主会话"举手提问"，只能单向汇报结果。

**目标架构**：

```
src/tools/ask-user.ts       # 新增通用 ask_user 工具：结构化多选 / 自由文本提问
src/communication/
  channel.ts                # 统一提问通道接口：TUI 渲染选择框；server 经 SSE/长轮询推送给前端；CLI 走 stdin
  pending-questions.ts      # 等待中的问题队列，复用 task-registry 的 claim/consume/timeout 模式
```

**设计要点**：

1. 抽象出与 `claimAutoWake` 对称的"等待用户输入"状态机：`askUser()` 挂起当前执行，产生 `PendingQuestion`，三端各自实现展示与回收，但共享同一个队列和超时/去重逻辑。
2. 让子 agent 能通过类似 `subagent_send` 的反向通道向主会话"举手提问"，而不只是被动等待主会话调用 `subagent_output`。
3. 把 `request_permission_mode`、`mcp/approval.ts` 的审批逐步收敛到这个统一通道之下，减少三套并行的"等待用户确认"实现，降低维护成本。

### 3.3 协作工具——子 agent 预算治理（已完成，无需修复）

**更正**：本节初稿依据 `plans/subagent-token-usage-analysis.md` 判定"缺预检校验、成本追踪、批量预算协调"，但代码核验表明该文档已过时，相关能力**均已实现**：

- `src/subagent/types.ts` 定义了 `tokenBudget`（profile 级与单次调用级）、`budgetAllocation`（`equal` / `priority` / `dynamic` 三种策略）、`budget_warning` 事件。
- `src/subagent/cost.ts` 的 `calculateSubagentCost` 按模型定价换算输入/输出/缓存读写的美元成本。
- `src/subagent/tool.ts` 中 `allocateBatchTokenBudgets` 实现批量预算分配，并在 `subagent_batch` 启动前按 `remainingGlobalBudget` 分配每任务额度；运行期发出 `budget_warning`。

因此这一项不列入修复范围。若要继续增强，可考虑的方向是"启动前预检的失败语义"（当前超额会抛错退出，可改为 `rejected` 状态以便前端展示），属于优化而非缺口。

### 3.4 历史规划落地（权限 Plan-Act 重构 / Terminal-Refactor）

- `plans/permission-plan-act-refactor.md`（1438 行方案）仍是纯文档：建议拆成可独立合并的里程碑 PR（状态机核心 → 迁移现有调用点 → 下线旧实现），避免一次性大重构带来的回归风险。
- `src/terminal-refactor/`（0 行代码，仅规划文档）：需要先做决策——排期启动，或归档到 `docs/archive/` 并在 README 标注"已被 TUI 渐进式重构取代"，避免长期挂着"幽灵模块"误导后续维护者。

## 四、总体优先级建议

1. **事件触发（外部）**——六维度里唯一的结构性空白，且是实现"主动代理"的前提，优先级最高。**已实现，见第五节。**
2. **用户沟通工具通用化**——影响面广（三端 + 子 agent 双向通信），建议渐进式重构：先新增通用工具，再逐步收敛旧实现，不强行一次性替换。**已实现 `ask_user`，见第五节。**
3. **协作预算治理**——经代码核验已完成，不列为修复项（见 3.3 更正）。
4. **Plan-Act / Terminal-Refactor 规划落地**——历史债务清理，优先级可放最后，但应尽快做出"启动或归档"的决策，而不是无限期搁置。

## 五、风险与测试建议

- 触发器模块意味着"外部输入可以直接驱动系统执行"，是新增的最大攻击面（尤其 webhook）：必须复用现有权限校验（broker/sandbox），不能绕过。
- 每个新增工具都应接入 `src/tools/validation.ts` 现有的 schema 校验模式，保持与现有 43 个工具一致的参数校验行为。
- 建议为 `TriggerManager`、`ask_user` 通道、`BudgetManager` 分别补充单测，参照现有 `test/` 目录中后台任务/会话隔离的测试写法（如 `test/tui-session-isolation.test.ts`）。

## 六、Hooks 抽离重构（2026-12-03）

代码质量审查后，把提问交互从组件与主键盘 hook 中抽离为可复用单元。

### 6.1 抽离结果

| 新文件 | 行数 | 抽离自 | 性质 |
|---|---|---|---|
| `src/tui/hooks/usePendingQuestion.ts` | 94 | `AgentSessionApp.tsx` 的 `resolveQuestion` 回调 | React hook：封装决策路由与"答案即 prompt"提交 |
| `src/tui/hooks/question-key.ts` | 63 | `useKeyboardHandler.ts` 的提问分支 | 纯函数：按键 → `QuestionKeyOutcome`，无 Ink 依赖 |

**关键设计**：`question-key.ts` 的返回值区分三种结果，而不是简单的"已处理/未处理"：

- `decision`：交给 `resolveQuestion`（Esc / ↑↓ / Enter / 数字键）
- `swallow`：吞掉按键——带选项的问题独占键盘，杂散字符不能漏进 prompt 输入框
- `pass`：透传——自由文本问题只独占 Esc，打字与回车必须走正常 prompt 路径

这个三态区分是抽离过程中发现的原有实现里的隐含语义，抽成纯函数后变得显式且可测。

### 6.2 迁移效果

| 指标 | 抽离前 | 抽离后 |
|---|---|---|
| `useKeyboardHandler.ts` 提问分支 | 43 行内联 | 12 行调用 |
| `AgentSessionApp.tsx` 提问逻辑 | 34 行内联 | 5 行调用 |
| 提问逻辑的测试方式 | 需渲染整个会话组件 | 纯函数 + 轻量 harness |

`useKeyboardHandler.ts` 从 355 行降到 313 行；`AgentSessionApp.tsx` 相对基线净增 14 行（含面板渲染与 hook 接线），提问逻辑本身已从组件移出。

### 6.3 新增测试

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `test/tui-question-key.test.ts` | 8 | 无 pending 时透传、自由文本只独占 Esc、Esc/方向键/Enter/数字映射、越界数字与杂散字符吞键 |
| `test/tui-use-pending-question.test.ts` | 8 | move/select/dismiss/answer 四类决策的 action 序列、显式 index 覆盖 cursor、多选按序拼接、无选项时不提交、无 pending 时静默 |

### 6.4 未抽离的部分及理由

| 候选 | 决策 | 理由 |
|---|---|---|
| `useTriggerManager` | 暂缓 | 触发器目前只通过 `trigger_*` 工具管理，TUI 没有触发器面板需求；等面板真正要做时再抽，避免为不存在的需求造抽象 |
| `ConfirmationPanel` 基础组件（合并 `AskUserPanel` / `ModeRequestPanel`） | 暂缓 | 两者行数预算相同但语义不同（一个改权限、一个提交 prompt），合并会让 props 变复杂；当前重复度可接受 |
| `AskUserPanel` 的 `slice(0, 6)` 硬编码 | 保留 | 属于渲染细节，改动需同步 `terminal-overlay-lines.ts` 的行预算校验，收益低于风险 |

### 6.5 验证

| 检查 | 结果 |
|---|---|
| 抽离文件类型错误 | 0 |
| 本次交付的全部测试（8 个文件） | **87 用例全通过** |
| `npx tsc --noEmit` | 0 错误 |

### 6.6 并发修改与一处非本工作的回归

执行期间工作区被另一进程并发修改（Plan-Act 重构）：`src/plan/hooks-runtime.ts`（16:59）、`src/tui/hooks/usePhaseGuard.ts`（17:16）、`src/loop.ts`（17:15）均非本次改动，且一度出现 `permissionManager is not defined` 导致 260 个用例失败——该问题在 17:15:59 被并发进程自行修复。

**遗留一处回归（非本次引入，未修改）**：`test/loop.test.ts:856` "resolves a dynamic tool provider before every inner turn" 失败。

根因：并发改动把工具解析从回合内移到了回合外。

```
-    const baseTools = resolveToolProvider(tools);   // 每回合重新解析
-    const turnTools = [...baseTools, ...skillTools];
+    const phaseGuard = applyPhaseGuard(..., resolveToolProvider(tools));  // 循环外，仅一次
+    const turnTools = [...phaseGuard.tools, ...skillTools]  // 循环内复用缓存
```

动态 provider 语义因此失效：`refresh` 工具替换 catalog 后，下一回合仍看到旧工具列表（实际 `[[refresh],[refresh]]`，期望 `[[refresh],[refreshed]]`）。

**已修复（2026-12-03 18:19，commit e1733ad）**：phase guard 逻辑被提取为可复用 hooks，工具解析恢复每回合执行；`resolves a dynamic tool provider before every inner turn` 测试已通过。

### 6.7 git reset 后的重放（2026-12-03 17:40–18:05）

一次 `git reset`（reflog `HEAD@{0}: reset: moving to HEAD`）抹掉了全部对既有文件的修改，只留下未跟踪的新文件，导致 38 个类型错误（孤儿文件引用已消失的类型）。用户选择重新应用后，逐文件重放了全部接线：

**重放的既有文件（14 个）**：`tools/types.ts`、`loop.ts`、`loop/tool-execution.ts`、`tools/index.ts`、`server.ts`、`server/web-tools.ts`、`tui/state.ts`、`tui/state/loop-events.ts`、`tui/hooks/useKeyboardHandler.ts`、`tui/AgentSessionApp.tsx`、`tui/terminal-overlay-lines.ts`、`tui/terminal-render-model.ts`、`tui/ink-main.tsx`、`tui/tui-core/bootstrap.ts`。

**重放中修复的原实现缺陷（3 个）**：

1. **checkpoint 缺失**：`ask_user` 早退路径原本不调 `triggerCheckpoint("completed")`，断点续跑会丢失完成记录。已补上，与原生 done 路径一致。
2. **TUI 从未注册 `ask_user`**：原实现只在 `server/web-tools.ts` 加了 `askUser: true`，三处 TUI 工具创建点（`AgentSessionApp`、`ink-main`、`tui-core/bootstrap`）都没加——面板、状态、键盘全是死代码，模型根本看不到工具。已补齐。
3. **行式渲染路径漏接**：`askUserRenderLines` 写了但没接进 `terminal-render-model.ts`（`modeRequestRenderLines` 在第 234 行有接）。已补接，Ink 与行式两条渲染路径现在对称。

**顺带补齐的系统提示词能力位**（原实现没有，属增量改进）：`SystemPromptCapabilities.askUser` + `ask_user` 引导行 + "单响应完成所有步骤"例外句；由 `loop.ts` 自动探测（`toolProviderHasTools(turnTools, ["ask_user"])`），TUI 三个入口与 `tui-core/turn-runner.ts` 显式声明。

**验证**：`tsc --noEmit` 0 错误；8 个交付测试文件 87 用例全通过。

---

## 七、实施记录（2026-12-03）

### 5.1 新增 `src/triggers/`（外部事件触发）

| 文件 | 职责 |
|---|---|
| `types.ts` | `TriggerDefinition` / `TriggerEvent` / `TriggerSummary`；`toTriggerSummary` 保证列表接口永不泄漏 webhook token |
| `cron.ts` | 5 字段 cron 解析 + `nextCronFire` 求解；支持 `*` / `n` / `a-b` / 步长 / 逗号列表，周日 7 归一为 0；支持 cron 标准"日/周同时限定时取或"语义 |
| `store.ts` | 每触发器一个 JSON（`.triggers/definitions/*.json`），写临时文件再 rename，与 `bg-tasks/store.ts` 同一持久化风格 |
| `manager.ts` | `TriggerManager`：定义 CRUD、定时器/文件监听装配、`fireWebhook` token 校验、`dispose` 清理 |
| `prompt.ts` | `makeTriggerPrompt`：`<system-reminder>` 包裹，payload 标注为不可信数据并转义结构标签 |
| `tools.ts` | `trigger_create` / `trigger_list` / `trigger_pause` / `trigger_delete` / `trigger_run` |

**边界设计**：`TriggerManager` 只发事件，**从不自己跑一轮模型**。真正开回合由会话层完成，复用既有的 job + session lease 路径，因此"外部能触发"与"外部能执行"是两件事——触发仍受权限与串行约束。

**接入点**：
- `src/tools/index.ts`：`createTools({ triggerManager })` 才注入 `trigger_*` 工具（默认不出现）。
- `src/server.ts`：`triggerManagerForWorkspace` 按工作区惰性创建；开关为 `options.triggers` 或 `MINI_AGENT_TRIGGERS=1`，**默认关闭**。
- `src/server/routes/triggers.ts`：`GET/POST /api/triggers`、`POST /api/triggers/:id/pause`、`DELETE /api/triggers/:id`、`POST /api/triggers/:id/fire`（需 `x-trigger-token`，缺失即 401，token 错误亦 401）。
- `src/server.ts` 的 `drainTriggerEvents`：把已触发事件排入会话队列，`releaseSession` 时自动 drain，与子 agent 唤醒共用租约，保证同一会话不会并发两轮。

### 5.2 新增 `src/communication/`（用户提问）

| 文件 | 职责 |
|---|---|
| `ask-user.ts` | `ASK_USER_TOOL_NAME`、`readAskUserRequest`（严格校验，畸形 payload 一律丢弃）、`askUserAnswerPrompt`、按键与光标工具函数 |
| `ask-user-tool.ts` | `ask_user` 工具本体：只把问题写到工具结果上，不改任何会话状态 |

**为什么不做成阻塞式**：工具层若阻塞等待用户输入，headless 客户端会永久挂起。当前设计是"记录意图 → 回合结束 → 答案作为下一轮用户消息"，与 `request_permission_mode` 同构，可被会话持久化和重放。

**接入点**：
- `src/tools/types.ts`：`ToolResult.askUser`。
- `src/loop.ts`：新增 `user_question` 循环事件；工具调用含 `ask_user` 时直接 `done` 结束回合，不再多打一次模型。
- `src/loop/tool-execution.ts`：`emitUserQuestion`，并行与串行两条执行路径都已接入。
- `src/tools/index.ts`：`createTools({ askUser: true })` 才注入（交互式客户端开，headless 关）。
- `src/server/web-tools.ts`：**不注册** `ask_user`——Web 前端没有问题渲染器，advertise 该工具只会让模型结束回合等待一个无人能给的答复（2026-12-04 决策，见 5.4）。
- TUI：`state.ts` 增加 `PendingQuestionState`；`loop-events.ts` 处理 `user_question`；新增 `AskUserPanel.tsx` 与 `askUserRenderLines`（与模式请求卡同 6 行高度预算）。

### 5.3 测试

新增 5 个测试文件、71 个用例，全部通过：

- `test/triggers-cron.test.ts`（11）：cron 解析（通配/区间/步长/列表/周日归一/非法输入）与 `nextCronFire`（当天、跨天、严格大于、不可达日期、星期限制）。
- `test/triggers-manager.test.ts`（18）：定义 CRUD、跨实例持久化、非法 interval/prompt/cron/watchPath 拒绝、启停、`fireNow`、webhook token 校验、token 不外泄、owner 透传、5 个工具的端到端行为。
- `test/triggers-prompt.test.ts`（5）：prompt 结构、不可信 payload 标注、结构标签转义（防止 payload 提前闭合包装）。
- `test/triggers-routes.test.ts`（12）：HTTP 路由全链路——列表、创建、非法 kind/prompt 拒绝、webhook token 仅创建时返回一次、无 token / 错误 token 均 401、正确 token 触发并回调会话层、启停、删除、404、功能关闭时的 400。
- `test/ask-user.test.ts`（17）：工具结果结构、畸形 payload 丢弃、按键映射、光标回绕、答案格式化、注册开关与显式排除。
- `test/tui-ask-user-state.test.ts`（8）：`user_question` 事件开卡、自由文本无选项、光标回绕、多选切换、越界忽略、清除与状态复位。

**全量验证**（2026-12-03）：

| 检查 | 结果 |
|---|---|
| `npm test` | 2389 用例 / 2386 通过 / 1 失败 / 2 跳过 |
| 失败项 | `test/git-workflow.test.ts` 临时仓库 `index.lock` 并发竞争；**单独复跑 5/5 通过**，与本次改动无关 |
| `npx tsc --noEmit` | 新增代码 0 错误；仅剩 16 个既有错误在 `src/tui/session/turn-execution.ts`（本次改动前已存在，属未提交的在途工作） |
| `npm run build` | 通过 |
| 新增文件行数 | 全部 < 1000 行，符合 `check-file-sizes` 约束 |

### 5.4 已知限制

1. **触发器默认关闭**，需显式开启；这是有意的安全默认值，避免未考虑过的部署暴露"定时无人值守执行"。
2. **cron 使用本地时区**，不做时区偏移；跨时区部署需自行对齐。
3. **webhook 只有单 token 校验**，没有签名/重放保护；面向公网时应置于带鉴权的反代之后。
4. **`ask_user` 的 TUI 链路已完整接入**：面板（`AskUserPanel`）、状态（`PendingQuestionState` + `MOVE_QUESTION_CURSOR` / `TOGGLE_QUESTION_OPTION` / `CLEAR_QUESTION`）、按键（`useKeyboardHandler` 的 `resolveQuestion`）、提交（`AgentSessionApp` 经 `handleSubmitRef` 走普通 prompt 路径）。多选时以 `selected` 为准，否则取 `cursor`。
5. **`ask_user` 仅 TUI 端启用**（2026-12-04 决策）：Web/server 会话不注册该工具——前端没有问题渲染器，advertise 它只会让模型结束回合等待无人能答的提问；Web 端模型按提示词退化为文字提问。`user_question` 事件类型与 loop 早退逻辑保持通用，未来 Web 要做渲染时只需在 `web-tools.ts` 恢复 `askUser: true` 并加前端组件。
6. **CLI（headless）不注册 `ask_user`**，与 `request_permission_mode` 同样的理由：没有可渲染的界面。
7. **触发器的 `file-watch` 依赖 `fs.watch` 的递归支持**，在部分平台（如 Linux 旧内核）不递归，需显式传 `recursive: false` 或改用目录级监听。

---

## 八、Plan 双轨收敛（2026-12-04，commit 9d848fe）

`src/plan-act/`（1322 行）与 `src/plan/`（2332 行）并存的双轨状态已收敛为单一 `src/plan/`：

| 动作 | 内容 |
|---|---|
| 迁移 17 文件 | loop、server、routes、TUI 状态/面板、session-store、CLI metadata 及测试的 import 全部由 `plan-act/*` 指向 `plan/*`；`planGenerator` → `planParser` |
| 删除 11 文件 | `src/plan-act/`（6）、`test/plan-act/`（3，覆盖由 `test/plan/*` 承接）、孤儿 `src/plan/hooks-runtime.ts`、孤儿 `src/tui/hooks/usePhaseGuard.ts` |
| 行为差异（源码级 diff 核实） | 仅 3 处日志/字段级：`approvePlan` 不再存 `executionMode`（审批即授权，无调用方发送）、非法状态转换不再 `console.warn`（拒绝逻辑不变）、日志前缀 `[PlanAct]`→`[Plan]`（无日志消费方） |
| 单例统一 | 5 个 `planManager` 消费方共享 `plan/plan-manager.ts` 单例；磁盘 PlanDocument 流程（workflow/store）不受影响 |
| 验证 | tsc 0 错误、build 通过、2409 用例实质 0 失败（2 个偶发单独复跑通过） |

受影响的过时文档已同步更新：`architecture.md` 目录表、`README.md`/`README.zh-CN.md` 目录树、`project-analysis.md` 分层表、`agent-productization-development-design.md`；`plans/permission-plan-act-refactor.md` 已加停止实施横幅。历史文档（`large-file-analysis-2026-11.md`、`superpowers/specs/*`）按历史快照保留原样。
