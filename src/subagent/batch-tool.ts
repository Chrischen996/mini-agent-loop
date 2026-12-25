import type { Tool, ToolExecutionOptions, ToolResult } from "../tools/types.ts";
import type { SubagentArgs, SubagentBatchArgs, SubagentBatchTask, SubagentToolOptions } from "./types.ts";
import { planGrowthWaves, validateGrowthRequest } from "./growth.ts";
import {
  claimAsyncBatchWorker,
  failAsyncBatchWorker,
  getAsyncBatchWorkerOptions,
  readAsyncBatch,
  resumeAsyncBatches,
  submitAsyncBatch,
  validateAsyncDag,
  waitAsyncBatch,
} from "./async-batch.ts";
import { buildSubagentBatchParameters } from "./tool-schemas.ts";
import { resolveSharedGlobalBudgetState } from "./tool-runtime.ts";
import {
  normalizeSubagentBatchTasks,
  resolveBatchTaskName,
  sanitizeForkHistory,
  validateBatchTasks,
} from "./tool-helpers.ts";
import { withSubagentParentRuntime } from "./runtime-context.ts";
import type { AgentMessage } from "../types.ts";

const DEFAULT_MAX_CONCURRENCY_BATCH = 0; // 0 = unlimited (all concurrent)
const SUBAGENT_BATCH_TOOL_NAME = "subagent_batch";

// ─── Global cross-batch concurrency limiter ────────────────────────────────────
let globalActiveCount = 0;
type GlobalConcurrencyWaiter = {
  resolve: () => void;
  reject: (reason?: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};
const globalConcurrencyQueue: GlobalConcurrencyWaiter[] = [];

/** Acquire a global concurrency slot. Resolves immediately if under limit. */
/** @internal Exported for a deterministic handoff regression test. */
export async function acquireGlobalSlot(limit: number, signal?: AbortSignal): Promise<void> {
  if (limit <= 0) return; // No global limit
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
  if (globalActiveCount < limit) {
    globalActiveCount++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: GlobalConcurrencyWaiter = { resolve, reject, signal };
    const onAbort = () => {
      const index = globalConcurrencyQueue.indexOf(waiter);
      if (index >= 0) globalConcurrencyQueue.splice(index, 1);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    waiter.onAbort = onAbort;
    signal?.addEventListener("abort", onAbort, { once: true });
    globalConcurrencyQueue.push(waiter);
  });
}

/** Release a global concurrency slot. */
/** @internal Exported for a deterministic handoff regression test. */
export function releaseGlobalSlot(): void {
  if (globalActiveCount <= 0) return;
  while (globalConcurrencyQueue.length > 0) {
    const next = globalConcurrencyQueue.shift()!;
    next.signal?.removeEventListener("abort", next.onAbort!);
    if (next.signal?.aborted) {
      next.reject(next.signal.reason ?? new Error("Aborted"));
      continue;
    }
    // Keep the count unchanged when handing this slot to a queued waiter.
    // The waiter now owns the existing slot; new callers cannot steal it.
    next.resolve();
    return;
  }
  globalActiveCount--;
}

/**
 * Run tasks with a concurrency limit using a token-bucket semaphore.
 * Uses native signal composition so concurrent subagents do not fan out
 * explicit listeners onto a shared parent signal.
 *
 * When `maxConcurrency` is 0 or undefined, all tasks run concurrently
 * (original Promise.allSettled behavior).
 */
async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  maxConcurrency: number,
): Promise<PromiseSettledResult<T>[]> {
  if (maxConcurrency <= 0 || maxConcurrency >= tasks.length) {
    return Promise.allSettled(tasks.map((fn) => fn()));
  }

  /**
   * Each slot holds either a pending factory function or a settled promise.
   * A factory is only called when a worker grabs that slot, enforcing concurrency.
   */
  type Pending<T> = { tag: "pending"; factory: () => Promise<T>; index: number };
  type Resolved<T> = { tag: "resolved"; result: PromiseSettledResult<T>; index: number };
  type Slot<T> = Pending<T> | Resolved<T>;

  const slots: Slot<T>[] = tasks.map((fn, i) => ({ tag: "pending", factory: fn, index: i }));

  const limit = Math.min(maxConcurrency, tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      if (idx >= tasks.length) return;
      nextIndex += 1;
      const slot = slots[idx]!;
      if (slot.tag === "resolved") continue;
      // Only now call the factory — this is what enforces the concurrency limit
      const result = await Promise.allSettled([slot.factory()]).then(
        ([r]): PromiseSettledResult<T> => r,
      );
      slots[idx] = { tag: "resolved", result, index: slot.index };
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));

  // Reassemble in original index order while preserving each task outcome.
  const ordered = slots
    .filter((s): s is Resolved<T> => s.tag === "resolved")
    .sort((a, b) => a.index - b.index);
  const results: PromiseSettledResult<T>[] = new Array(ordered.length);
  for (const slot of ordered) {
    results[slot.index] = slot.result;
  }
  return results;
}

/**
 * Group batch tasks into dependency waves (topological levels). Callers must
 * validate labels/dependencies first (validateAsyncDag), so cycles and
 * unknown dependencies are rejected before this runs.
 */
function topologicalWaves(tasks: SubagentBatchTask[]): SubagentBatchTask[][] {
  const remaining = new Set(tasks.map((task) => task.label));
  const done = new Set<string>();
  const waves: SubagentBatchTask[][] = [];
  while (remaining.size > 0) {
    const ready = tasks.filter(
      (task) =>
        remaining.has(task.label) &&
        (task.dependsOn ?? []).every((dep) => done.has(dep)),
    );
    if (ready.length === 0) break; // unreachable: cycles rejected up front
    waves.push(ready);
    for (const task of ready) {
      remaining.delete(task.label);
      done.add(task.label);
    }
  }
  return waves;
}

// ─── Parallel batch tool ──────────────────────────────────────────────────────

/**
 * Allocate per-task token budgets for a parallel batch.
 *
 * Semantics:
 * - No `allocation` or no finite `remainingGlobalBudget` → keep each task's
 *   explicit `tokenBudget` (or undefined).
 * - `equal`: floor(remaining / n) for every task, then apply
 *   `perTaskLimit` as a hard ceiling.
 * - `dynamic`: same static split for allocation, but execution runs
 *   dependency waves sequentially and re-splits the REMAINING global token
 *   budget at the start of each wave (wave-level rebalancing in the batch
 *   tool; this static function only models the first-wave split).
 * - `priority`: tasks with an explicit `tokenBudget` keep
 *   min(explicit, perTaskLimit, remaining); those amounts are reserved from
 *   remaining; leftover is split equally among tasks without an explicit budget.
 */
export function allocateBatchTokenBudgets(
  tasks: SubagentBatchTask[],
  allocation: NonNullable<SubagentBatchArgs["budgetAllocation"]> | undefined,
  remainingGlobalBudget: number | undefined,
): Array<number | undefined> {
  if (!allocation || remainingGlobalBudget === undefined || !Number.isFinite(remainingGlobalBudget)) {
    return tasks.map((task) => task.tokenBudget);
  }

  const remaining = Math.max(0, Math.floor(remainingGlobalBudget));
  const n = tasks.length;
  if (n === 0) return [];

  const ceiling = allocation.perTaskLimit;
  const applyCeiling = (value: number): number => {
    const capped = ceiling !== undefined ? Math.min(value, ceiling) : value;
    return Math.max(0, Math.floor(capped));
  };

  if (allocation.strategy === "priority") {
    let leftover = remaining;
    const explicitBudgets = tasks.map((task) => {
      if (task.tokenBudget === undefined) return undefined;
      const budget = applyCeiling(Math.min(task.tokenBudget, leftover));
      leftover = Math.max(0, leftover - budget);
      return budget;
    });
    const nonPriorityCount = explicitBudgets.filter((budget) => budget === undefined).length;
    const equalShare =
      nonPriorityCount > 0 ? Math.max(0, Math.floor(leftover / nonPriorityCount)) : 0;

    return explicitBudgets.map((budget) => budget ?? applyCeiling(equalShare));
  }

  // "equal" and "dynamic" currently share the same even split.
  const share = Math.max(0, Math.floor(remaining / n));
  return tasks.map(() => applyCeiling(share));
}

/**
 * Create the `subagent_batch` {@link Tool} that runs multiple subagents in parallel.
 *
 * Each task in the batch spawns an independent subagent via the single
 * `createSubagentTool`, and all tasks execute concurrently (optionally
 * bounded by `maxConcurrency`) using a token-bucket semaphore.
 * Results are collected in order and returned as a combined text result.
 */
export function createSubagentBatchToolImpl(
  options: SubagentToolOptions,
  createSingleTool: (options: SubagentToolOptions) => Tool<SubagentArgs>,
  submitBatch: typeof submitAsyncBatch = submitAsyncBatch,
): Tool<SubagentBatchArgs> {
  // Normalize a shared globalBudgetState so batch allocation and per-task
  // enforcement mutate the same counters when only globalTokenBudget is set.
  const configuredGlobalBudgetState = resolveSharedGlobalBudgetState(options);
  const normalizedOptions: SubagentToolOptions = configuredGlobalBudgetState
    ? { ...options, globalBudgetState: configuredGlobalBudgetState }
    : options;
  const singleTool = createSingleTool(normalizedOptions);
  const { launchAsyncBatch, batchWorkerJobId } = normalizedOptions;

  return {
    name: SUBAGENT_BATCH_TOOL_NAME,
    displayName: "Parallel Sub-Agents",
    description: [
      "Run multiple sub-agents in parallel. Each task spawns an independent sub-agent that executes concurrently.",
      "Use this when you have multiple independent sub-tasks that can be done simultaneously.",
      "Results are collected and returned together once all sub-agents complete.",
      "By default, CLI batch jobs run in a detached worker and return a jobId; use action=status, result, or wait with that jobId to manage them.",
      "Tasks may include dependsOn labels; dependent tasks receive successful dependency results as context.",
      "Optionally control concurrency with `maxConcurrency` to avoid overwhelming rate limits.",
    ].join(" "),
    annotations: {
      title: "Parallel Sub-Agents",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    parameters: buildSubagentBatchParameters(),

    execute: async (args: SubagentBatchArgs, execSignal?: AbortSignal, execution?: ToolExecutionOptions): Promise<import("../tools/types.ts").ToolResult> => {
      let growth: ReturnType<typeof planGrowthWaves> | undefined;
      if (args.growth) {
        const validationError = validateGrowthRequest(args.growth);
        if (validationError) return { content: validationError, isError: true };
        if (args.tasks?.length) {
          return { content: "growth and tasks are mutually exclusive.", isError: true };
        }
        growth = planGrowthWaves(args.growth);
        args = { ...args, tasks: growth.tasks };
      }
      if (args.tasks?.length) {
        const normalizedTasks = normalizeSubagentBatchTasks(args.tasks);
        const taskValidationError = validateBatchTasks(normalizedTasks);
        if (taskValidationError) return { content: taskValidationError, isError: true };
        args = { ...args, tasks: normalizedTasks };
      }
      const ownerSessionId = execution?.sessionId ?? normalizedOptions.parentRuntime?.executionContext?.sessionId;
      const shouldForkParentHistory = (args.tasks ?? []).some((task) =>
        (task.fork_turns ?? (task.inheritContextHistory === false ? "none" : "all")) === "all");
      const rawParentHistory = shouldForkParentHistory
        ? normalizedOptions.parentRuntime?.history ?? normalizedOptions.getParentHistory?.()
        : undefined;
      const parentHistory = rawParentHistory
        ? sanitizeForkHistory(structuredClone(rawParentHistory))
        : undefined;
      const executeAsyncTask = async (
        task: SubagentBatchTask,
        dependencyContext: string,
        taskId: string,
        forkedHistory?: AgentMessage[],
      ) => {
        const existing = await normalizedOptions.taskRegistry?.get(taskId, ownerSessionId);
        if (existing?.status === "completed") return { content: existing.result ?? "", isError: existing.isError, partial: existing.partial };
        if (existing?.status === "failed" || existing?.status === "cancelled") {
          return { content: existing.error ?? existing.result ?? "Sub-agent task failed.", isError: true, partial: existing.partial };
        }
        return singleTool.execute({
          taskId,
          ...(existing?.status === "interrupted" ? { resumeFrom: taskId } : {}),
          ...(task._callBudgetReserved ? { _callBudgetReserved: true } : {}),
          runInBackground: false,
          task_name: resolveBatchTaskName(task),
          message: task.task,
          task: task.task,
          ...(task.agent_type ? { agent_type: task.agent_type } : {}),
          ...(task.fork_turns ? { fork_turns: task.fork_turns } : {}),
          model: task.model,
          tools: task.tools,
          systemPrompt: task.systemPrompt,
          sharedContext: [task.sharedContext, dependencyContext].filter(Boolean).join("\\n\\n"),
          thinkingMode: task.thinkingMode,
          maxThinkingEscalations: task.maxThinkingEscalations,
          contextPolicy: task.contextPolicy,
          skillNames: task.skillNames,
          inheritContextHistory: task.inheritContextHistory,
          ...(forkedHistory ? { _parentHistory: sanitizeForkHistory(forkedHistory) } : {}),
          ...(task.isolation ? { isolation: task.isolation } : {}),
          tokenBudget: task.tokenBudget,
        }, execSignal, execution);
      };
      const runBatchJob = async (jobId: string): Promise<void> => {
        // Validate ownership before claiming a worker or resuming any pending
        // task. `resumeAsyncBatches` is an executor, not an access check.
        await readAsyncBatch(jobId, false, ownerSessionId);
        if (batchWorkerJobId === jobId || !launchAsyncBatch) {
          await resumeAsyncBatches(executeAsyncTask, jobId);
          return;
        }
        if (!await claimAsyncBatchWorker(jobId)) return;
        try {
          await launchAsyncBatch({ jobId, ownerSessionId, workerOptions: await getAsyncBatchWorkerOptions(jobId) });
        } catch (error) {
          const message = `Detached batch worker failed to start: ${error instanceof Error ? error.message : String(error)}`;
          await failAsyncBatchWorker(jobId, message, ownerSessionId).catch(() => undefined);
          throw error;
        }
      };
      const useAsync = args.mode === "async" || Boolean(args.action)
        || (args.mode === undefined && Boolean(launchAsyncBatch) && !batchWorkerJobId);
      const sharedGlobalBudgetState = normalizedOptions.parentRuntime?.globalBudgetState
        ?? normalizedOptions.globalBudgetState;
      if (sharedGlobalBudgetState?.tokenLedger) {
        sharedGlobalBudgetState.used = await sharedGlobalBudgetState.tokenLedger.readTokens();
      }
      if (sharedGlobalBudgetState?.callLedger) {
        sharedGlobalBudgetState.callsUsed = await sharedGlobalBudgetState.callLedger.readCalls();
      }
      if (useAsync) {
        let reservedCallCount = 0;
        let submittedJobId: string | undefined;
        try {
          const action = args.action ?? "submit";
          if (action !== "submit") {
            if (!args.jobId) return { content: "jobId is required for async job actions.", isError: true };
            if (action === "wait") {
              await runBatchJob(args.jobId);
              return { content: await waitAsyncBatch(args.jobId, args.waitTimeoutMs, ownerSessionId) };
            }
            if (action === "status" || action === "result") await runBatchJob(args.jobId);
            return { content: await readAsyncBatch(args.jobId, action === "result", ownerSessionId) };
          }
          if (!args.tasks?.length) return { content: "tasks are required to submit an async job.", isError: true };
          const remaining = sharedGlobalBudgetState?.limit !== undefined
            ? Math.max(0, sharedGlobalBudgetState.limit - sharedGlobalBudgetState.used)
            : undefined;
          const allocated = allocateBatchTokenBudgets(args.tasks, args.budgetAllocation, args.budgetAllocation ? remaining : undefined);
          // Pre-launch panel check (Grok Build agent_budget style): reject the
          // whole panel when the shared call budget cannot cover it.
          const callState = sharedGlobalBudgetState;
          const callLimit = callState?.callsLimit;
          let callBudgetCheck = callLimit !== undefined
            ? (taskCount: number): string | undefined => {
                const remaining = Math.max(0, callLimit - (callState?.callsUsed ?? 0));
                if (taskCount > remaining) {
                  return `Sub-agent call budget exhausted: this batch needs ${taskCount} calls but only ${remaining} remain (limit ${callLimit}). Panel rejected before launch.`;
                }
                return undefined;
              }
            : undefined;
          let callBudgetReserved = false;
          if (callLimit !== undefined && sharedGlobalBudgetState?.callLedger) {
            const validationError = validateAsyncDag(args.tasks);
            if (validationError) return { content: validationError, isError: true };
            const usedBefore = await sharedGlobalBudgetState.callLedger.readCalls();
            const reserved = await sharedGlobalBudgetState.callLedger.reserveCalls(args.tasks.length, callLimit);
            if (reserved === undefined) {
              sharedGlobalBudgetState.callsUsed = usedBefore;
              return {
                content: `Sub-agent call budget exhausted: this batch needs ${args.tasks.length} calls but only ${Math.max(0, callLimit - usedBefore)} remain (limit ${callLimit}). Panel rejected before launch.`,
                isError: true,
              };
            }
            sharedGlobalBudgetState.callsUsed = reserved;
            callBudgetReserved = true;
            reservedCallCount = args.tasks.length;
            callBudgetCheck = undefined;
          }
          const deferred = Boolean(launchAsyncBatch && !batchWorkerJobId);
          const preparedTasks = args.tasks.map((task, index) => {
            const allocatedBudget = allocated[index];
            return {
              ...task,
              ...(callBudgetReserved ? { _callBudgetReserved: true } : {}),
              ...(allocatedBudget === undefined ? {} : {
                tokenBudget: task.tokenBudget === undefined ? allocatedBudget : Math.min(task.tokenBudget, allocatedBudget),
              }),
            };
          });
          const batchWorkerOptions = withSubagentParentRuntime(
            normalizedOptions.batchWorkerOptions ?? {},
            normalizedOptions.parentRuntime,
          );
          submittedJobId = await submitBatch(
            preparedTasks,
            executeAsyncTask,
            args.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY_BATCH,
            callBudgetCheck,
            {
              deferExecution: deferred,
              ownerSessionId,
              ...(parentHistory ? { parentHistory } : {}),
              ...(Object.keys(batchWorkerOptions).length > 0 ? { workerOptions: batchWorkerOptions } : {}),
            },
          );
          if (deferred) await runBatchJob(submittedJobId);
          return { content: JSON.stringify({ jobId: submittedJobId, status: "running" }) };
        } catch (error) {
          // A reservation is made before async job persistence so concurrent
          // callers cannot oversubscribe the panel. If persistence or job
          // construction fails before a job id exists, return that reservation
          // to the shared ledger. Once a job exists its calls belong to the
          // job, even if worker startup later fails.
          const callLedger = sharedGlobalBudgetState?.callLedger;
          if (reservedCallCount > 0 && !submittedJobId && callLedger?.releaseCalls) {
            try {
              sharedGlobalBudgetState!.callsUsed = await callLedger.releaseCalls(reservedCallCount);
            } catch {
              // Preserve the original submission error; older/custom ledgers
              // may fail while attempting an optional best-effort refund.
            }
          }
          return { content: error instanceof Error ? error.message : String(error), isError: true };
        }
      }
      if (!args.tasks || args.tasks.length === 0) {
        return { content: "No tasks provided for batch execution.", isError: true };
      }

      const maxConcurrency = args.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY_BATCH;
      const globalLimit = normalizedOptions.globalConcurrencyLimit ?? 0;

      const remainingGlobalBudget = sharedGlobalBudgetState?.limit !== undefined
        ? Math.max(0, sharedGlobalBudgetState.limit - sharedGlobalBudgetState.used)
        : undefined;
      const allocatedBudgets = allocateBatchTokenBudgets(
        args.tasks,
        args.budgetAllocation,
        args.budgetAllocation ? remainingGlobalBudget : undefined,
      );

      if (args.budgetAllocation?.strategy === "dynamic") {
        const dagError = validateAsyncDag(args.tasks);
        if (dagError) {
          return { content: `Cannot use dynamic budget strategy: ${dagError}`, isError: true };
        }
      }

      // Pre-launch panel check (Grok Build agent_budget style): if the shared
      // call budget cannot cover this whole batch, reject the panel before
      // any sub-agent is launched.
      if (sharedGlobalBudgetState?.callsLimit !== undefined) {
        const callRemaining = Math.max(0, sharedGlobalBudgetState.callsLimit - (sharedGlobalBudgetState.callsUsed ?? 0));
        if (args.tasks.length > callRemaining) {
          return {
            content: `Sub-agent call budget exhausted: this batch needs ${args.tasks.length} calls but only ${callRemaining} remain (limit ${sharedGlobalBudgetState.callsLimit}). Panel rejected before launch.`,
            isError: true,
          };
        }
      }
      let callBudgetReserved = false;
      if (sharedGlobalBudgetState?.callsLimit !== undefined && sharedGlobalBudgetState.callLedger) {
        const usedBefore = await sharedGlobalBudgetState.callLedger.readCalls();
        const reserved = await sharedGlobalBudgetState.callLedger.reserveCalls(args.tasks.length, sharedGlobalBudgetState.callsLimit);
        if (reserved === undefined) {
          sharedGlobalBudgetState.callsUsed = usedBefore;
          const callRemaining = Math.max(0, sharedGlobalBudgetState.callsLimit - usedBefore);
          return {
            content: `Sub-agent call budget exhausted: this batch needs ${args.tasks.length} calls but only ${callRemaining} remain (limit ${sharedGlobalBudgetState.callsLimit}). Panel rejected before launch.`,
            isError: true,
          };
        }
        sharedGlobalBudgetState.callsUsed = reserved;
        callBudgetReserved = true;
      }

      // Run a single batch task, honoring the global concurrency slot and the
      // token budget allocated to that task.
      const runTask = async (
        task: SubagentBatchTask,
        allocated: number | undefined,
      ): Promise<ToolResult> => {
        let acquiredGlobalSlot = false;
        let callStarted = false;
        try {
          // Wait for a global concurrency slot if limit is set
          await acquireGlobalSlot(globalLimit, execSignal);
          acquiredGlobalSlot = globalLimit > 0;
          let tokenBudget = task.tokenBudget;
          if (allocated !== undefined) {
            tokenBudget = task.tokenBudget !== undefined
              ? Math.min(task.tokenBudget, allocated)
              : allocated;
          }
          callStarted = true;
          return await singleTool.execute(
            {
              runInBackground: false,
              ...(callBudgetReserved ? { _callBudgetReserved: true } : {}),
              task_name: resolveBatchTaskName(task),
              message: task.task,
              task: task.task,
              ...(task.agent_type ? { agent_type: task.agent_type } : {}),
              ...(task.fork_turns ? { fork_turns: task.fork_turns } : {}),
              model: task.model,
              tools: task.tools,
              systemPrompt: task.systemPrompt,
              sharedContext: task.sharedContext,
              thinkingMode: task.thinkingMode,
              maxThinkingEscalations: task.maxThinkingEscalations,
              contextPolicy: task.contextPolicy,
              skillNames: task.skillNames,
              inheritContextHistory: task.inheritContextHistory,
              ...(parentHistory ? { _parentHistory: parentHistory } : {}),
              ...(task.isolation ? { isolation: task.isolation } : {}),
              tokenBudget,
            },
            execSignal,
            execution,
          );
        } catch (error) {
          const callLedger = sharedGlobalBudgetState?.callLedger;
          if (!callStarted && callBudgetReserved && sharedGlobalBudgetState && callLedger?.releaseCalls) {
            sharedGlobalBudgetState.callsUsed = await callLedger.releaseCalls(1);
          }
          throw error;
        } finally {
          if (acquiredGlobalSlot) releaseGlobalSlot();
        }
      };

      let ordered: Array<PromiseSettledResult<ToolResult>>;
      if (args.budgetAllocation?.strategy === "dynamic") {
        // Wave-level rebalancing: run dependency waves sequentially and
        // re-split the remaining global token budget at the start of every
        // wave, so later waves inherit savings from earlier waves.
        ordered = new Array<PromiseSettledResult<ToolResult>>(args.tasks.length);
        const indexByLabel = new Map(args.tasks.map((task, index) => [task.label, index]));
        const perTaskLimit = args.budgetAllocation?.perTaskLimit;
        for (const wave of topologicalWaves(args.tasks)) {
          const remaining = sharedGlobalBudgetState?.limit !== undefined
            ? Math.max(0, sharedGlobalBudgetState.limit - sharedGlobalBudgetState.used)
            : undefined;
          const share = remaining === undefined
            ? undefined
            : Math.max(0, Math.floor(remaining / wave.length));
          const allocatedWave = share === undefined || perTaskLimit === undefined
            ? share
            : Math.min(share, perTaskLimit);
          const settledWave = await runWithConcurrency(
            wave.map((task) => () => runTask(task, allocatedWave)),
            maxConcurrency,
          );
          wave.forEach((task, i) => {
            ordered![indexByLabel.get(task.label)!] = settledWave[i]!;
          });
        }
      } else {
        // Run all tasks respecting both local and global concurrency limits.
        // Keep each task's outcome so a failed sibling does not erase successes.
        ordered = await runWithConcurrency(
          args.tasks.map((task: SubagentBatchTask, taskIndex: number) => () => runTask(task, allocatedBudgets[taskIndex])),
          maxConcurrency,
        );
      }

      // Collect results in order
      const parts: string[] = [];
      for (let i = 0; i < args.tasks.length; i++) {
        const task = args.tasks[i]!;
        const settledOutcome = ordered[i]!;
        const outcome: import("../tools/types.ts").ToolResult = settledOutcome.status === "fulfilled"
          ? settledOutcome.value
          : { content: settledOutcome.reason instanceof Error ? settledOutcome.reason.message : String(settledOutcome.reason), isError: true };
        const header = `── ${task.label} ──`;

        const content = typeof outcome.content === "string"
          ? outcome.content
          : "[complex content]";
        parts.push(`${header}\n${outcome.isError ? "[ERROR] " : ""}${content}`);
      }

      const hasErrors = ordered.some((s) =>
        s.status === "rejected" || (s.status === "fulfilled" && s.value.isError === true),
      );

      return {
        content: parts.join("\n\n"),
        isError: hasErrors ? true : undefined,
        ...(growth ? { structuredContent: { growth: { waves: growth.waves, truncated: growth.truncated } } } : {}),
      };
    },
  };
}
