# Queue 弹窗（Ctrl+O）开发文档

> 状态：设计已确认，实现中。
> 范围：TUI 内一个只读列表 + 可删除的小弹窗，用来查看当前排队的消息。

## 1. 背景与目标

现在队列只在界面上显示数量：输入框旁的 `Queue n`、状态栏的 `n queued`、活动行详情里的 `n queued`。用户看不到排队的内容，也无法取消某一条。

目标：按 `Ctrl+O` 弹出小面板，列出等待中的内容，并允许删除排队中的某一条。

非目标：

- 不改变出队顺序和 `sendNowWhileBusy` 的插队规则。
- 不做编辑、重排、拖动。
- 不删除、不合并现有的 `Queue n` 徽标（另行评估）。

## 2. 已确认的决策

| 项 | 决定 |
|---|---|
| 快捷键 | `Ctrl+O`（当前无冲突，终端能原样送达 `\u000f`） |
| 删除 | 要。`↑↓` 选择，`d` 删除选中的排队消息 |
| 空队列 | 弹窗照常打开，显示 `Queue is empty` |
| 代码体量 | **小**，见第 6 节硬性约束 |
| 界面文案 | 全部英文（仓库约束：TUI 文案源码必须是英文） |

## 3. 展示内容

三段，空段不渲染：

1. **Queued**：`PromptQueue` 的内容，编号，每条截断为一行。可选中、可删除。
2. **Steering**：`/now` 与 Ctrl+Enter 注入的待投递消息。只读。
3. **Subagent wakeups**：`pendingSubagentPrompts` 中属于当前会话、等 turn 结束后唤醒的提示。只读。

底部提示行：`↑↓ select · d remove · esc close`。

预览图：`queue-popup-preview.svg`（对话中给出的示意图，非真实渲染）。

## 4. 数据流与改动点

```
PromptQueue ──subscribe──> usePromptQueue ──> { promptQueue, queuedCount }
                                                   │
useQueuePopup(open/selected) ──> QueuePopup <──────┘
        ▲
useKeyboardHandler: Ctrl+O toggle
```

| 文件 | 改动 | 预估行数 |
|---|---|---|
| `src/tui/prompt-queue.ts` | 增加 `list()`（缓存的不可变快照）与 `remove(index)` | +15 |
| `src/tui/steering-queue.ts` | 增加 `peek()`，只读，不清空 | +4 |
| `src/tui/hooks/useSteering.ts` | `actions` 暴露 `listSteering` | +3 |
| `src/tui/components/QueuePopup.tsx` | 新增：弹窗组件，含 `useQueuePopup` | ≤ 90 |
| `src/tui/hooks/useKeyboardHandler.ts` | `Ctrl+O` 开关，打开时让位给弹窗 | +8 |
| `src/tui/AgentSessionApp.tsx` | 接线，见第 6 节 | 净增 ≤ 2 |
| `src/tui/slash-commands.ts` | `HELP_KEYBIND_HINTS` 增加一条 | +1 |
| 测试 | `PromptQueue` 快照/删除；弹窗渲染 | ≤ 80 |

### 4.1 `PromptQueue` 快照

`useSyncExternalStore` 要求同一状态下返回引用稳定的值。`list()` 缓存一份不可变数组，只在 `push/unshift/shift/remove` 成功后失效，保证无变更时不触发重复渲染。

`remove(index)`：越界返回 `undefined` 且**不通知订阅者**；成功时通知。

### 4.2 键盘

- `Ctrl+O` 同时匹配 `key.ctrl && _ch === "o"` 与原始字符 `\u000f`，和现有 `Ctrl+Y / Ctrl+T` 写法一致。
- 弹窗打开时，输入框 `focus` 置为 false（与 `TasksPane` 一致），避免 `d` 被打进输入框。
- `Esc` 优先关闭弹窗，再处理 `Esc` 取消生成。
- `Ctrl+C` 照常最先处理，不受弹窗影响。

### 4.3 可用性边界

- 删除只作用于 `Queued` 段。Steering 与 wakeups 只读。
- 删除是即时的，没有二次确认；被删消息不会进入历史。
- Steering 与 wakeups 在弹窗打开期间按渲染时读取，不保证逐条实时刷新；`Queued` 段是实时订阅。

## 5. 测试计划

- `PromptQueue.list()`：无变更时引用相同；`push/shift/unshift/remove` 后引用变化。
- `PromptQueue.remove()`：删除中间项、越界不通知、删后顺序保持。
- 弹窗渲染：空队列显示 `Queue is empty`；三段内容；超长消息被截断为单行。
- 键盘：`↑↓` 选择会夹在边界内；`d` 删除后选中项落在合法位置；删空后不越界。
- 回归：`npx tsc --noEmit`、`npm test`（串行）、`check-file-sizes`。

## 6. 代码体量约束（硬性）

本功能必须保持小。验收时按下面逐条核对，任意一条不满足即回炉。

1. **生产代码净增 ≤ 150 行**（不含测试与文档）。`QueuePopup.tsx` 单文件 ≤ 90 行。
2. **`AgentSessionApp.tsx` 净增 ≤ 2 行**，且总行数不得超过 `scripts/file-size-baseline.json` 里记录的基线（当前为 2005，以文件为准）。状态与逻辑放进独立 hook/组件，主文件只做接线。
3. **不新增依赖**，不新增全局 store，不引入新的状态库。
4. **复用现有模式**：弹层沿用 `TasksPane / ThemeDialog` 的 `xxxOpen + focus=false + Esc` 写法；订阅沿用 `useSyncExternalStore`。
5. **不改变现有行为**：不动出队顺序、不动 `sendNowWhileBusy`、不动已有快捷键。
6. **不做可选增强**：不加编辑、重排、搜索、动画。后续要加另开需求。
7. **验收命令**：
   - `npx tsx scripts/check-file-sizes.ts` 必须 `OK — no regressions against the baseline`
   - `git diff --stat` 对生产代码的统计需落在上述预算内，超出要在提交说明里写明原因

## 7. 风险

| 风险 | 处理 |
|---|---|
| `Ctrl+O` 在个别终端被截获 | `/help` 中列出快捷键；后续如有反馈再评估备选 `Alt+Q` |
| `AgentSessionApp.tsx` 紧贴基线，接线可能超行 | 合并 import；必要时顺手收掉相邻的重复空行，仍不得突破基线 |
| 弹窗打开时队列被后台唤醒清空 | `selected` 每次渲染按 `list().length` 夹取，不会越界 |
| 删除误操作 | 本期不做撤销；已在 4.3 写明 |

## 8. 提交约定

`feat(tui): add Ctrl+O queue popup with per-item removal`，正文写清：问题 → 改动 → 行数统计 → 未覆盖的点。
