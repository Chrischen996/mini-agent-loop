/**
 * File-backed trigger store: one JSON file per definition under
 * `<projectCwd>/.triggers/definitions`.
 *
 * Deliberately mirrors `bg-tasks/store.ts` (write-to-temp then rename, so a
 * crash mid-write cannot leave a truncated definition) instead of inventing a
 * third persistence style.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TriggerDefinition } from "./types.ts";

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export class TriggerStore {
  readonly root: string;
  readonly definitionsDir: string;

  constructor(projectCwd: string) {
    this.root = join(projectCwd, ".triggers");
    this.definitionsDir = join(this.root, "definitions");
  }

  async initialize(): Promise<void> {
    await mkdir(this.definitionsDir, { recursive: true, mode: 0o700 });
  }

  newId(): string {
    return `trg_${randomUUID().replace(/-/g, "")}`;
  }

  private pathFor(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`Invalid trigger id: ${id}`);
    return join(this.definitionsDir, `${id}.json`);
  }

  async save(definition: TriggerDefinition): Promise<void> {
    await this.initialize();
    const target = this.pathFor(definition.id);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(definition, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temp, target);
  }

  async load(id: string): Promise<TriggerDefinition | undefined> {
    try {
      const raw = await readFile(this.pathFor(id), "utf8");
      return JSON.parse(raw) as TriggerDefinition;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async list(): Promise<TriggerDefinition[]> {
    await this.initialize();
    let files: string[];
    try {
      files = await readdir(this.definitionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: TriggerDefinition[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      if (!SAFE_ID.test(id)) continue;
      const definition = await this.load(id).catch(() => undefined);
      if (definition) out.push(definition);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async remove(id: string): Promise<boolean> {
    try {
      await rm(this.pathFor(id));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}
