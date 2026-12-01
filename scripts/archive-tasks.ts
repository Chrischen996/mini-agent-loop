/**
 * CLI for archiving finished sub-agent task records.
 *
 * Usage:
 *   npm run archive-tasks                       # dry run, 30-day threshold
 *   npm run archive-tasks -- --apply            # move the planned records
 *   npm run archive-tasks -- --days=7 --apply   # custom threshold
 *   npm run archive-tasks -- --list             # list archived records
 *   npm run archive-tasks -- --restore sub_...  # move one record back
 *
 * Dry run is the default: nothing moves without `--apply`.
 *
 * Run this while the TUI is closed. A running registry keeps its own in-memory
 * records and may rewrite a file it still tracks, which would recreate the
 * archived record at the storage root.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  ARCHIVE_DIR,
  archiveTerminalRecords,
  listArchivedRecords,
  resolveArchiveDays,
  restoreArchivedTask,
} from "../src/subagent/archive.ts";

function usage(): string {
  return [
    "Usage: npm run archive-tasks -- [options]",
    "",
    "Options:",
    "  --apply               actually move files (default is a dry run)",
    "  --days=N              archive records finished more than N days ago",
    `                        (default: MINI_AGENT_ARCHIVE_DAYS or ${resolveArchiveDays()})`,
    "  --workspace=DIR       workspace to archive (default: current directory)",
    "  --list                list archived records instead of archiving",
    "  --month=YYYY-MM       limit --list to one bucket",
    "  --restore=sub_...     move one archived record back into the live set",
    "  --help                show this message",
  ].join("\n");
}

function readFlag(args: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = args.find((arg) => arg.startsWith(prefix));
  return hit?.slice(prefix.length);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const workspace = path.resolve(readFlag(args, "workspace") ?? process.cwd());
  const storageRoot = path.join(await realpath(workspace), ".subagent-tasks");

  if (args.includes("--list")) {
    const month = readFlag(args, "month");
    const records = await listArchivedRecords(storageRoot, month);
    if (records.length === 0) {
      process.stdout.write(`No archived records in ${path.join(storageRoot, ARCHIVE_DIR)}\n`);
      return 0;
    }
    for (const record of records) process.stdout.write(`${record.month}  ${record.taskId}\n`);
    process.stdout.write(`\n${records.length} archived record(s)\n`);
    return 0;
  }

  const restore = readFlag(args, "restore");
  if (restore) {
    const outcome = await restoreArchivedTask(storageRoot, restore);
    if ("error" in outcome) {
      process.stderr.write(`Restore failed: ${outcome.error}\n`);
      return 1;
    }
    process.stdout.write(`Restored ${restore} -> ${outcome.restored}\n`);
    return 0;
  }

  const daysFlag = readFlag(args, "days");
  if (daysFlag !== undefined && !/^\d+$/.test(daysFlag)) {
    process.stderr.write(`--days expects a whole number of days, got "${daysFlag}"\n`);
    return 2;
  }
  const olderThanDays = daysFlag === undefined ? resolveArchiveDays() : Number(daysFlag);
  const dryRun = !args.includes("--apply");

  const result = await archiveTerminalRecords(storageRoot, { olderThanDays, dryRun });

  process.stdout.write(
    `${dryRun ? "Dry run" : "Archiving"} records older than ${result.thresholdDays} day(s) in ${result.storageRoot}\n`,
  );
  for (const candidate of result.candidates) {
    process.stdout.write(`  ${dryRun ? "would archive" : "archived"} ${candidate.taskId} (${candidate.status}, ended ${candidate.endedAt})\n`);
  }
  for (const failure of result.failures) process.stdout.write(`  failed ${failure.file}: ${failure.error}\n`);

  const counts = new Map<string, number>();
  for (const skip of result.skipped) counts.set(skip.reason, (counts.get(skip.reason) ?? 0) + 1);
  for (const [reason, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  skipped ${count} (${reason})\n`);
  }

  process.stdout.write(
    `\n${dryRun ? "Candidates" : "Archived"}: ${dryRun ? result.candidates.length : result.archived.length}`
      + `  skipped: ${result.skipped.length}  failed: ${result.failures.length}\n`,
  );
  if (dryRun && result.candidates.length > 0) {
    process.stdout.write("Re-run with --apply to move them.\n");
  }
  return result.failures.length > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
