import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { OrchestrationJob } from "./types.ts";

class InvalidJobRecordError extends Error {}

export class JobStore {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly root: string) {}

  private file(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      throw new Error("JobStore job id must contain only letters, numbers, underscores, or hyphens");
    }
    return path.join(this.root, `${id}.json`);
  }

  private storageError(operation: string, id: string, error: unknown): Error {
    const reason = error instanceof Error ? error.message : String(error);
    return new Error(`JobStore could not ${operation} job ${id}: ${reason}`, { cause: error });
  }

  private missing(error: unknown): boolean {
    return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
  }

  private validId(id: string): boolean {
    return /^[a-zA-Z0-9_-]+$/.test(id);
  }

  private invalidRecord(reason: string): InvalidJobRecordError {
    return new InvalidJobRecordError(`JobStore found ${reason}`);
  }

  private parse(id: string, contents: string): OrchestrationJob {
    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch {
      // Do not include the parser error: some Node versions copy a fragment of
      // the invalid input into it, and job records may contain private prompts.
      throw this.invalidRecord(`invalid JSON for job ${id}`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw this.invalidRecord(`an invalid record for job ${id}`);
    }
    const record = value as Record<string, unknown>;
    const validStatuses = ["queued", "running", "waiting_approval", "paused", "completed", "failed", "cancelled"];
    const validKinds = ["agent_turn", "planner_worker_reviewer"];
    const validEvents = Array.isArray(record.events) && record.events.every((event) =>
      Boolean(event)
      && typeof event === "object"
      && !Array.isArray(event)
      && typeof (event as Record<string, unknown>).type === "string"
      && typeof (event as Record<string, unknown>).at === "number"
      && Number.isFinite((event as Record<string, unknown>).at),
    );
    if (
      record.id !== id
      || typeof record.sessionId !== "string"
      || typeof record.task !== "string"
      || !validKinds.includes(record.kind as string)
      || !validStatuses.includes(record.status as string)
      || typeof record.createdAt !== "number"
      || !Number.isFinite(record.createdAt)
      || typeof record.updatedAt !== "number"
      || !Number.isFinite(record.updatedAt)
      || !validEvents
      || (record.startedAt !== undefined && (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)))
      || (record.completedAt !== undefined && (typeof record.completedAt !== "number" || !Number.isFinite(record.completedAt)))
      || (record.error !== undefined && typeof record.error !== "string")
      || (record.result !== undefined && typeof record.result !== "string")
    ) {
      throw this.invalidRecord(`an invalid record for job ${id}`);
    }
    return record as unknown as OrchestrationJob;
  }

  async save(job: OrchestrationJob): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true });
    } catch (error) {
      throw this.storageError("prepare storage for", job.id, error);
    }
    const target = this.file(job.id);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const payload = JSON.stringify(job, null, 2);
    const previous = this.writes.get(job.id) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(async () => {
      try {
        await writeFile(temporary, payload, "utf8");
        await rename(temporary, target);
      } catch (error) {
        throw this.storageError("save", job.id, error);
      }
    });
    this.writes.set(job.id, write);
    try {
      await write;
    } finally {
      if (this.writes.get(job.id) === write) this.writes.delete(job.id);
    }
  }

  async get(id: string): Promise<OrchestrationJob | undefined> {
    try {
      return this.parse(id, await readFile(this.file(id), "utf8"));
    } catch (error) {
      if (this.missing(error)) return undefined;
      if (error instanceof SyntaxError) {
        throw new Error(`JobStore found invalid JSON for job ${id}`);
      }
      if (error instanceof Error && error.message.startsWith("JobStore found ")) throw error;
      throw this.storageError("read", id, error);
    }
  }

  async list(): Promise<OrchestrationJob[]> {
    try {
      const names = (await readdir(this.root)).filter((name) => name.endsWith(".json"));
      const jobs = await Promise.all(names.map(async (name) => {
        const id = name.slice(0, -5);
        if (!this.validId(id)) {
          console.warn("JobStore skipped malformed persisted job record");
          return undefined;
        }
        try {
          return await this.get(id);
        } catch (error) {
          if (!(error instanceof InvalidJobRecordError)) throw error;
          // Keep restoration and HTTP routes available when one record is corrupt.
          // The static diagnostic avoids echoing any persisted job content.
          console.warn("JobStore skipped malformed persisted job record");
          return undefined;
        }
      }));
      return jobs.filter((job): job is OrchestrationJob => Boolean(job));
    } catch (error) {
      if (this.missing(error)) return [];
      if (error instanceof Error && error.message.startsWith("JobStore could not ")) throw error;
      throw this.storageError("list", "<all>", error);
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await rm(this.file(id), { force: true });
    } catch (error) {
      throw this.storageError("remove", id, error);
    }
  }
}
