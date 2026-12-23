import type { LlmGatewayProtocol } from "../models.ts";
import type { CustomProviderProtocol } from "../profile-store.ts";

export type ModelProtocolChoice = {
  value: LlmGatewayProtocol | undefined;
  label: string;
  description: string;
};

export type ApiProtocolChoice = {
  value: CustomProviderProtocol;
  gatewayValue: LlmGatewayProtocol;
  label: string;
  description: string;
};

/** Shared API formats used by both custom-provider and All models setup. */
export const API_PROTOCOL_CHOICES: readonly ApiProtocolChoice[] = [
  { value: "openai-completions", gatewayValue: "openai-compatible", label: "Chat Completions", description: "OpenAI Chat Completions API" },
  { value: "openai-responses", gatewayValue: "openai-responses", label: "Responses", description: "OpenAI Responses API" },
  { value: "anthropic-messages", gatewayValue: "anthropic-messages", label: "Messages", description: "Anthropic Messages API" },
];

/** The first row preserves the catalog model's native transport. */
export const MODEL_PROTOCOL_CHOICES: readonly ModelProtocolChoice[] = [
  { value: undefined, label: "Model default", description: "Use the selected model's native API" },
  ...API_PROTOCOL_CHOICES.map(({ gatewayValue, label, description }) => ({
    value: gatewayValue,
    label,
    description,
  })),
];

export function modelProtocolChoiceIndex(protocol: LlmGatewayProtocol | undefined): number {
  const index = MODEL_PROTOCOL_CHOICES.findIndex((choice) => choice.value === protocol);
  return index >= 0 ? index : 0;
}

export function parseModelProtocol(value: string): ModelProtocolChoice | null {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (["default", "model default", "native", "automatic", "auto"].includes(normalized)) {
    return MODEL_PROTOCOL_CHOICES[0]!;
  }
  const parsed = parseApiProtocol(normalized);
  if (!parsed) return null;
  const choice = API_PROTOCOL_CHOICES.find((option) => option.value === parsed);
  return choice
    ? { value: choice.gatewayValue, label: choice.label, description: choice.description }
    : null;
}

/** Parse aliases for a provider's stored API protocol. */
export function parseApiProtocol(value: string): CustomProviderProtocol | null {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized || ["openai", "chat", "completions", "openai-completions", "openai-compatible", "chat completions", "chat-completions"].includes(normalized)) {
    return "openai-completions";
  }
  if (["responses", "openai-responses", "responses api"].includes(normalized)) return "openai-responses";
  if (["anthropic", "messages", "anthropic-messages", "messages api", "messages-api"].includes(normalized)) {
    return "anthropic-messages";
  }
  return null;
}

export { parseApiProtocol as parseCustomProviderProtocol };
