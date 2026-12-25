# Harness Unhobbling Simulated Repair Data

Date: 2026-12-11

This is a simulation of the proposed repair, not a live model benchmark. The delegation decision columns were computed by running `decideAutoSubagent` from `src/subagent/auto.ts` on 2026-12-11. The "after repair" decision column applies the historical Phase 2 gate from `docs/harness-unhobbling-development.md` to the opted-in legacy preflight: delegation only when there is an explicit delegation signal, a complex or parallel signal, or a deep multi-file scope.

Rows marked simulated are planning estimates. They are not measured task runs.

The legacy preflight is now explicit opt-in: the current runtime default is
model-driven delegation. This file retains the 2026-12-11 scoring snapshot for
historical comparison and no longer lists inferred specialist profiles, because
current children use the model-chosen `task_name` and `message`.

## Measured baseline

These values come from repository measurements or direct code execution.

| Item | Value | Source |
| --- | ---: | --- |
| Source TypeScript files | 603 | file count on 2026-12-10 |
| Source lines | 129,729 | line count on 2026-12-10 |
| Test files | 252 | file count on 2026-12-10 |
| Test lines | 52,509 | line count on 2026-12-10 |
| `batch_search`, 8 queries, before | 255 ms | `docs/tool-latency-notes.md` |
| `batch_search`, 8 queries, after | 60 ms | `docs/tool-latency-notes.md` |
| Search improvement | 76% | `docs/tool-latency-notes.md` |
| Auto-delegation default | disabled (explicit opt-in) | `loadAutoSubagentOptionsFromEnv` |
| Delegation threshold when opted in | 2 | `DEFAULT_MIN_SCORE` |
| Direct exploration cap | 3 | `DEFAULT_MAX_DIRECT_EXPLORATION` |

## Delegation sample

`Current` is the historical scorer. `After` is the proposed gate.

| ID | Task | Score | Current delegate | After delegate |
| --- | --- | ---: | --- | --- |
| S1 | 修一下 README 里的错别字 | 0 | no | no |
| S2 | Read `src/loop.ts` and explain the stop condition | 2 | yes | no |
| S3 | 修改 `src/loop/prompt.ts` 的委托规则 | 6 | yes | no |
| S4 | 先分析权限模型，然后修改 `src/permissions.ts`，最后补测试 | 7 | yes | no |
| S5 | review the subagent auto delegation and summarize risks | 5 | yes | no |
| S6 | 并行检查多个测试文件为什么失败 | 5 | yes | yes |
| S7 | Use a subagent to inspect `src/goal/steering.ts` | 4 | yes | yes |
| S8 | What does plan mode do? | 0 | no | no |
| S9 | 实现 `batch_search` 的单遍扫描并更新 `docs/tool-latency-notes.md` | 6 | yes | yes |
| S10 | 对比 CLI 和 TUI 的 run policy，然后给出修改建议 | 4 | yes | no |
| S11 | fix the typo | 3 | yes | no |
| S12 | 在两个工具文件里同时减少重复读取 | 5 | yes | yes |

Current result: 10 of 12 delegated. Proposed result: 4 of 12 delegated. The six removed delegations are explanation or ordinary edit prompts. S6, S7, S9, and S12 stay delegated because they are parallel, explicit, or deep multi-file work.

S3 scores 6 because the current rules add code, change, file path, workspace change, and an explicit-delegation keyword match from the Chinese word in the sentence. The proposed gate removes the keyword-only match from "委托规则" by requiring an actual request to delegate, not a mention of the feature.

## Simulated cost model

The estimates use one parent model round at 3,000 tokens and one subagent launch at 8,000 tokens. Tool overhead is 200 tokens per call. These constants are deliberately round so the sheet can be recalibrated after a real run.

| ID | Current rounds | After rounds | Current tool calls | After tool calls | Current tokens | After tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| S1 | 2 | 2 | 2 | 2 | 6,400 | 6,400 |
| S2 | 3 | 2 | 2 | 2 | 14,400 | 6,400 |
| S3 | 4 | 3 | 4 | 3 | 20,800 | 9,600 |
| S4 | 6 | 5 | 7 | 6 | 27,400 | 19,200 |
| S5 | 4 | 3 | 4 | 3 | 20,800 | 9,600 |
| S6 | 5 | 5 | 6 | 6 | 24,200 | 24,200 |
| S7 | 3 | 3 | 2 | 2 | 17,400 | 17,400 |
| S8 | 1 | 1 | 0 | 0 | 3,000 | 3,000 |
| S9 | 6 | 6 | 8 | 8 | 27,600 | 27,600 |
| S10 | 4 | 3 | 4 | 3 | 20,800 | 9,600 |
| S11 | 3 | 2 | 2 | 2 | 17,400 | 6,400 |
| S12 | 5 | 5 | 6 | 6 | 24,200 | 24,200 |
| Total | 46 | 40 | 47 | 43 | 224,400 | 163,600 |

Simulated change: rounds down 13%, tool calls down 9%, tokens down 27%. The entire token drop comes from not launching a subagent for S2, S3, S4, S5, S10, and S11. Tasks that remain delegated do not get cheaper in this model.

## Simulated quality

Quality is held flat in this sheet. It is an assumption, not a result.

| Slice | Tasks | Current assumed success | After assumed success | Reason |
| --- | ---: | ---: | ---: | --- |
| Small edit or question | 6 | 6 | 6 | Parent keeps the same tools and checks |
| Sequential code change | 2 | 2 | 2 | No required reviewer is removed |
| Parallel or explicit delegation | 4 | 4 | 4 | Delegation remains available |

The assumption fails if a real run shows that S4 or S10 needed the preflight subagent to find the right files. That is why Phase 5 records success separately from token cost.

## How to replace this simulation

For each task, run the same prompt once with the current model-driven default
and once with the explicit legacy preflight (`MINI_AGENT_AUTO_SUBAGENT=1`), then
replace the simulated rows with measured rounds, tool calls, subagent launches,
token usage, and pass or fail. Keep this file's measured baseline table.
Replace the simulated tables instead of mixing measured and estimated rows.
