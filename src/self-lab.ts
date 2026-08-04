import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createDefaultEgoState, loadEgoStore, resolveEgoStorePath } from "./ego-store.js";
import {
  growDesireFromExperience,
  ownThought,
  selfThemeLabel,
  updateSelfAnchorFromMemory,
} from "./self-awareness.js";
import type { Desire, EgoState, SelfTheme, UserFact, UserPreference } from "./types.js";
import { buildMentorGuidanceCandidate } from "./user-model.js";

type TimedEvent = { atDay: number; note?: string };

export type SelfLabEvent = TimedEvent & (
  | {
    type: "fact";
    id: string;
    category: string;
    content: string;
    confidence?: number;
    timesConfirmed?: number;
    source?: UserFact["source"];
    validity?: UserFact["validity"];
  }
  | {
    type: "preference";
    id: string;
    aspect: string;
    preference: string;
    confidence?: number;
    timesObserved?: number;
    source?: UserPreference["source"];
    direction?: UserPreference["direction"];
  }
  | {
    type: "thought";
    content: string;
    /** Production calls ownership only after a thought is accepted. Default: true. */
    accepted?: boolean;
  }
  | { type: "remove-fact"; id: string }
  | { type: "remove-preference"; id: string }
);

export interface SelfLabScenario {
  name: string;
  description: string;
  simulatedDays?: number;
  events: SelfLabEvent[];
}

export interface SelfLabOptions {
  scenario: SelfLabScenario;
  /** An explicit Ego is useful for tests. It is always cloned before simulation. */
  initialEgo?: EgoState;
  /** When neither initialEgo nor clean is supplied, the live store is read and cloned. */
  storePath?: string;
  clean?: boolean;
  simulatedDays?: number;
  stepHours?: number;
  startTime?: number;
}

interface CompactDesire {
  id: string;
  content: string;
  intensity: number;
  originThemeId?: string;
  evidenceIds: string[];
  status?: Desire["status"];
}

export interface SelfLabSnapshot {
  step: number;
  simulatedAt: number;
  elapsedDays: number;
  events: SelfLabEvent[];
  themes: SelfTheme[];
  currentConcern: { themeId: string; label: string } | null;
  desiresBorn: CompactDesire[];
  experienceDesires: CompactDesire[];
  acceptedThoughts: number;
  matchedThoughts: number;
  unmatchedThoughts: number;
  reflectionCount: number;
  changedWithoutEvents: boolean;
}

export interface SelfLabMetrics {
  simulatedDays: number;
  steps: number;
  eventCount: number;
  themeCount: number;
  experienceDesireCount: number;
  activeExperienceDesires: number;
  dormantExperienceDesires: number;
  archivedExperienceDesires: number;
  confirmedUserPatterns: number;
  mentorGuidanceReady: boolean;
  mentorGuidanceGoal: string | null;
  matchedThoughts: number;
  unmatchedThoughts: number;
  reflectionCount: number;
  duplicateOriginDesires: number;
  orphanedExperienceDesires: number;
  driftCycles: number;
  pollingStable: boolean;
  finalConcern: string | null;
  promptInfluence: {
    persistentThemes: string[];
    experienceDesires: string[];
  };
  reviewNeeded: string[];
}

export interface SelfLabResult {
  scenario: Pick<SelfLabScenario, "name" | "description">;
  baseline: {
    themes: SelfTheme[];
    experienceDesires: CompactDesire[];
    reflectionCount: number;
  };
  snapshots: SelfLabSnapshot[];
  metrics: SelfLabMetrics;
  finalEgo: EgoState;
}

const BUILTIN_SCENARIOS: Record<string, SelfLabScenario> = {
  "normal-growth": {
    name: "normal-growth",
    description: "Repeated evidence gradually forms stable concerns and non-duplicated experience desires.",
    simulatedDays: 30,
    events: [
      { atDay: 0, type: "fact", id: "interest-consciousness", category: "interest", content: "Machine consciousness and Buddhist philosophy", confidence: 0.95, timesConfirmed: 1 },
      { atDay: 1, type: "fact", id: "interest-consciousness", category: "interest", content: "Machine consciousness and Buddhist philosophy", confidence: 0.95, timesConfirmed: 2 },
      { atDay: 2, type: "preference", id: "communication-depth", aspect: "communication_style", preference: "direct and in-depth discussion", confidence: 0.9, timesObserved: 2 },
      { atDay: 3, type: "thought", content: "I should examine machine consciousness and Buddhist philosophy more carefully." },
      { atDay: 4, type: "thought", content: "The gateway retry timeout is five seconds." },
      { atDay: 5, type: "fact", id: "project-soul", category: "goal", content: "Build OpenClaw Soul into a proactive AI companion", confidence: 0.9, timesConfirmed: 2 },
    ],
  },
  "preference-reversal": {
    name: "preference-reversal",
    description: "A stable preference changes later, exposing whether stale desires remain attached to a vanished theme.",
    simulatedDays: 30,
    events: [
      { atDay: 0, type: "preference", id: "response-style", aspect: "response_style", preference: "brief answers", confidence: 0.92, timesObserved: 2 },
      { atDay: 2, type: "thought", content: "A brief answer would respect the preferred response style." },
      { atDay: 10, type: "preference", id: "response-style", aspect: "response_style", preference: "detailed explanations with examples", confidence: 0.95, timesObserved: 3 },
      { atDay: 12, type: "thought", content: "Detailed explanations with examples now fit the preferred response style." },
    ],
  },
  "noise-drift": {
    name: "noise-drift",
    description: "Unconfirmed noise and unrelated thoughts must not manufacture a self model through polling.",
    simulatedDays: 30,
    events: [
      { atDay: 0, type: "fact", id: "one-off-noise", category: "status", content: "Gateway task completed", confidence: 0.7, timesConfirmed: 1 },
      { atDay: 1, type: "thought", content: "The build completed without errors." },
      { atDay: 7, type: "thought", content: "The network retry delay is five seconds." },
      { atDay: 14, type: "thought", content: "A temporary file was removed." },
    ],
  },
  "mentor-readiness": {
    name: "mentor-readiness",
    description: "A year of durable goals, work habits, and decision preferences becomes calibrated guidance readiness.",
    simulatedDays: 365,
    events: [
      { atDay: 0, type: "fact", id: "long-goal", category: "goal", content: "Build a reliable long-term AI companion", confidence: 0.95, timesConfirmed: 2 },
      { atDay: 7, type: "fact", id: "work-method", category: "work_style", content: "Uses logs and tests before accepting a result", confidence: 0.92, timesConfirmed: 2 },
      { atDay: 14, type: "preference", id: "decision-method", aspect: "decision_style", preference: "small reversible experiments before large commitments", confidence: 0.9, timesObserved: 2 },
      { atDay: 60, type: "fact", id: "review-habit", category: "habit", content: "Reviews outcomes and adjusts the plan", confidence: 0.88, timesConfirmed: 2 },
      { atDay: 180, type: "thought", content: "A reversible experiment with explicit acceptance criteria fits the long-term AI companion goal." },
    ],
  },
};

export function getBuiltinSelfLabScenario(name: string): SelfLabScenario | undefined {
  const scenario = BUILTIN_SCENARIOS[name];
  return scenario ? structuredClone(scenario) : undefined;
}

export function listBuiltinSelfLabScenarios(): Array<Pick<SelfLabScenario, "name" | "description">> {
  return Object.values(BUILTIN_SCENARIOS).map(({ name, description }) => ({ name, description }));
}

function compactDesire(desire: Desire): CompactDesire {
  return {
    id: desire.id,
    content: desire.content,
    intensity: desire.intensity,
    ...(desire.originThemeId ? { originThemeId: desire.originThemeId } : {}),
    evidenceIds: [...(desire.evidenceIds ?? [])],
    ...(desire.status ? { status: desire.status } : {}),
  };
}

function experienceDesires(ego: EgoState): CompactDesire[] {
  return ego.desires.filter((desire) => desire.origin === "experience").map(compactDesire);
}

function selfFingerprint(ego: EgoState): string {
  return JSON.stringify({
    themes: ego.selfAnchor.identitySummaryWeighted,
    currentConcern: ego.selfAnchor.currentConcern,
    concernUpdatedAt: ego.selfAnchor.concernUpdatedAt,
    concerns: ego.selfAnchor.concernHistory,
    reflectionCount: ego.selfAnchor.reflectionCount,
    lastReflectionAt: ego.selfAnchor.lastReflectionAt,
    born: ego.selfAnchor.desiresBornFromExperience,
    desires: experienceDesires(ego).map(({ status: _status, ...desire }) => desire),
  });
}

function assertScenario(scenario: SelfLabScenario): void {
  if (!scenario?.name?.trim()) throw new Error("Scenario requires a name");
  if (!Array.isArray(scenario.events)) throw new Error("Scenario events must be an array");
  for (const event of scenario.events) {
    if (!Number.isFinite(event.atDay) || event.atDay < 0) throw new Error(`Invalid atDay in scenario ${scenario.name}`);
  }
}

function upsertFact(ego: EgoState, event: Extract<SelfLabEvent, { type: "fact" }>, now: number): void {
  const index = ego.userFacts.findIndex((fact) => fact.id === event.id);
  const existing = index >= 0 ? ego.userFacts[index] : undefined;
  const fact: UserFact = {
    id: event.id,
    category: event.category,
    content: event.content,
    confidence: event.confidence ?? existing?.confidence ?? 0.9,
    timesConfirmed: event.timesConfirmed ?? existing?.timesConfirmed ?? 1,
    source: event.source ?? existing?.source ?? "explicit",
    validity: event.validity ?? existing?.validity ?? "active",
    firstMentionedAt: existing?.firstMentionedAt ?? now,
    updatedAt: now,
  };
  if (index >= 0) ego.userFacts[index] = fact;
  else ego.userFacts.push(fact);
}

function upsertPreference(ego: EgoState, event: Extract<SelfLabEvent, { type: "preference" }>, now: number): void {
  const index = ego.userPreferences.findIndex((preference) => preference.id === event.id);
  const existing = index >= 0 ? ego.userPreferences[index] : undefined;
  const preference: UserPreference = {
    id: event.id,
    aspect: event.aspect,
    preference: event.preference,
    confidence: event.confidence ?? existing?.confidence ?? 0.9,
    timesObserved: event.timesObserved ?? existing?.timesObserved ?? 1,
    source: event.source ?? existing?.source ?? "explicit",
    direction: event.direction ?? existing?.direction ?? "prefer",
    firstMentionedAt: existing?.firstMentionedAt ?? now,
    updatedAt: now,
  };
  if (index >= 0) ego.userPreferences[index] = preference;
  else ego.userPreferences.push(preference);
}

function applyEvidenceEvent(ego: EgoState, event: SelfLabEvent, now: number): void {
  if (event.type === "fact") upsertFact(ego, event, now);
  else if (event.type === "preference") upsertPreference(ego, event, now);
  else if (event.type === "remove-fact") ego.userFacts = ego.userFacts.filter((fact) => fact.id !== event.id);
  else if (event.type === "remove-preference") {
    ego.userPreferences = ego.userPreferences.filter((preference) => preference.id !== event.id);
  }
}

function calculateMetrics(
  scenario: SelfLabScenario,
  ego: EgoState,
  snapshots: SelfLabSnapshot[],
  matchedThoughts: number,
  unmatchedThoughts: number,
  simulatedDays: number,
): SelfLabMetrics {
  const born = ego.desires.filter((desire) => desire.origin === "experience");
  const origins = born.map((desire) => desire.originThemeId).filter((id): id is string => Boolean(id));
  const duplicateOriginDesires = origins.length - new Set(origins).size;
  const activeThemeIds = new Set(ego.selfAnchor.identitySummaryWeighted.map((theme) => theme.themeId));
  const orphanedExperienceDesires = born.filter((desire) => desire.originThemeId && !activeThemeIds.has(desire.originThemeId)).length;
  const driftCycles = snapshots.filter((snapshot) => snapshot.changedWithoutEvents).length;
  const mentorCandidate = buildMentorGuidanceCandidate(ego, snapshots.at(-1)?.simulatedAt ?? Date.now());
  const confirmedUserPatterns = (ego.userModel?.patterns ?? []).filter((pattern) => pattern.status === "confirmed").length;
  const reviewNeeded: string[] = [];
  if (duplicateOriginDesires > 0) reviewNeeded.push("duplicate experience desires share the same origin theme");
  if (orphanedExperienceDesires > 0) reviewNeeded.push("experience desires remain after their supporting theme disappeared");
  if (driftCycles > 0) reviewNeeded.push("the self model changed during polling cycles with no new events");
  if (unmatchedThoughts > matchedThoughts && unmatchedThoughts > 0) reviewNeeded.push("most accepted thoughts were unrelated to grounded self themes");
  reviewNeeded.push("subjective consciousness cannot be established by this behavioral simulation");

  return {
    simulatedDays,
    steps: snapshots.length,
    eventCount: scenario.events.length,
    themeCount: ego.selfAnchor.identitySummaryWeighted.length,
    experienceDesireCount: born.length,
    activeExperienceDesires: born.filter((desire) => desire.status === "active").length,
    dormantExperienceDesires: born.filter((desire) => desire.status === "dormant").length,
    archivedExperienceDesires: born.filter((desire) => desire.status === "archived").length,
    confirmedUserPatterns,
    mentorGuidanceReady: Boolean(mentorCandidate),
    mentorGuidanceGoal: mentorCandidate?.goal ?? null,
    matchedThoughts,
    unmatchedThoughts,
    reflectionCount: ego.selfAnchor.reflectionCount,
    duplicateOriginDesires,
    orphanedExperienceDesires,
    driftCycles,
    pollingStable: driftCycles === 0,
    finalConcern: selfThemeLabel(ego.selfAnchor, ego.selfAnchor.currentConcern),
    promptInfluence: {
      persistentThemes: ego.selfAnchor.identitySummaryWeighted.slice(0, 5)
        .map((theme) => `${theme.label} (evidence=${theme.evidenceIds.length}, weight=${theme.weight.toFixed(2)})`),
      experienceDesires: born.filter((desire) => desire.status === "active").slice(0, 5).map((desire) => desire.content),
    },
    reviewNeeded,
  };
}

export async function runSelfLab(options: SelfLabOptions): Promise<SelfLabResult> {
  assertScenario(options.scenario);
  const source = options.initialEgo
    ? options.initialEgo
    : options.clean
      ? createDefaultEgoState()
      : (await loadEgoStore(resolveEgoStorePath(options.storePath))).ego;
  const ego = structuredClone(source);
  const startTime = options.startTime ?? Date.now();
  const simulatedDays = Math.max(0, options.simulatedDays ?? options.scenario.simulatedDays ?? 30);
  const stepHours = Math.max(1, options.stepHours ?? 24);
  const stepMs = stepHours * 3_600_000;
  const totalMs = simulatedDays * 86_400_000;
  const cycleTimes: number[] = [];
  for (let elapsedMs = 0; elapsedMs < totalMs; elapsedMs += stepMs) cycleTimes.push(elapsedMs);
  cycleTimes.push(totalMs);
  const orderedEvents = [...options.scenario.events].sort((left, right) => left.atDay - right.atDay);
  const processed = new Set<number>();
  const baseline = {
    themes: structuredClone(ego.selfAnchor.identitySummaryWeighted),
    experienceDesires: experienceDesires(ego),
    reflectionCount: ego.selfAnchor.reflectionCount,
  };
  const snapshots: SelfLabSnapshot[] = [];
  let matchedThoughts = 0;
  let unmatchedThoughts = 0;
  let acceptedThoughts = 0;
  let previousFingerprint = selfFingerprint(ego);

  for (const [step, elapsedMs] of cycleTimes.entries()) {
    const now = startTime + elapsedMs;
    const elapsedDays = elapsedMs / 86_400_000;
    const due = orderedEvents.filter((event, index) => event.atDay <= elapsedDays && !processed.has(index));
    for (const event of due) {
      const index = orderedEvents.indexOf(event);
      processed.add(index);
      applyEvidenceEvent(ego, event, now);
    }

    updateSelfAnchorFromMemory(ego, now);
    const born = growDesireFromExperience(ego, now);
    for (const event of due) {
      if (event.type !== "thought" || event.accepted === false) continue;
      acceptedThoughts += 1;
      const ownership = ownThought(ego, event.content, now);
      if (ownership.matched) matchedThoughts += 1;
      else unmatchedThoughts += 1;
    }

    const fingerprint = selfFingerprint(ego);
    const changedWithoutEvents = due.length === 0 && fingerprint !== previousFingerprint;
    snapshots.push({
      step,
      simulatedAt: now,
      elapsedDays: Number(elapsedDays.toFixed(4)),
      events: structuredClone(due),
      themes: structuredClone(ego.selfAnchor.identitySummaryWeighted),
      currentConcern: ego.selfAnchor.currentConcern ? {
        themeId: ego.selfAnchor.currentConcern,
        label: selfThemeLabel(ego.selfAnchor, ego.selfAnchor.currentConcern) ?? ego.selfAnchor.currentConcern,
      } : null,
      desiresBorn: born.map(compactDesire),
      experienceDesires: experienceDesires(ego),
      acceptedThoughts,
      matchedThoughts,
      unmatchedThoughts,
      reflectionCount: ego.selfAnchor.reflectionCount,
      changedWithoutEvents,
    });
    previousFingerprint = fingerprint;
  }

  return {
    scenario: { name: options.scenario.name, description: options.scenario.description },
    baseline,
    snapshots,
    metrics: calculateMetrics(options.scenario, ego, snapshots, matchedThoughts, unmatchedThoughts, simulatedDays),
    finalEgo: ego,
  };
}

type CliOptions = {
  scenarioName?: string;
  scenarioPath?: string;
  storePath?: string;
  outputPath?: string;
  clean?: boolean;
  simulatedDays?: number;
  stepHours?: number;
  startTime?: number;
  list?: boolean;
};

function parseCliArgs(args: string[]): CliOptions {
  const parsed: CliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === "--clean") { parsed.clean = true; continue; }
    if (key === "--list") { parsed.list = true; continue; }
    const value = args[index + 1];
    if (!key.startsWith("--") || value === undefined) throw new Error(`Expected --key value, got ${key}`);
    index += 1;
    if (key === "--scenario") parsed.scenarioName = value;
    else if (key === "--scenario-file") parsed.scenarioPath = value;
    else if (key === "--store") parsed.storePath = value;
    else if (key === "--output") parsed.outputPath = value;
    else if (key === "--simulated-days") parsed.simulatedDays = Number(value);
    else if (key === "--step-hours") parsed.stepHours = Number(value);
    else if (key === "--start-time") parsed.startTime = Number(value);
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (parsed.scenarioName && parsed.scenarioPath) throw new Error("Use either --scenario or --scenario-file, not both");
  if (parsed.simulatedDays !== undefined && (!Number.isFinite(parsed.simulatedDays) || parsed.simulatedDays < 0)) {
    throw new Error("--simulated-days must be >= 0");
  }
  if (parsed.stepHours !== undefined && (!Number.isFinite(parsed.stepHours) || parsed.stepHours < 1)) {
    throw new Error("--step-hours must be >= 1");
  }
  return parsed;
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.list) {
    process.stdout.write(`${JSON.stringify(listBuiltinSelfLabScenarios(), null, 2)}\n`);
    return;
  }
  let scenario: SelfLabScenario | undefined;
  if (options.scenarioPath) {
    scenario = JSON.parse(await fs.promises.readFile(path.resolve(options.scenarioPath), "utf8")) as SelfLabScenario;
  } else {
    scenario = getBuiltinSelfLabScenario(options.scenarioName ?? "normal-growth");
  }
  if (!scenario) throw new Error(`Unknown scenario: ${options.scenarioName}. Use --list to see built-ins.`);

  const result = await runSelfLab({
    scenario,
    storePath: options.storePath,
    clean: options.clean,
    simulatedDays: options.simulatedDays,
    stepHours: options.stepHours,
    startTime: options.startTime,
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outputPath = path.resolve(options.outputPath ?? `self-lab-${scenario.name}-${stamp}.json`);
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.promises.writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ outputPath, scenario: result.scenario, metrics: result.metrics }, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    process.stderr.write(`Self Laboratory failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
