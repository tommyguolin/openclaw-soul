import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DriveId, DriveState, KarmaStateFile } from "./types.js";

const DRIVE_IDS: DriveId[] = ["care", "competence", "curiosity", "honesty", "continuity", "restraint"];

export function resolveKarmaStorePath(egoStorePath: string): string {
  return path.join(path.dirname(path.resolve(egoStorePath)), "karma-state.json");
}

export function createEmptyKarmaState(now = Date.now()): KarmaStateFile {
  const drives: DriveState[] = DRIVE_IDS.map((id) => ({
    id,
    tension: 0,
    plasticity: id === "honesty" || id === "restraint" ? 0.08 : 0.12,
    updatedAt: now,
    evidenceIds: [],
  }));
  return { version: 1, updatedAt: now, drives, tendencies: [], decisions: [], actionTransitions: [], experiences: [] };
}

function validState(value: Partial<KarmaStateFile>): value is KarmaStateFile {
  return value.version === 1
    && Array.isArray(value.drives)
    && Array.isArray(value.tendencies)
    && Array.isArray(value.decisions)
    && Array.isArray(value.experiences);
}

export class KarmaStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly filePath: string) {}

  async load(now = Date.now()): Promise<KarmaStateFile> {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.filePath, "utf8")) as Partial<KarmaStateFile>;
      if (validState(parsed)) return {
        ...parsed,
        actionTransitions: Array.isArray(parsed.actionTransitions) ? parsed.actionTransitions : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        const corrupt = `${this.filePath}.corrupt-${now}`;
        await fs.promises.rename(this.filePath, corrupt).catch(() => undefined);
      }
    }
    return createEmptyKarmaState(now);
  }

  async update(mutator: (state: KarmaStateFile) => void | KarmaStateFile, now = Date.now()): Promise<KarmaStateFile> {
    let result = createEmptyKarmaState(now);
    const operation = this.writeChain.then(async () => {
      const state = await this.load(now);
      result = mutator(state) ?? state;
      result.version = 1;
      result.updatedAt = now;
      result.decisions = result.decisions.slice(-500);
      result.actionTransitions = result.actionTransitions.slice(-500);
      result.experiences = result.experiences.slice(-500);
      result.tendencies = result.tendencies
        .sort((left, right) => right.lastUpdatedAt - left.lastUpdatedAt)
        .slice(0, 200);
      const directory = path.dirname(this.filePath);
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await fs.promises.writeFile(temp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
      await fs.promises.rename(temp, this.filePath);
      await fs.promises.chmod(this.filePath, 0o600).catch(() => undefined);
    });
    this.writeChain = operation.catch(() => undefined);
    await operation;
    return result;
  }
}
