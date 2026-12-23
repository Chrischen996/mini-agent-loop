import { randomUUID } from "node:crypto";
import { planParser } from "../plan/parse.ts";
import { planManager } from "../plan/plan-manager.ts";
import type { PlanActEvent } from "../plan/types.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";

/**
 * Session that owns plans created by a loop.
 *
 * Plan ownership is a session concern: `PlanManager` indexes plans by
 * session id, so a hardcoded placeholder would pool every caller's plans
 * into one bucket. Prefer the execution context's identity; when a caller
 * truly has none, fall back to a stable per-run id rather than a shared
 * literal.
 */
export function planSessionIdFor(context: RuntimeExecutionContext): string {
  return context.sessionId ?? `loop_${randomUUID()}`;
}

/**
 * When a planning-phase turn ends with a parseable plan, store it as a plan
 * pending review for the session and report it to the frontend.
 */
export function recordGeneratedPlan(
  content: string,
  sessionId: string,
  onPlanEvent: (event: PlanActEvent) => void,
): void {
  const parsedPlan = planParser.parseFromLlmOutput(content, sessionId);
  if (!parsedPlan.valid || parsedPlan.steps.length === 0) return;
  const plan = planManager.createPlan(sessionId, parsedPlan.summary, parsedPlan.steps);
  if (!plan) return;
  planManager.markPendingReview(plan.id);
  onPlanEvent({ type: "plan_generated", plan });
}
