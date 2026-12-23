# TUI 终端开发文档

> 本文档描述 mini-agent-loop 项目的 TUI（终端用户界面）架构、核心组件和开发指南。

---

## 目录

1. [系统概述](#1-系统概述)
2. [架构设计](#2-架构设计)
3. [核心组件](#3-核心组件)
4. [状态管理](#4-状态管理)
5. [输入处理](#5-输入处理)
6. [布局系统](#6-布局系统)
7. [渲染管线](#7-渲染管线)
8. [快捷键系统](#8-快捷键系统)
9. [自动补全](#9-自动补全)
10. [开发指南](#10-开发指南)

---

## 1. 系统概述

### 1.1 技术栈

- **框架**: [Ink](https://github.com/vadimdemedes/ink) - React for CLIs
- **语言**: TypeScript
- **终端模拟**: 支持 xterm、iTerm2、VS Code Terminal 等现代终端
- **输入法**: 支持 CJK IME（基于 grapheme 分割）

### 1.2 核心特性

- 实时流式输出（streaming）
- 多行输入编辑
- 键盘导航（光标、历史、分页）
- 自动补全（命令、文件、模型、会话）
- 权限确认面板
- Todo 面板
- 计划审批流程
- 多智能体协作界面

### 1.3 目录结构

```
src/tui/
├── App.tsx                          # 主应用组件
├── state.ts                         # Redux 风格状态管理
├── layout.ts                        # 视口高度计算
├── terminal-render-model.ts         # 渲染模型构建
├── incremental-renderer.ts          # 增量渲染器
├── components/
│   ├── PromptInput.tsx              # 输入框组件
│   ├── MessageFeed.tsx              # 消息流组件
│   ├── Overlays.tsx                 # 覆盖层组件
│   └── ...                          # 其他 UI 组件
├── hooks/
│   ├── useKeyboardHandler.ts        # 键盘快捷键钩子
│   └── useAutocomplete.ts           # 自动补全钩子
├── kitty-scroll.ts                  # Kitty 键盘协议滚动映射
├── terminal-autocomplete-controller.ts # 自动补全控制器
└── theme.ts                         # 颜色主题
```

---

## 2. 架构设计

### 2.1 数据流

```
┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│   用户输入   │────▶│ InputHandler │────▶│   State     │
└─────────────┘     └──────────────┘     └──────┬──────┘
                                                │
                   ┌────────────────────────────┘
                   │ dispatch(action)
                   ▼
┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│  Reducer    │────▶│   State      │────▶│  Renderer   │
└─────────────┘     └──────────────┘     └──────┬──────┘
                                                │
                   ┌────────────────────────────┘
                   │ update visual
                   ▼
┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│  Ink Render │────▶│ Terminal API │────▶│  Screen     │
└─────────────┘     └──────────────┘     └─────────────┘
```

### 2.2 核心模块关系

```
                    ┌─────────────────┐
                    │      App.tsx    │
                    └────────┬────────┘
                             │
           ┌─────────────────┼─────────────────┐
           │                 │                 │
           ▼                 ▼                 ▼
    ┌─────────────┐  ┌─────────────┐  ┌─────────────┐
    │  MessageFeed│  │ PromptInput │  │  Overlays   │
    │   (消息流)   │  │  (输入框)   │  │  (覆盖层)   │
    └──────┬──────┘  └──────┬──────┘  └──────┬──────┘
           │                │                │
           └────────────────┼────────────────┘
                            │
                     ┌──────▼──────┐
                     │   State     │
                     │  (全局状态)  │
                     └─────────────┘
```

---

## 3. 核心组件

### 3.1 App.tsx - 主应用组件

**职责**: 协调所有子组件，管理应用生命周期

```typescript
export function App({ cwd, agentTools, allTools, mcpStatuses }: AppProps): React.ReactElement {
  // 状态管理
  const [state, dispatch] = useReducer(tuiReducer, createInitialState(llm.model));
  
  // 渲染逻辑
  return (
    <Box flexDirection="column" width={termWidth} height={frameHeight} overflow="hidden">
      {/* 头部 */}
      {hasHeader && <Header ... />}
      
      {/* 消息流 */}
      <MessageFeed ... />
      
      {/* 覆盖层（补全、权限等） */}
      <Overlays ... />
      
      {/* 底部面板 */}
      <TodoPanel ... />
      <PermissionPanel ... />
      
      {/* 输入框 */}
      <PromptInput ... />
    </Box>
  );
}
```

### 3.2 PromptInput.tsx - 输入框组件

**关键特性**:
- 图符安全的光标管理
- 多行输入支持
- 历史记录导航
- 附件显示

```typescript
export type PromptInputProps = {
  value: string;                    // 当前输入值
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onTab?: (value: string) => void;
  onPasteImage?: () => unknown | Promise<unknown>;
  pasteEnabled?: boolean;
  focus?: boolean;                  // 是否获得焦点
  mask?: string;                    // 密码掩码字符
  placeholder?: string;
  attachments?: string[];
  inputHistory?: TerminalInputHistory;
  disableArrowNavigation?: boolean;
  onScrollContext?: (direction: "up" | "down") => void;
};
```

**渲染逻辑**:

```tsx
<Box flexDirection="column" flexGrow={1} minWidth={0}>
  {/* 图片附件显示 */}
  {attachments && attachments.length > 0 && (
    <Box flexDirection="row" flexWrap="wrap">
      {attachments.map((_, i) => (
        <Text key={`img-${i}`} color="cyan">[Image #{i + 1}] </Text>
      ))}
    </Box>
  )}
  {/* 输入内容 */}
  <PromptLines parts={displayParts} cursor={safeCursor} focus={focus} placeholder={placeholder} />
</Box>
```

### 3.3 MessageFeed.tsx - 消息流组件

**职责**: 渲染对话历史和流式响应

```typescript
export function MessageFeed({
  messages,
  streamingText,
  streamingReasoning,
  thinkingMode,
  expandedThinking,
  focusedMessageIndex,
  busy,
  status,
  pendingPermission,
  turnStartedAt,
  lastStreamAt,
  spinnerMessage,
  todoPanelVisible,
  availableHeight,
  width,
  scrollOffset,
  showHistoryHints,
  heightCache,
  subagentById,
  subagentRevision,
  subagentChange,
  toolById,
  toolRevision,
  toolChange,
  activeToolId,
}: MessageFeedProps): React.ReactElement {
  // 视口管理逻辑...
}
```

---

## 4. 状态管理

### 4.1 状态树结构

```typescript
export type TuiState = {
  // 消息相关
  messages: AgentMessage[];
  streamingText: string;
  streamingReasoning: string;
  focusedMessageIndex: number;
  scrollOffset: number;
  maxScrollOffset: number;
  
  // 输入相关
  input: string;
  busy: boolean;
  status: string;
  
  // 权限相关
  pendingPermission?: PendingPermission;
  
  // Todo 相关
  todoItems?: TodoItem[];
  todoPlan?: Plan;
  todoViewMode: TodoViewMode;
  
  // 任务相关
  taskTitle: string;
  taskStatus: TaskStatus;
  taskDurationMs: number;
  taskTokens: number;
  
  // 子智能体相关
  subagentById: Record<string, SubagentState>;
  subagentRevision: number;
  subagentChange: number;
  
  // 工具相关
  toolById: Record<string, ToolState>;
  toolRevision: number;
  toolChange: number;
  
  // 思考模式
  thinkingMode: "off" | "on" | "adaptive";
  expandedThinking: boolean;
  
  // 阶段
  phase: "idle" | "running" | "review";
  currentPlan?: Plan;
  
  // 队列
  queuedCount: number;
};
```

### 4.2 动作类型

```typescript
export type TuiAction =
  | { type: "LOOP_EVENT"; event: LoopEvent }
  | { type: "SET_INPUT"; value: string }
  | { type: "SUBMIT_INPUT"; value: string }
  | { type: "SCROLL_BY"; delta: number }
  | { type: "SCROLL_TO"; offset: number; intent?: "explicit" }
  | { type: "SCROLL_TO_BOTTOM" }
  | { type: "SET_MAX_SCROLL_OFFSET"; offset: number; explicitIntent?: boolean }
  | { type: "CLEAR_EXPLICIT_SCROLL_INTENT" }
  | { type: "ADD_NOTICE"; title?: string; text: string }
  | { type: "SET_FOCUSED_MESSAGE"; index: number }
  | { type: "TOGGLE_THINKING_MODE" }
  | { type: "TOGGLE_MESSAGE_THINKING" }
  | { type: "FOCUS_NEXT_REASONING"; direction: -1 | 1 }
  | { type: "CANCEL_GENERATION" }
  | { type: "SET_PENDING_PERMISSION"; permission: PendingPermission }
  | { type: "CLEAR_PENDING_PERMISSION" }
  | { type: "SET_PERMISSION_MODE"; mode: string }
  | { type: "SET_TODO_PLAN"; plan?: Plan }
  | { type: "SET_TODO_ITEMS"; items: TodoItem[] }
  | { type: "SET_TASK_SUMMARY"; summary: TaskSummary }
  | { type: "SET_QUEUED_COUNT"; count: number }
  // ... 更多
```

### 4.3 Reducer 模式

使用 Redux 风格的 reducer 进行状态管理：

```typescript
export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "LOOP_EVENT":
      return handleLoopEvent(state, action.event);
    case "SET_INPUT":
      return { ...state, input: action.value };
    case "SCROLL_BY":
      return {
        ...state,
        scrollOffset: Math.max(0, Math.min(state.maxScrollOffset, state.scrollOffset + action.delta)),
      };
    // ...
    default:
      return state;
  }
}
```

---

## 5. 输入处理

### 5.1 输入控制器架构

```
┌─────────────────────────────────────────────────────────┐
│              PromptInput (useInput + raw listener)       │
├─────────────────────────────────────────────────────────┤
│  编辑态：普通字符 / 方向键 / 词级导航 → 输入框光标        │
│  滚轮：internal_eventEmitter 的 raw listener → scroll    │
│  PgUp/PgDn、Ctrl+Up/Down、Ctrl+G → useKeyboardHandler    │
│  Kitty 协议键 → kitty-scroll.ts 映射为 SCROLL_BY         │
└─────────────────────────────────────────────────────────┘
                           │
                           ▼ dispatch / onScrollContext
┌─────────────────────────────────────────────────────────┐
│      useKeyboardHandler / AgentSessionApp 滚动状态        │
│  scrollOffset + selectMessageViewport 的视口切片          │
└─────────────────────────────────────────────────────────┘
```

> 输入解析只有这一条生产路径。早期曾有一个与 Ink 并行的
> `terminal-input-controller.ts`（headless raw-stdin 控制器），但它没有任何
> 生产消费者，只被自己的测试引用，且其快捷键语义已被 `PromptInput` /
> `useKeyboardHandler` / `kitty-scroll.ts` 完整覆盖，因此已删除，避免两套
> 滚轮/编辑语义随时间漂移。

### 5.2 图符安全处理

使用 `Intl.Segmenter` 进行图符分割：

```typescript
const graphemeSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : undefined;

function graphemes(value: string): string[] {
  if (_graphemeSegmenter) {
    return [..._graphemeSegmenter.segment(value)].map((part) => part.segment);
  }
  return [...value];
}
```

### 5.3 光标管理

```typescript
function clampCursor(index: number, count: number): number {
  return Math.max(0, Math.min(index, count));
}

function insertAt(parts: string[], cursor: number, text: string): { next: string; cursor: number } {
  const inserted = splitGraphemes(text);
  const nextParts = [...parts.slice(0, cursor), ...inserted, ...parts.slice(cursor)];
  return { next: joinGraphemes(nextParts), cursor: cursor + inserted.length };
}

function deleteBefore(parts: string[], cursor: number): { next: string; cursor: number } {
  if (cursor <= 0) return { next: joinGraphemes(parts), cursor };
  const nextParts = [...parts.slice(0, cursor - 1), ...parts.slice(cursor)];
  return { next: joinGraphemes(nextParts), cursor: cursor - 1 };
}
```

---

## 6. 布局系统

### 6.1 视口计算

```typescript
export function getTuiViewportHeight(termRows: number | undefined): number {
  return Math.max(1, (termRows ?? 24) - 1);
}

export function getMessageFeedHeight(options: {
  termRows: number | undefined;
  hasHeader?: boolean;
  headerRows?: number;
  hasPendingImages?: boolean;
  todoRows?: number;
  pickerRows?: number;
  permissionRows?: number;
  planApprovalRows?: number;
  updateRows?: number;
}): number {
  const viewport = getTuiViewportHeight(options.termRows);
  const chrome =
    (options.hasHeader === false ? 0 : options.headerRows ?? TUI_BRAND_HEADER_HEIGHT) +
    2 + // input row
    1 + // stable status row
    (options.hasPendingImages ? 1 : 0) +
    (options.todoRows ?? 0) +
    (options.pickerRows ?? 0) +
    (options.permissionRows ?? 0) +
    (options.planApprovalRows ?? 0) +
    (options.updateRows ?? 0);
  return Math.max(3, viewport - chrome);
}
```

### 6.2 布局约束

```typescript
// App.tsx 中的布局计算
const termWidth = Math.max(10, stdout?.columns || 80);
const termHeight = Math.max(1, (stdout?.rows || 24) - 2);

// 计算自然帧高度
const fixedChromeRows =
  (hasHeader ? headerRows : 0) +
  bottomPanelRows +
  pickerLayout.totalRows +
  permissionRows +
  planApprovalRows +
  (state.pendingImages.length > 0 ? 1 : 0) +
  updateRows +
  2; // prompt + stable status row

const naturalFrameHeight = Math.max(
  1,
  fixedChromeRows + Math.min(viewportActualHeight, feedHeight),
);
const frameHeight = Math.min(termHeight, naturalFrameHeight);
```

---

## 7. 渲染管线

### 7.1 增量渲染器

```typescript
export class IncrementalTerminalRenderer {
  private previousLines: string[] | undefined;

  constructor(private readonly target: WriteStream) {}

  write(data: string): boolean {
    const frame = extractInkFrame(data);
    if (frame === undefined) {
      this.target.write(data);
      return true;
    }

    const nextLines = frame.split("\n");
    if (nextLines.at(-1) === "") nextLines.pop();
    this.renderLines(nextLines.map((text, index) => ({ key: `ink-${index}`, text, style: "assistant" as const })));
    return true;
  }

  private renderRows(nextLines: string[]): void {
    const previous = this.previousLines ?? [];
    let output = "";

    for (let index = 0; index < nextLines.length; index++) {
      if (nextLines[index] === previous[index]) continue;
      output += `\x1b[${index + 1};1H${ANSI_ERASE_LINE}${nextLines[index] ?? ""}`;
    }
    // 清除多余行...
    
    if (output) {
      output += `\x1b[${Math.max(1, nextLines.length)};1H`;
      this.target.write(output);
    }
    this.previousLines = nextLines;
  }
}
```

### 7.2 渲染模型构建

```typescript
export function buildTerminalRenderLines(
  state: TuiState,
  options: TerminalRenderOptions = {},
): RenderLine[] {
  const lines: RenderLine[] = [];
  
  // 1. 构建头部
  const header = options.header?.show === false ? [] : options.header ? headerRenderLines(state, options.header, width) : [];
  lines.push(...header);
  
  // 2. 渲染消息
  for (let index = messageStart; index < state.messages.length; index++) {
    const message = resolveTranscriptMessage(state.messages[index]!, ...);
    // 根据消息类型渲染不同行
  }
  
  // 3. 渲染底部面板
  const taskSummaryLines = showTaskSummary ? taskSummaryRenderLines(...) : [];
  const panelLines = todoPanelRenderLines(...);
  
  // 4. 渲染输入行
  if (options.input !== undefined) {
    lines.push({ key: "input", text: options.input, prefix: "❯ ", style: "user" });
  }
  
  return lines;
}
```

### 7.3 布局模式与静态分流（inline / document / alternate）

终端布局由环境变量 `MINI_AGENT_TUI_LAYOUT` 在启动时选择（`src/tui/layout-mode.ts`）：

- **`document`（默认）**：完全文档流（aider / Codex insert 风格）——没有任何钉住的区域，也没有截断提示。头部信息条（品牌/模型/路径）在会话开始（以及代际/模型/目录变化）时作为一行**打印进终端流**并随历史滚走（`headerStaticText`），帧内不再渲染 Header；模型状态仍见底部 StatusBar。流式回复的**每一行源码在换行到达时立即追加**进终端流（`src/tui/stream-commit.ts` 的 `computeCommitBoundary`：段落/标题/列表/代码块全部逐行稳定——代码行渲染为固定 `│` gutter 行，唯未闭合的表格因列宽需全局对齐而扣住，由后随行闭合时整体冻结），动态帧只剩"正在长的那一行 + 输入框"，因此滚轮上下滚动时**整个对话（包括输入框所在位置）作为一个连续文档一起移动**。消息定型时用最长公共行前缀去重（`rowCountledCommitted`），已流出的行不会在 seal 时重复打印。流式文本在 document 模式下直接渲染完整 markdown 投影（`streamingAssistantRows`），不再是压缩预览。
- **`inline`（消息级，`MINI_AGENT_TUI_LAYOUT=inline`）**：UI 运行在主屏幕缓冲。已"定型"的会话前缀（user / assistant / notice / error / 已完成的 tool_call / 已完成的 subagent 卡片）通过渲染器的 `emitStaticBurst()` 直接写入终端**原生 scrollback**——滚轮/搜索/复制走终端原生能力，退出后历史保留。鼠标跟踪关闭以让滚轮自然滚动 scrollback。流式中的消息暂存于动态帧窗口。
- **`alternate`（备选/回退，`MINI_AGENT_TUI_LAYOUT=alternate`）**：整 UI 运行在备用屏幕缓冲（`ESC[?1049h`），鼠标跟踪开启，滚轮/PageUp 在应用内滚动历史。它同时是 `TERM` 无可用 scrollback 时的自动兜底。具体取舍见下。

#### alternate 的代价与边界

`alternate` 不是 `document`/`inline` 的等价选项，而是"终端没有可用 scrollback"时的兜底。选择它意味着接受以下取舍：

- **退出即失历史**：alternate 下 `writeStaticBurst` 为 `undefined`（`ink-main.tsx` 的 `render(<App …>)`），`useStreamBursts` 不切出任何定型行（`useStreamBursts.ts` 的 `sealedStatic` 提前返回），整段对话都留在动态帧里。退出时由 `restoreTerminal()` 写 `ESC[?1049l` 还原主屏，本次会话的全部内容随备用屏一起消失，**不会进入 shell 的 scrollback**，退出后无法用终端翻页/搜索/复制找回。这是与 `document`/`inline` 最核心的差别。
- **滚动由应用接管**：滚轮被鼠标跟踪截获（`ink-main.tsx` 的 `enterAlternateScreen`），一次 ±3 行（`AgentSessionApp.tsx` 的 `handleScrollContext`）；`PgUp`/`PgDn` 翻一屏（`useKeyboardHandler.ts` 的 `key.pageUp` 分支）；`Ctrl+G` 回到底部。滚到上方时帧内显示 `⌃ N lines above (PgUp to scroll)` 提示（`MessageFeed.tsx` 的 `history_hint` 分支）。
- **终端原生搜索/复制不可用**：终端的 `Cmd+F`、tmux `copy-mode` 搜索针对的是终端自己的 scrollback，alternate 的内容不在其中；鼠标选择也可能被应用截获，能否绕回终端原生选择取决于终端（常见做法是按住 `Shift`/`Option` 拖拽）。应用内用 `/search <text>` 在当前内存窗口内做大小写不敏感的字面量检索（`src/tui/transcript-search.ts`）：命中数多于一条时列出 `#index [kind] snippet`，唯一命中会自动滚动到该消息；窗口外的历史已被 offload，搜不到。`/copy` 只做复制、不做检索，`/find` 是按 glob 查文件而非查对话。搜索在 `document`/`inline` 下同样可用，但已 seal 进终端 scrollback 的命中不会再滚动动态帧——notice 会标注 `(in terminal scrollback)` 并提示改用终端自身的滚动/搜索；只有未 seal 的尾部命中才会在应用内跳转。
- **是视口切片，不是虚拟列表**：`selectMessageViewport` 用前缀和 + 二分只渲染可见块（`src/tui/message-viewport.ts` 的 `upperBound` 循环），滚动帧成本约 O(log N + 可见行)；但保留在内存里的 transcript 仍会被全量投影成物理行（`maxMessages: Number.MAX_SAFE_INTEGER`，`AgentSessionApp.tsx` 的 `estimateViewportContentHeight` 调用），没有 gemini-cli 那种只测量可见项的 `VirtualizedList`/滚动条。追加消息、工具状态更新等事件边界仍有 O(N) 成本（`message-viewport.ts` 的 `getHistoryEntry` 前缀和修复）。
- **内存边界**：UI transcript 的 offload 由 `resolveTranscriptOffloadThreshold()`（`src/tui/state.ts`）解析：显式 `MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` 永远优先（`0` = 关闭）；未显式设置时 `alternate` 使用 `ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT`（等于 `MAX_PERSISTED_MESSAGES`，即 2000；窗口实际是 2000 条尾部消息 + 可能额外保留的首条 user prompt），`document`/`inline` 仍为 `0`（依赖终端 scrollback）。阈值在 `createInitialState()` 时算一次并存入 `TuiState.transcriptOffloadThreshold`，reducer 不再重复读环境变量。首次真正裁剪时会向转录末尾追加一条英文 notice（`transcriptOffloadNotified` 保证只提示一次），避免用户静默发现历史少了一截。
- **崩溃/信号恢复**：正常退出与 `Ctrl+C` 走 `runMain` 的 `try/finally`；`src/tui/terminal-restore.ts` 另外提供进程级守卫，覆盖 `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGQUIT`、未捕获异常与未处理 rejection：先同步写 `?1006l ?1000l ?25h ?1049l`，再按 Node 默认语义重新投递信号（或 `exit(1)`）。`SIGKILL` 无法捕获，由 supervisor 在子进程以信号退出时补写同一序列兜底。恢复函数幂等，正常路径与异常路径重复触发不会产生重复序列。
- **退出清理有硬上限**：屏幕恢复是同步的，之后的异步清理（MCP transport、codebase client、sandbox 容器）可能因为外部子进程不配合而拖很久（实测 MCP stdio transport 在服务器忽略 `SIGTERM` 时会等满 `2s + 2s`，一次退出耗时约 13s）。`src/tui/exit-cleanup.ts` 的 `runExitCleanup` 让所有步骤并行，并在总超时（默认 3000ms，`MINI_AGENT_EXIT_CLEANUP_TIMEOUT_MS` 覆盖，`0` 关闭）到达时先重放一次幂等恢复、再 `process.exit(1)`，保证 shell 一定拿回可用终端。MCP 握手期的 catalog 请求也会带上 abort signal，`close()` 能立刻中断卡住的 `prompts/list` / `resources/list`。
- **stderr 诊断不再直写 pty**：agent core 仍用 `console.error`/`console.warn` 报诊断（LLM notices、Hermes 解析错误、后台任务失败）。这些写入会直接落在共享 pty 上，盖住当前会话或 dashboard 的画面，是"另一个 agent 穿插进来"的最后一处来源。`src/tui/log-capture.ts` 在 `ink-main.tsx` 里接管 `process.stderr.write`（`MINI_AGENT_TUI_LOG_CAPTURE=0` 可关闭），按行缓冲、剥掉 ANSI、截断超长行，并镜像到 `<AGENT_DATA_DIR>/logs/tui-diagnostics.log`（被吞掉的崩溃仍有据可查）。根容器用 `useDiagnosticsNotices` 把它们合并成 `Diagnostics` notice，只投给捕获时拥有屏幕的会话。dashboard 打开期间的行先暂存，关掉后补发；会话切换后仍按**入队时**的归属分发，绝不改贴到另一个 agent。`process.stdout` 不接管——agent core 的非 CLI 代码不写 stdout。
  - 分层（每层可独立单测）：`log-line-buffer.ts` 只做切行与无换行预算；`log-capture.ts` 只管订阅/派发/接管 stderr；`log-mirror.ts` 只管落盘；`features/diagnostics/notice-batch.ts` 是纯函数（上限、省略计数、按 owner 分组）；`routing.ts` 判断 notice 是否永远无法投递；两个 hook 分别管根容器的队列与定时器、会话侧的消费去重。ANSI 剥离复用 `terminal-width.ts` 的 `stripAnsi`，不再各写一份。
- **粘贴与回车靠 stdin 分层，不靠布局**：`TerminalInputFilter`（`src/tui/mouse-events.ts`）把每次 stdin read 切成"文本 / 鼠标报文 / 转义序列"三类，文本在 C0 控制符处再切分，因此 `/help\r` 落在同一个 read 里时回车仍然是独立的 `return` 键，而不是被当成文本插进草稿。多行粘贴靠 bracketed paste（`?2004`，`src/tui/mouse-tracking.ts`）保住：`ESC[200~ … ESC[201~` 区间内的换行是内容、不提交，区间外的换行才切分。三种布局都启用该模式，退出时由 `restoreTerminal` 关闭。
- **tmux / screen 嵌套**：代码不检测 `TMUX`/`STY`。在 tmux 里手动选择 alternate 时，内层 alt-screen 应用自己管滚动，外层 tmux 的 `prefix+[` copy-mode 滚的是 tmux 自己的 scrollback——本次会话内容不在其中。自动兜底也不会因为 tmux/screen 触发（见下）。
- **resize 按几何擦除旧帧**：终端行列任一维度变化都会让绝对行号失效，`IncrementalTerminalRenderer` 因此跟踪 `rows`+`columns` 与上一帧的物理行区间（`lastFrameTop`/`lastFrameBottom`），在重绘前按旧坐标逐行 `ESC[2K` 擦除（终端丢行时同时擦除被上移后的坐标），再重新锚定。仍然不发 `ESC[2J` 全屏清屏，避免流式输出期间闪屏。
- **视觉差异**：alternate/inline 会挂 `<Header>` 欢迎面板（宽度 ≥ `WELCOME_PANEL_MIN_WIDTH` 时显示像素风面板，`AgentSessionApp.tsx` 的 `isDocumentLayout ? null : <Header …>`、`welcome-panel.ts` 的 `WELCOME_PANEL_MIN_WIDTH`）；document 不挂 Header，改用一行 `headerStaticText` 打进流（`useStreamBursts.ts` 的 `writeStaticBurst(headerStaticText(...))`）。焦点高亮（`Alt+↑/↓`、`Alt+T`）在 Ink 路径同样生效：`selectMessageViewport` 接收 `focusedMessageIndex` 并透传到 `messagePhysicalRows`，assistant 正文首行用 `◆ `、thinking 用 `│ `；焦点只改样式、不增删物理行，滚动核算不受影响。

**自动兜底（`resolveTuiLayout`，`src/tui/layout-mode.ts`）**：flow 布局只有在终端**保留滚动历史**时才正确——已定型行被 deficit scroll 推出屏幕，靠终端自己留存。`TERM` 属于 `NO_SCROLLBACK_TERMS`（`dumb` / `unknown` / `linux` / `sun` / `sun-color` / `cons25`）时自动降级到 `alternate`，并在会话里打一条 `Terminal layout` notice 说明原因和 `MINI_AGENT_TUI_LAYOUT=document` 覆盖方式，**不会静默改变 UI 形态**。两条边界：①`MINI_AGENT_TUI_LAYOUT` 的**任何合法取值都是显式选择**，永远不被兜底推翻（用户在 wrapper 里补了 scrollback 的情况要尊重）；②`tmux` / `screen` **不触发**兜底——它们确实有 scrollback，只是需要用户自己配 `history-limit`/滚轮，属于文档问题而非布局问题。解析器只有一份（`parseLayoutValue`），避免"显式白名单"和"识别白名单"漂移。

**实测基线（alternate，120×40 PTY，pyte 回放）**：`/help` 连续输出 114 行后，`PgUp` 一次上移一屏（提示从 `⌃ 114` 变为 `⌃ 86`，并出现 `⌄ 29 lines below`），`PgDn` 回到底部，滚轮一次 ±3 行，`PgUp` 打到顶/`PgDn` 打到底都不会越界，`Ctrl+G` 始终回到底部。列宽收窄（120→80）与行数收缩（40→30，含不回流的终端）都只重绘新帧、旧帧区域被逐行擦净；放大回原尺寸同样干净。4 种可捕获信号（`SIGINT`/`SIGTERM`/`SIGHUP`/`SIGQUIT`）实测 0.01–0.13s 内恢复主屏并退出。

静态分流与 burst 通道强绑定：宿主未提供 `writeStaticBurst`（如测试直接渲染 `App`）时自动退回“全部动态渲染”，不会丢行。

关键机制：

- 渲染器（`IncrementalTerminalRenderer`）在 inline / document 模式下维护只向下移动的帧锚点 `frameTopRow`：静态突发写在锚点处并推进锚点，动态帧从锚点向下重绘；帧超出屏幕底部时先在底行发出差额滚动（deficit scroll），把先前内容推入 scrollback 再重绘。document 模式复用同一锚点管线，只是帧内容缩小为“未提交尾部 + chrome”，帧根不再固定为整屏高（`height=undefined`）。
- 静态突发由 App 在 layout effect 中发射（`writeStaticBurst` prop → `emitStaticBurst`），绕过 Ink 的写入管线——Ink 的 log-update 给每个动态帧追加尾随换行，使得按写入形状分类静态/动态不可靠。发射位置按会话代际（transcript generation）追踪：数组追加式增长沿用，RESET / 恢复会话 / 回滚则从头重发。
- **resize 重打（gemini-cli 同款）**：终端宽度变化时，App 用 `collectResizeRefreshRows` 从新到旧收集最近定型行（至少覆盖一屏，字符预算 `RESIZE_REFRESH_MAX_CHARS = 1000`），按新宽度重新 burst 进流；更早的旧副本留在 scrollback 里保持原换行。document 模式还会重打当前流式消息已提交前缀的新宽度尾部。非活动会话不打印，激活后若宽度已变会补发一次。
- **首帧锚定 + 早期输入捕获（DSR 光标查询）**：flow 布局（inline/document）若首帧直接贴屏幕底部锚定，shell 提示行与帧之间会留下一大片空白（启动时"满屏黑空白"的来源）。`src/tui/cursor-probe.ts` 的 `queryCursorRow()` 在 `render()` 之前向终端发 `CSI 6 n` 查询光标实际行（默认 300ms 超时，`MINI_AGENT_CURSOR_PROBE_MS` 可调整；`=0` 完全跳过探针、退回底部锚定），拿到结果后 `renderer.setInitialAnchor(row)` 让首帧从提示行处流动打印；不支持查询的终端自动回退底部锚定。已知不回 DSR 的终端（`NO_DSR_TERM_PROGRAMS`，目前含 macOS 的 `Apple_Terminal`，其 `TERM_PROGRAM` 值）会**自动按 `=0` 跳过探针等待**；显式设置 `MINI_AGENT_CURSOR_PROBE_MS`（非空）仍可强制恢复等待。prime 同时预设 `lastTerminalRows` 基准，避免首帧把 0→N 的行数变化误判成 resize 而冲掉锚点。
  - **早期捕获（`early-stdin.ts`，"启动后马上打字"卡顿的根治）**：真正可感知的卡顿不只是 300ms 等待——而是启动那 ~1s 空窗里，shell 行规程仍掌管提示符，你敲的字符被回显、缓存在 tty 队列里；Ink 终于切 raw 时内核把这一串**一次性**冲刷进按键解析器（`terminalStdin.write(leftover)`），于是"字符齐刷刷冒出来"。`early-stdin.ts` 作为 `ink-main.tsx` 的**第一条 import**，在模块求值期就接管 raw（尽早关掉 shell 回显窗口）+ 缓冲所有早期键击 + 在同一路上发 DSR 查询，它是**唯一的早期 stdin 所有者**：活跃时 `early-cursor-probe.ts` 自启被 `earlyInputOwner.active` 门控跳过（DSR 只发一次、不抢 raw）。缓冲下来的早期文本通过 `early-input.ts` 的 `stashEarlyInput()` **播种进输入框初始值**（`AgentSessionApp` 首挂时 `consumeEarlyInput()` 注入 input store，游标在末尾），而非按键重放——干净文本"直接就在那"，不闪。含 ESC 序列的 leftover（方向键 / Ctrl 组合键 / 鼠标报文）仍走旧 burst 重放路径交解析器解释，因此路由无损。零副作用场景（非 TTY、测试运行器、alternate 布局、`MINI_AGENT_EARLY_INPUT=0`）`takeEarlyInputCapture()` 返回 undefined，回退到独立探针。注意：**查询必须在 render() 之前 await**——DSR 响应回调与首帧 paint 争抢同一事件循环，render 之后再查会把 paint 压后数秒（实测 9s）。捕获临时接管 stdin 后由 `handoff()` 保留 raw 状态交给 Ink；abort 路径 `abort()` 恢复原 flowing/raw 状态。②不要把超时调得过小：超时之后才到达的 DSR 报文不再被吸收，会作为杂散输入出现在输入框里。
- **启动诊断（`MINI_AGENT_BOOT_TRACE`）**：`src/tui/boot-trace.ts` 提供 `bootProbe()`，在 App/AgentSessionApp/MessageFeed 渲染入口、renderer anchor/burst/scroll、ink-main 各启动阶段打时间戳，写 `MINI_AGENT_BOOT_TRACE_FILE`（默认 `/tmp/mini-agent-boot-trace.log`；写文件而非 stderr 是因为 stderr 和帧共用 pty 会被重绘覆盖）。`MINI_AGENT_BOOT_TRACE=profile` 额外用 node:inspector Session 做 20s 采样 CPU profile 并自己落盘 `.cpuprofile`（绕开 process.exit 丢 `--cpu-prof` 的问题）。未开启时零开销。
- **调试器标志（`--inspect` / `--inspect-brk`）**：解析在 `src/tui/inspect.ts`（`parseInspectArgs` / `stripInspectArgs`），副作用集中在 `openInspectorForStartup`。`ink-main.tsx` 在 `main()` 里、`initTheme()` 与 TTY guard 之前调用它，因此 `--inspect` 配合管道也能打开调试器，而 `--inspect-brk` 会停在首个真实工作点。打开失败只向 stderr 写 `Failed to open inspector: <message>` 并继续启动——端口占用不应阻止用户使用 TUI。`getStartupSessionRequest` 只接收 `stripInspectArgs(rawArgs)`，调试器标志永远不会被当作 session 引用。`npm run tui:inspect` / `tui:inspect-brk` 直接执行 `ink-main`（不经 supervisor，只打开一次）；`npm run tui -- --inspect=<port>` 经 supervisor 时参数原样透传给子进程，父进程不碰调试器。唯一例外是 supervisor 的 `RELAUNCH_EXIT_CODE` 重启：新子进程会再次尝试绑定同一端口，失败被上述策略吞掉并打印一行 stderr，不影响 UI。
- **多会话共用一块屏幕的隔离（`screenEpoch` / `sessionLabel`）**：`App.tsx` 同时挂载多个 `AgentSessionApp`，但 flow 布局只有一块终端屏幕，所有已定型行都经同一条 `writeStaticBurst` 写出。因此有两条硬约束：①**只有活动会话可以写**——`useStreamBursts` 的 header / seal / streaming / screen 四个 effect 全部以 `if (!active) return` 开头；后台 agent 照常在自己的 state 里跑并 seal，但不打印，否则两个对话的文字会互相穿插。②**清屏后必须由新的屏幕所有者重印自己的行**——`App` 在仪表盘开关或切换会话时调用 `requestClearScreen({ repaint: false })`（不回绘旧帧，否则旧会话残留在屏幕上）并 `setScreenEpoch(+1)`；各会话用 `screenPrintedRef` 判断自己是否已经在这个 epoch 写过，没写过才由 screen effect 按「先密封历史窗口、再流式前缀」的顺序重印（`rescreenPendingRef` 让 streaming effect 在重印那一帧只推进 ledger、不发射，避免活文本跑到历史之上）。`headerStaticText({ sessionLabel })` 把会话名写进流里的身份行，滚动历史里也能分清行属于谁。


- 定型行的视口排除由 `selectMessageViewport({ historyStartIndex })` 完成：滚动核算、history hint 与渲染都只覆盖未定型尾部，行级缓存在定型/动态两侧共享，滚动簿记不再计入已进入 scrollback 的行。
- **启动耗时预算（为什么 `npm run tui` 刚启动会"卡"一下）**：40×120 pty 实测（Node 22，Linux），`npm run tui` 首帧约 **1.15–1.25s**，解剖后是：约 0.1s npm 包装、约 0.1s supervisor 的 node+tsx 引导、约 0.1s 子进程 node+tsx 引导、**约 0.75s 是 ESM linking（解析并转译整张模块图：约 3000 个模块，其中 node_modules 约 2000 个，含 ink 的 `es-toolkit/compat` 约 415 个、MCP SDK 的 zod/zod-to-json-schema 约 150 个）**、约 0.2s 模块求值 + 首帧 Ink 渲染。关键点：**ESM 的 linking 发生在任何模块体执行之前**，所以这段空窗既躲不掉也插不进"先画点什么"；期间敲的键会被 tty 缓冲（实测启动窗口内回显延迟可达 300ms+，窗口过后恢复到 10ms 级）。`npm run build` 后的 `dist/tui.js`（1.28MB 单包）首帧约 **0.5s** —— 模块加载不再经过 tsx，是唯一的"真的不卡"路径（`npm run tui:prod` 一键 build + 跑打包产物）。排查顺序：`MINI_AGENT_BOOT_TRACE=1` 拿到 `runMain-enter`／`after-mcp-sandbox-bg`／`after-system-prompt`／`after-cursor-probe`／`before-render`／`after-render-call` 时间戳；`runMain-enter` 之前占大头就是模块加载（dev 固有成本）；卡在 `after-mcp-sandbox-bg` 则是 `MINI_AGENT_MCP_CONFIG` 里某个 MCP server 的握手（`McpRuntime.create()` 在首帧前逐个 `await` 连接，`timeoutMs` 最长 60s，uvx/npx 首次拉包尤其慢）。
- **首帧之后主线程被打满（`.subagent-tasks` 扫描风暴）**：首帧本身很快（上面那条），但窗口出现后整个进程仍持续 100% CPU，输入延迟数秒。`MINI_AGENT_BOOT_TRACE=profile` 的 20s 采样能直接定位：`refreshFromDisk` 自己吃掉十几秒，idle 只剩 1–2s。成因是 `SubagentTaskRegistry` 的放大回路——`useBackgroundWakeups` 挂载时先 `pendingWakeups()`（触发首次加载）再订阅 `onChange`；首次扫描对**每条**载入记录各发一次 `notify()`，而每个 `notify` 又回调 `pendingWakeups()` 再做一次全量扫描。任务目录 1200 个文件时就是 1200 次全量扫描叠加。修复三处：①`refreshFromDisk` 让并发调用共享一次扫描（扫描中到达的调用等一次补扫，保证不会读到比请求更旧的快照）；②`scanDisk` 每次扫描最多 `notify()` 一次；③按 `mtime+size` 做 stat 缓存，未变化的文件跳过 `readFile`+`JSON.parse`（stat 更新只在整次扫描成功后提交，失败不污染缓存）。实测：20s profile 里 `scanDisk` 从 13.8s 降到 52ms，单次扫描 330ms → 16ms。目录长期增长用 `npm run archive-tasks` 归档终态记录（见 README）。
- 慢帧/闪烁监控（`src/tui/perf-monitor.ts`）：渲染器逐帧上报耗时与重绘行；`MINI_AGENT_SLOW_FRAME_MS`（默认 200）定义慢帧阈值，同一物理行 1 秒内重绘 ≥12 次记为闪烁嫌疑；`MINI_AGENT_RENDER_STATS=1` 在进程退出时向 stderr 打印汇总。
- 字符串宽度缓存（`terminal-width.ts`）：grapheme 级与整行级双层记忆化，CJK/emoji 场景每帧宽度计算从 O(字符) 降为查表；缓存有界（超限整体清空），`clearTerminalWidthCaches()` 供测试使用。
- **性能基准（`scripts/bench-tui.ts`，`npm run bench`）**：零依赖微基准，全部用假 WriteStream sink（与单测同款的 plain-object sink，40×120 几何）驱动，不需要真实 TTY 与 API key。覆盖保持流式顺滑的热路径：无变化帧（0 字节 diff）、全量重绘 / CJK 密集帧、静态突发（pinned chrome）、流式合批（50 个 delta → 1 个事件）、字符串宽度缓存冷/热、流式视口投影冷/热、perf-monitor 逐帧上报开销。四个入口：`npm run bench`（人类可读表格，单次快速跑）；`bench:json`（机器可读）；`bench:update`（**best-of-3 min-p95 去噪**——3 次独立运行取最小 p95，避免 GC 尖峰/机器负载造成假回归）写入 `scripts/bench-tui.baseline.json`；`bench:baseline`（回归门，任一目标 p95 超基线 50% 即退出码 1，可进 CI）。本机基线（以 checked-in 文件为准）：无变化帧 p95 ≈0.001ms、40 行全量重绘 ≈0.26ms、CJK 密集帧 ≈0.86ms——全部远低于 200ms 慢帧阈值；宽度缓存热查约为冷查的 300 倍快，视口投影热路径约 20 倍快，perf-monitor 上报开销可忽略（p95≈0）。`test/bench-tui.smoke.test.ts` 固化 harness 本身与渲染不变式（无变化帧 0 字节、同型 delta 合批为单事件、reasoning+answer 混合产生 `assistant_deltas`），随 `npm test` 一起跑。

---

## 8. 快捷键系统

### 8.1 全局快捷键

| 快捷键 | 功能 |
|--------|------|
| `Ctrl+C` | 中止并退出 |
| `ESC` (busy 时) | 取消 LLM 生成 |
| `Ctrl+Y` / `Ctrl+Shift+C` | 复制文本 |
| `Ctrl+V` | 粘贴图片 |
| `Shift+Tab` | 切换权限模式 |
| `Ctrl+T` | 切换思考模式 |
| `Alt+T` | 切换消息思考 |
| `Alt+↑/↓` | 在思考消息间导航 |
| `↑` / `↓` | 向上/向下滚动 transcript（多行输入时先移动光标） |
| `PageUp` / `PageDown` | 按页滚动 transcript |
| `Ctrl+↑` / `Ctrl+↓` | 按单行滚动 transcript |
| `Ctrl+G` | 滚动到底部 |
| `Ctrl+Shift+T` | 打开 Todo 编辑器 |

### 8.2 输入框快捷键

| 快捷键 | 功能 |
|--------|------|
| `Ctrl+P` / `Ctrl+N`（或 `Cmd+P` / `Cmd+N`） | 召回上一条/下一条已提交的 prompt，并保留当前草稿 |
| `↑` / `↓` | 滚动 transcript；多行输入时先移动文本光标 |
| `←` / `→` | 光标移动 |
| `Ctrl+←` / `Ctrl+→` | 词级导航 |
| `Home` / `End` | 跳转行首/行尾 |
| `Enter` | 空闲时提交；忙碌时排队，等待任务结果时可立即发送 |
| 忙碌时再次按空 `Enter` | 立即发送队首消息并取消当前轮次 |
| `Ctrl+Enter` | 忙碌时将当前输入注入正在进行的轮次（不打断正在执行的工具调用）；空闲时换行 |
| `/now <message>` | 与 `Ctrl+Enter` 等效的文本入口，适用于无法区分 `Ctrl+Enter` 的终端；空闲时按普通消息发送 |
| `ESC` | 取消当前轮次 |
| `Ctrl+J` | 换行 |
| `Backspace` | 删除前字符 |
| `Delete` | 删除后字符 |
| `Tab` | 触发自补全 |

### 8.3 快捷键路由优先级

```
1. 权限确认面板 (最高)
2. Todo 编辑器
3. 自动补全覆盖层
4. 全局快捷键
5. 输入框
```

---

## 9. 自动补全

### 9.1 补全模式

```typescript
export type AcMode =
  | "command"      // 斜杠命令补全
  | "file"         // 文件路径补全
  | "model"        // 模型名称补全
  | "model-picker" // 模型选择器
  | "session-list" // 会话列表
  | "resume-messages" // 恢复消息
  | "model-setup"  // 模型配置
  | "profile-name" // 配置名称
  | "profile-list" // 配置列表
  | "multi-agent-model" // 多智能体模型
  | "multi-agent-mode"  // 多智能体模式
  | "multi-agent-roles" // 多智能体角色
  | "multi-agent-role-new" // 新建角色
  | "multi-agent-task"   // 多智能体任务
  | "role-setup"  // 角色配置
  | null;
```

### 9.2 补全触发条件

**命令补全** (`/` 开头):
```typescript
if (ch === "/" && !acMode) {
  setAcMode("command");
  setAcIndex(0);
  loadCommands(input.slice(1));
}
```

**文件补全** (`@` 或路径):
```typescript
const fileTrigger = extractFileAcTrigger(input);
if (fileTrigger && !acMode) {
  setAcMode("file");
  loadFiles(fileTrigger.fragment);
}
```

**模型补全** (`/model`):
```typescript
if (input.startsWith("/model ")) {
  setAcMode("model-picker");
  loadModels();
}
```

### 9.3 补全状态管理

```typescript
export type TerminalAutocompleteState = {
  mode: AcMode;
  index: number;
  commands: CommandDef[];
  files: string[];
  models: string[];
  sessions: PersistedSessionMeta[];
  resumeMessages?: ResumeMessageCandidate[];
  modelContextWindows: Record<string, number>;
  modelQuery: string;
  fileFragment: string;
  // ... 更多
};
```

---

## 10. 开发指南

### 10.1 添加新组件

1. 在 `src/tui/components/` 下创建组件文件
2. 导出 props 类型和组件函数
3. 在 `App.tsx` 中导入并使用
4. 如有需要，更新 `state.ts` 添加相关状态

**示例**:

```typescript
// src/tui/components/MyNewComponent.tsx
import React from "react";
import { Box, Text } from "ink";
import { TUI_COLORS as C } from "../theme.ts";

export type MyNewComponentProps = {
  data: string;
  width: number;
};

export function MyNewComponent({ data, width }: MyNewComponentProps): React.ReactElement {
  return (
    <Box width={width} flexDirection="row">
      <Text color={C.accent}>{data}</Text>
    </Box>
  );
}
```

### 10.2 添加新快捷键

在 `useKeyboardHandler.ts` 中添加：

```typescript
export function useKeyboardHandler(deps: UseKeyboardHandlerDeps): void {
  const { dispatch, ... } = deps;
  
  useInput((_ch: string, key: Key) => {
    // 添加新快捷键
    if (key.ctrl && _ch === "x") {
      dispatch({ type: "MY_NEW_ACTION" });
      return;
    }
    
    // 现有逻辑...
  });
}
```

### 10.3 修改输入框行为

**修改光标样式**:
```typescript
// PromptInput.tsx
function renderInverse(text: string): React.ReactElement {
  return <Text inverse>{text || " "}</Text>;
}
```

**添加新的键盘处理**:
```typescript
useInput((input, key) => {
  // 添加新快捷键处理
  if (key.ctrl && key.shift && input === "a") {
    // 自定义逻辑
    return;
  }
  // 现有逻辑...
}, { isActive: focus });
```

### 10.4 性能优化

**1. 使用 useMemo 缓存计算结果**:
```typescript
const viewportContentHeight = useMemo(
  () => estimateViewportContentHeight({...}),
  [dependencies],
);
```

**2. 避免不必要的重渲染**:
```typescript
// 使用 useRef 存储不触发重渲染的值
const stateRef = useRef(state);
stateRef.current = state;
```

**3. 批量状态更新**:
```typescript
// 合并多个状态更新
dispatch({ type: "BATCH_UPDATE", updates: {...} });
```

### 10.5 测试指南

**单元测试**:
```typescript
import { describe, it, expect } from "vitest";
import { tuiReducer } from "./state.ts";

describe("tuiReducer", () => {
  it("should handle SET_INPUT action", () => {
    const initialState = createInitialState("default-model");
    const newState = tuiReducer(initialState, { type: "SET_INPUT", value: "hello" });
    expect(newState.input).toBe("hello");
  });
});
```

**集成测试**:
```typescript
import { render, screen } from "@testing-library/react";
import { PromptInput } from "./PromptInput.tsx";

describe("PromptInput", () => {
  it("should render placeholder when empty", () => {
    render(<PromptInput value="" placeholder="Type here..." onSubmit={() => {}} onChange={() => {}} />);
    expect(screen.getByText("Type here...")).toBeInTheDocument();
  });
});
```

---

## 附录 A: 主题颜色

`src/tui/theme.ts` 提供 gemini-cli 风格的**主题选择系统**（对齐其
`packages/cli/src/ui/themes` 体系，颜色值经 `tools/extract-gemini-palettes.cjs`
从 gemini 源码抽取到 `src/tui/gemini-palettes.ts`）。

- **语义槽位**：`TUI_COLORS` 是可变单例（17 个槽位：`assistant/user/thinking/tool(info)/
  running/success/error/muted/border/gutter/selection/userBg/inlineCodeBg/badgeText/
  primary/planMode/inputBorder`）。Ink 组件与 ANSI 投影（`render-line-format.ts`）都在
  绘制时读取它，所以 `applyTheme()` 即时换色、无需重挂载。
- **主题表**：默认 `claude-dark`（历史 Claude 品牌色），外加 19 个 gemini 移植：
  `gemini-dark / gemini-light / solarized-dark / solarized-light / tokyonight-dark /
  dracula-dark / atom-one-dark / ayu-dark / ayu-light / github-dark / github-light /
  github-*-colorblind / holiday-dark / shades-of-purple-dark / googlecode-light /
  xcode-light / ansi-dark / ansi-light`。ColorsTheme → 语义槽位映射在 `derivePalette()`。
  另有两个手写 8-bit 像素主题 `mario-classic` / `mario-underwater`（NES 配色，定义在
  `theme.ts` 而非 `gemini-palettes.ts`，因为后者是脚本生成的）。
- **像素字形**：`TUI_COLORS` 只有颜色槽位，换不了字形；`render-lines.ts` 的 `STATUS_*`
  是模块级常量，同样不可切换。因此像素字形放在零依赖的 `pixel-glyphs.ts`：字段全部可选，
  **缺省即回落到框架默认字形**，`applyTheme()` 顺带调用 `applyPixelGlyphs()`。默认主题的
  字形逐字节不变（不会污染既有快照/一致性测试），只有像素主题会改写状态标记
  （`★/◉/◐/✕/□`）、todo 进度条（`◉◉◉□□□` 金币）、spinner（四帧转金币 `◉◎○◎`）与
  welcome 像素画。消费方一律 `pixelGlyphs()?.done ?? STATUS_DONE` 形式读取。
  所有替换字形必须是**单宽字符**，否则行宽断言与截断计算会错位。
- **像素面板边框**：Ink 的 `borderStyle` 除了预设名（`"round"`/`"single"`/`"bold"`）
  还接受自定义八字符对象（cli-boxes `BoxStyle`），几何仍由 Yoga 计算。像素主题下
  `panelBorderStyle()` 返回方块字符集（`▛▀▜▐▟▄▙▌`），否则回落传入的预设名，
  全部 12 处 `borderStyle=` 调用点（`App.tsx` 输入容器、StatusBar、PermissionPanel、
  PlanApprovalBar、TodoEditor、TodoRunPanel、BgTaskLivePanel、EffortPicker、
  WorkflowPanel、AgentDashboard×2、ThemeDialog）统一走该访问器，默认主题渲染输出
  逐字节不变。headless ANSI 投影（`terminal-overlay-lines.ts` 的 `panelTopLine` /
  `panelContentLine` / `panelBottomLine`）通过 `panelBorderGlyphs()` 同步换边框，
  但 `width === undefined` 分支的三个前缀（`╭─ ` / `│  ` / `╰─ ` → 像素 `▛▀ ` / `▌  ` /
  `▙▄ `）显示宽度必须保持 **3**，顶/底边框各占 1 行的行数预算也不能变
  （`App.tsx` 的 `permissionRows` / `planApprovalRows` 是手写魔法数字）——
  `test/tui-panel-border.test.ts` 守这两条不变式（两主题行数相等 + 每行恰好
  `width` 列宽 + 默认主题输出与硬编码原值逐字节一致）。
- **颜色格式**：hex（`#rrggbb`/`#rgb`）走 truecolor；ANSI 色名（`"blue"`、`"bluebright"`）
  发基本 16 色 SGR；空串（`ansi-*` 的 Foreground、no-color 语义）跳过颜色序列。
- **选择顺序**（`initTheme()`，由 `ink-main.tsx` 在首帧前调用）：
  `MINI_AGENT_THEME` 环境变量 → `~/.mini-agent/theme.json`（`/theme` 持久化）→ `claude-dark`。
  测试进程不自动应用（import 无副作用），默认主题稳定。启动弹窗策略
  `MINI_AGENT_THEME_PROMPT=first-run（默认）|always|never`：`always` 每次启动都进选择界面。
- **命令**：`/theme` 打开主题选择对话框（首次启动且无任何显式选择时也自动弹出，与
  gemini-cli 的 ThemeDialog 同交互：↑↓ **highlight 即全 UI 实时预览**、Enter 提交并
  持久化、Esc 恢复到打开前的主题）；`/theme <name>` 直接切换并持久化。两种提交路径都
  借用 resize-refresh 通道（`resizeRefreshRef = NaN`）把最近一屏历史按新配色重打——更早
  冻结进 scrollback 的行保持旧色（与 gemini 静态历史同行为）。Esc 取消不持久化，下次
  启动会再次询问。首次启动弹窗期间键盘由 ThemeDialog 接管，输入框仍会显示但
  `PromptInput.focus=false`，普通字符不会进入草稿；Enter 提交或 Esc 取消后恢复输入。
  `MINI_AGENT_THEME_PROMPT=never` 可跳过这个启动选择界面。
- **兼容**：`claude-dark` 下背景发原 256 色码（`48;5;236/24/178`，渲染器测试锚定）；
  其他主题背景由槽位换算（truecolor `48;2;…` 或基本背景 `40-47/100-107`）。
- **代码高亮（gemini hljs 语义移植）**：`src/tui/code-highlight.ts` 是无依赖的按行
  词法扫描器，token 类别与上游 highlight.js 主题块 1:1 对应（keyword/string/number/
  comment/function/type/property/variable/operator → hljs-keyword/-string/-number/
  -comment/-title.function/-type/-attr/-variable/-operator）。`PhysicalRow.spans` 承载
  token run（**不变量：spans 拼接 === row.text**），Ink 帧与 burst ANSI 两条渲染路径在
  绘制时刻经 `codeTokenColor()` 读活动调色板——`/theme` 切换即时给代码块换色，行内容
  与流式提交边界完全不受影响。方言按 fence 语言（js/py/sh/json + generic 兜底），
  跨行上下文（多行字符串/块注释）按行降级为 plain，与行级提交模型一致。

## 附录 B: 渲染行类型

```typescript
export type RenderLine = {
  key: string;
  text: string;
  prefix?: string;
  style?: "user" | "assistant" | "muted";
  background?: "user" | "muted";
  dim?: boolean;
  fillWidth?: number;
  ephemeral?: boolean;
};
```

## 附录 C: 事件类型

```typescript
export type LoopEvent =
  | { type: "START_TURN" }
  | { type: "LLM_STREAM_TEXT"; text: string }
  | { type: "LLM_STREAM_REASONING"; text: string }
  | { type: "TOOL_CALL"; toolCall: ToolCall }
  | { type: "TOOL_RESULT"; toolResult: ToolResult }
  | { type: "SUBAGENT_EVENT"; event: SubagentEvent }
  | { type: "TURN_COMPLETE" }
  | { type: "ERROR"; error: Error };
```

---

**文档版本**: v1.0  
**最后更新**: 2025-09-24  
**维护者**: mini-agent-loop team
