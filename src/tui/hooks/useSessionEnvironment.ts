// Environment and configuration loading for one session.
//
// Everything here is read once (or once per workspace change) from the
// environment and the injected props: the active model, vision/auto-subagent
// options, the three budget ceilings, the enabled skill list, and the tool
// sets. None of it is UI state, and all of it is needed by several hooks, so it
// lives together instead of at the top of the component body.
//
// `allTools`/`agentTools` accept both a static set and a per-cwd factory: the
// factory wins when supplied, and the effect re-resolves both when the
// workspace changes (a resumed session may point at a different directory).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../llm/index.ts";
import { loadVisionConfigFromEnv } from "../../preprocessors/index.ts";
import { loadAutoSubagentOptionsFromEnv } from "../../subagent/index.ts";
import { createAllTools, createTools } from "../../tools/index.ts";
import type { ToolProvider } from "../../tools/types.ts";
import { loadSkillNamesFromEnv } from "../../skills/index.ts";
import {
  loadGlobalConcurrencyLimitFromEnv,
  loadGlobalTokenBudgetFromEnv,
  loadSessionSubagentConcurrencyLimitFromEnv,
} from "../../runtime/limits.ts";
import { useLazyRef } from "./useLazyRef.ts";

export type UseSessionEnvironmentOptions = {
  cwd: string;
  agentTools: ToolProvider | undefined;
  allTools: ToolProvider | undefined;
  agentToolsForCwd: ((cwd: string) => ToolProvider) | undefined;
  allToolsForCwd: ((cwd: string) => ToolProvider) | undefined;
};

export type SessionEnvironment = {
  llm: LlmConfig;
  setLlm: (config: LlmConfig) => void;
  llmRef: MutableRefObject<LlmConfig>;
  vision: ReturnType<typeof loadVisionConfigFromEnv>;
  autoSubagent: ReturnType<typeof loadAutoSubagentOptionsFromEnv>;
  globalTokenBudget: ReturnType<typeof loadGlobalTokenBudgetFromEnv>;
  globalConcurrencyLimit: ReturnType<typeof loadGlobalConcurrencyLimitFromEnv>;
  sessionConcurrencyLimit: ReturnType<typeof loadSessionSubagentConcurrencyLimitFromEnv>;
  skillNames: string[];
  setSkillNames: (names: string[]) => void;
  skillNamesRef: MutableRefObject<string[]>;
  allToolsRef: MutableRefObject<ToolProvider>;
  agentToolsRef: MutableRefObject<ToolProvider>;
};

export function useSessionEnvironment(options: UseSessionEnvironmentOptions): SessionEnvironment {
  const { cwd, agentTools, allTools, agentToolsForCwd, allToolsForCwd } = options;

  const [llm, setLlm] = useState<LlmConfig>(() => loadLlmConfigFromEnv());
  const llmRef = useRef(llm);
  llmRef.current = llm;

  const vision = useMemo(() => loadVisionConfigFromEnv(), []);
  const autoSubagent = useMemo(() => loadAutoSubagentOptionsFromEnv(), []);
  const globalTokenBudget = useMemo(() => loadGlobalTokenBudgetFromEnv(), []);
  const globalConcurrencyLimit = useMemo(() => loadGlobalConcurrencyLimitFromEnv(), []);
  const sessionConcurrencyLimit = useMemo(() => loadSessionSubagentConcurrencyLimitFromEnv(), []);

  const [skillNames, setSkillNames] = useState<string[]>(() => loadSkillNamesFromEnv());
  const skillNamesRef = useRef(skillNames);
  skillNamesRef.current = skillNames;

  const allToolsRef = useLazyRef(() => allToolsForCwd?.(cwd) ?? allTools ?? createAllTools(cwd));
  const agentToolsRef = useLazyRef(() => agentToolsForCwd?.(cwd) ?? agentTools ?? createTools(cwd, {
    codebase: process.env.EXTERNAL_CODEBASE_ENABLED !== "0",
    // The Ink client can render the one-key confirmation card, so the model may
    // ask for a mode switch here. Headless entry points leave this off.
    modeRequest: true,
    // The Ink client renders questions and submits answers as the next turn.
    askUser: true,
  }));

  // A workspace switch (resume into another directory) must re-resolve both
  // tool sets; a static prop set never changes and skips this.
  const resolveTools = useCallback(() => {
    if (allToolsForCwd) allToolsRef.current = allToolsForCwd(cwd);
    if (agentToolsForCwd) agentToolsRef.current = agentToolsForCwd(cwd);
  }, [allToolsRef, agentToolsRef, allToolsForCwd, agentToolsForCwd, cwd]);
  useEffect(resolveTools, [resolveTools]);

  return {
    llm,
    setLlm,
    llmRef,
    vision,
    autoSubagent,
    globalTokenBudget,
    globalConcurrencyLimit,
    sessionConcurrencyLimit,
    skillNames,
    setSkillNames,
    skillNamesRef,
    allToolsRef,
    agentToolsRef,
  };
}
