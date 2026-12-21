import type { ExecutionPlan, ExecutionStep } from "../plan/types.ts";
import type { PlanDocument, PlanStepStatus } from "../plan/document.ts";
import {
  STATUS_DONE,
  STATUS_ERROR,
  STATUS_PENDING,
  STATUS_RUNNING,
  STATUS_SKIPPED,
} from "./render-lines.ts";
import { normalizeTodoText, type TodoItem, type TodoStatus, type TodoViewMode } from "../todo.ts";
import { pixelGlyphs } from "./pixel-glyphs.ts";

export const TODO_PANEL_MAX_VISIBLE_ITEMS = 8;

export const TODO_PLAN_STATUS_LABELS: Record<PlanDocument["status"], string> = {
  pending: "pending",
  approved: "approved",
  rejected: "rejected",
  executing: "in progress",
  completed: "completed",
  failed: "failed",
};

const PLAN_STEP_TODO_STATUS: Record<PlanStepStatus, TodoStatus> = {
  todo: "pending",
  doing: "in_progress",
  done: "completed",
  skipped: "skipped",
  failed: "failed",
};

export function planStepStatusToTodoStatus(status?: PlanStepStatus): TodoStatus {
  return status ? PLAN_STEP_TODO_STATUS[status] : "pending";
}

export function executionStepStatusToTodoStatus(status?: ExecutionStep["status"]): TodoStatus {
  switch (status) {
    case "running": return "in_progress";
    case "completed": return "completed";
    case "failed": return "failed";
    case "skipped": return "skipped";
    default: return "pending";
  }
}

export type TodoSource = {
  plan?: PlanDocument;
  todos?: readonly TodoItem[];
};

export function planToTodoItems(plan?: PlanDocument): TodoItem[] {
  if (!plan) return [];
  return (plan.steps ?? []).map((step) => {
    const content = normalizeTodoText(step.text);
    return {
      id: `${plan.id}-${step.index}`,
      content,
      activeForm: content,
      status: planStepStatusToTodoStatus(step.status),
      source: "plan",
    } satisfies TodoItem;
  });
}

export function executionPlanToTodoItems(plan: ExecutionPlan): TodoItem[] {
  return plan.steps.map((step) => ({
    id: step.id,
    content: step.description,
    activeForm: step.description,
    status: executionStepStatusToTodoStatus(step.status),
    source: "plan",
  } satisfies TodoItem));
}

export function resolveTodoItems(source: TodoSource): TodoItem[] {
  if (source.todos && source.todos.length > 0) return [...source.todos];
  return planToTodoItems(source.plan);
}

export function todoIcon(status: TodoStatus): string {
  const pixel = pixelGlyphs();
  switch (status) {
    case "completed": return pixel?.done ?? STATUS_DONE;
    case "in_progress": return pixel?.running ?? STATUS_RUNNING;
    case "failed": return pixel?.error ?? STATUS_ERROR;
    case "skipped": return pixel?.skipped ?? STATUS_SKIPPED;
    default: return pixel?.pending ?? STATUS_PENDING;
  }
}

export function todoColor(status: TodoStatus): "gray" | "yellow" | "green" | "red" {
  switch (status) {
    case "completed": return "green";
    case "in_progress": return "yellow";
    case "failed": return "red";
    default: return "gray";
  }
}

export function todoText(value: string, max = 100): string {
  const normalized = normalizeTodoText(value);
  return normalized.length > max ? `${normalized.slice(0, Math.max(1, max - 3))}...` : normalized;
}

/**
 * Compact progress meter kept inline with the Todo header to avoid adding rows.
 *
 * Pixel themes render it as coins collected out of bricks (`◉◉◉□□□`) so the bar
 * reads as an 8-bit HUD; every other theme keeps the paired-block meter.
 */
export function todoProgressMeter(completed: number, total: number, width = 6): string {
  const slots = Math.max(1, width);
  if (total <= 0) return "·".repeat(slots);
  const filled = Math.max(0, Math.min(slots, Math.round((completed / total) * slots)));
  const pixel = pixelGlyphs();
  const filledCell = pixel?.progressFilled ?? "▰";
  const emptyCell = pixel?.progressEmpty ?? "▱";
  return `${filledCell.repeat(filled)}${emptyCell.repeat(slots - filled)}`;
}

/**
 * Rows `TodoPanel` paints, matching the component's own early returns.
 *
 * Both view modes disappear entirely when no items resolve (the component
 * returns `null`), so a plan that parses to zero steps must not reserve the
 * header row. Compact mode is a single `truncate-end` row — no wrapping, no
 * padding — so it costs exactly one row, not two.
 */
export function getTodoPanelRows(
  source: TodoSource,
  viewMode: TodoViewMode = "expanded",
  maxVisibleItems = TODO_PANEL_MAX_VISIBLE_ITEMS,
): number {
  if (viewMode === "hidden" || (!source.plan && !source.todos)) return 0;
  const items = resolveTodoItems(source);
  if (items.length === 0) return 0;
  if (viewMode === "compact") return 1;
  const visible = Math.min(items.length, maxVisibleItems);
  return 1 + visible + (items.length > visible ? 1 : 0);
}
