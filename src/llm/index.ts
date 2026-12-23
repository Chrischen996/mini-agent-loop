/**
 * Barrel re-export — preserves backward compatibility for all consumers
 * that previously imported from the monolithic `llm.ts`.
 */

// ── config ───────────────────────────────────────────────────────────────────
export {
  type LlmConfig,
  type ChatFn,
  type ModelSwitchOverrides,
  DEFAULT_OUTPUT_TOKEN_CAP,
  loadDotEnvFile,
  loadLlmConfigFromEnv,
  makeLlmConfig,
  outputTokenCapFromEnv,
  resolveOutputTokenLimit,
  requestTimeout,
  firstResponseTimeout,
  streamIdleTimeout,
  timeoutLimitForPhase,
  createRequestSignal,
  switchLlmModel,
  buildLlmConfigFromProfile,
  profileProtocolToGatewayProtocol,
  resolveEffectiveApiKey,
} from "./config.ts";

// ── hermes format ────────────────────────────────────────────────────────────
export type { ToolCallFormat } from "../hermes/types.ts";

// ── retry / errors / abort ───────────────────────────────────────────────────
export {
  type StreamChatUsage,
  type StreamChatEvent,
  type RetryableErrorType,
  type RetryStrategy,
  type LlmTimeoutPhase,
  type LlmTimeoutDetails,
  isContextOverflowError,
  classifyError,
  getRetryStrategy,
  calculateBackoff,
  isAbortError,
  throwIfAborted,
  // ── unified LLM event contract ──
  type LlmStreamEvent,
  type ToolCallDelta,
  // ── typed incomplete-response errors ──
  IncompleteLlmResponseError,
  ThinkingCapabilityError,
  OutputTruncatedError,
  ProtocolError,
  LlmTimeoutError,
  StreamTruncatedError,
} from "./retry.ts";
export { LlmRetryCoordinator, waitForRetry, type RetryDecision } from "./recovery.ts";
export { LlmContentPolicyError, LlmModelNotFoundError, createLlmHttpError } from "./http-error.ts";

// ── vision ───────────────────────────────────────────────────────────────────
export { prepareMessagesForModel } from "./vision.ts";

// ── wire format ──────────────────────────────────────────────────────────────
export { toOpenAIMessages } from "./wire.ts";

// ── chat ─────────────────────────────────────────────────────────────────────
export { completeChat, streamChat, streamLlmEvents } from "./chat.ts";
