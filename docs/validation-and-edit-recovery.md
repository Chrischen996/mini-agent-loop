# Dependency validation and edit recovery

`validate_workspace` preserves its default sequential test → typecheck → build
behavior (stop at the first failure). To opt into dependency scheduling, pass
`tasks` instead of `steps`:

```json
{
  "tasks": [
    { "id": "types", "step": "typecheck" },
    { "id": "tests", "step": "test" },
    { "id": "bundle", "step": "build", "dependsOn": ["types", "tests"], "resourceGroup": "dist" }
  ],
  "concurrency": 2,
  "timeoutMs": 120000
}
```

Only the workspace's `test`, `typecheck`, and `build` npm scripts are supported.
These scripts execute repository code and still require execution permission;
this API is not a sandbox. Graphs are validated before execution. Task ids must
be unique, dependencies must exist, and cycles are rejected. Concurrency is
1–8 (default 1); up to 50 tasks are allowed. Tasks sharing a resource group do
not overlap within one invocation. Declare groups explicitly when scripts write
the same files. Independent tasks continue after failures. A dependency that
fails or has no configured script causes dependents to be skipped. Explicit
task-mode reports are successful only when every task passed.

Statuses are `passed`, `failed`, `timed_out`, `cancelled`, and `skipped`.
`timeoutMs` applies per started command. Structured task summaries are included
in tool events and in model-facing text. Existing background-task tools remain
the appropriate interface for long-running jobs.

`apply_edits` accepts an optional `expectedHash` for each file: the SHA-256 hex
digest of the original file bytes. Compute this from bytes, without newline or
encoding normalization. A mismatched digest rejects that item before writing;
with the default all-or-nothing precheck, no files are changed. With
`bestEffort: true`, valid files may still be applied.

Results include human-readable text and `structuredContent` with `status`,
`filesModified`, `filesRolledBack`, `conflicts`, `errors`, `retryable`, and
`nextAction`. Recovery details are also included in model-facing text.

- `applied`: all requested files were applied.
- `partial`: valid items were applied, but some prechecks failed.
- `precheck_failed` / `conflict`: fix the arguments or reread affected files.
- `dry_run`: precheck/preview only; no files modified.
- `cancelled`: execution was cancelled; inspect the file lists for rollback.
- `rolled_back`: a write failed and earlier writes were restored.
- `rollback_incomplete`: inspect affected files before retrying.

Edit calls are serialized inside this process, including overlapping workspace roots.
Files are rechecked before writes and rollback refuses to overwrite content
that no longer matches this invocation's output. These are cooperative safety
checks, not a cross-process filesystem transaction: external editors can still
race between checks and renames. There is no durable crash recovery or undo
journal. Use existing Git checkpoints for durable user-controlled recovery.
