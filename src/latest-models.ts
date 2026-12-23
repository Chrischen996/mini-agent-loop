import type { Model } from "./pi-ai/types.ts";

const OPENAI_62_COMPAT = {
	supportsToolSearch: true,
} satisfies NonNullable<Model<"openai-responses">["compat"]>;

const OPENAI_62_THINKING_LEVEL_MAP = {
	off: null,
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const GPT_62_ASTRA_COST = {
	input: 8,
	output: 40,
	cacheRead: 0.4,
	cacheWrite: 10,
};

const GPT_62_SOL_COST = {
	input: 2,
	output: 10,
	cacheRead: 0.1,
	cacheWrite: 2.5,
};

const ANTHROPIC_ADAPTIVE_COMPAT = {
	forceAdaptiveThinking: true,
} satisfies NonNullable<Model<"anthropic-messages">["compat"]>;

const ANTHROPIC_FABLE_THINKING_LEVEL_MAP = {
	off: null,
	xhigh: "xhigh",
	max: "max",
};

const GEMINI_4_NEON_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

const MINIMAX_M4_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const QWEN_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens",
	thinkingFormat: "qwen",
} satisfies NonNullable<Model<"openai-completions">["compat"]>;

const QWEN_THINKING_LEVEL_MAP = {
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	max: "max",
};

const ZAI_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: true,
	thinkingFormat: "zai",
	zaiToolStream: true,
} satisfies NonNullable<Model<"openai-completions">["compat"]>;

const ZAI_THINKING_LEVEL_MAP = {
	minimal: null,
	low: "high",
	medium: "high",
	high: "high",
	max: "max",
};

const OPENROUTER_COMPAT = {
	supportsDeveloperRole: false,
	thinkingFormat: "openrouter",
} satisfies NonNullable<Model<"openai-completions">["compat"]>;

const XAI_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: false,
} satisfies NonNullable<Model<"openai-completions">["compat"]>;

/**
 * Project-owned overlay for models released after the generated pi-ai catalog
 * snapshot. Keep provider-specific wire details here instead of hand-editing
 * `src/pi-ai/providers/*.models.ts`, which is regenerated from upstream data.
 */
export const LATEST_MODELS = [
	{
		id: "gpt-6.2-astra",
		name: "GPT-6.2 Astra",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		compat: OPENAI_62_COMPAT,
		reasoning: true,
		thinkingLevelMap: OPENAI_62_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: GPT_62_ASTRA_COST,
		contextWindow: 1050000,
		maxTokens: 128000,
	} satisfies Model<"openai-responses">,
	{
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		compat: OPENAI_62_COMPAT,
		reasoning: true,
		thinkingLevelMap: OPENAI_62_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: GPT_62_SOL_COST,
		contextWindow: 1050000,
		maxTokens: 128000,
	} satisfies Model<"openai-responses">,
	{
		id: "gpt-6.2-astra",
		name: "GPT-6.2 Astra",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		compat: OPENAI_62_COMPAT,
		reasoning: true,
		thinkingLevelMap: OPENAI_62_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: GPT_62_ASTRA_COST,
		contextWindow: 1050000,
		maxTokens: 128000,
	} satisfies Model<"openai-codex-responses">,
	{
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		compat: OPENAI_62_COMPAT,
		reasoning: true,
		thinkingLevelMap: OPENAI_62_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: GPT_62_SOL_COST,
		contextWindow: 1050000,
		maxTokens: 128000,
	} satisfies Model<"openai-codex-responses">,
	{
		id: "grok-4.7-build-fast",
		name: "Grok 4.7 Fast",
		api: "openai-completions",
		provider: "xai",
		baseUrl: "https://api.x.ai/v1",
		compat: XAI_COMPAT,
		reasoning: true,
		input: ["text", "image"],
		cost: {
			input: 2,
			output: 6,
			cacheRead: 0.5,
			cacheWrite: 0,
		},
		contextWindow: 500000,
		maxTokens: 500000,
	} satisfies Model<"openai-completions">,
	{
		id: "claude-mythos-52",
		name: "Claude Mythos 5.2",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		reasoning: true,
		thinkingLevelMap: ANTHROPIC_FABLE_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 8,
			output: 40,
			cacheRead: 0.2,
			cacheWrite: 10,
		},
		contextWindow: 1000000,
		maxTokens: 128000,
	} satisfies Model<"anthropic-messages">,
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		thinkingLevelMap: GEMINI_4_NEON_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 3,
			output: 15,
			cacheRead: 0.15,
			cacheWrite: 0,
		},
		contextWindow: 1048576,
		maxTokens: 65536,
	} satisfies Model<"google-generative-ai">,
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "google-vertex",
		provider: "google-vertex",
		baseUrl: "https://{location}-aiplatform.googleapis.com",
		reasoning: true,
		thinkingLevelMap: GEMINI_4_NEON_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 3,
			output: 15,
			cacheRead: 0.15,
			cacheWrite: 0,
		},
		contextWindow: 1048576,
		maxTokens: 65536,
	} satisfies Model<"google-vertex">,
	{
		id: "MiniMax-M4",
		name: "MiniMax M4",
		api: "anthropic-messages",
		provider: "minimax",
		baseUrl: "https://api.minimax.io/anthropic",
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		reasoning: true,
		thinkingLevelMap: MINIMAX_M4_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 0.8,
			output: 3.1,
			cacheRead: 0.05,
			cacheWrite: 0,
		},
		contextWindow: 1000000,
		maxTokens: 128000,
	} satisfies Model<"anthropic-messages">,
	{
		id: "MiniMax-M4",
		name: "MiniMax M4",
		api: "anthropic-messages",
		provider: "minimax-cn",
		baseUrl: "https://api.minimaxi.com/anthropic",
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		reasoning: true,
		thinkingLevelMap: MINIMAX_M4_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 0.8,
			output: 3.1,
			cacheRead: 0.05,
			cacheWrite: 0,
		},
		contextWindow: 1000000,
		maxTokens: 128000,
	} satisfies Model<"anthropic-messages">,
	{
		id: "qwen4-max",
		name: "Qwen4 Max",
		api: "openai-completions",
		provider: "qwen",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		compat: QWEN_COMPAT,
		reasoning: true,
		thinkingLevelMap: QWEN_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 1.4,
			output: 4.2,
			cacheRead: 0.07,
			cacheWrite: 0,
		},
		contextWindow: 1000000,
		maxTokens: 131072,
	} satisfies Model<"openai-completions">,
	{
		id: "qwen4-35b-a3b",
		name: "Qwen4 35B A3B",
		api: "openai-completions",
		provider: "qwen",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		compat: QWEN_COMPAT,
		reasoning: true,
		thinkingLevelMap: QWEN_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 0.06,
			output: 0.34,
			cacheRead: 0.003,
			cacheWrite: 0,
		},
		contextWindow: 1048576,
		maxTokens: 262144,
	} satisfies Model<"openai-completions">,
	{
		id: "glm-5.4",
		name: "GLM-5.4",
		api: "openai-completions",
		provider: "zai",
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
		compat: ZAI_COMPAT,
		reasoning: true,
		thinkingLevelMap: ZAI_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		},
		contextWindow: 1048576,
		maxTokens: 131072,
	} satisfies Model<"openai-completions">,
	{
		id: "glm-5.4",
		name: "GLM-5.4",
		api: "openai-completions",
		provider: "zai-coding-cn",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		compat: ZAI_COMPAT,
		reasoning: true,
		thinkingLevelMap: ZAI_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		},
		contextWindow: 1048576,
		maxTokens: 131072,
	} satisfies Model<"openai-completions">,
	{
		id: "amazon.ergo-1-0",
		name: "Amazon Ergo",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		reasoning: true,
		input: ["text"],
		cost: {
			input: 1,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
		},
		contextWindow: 1000000,
		maxTokens: 128000,
	} satisfies Model<"bedrock-converse-stream">,
	{
		id: "meta/muse-ember-1.1",
		name: "Meta: Muse Ember 1.1",
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		compat: OPENROUTER_COMPAT,
		reasoning: true,
		thinkingLevelMap: {
			xhigh: "xhigh",
			max: "max",
		},
		input: ["text", "image"],
		cost: {
			input: 0.07,
			output: 0.35,
			cacheRead: 0.004,
			cacheWrite: 0.125,
		},
		contextWindow: 1048576,
		maxTokens: 943718,
	} satisfies Model<"openai-completions">,
];
