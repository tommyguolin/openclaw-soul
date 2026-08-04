import { createHash, randomBytes } from "node:crypto";
import type {
  EgoState,
  GuidanceRecord,
  UserFact,
  UserPattern,
  UserPatternDimension,
  UserPreference,
} from "./types.js";

const MAX_CURRENT_PATTERNS = 24;
const MAX_PATTERN_HISTORY = 40;
const MAX_GUIDANCE_HISTORY = 80;
const MIN_GUIDANCE_EVIDENCE = 2;
const GUIDANCE_TOPIC_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const GUIDANCE_GLOBAL_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function stableId(prefix: string, value: string): string {
  return `${prefix}:${createHash("sha256").update(normalize(value)).digest("hex").slice(0, 16)}`;
}

function evidenceIds(prefix: string, count: number): string[] {
  const total = Math.max(1, Math.min(8, Math.floor(count || 1)));
  return Array.from({ length: total }, (_, index) => index === 0 ? prefix : `${prefix}:confirmation:${index + 1}`);
}

function factDimension(category: string): UserPatternDimension | null {
  const normalized = normalize(category).replace(/[\s-]+/g, "_");
  const mapping: Record<string, UserPatternDimension> = {
    personality: "personality",
    habit: "habit",
    routine: "habit",
    work_style: "work-style",
    decision_style: "decision-style",
    value: "value",
    values: "value",
    goal: "goal",
    constraint: "constraint",
    wellbeing: "wellbeing",
    health: "wellbeing",
  };
  return mapping[normalized] ?? null;
}

function preferenceDimension(aspect: string): UserPatternDimension | null {
  const normalized = normalize(aspect).replace(/[\s-]+/g, "_");
  if (["response_length", "communication_style", "question_style", "feedback_preference", "tone", "language"].includes(normalized)) {
    return "communication";
  }
  if (normalized === "interaction_frequency") return "habit";
  if (normalized === "work_style") return "work-style";
  if (normalized === "decision_style") return "decision-style";
  if (normalized === "value") return "value";
  if (normalized === "constraint") return "constraint";
  if (normalized === "wellbeing") return "wellbeing";
  return null;
}

function statusFor(confidence: number, evidence: string[]): UserPattern["status"] {
  return confidence >= 0.7 && evidence.length >= MIN_GUIDANCE_EVIDENCE ? "confirmed" : "hypothesis";
}

function patternFromFact(fact: UserFact, existing: UserPattern | undefined): UserPattern | null {
  const dimension = factDimension(fact.category);
  const statement = fact.content?.trim();
  if (!dimension || !statement || fact.validity === "superseded" || fact.confidence < 0.6) return null;
  const evidence = evidenceIds(`fact:${fact.id}`, fact.timesConfirmed);
  const id = stableId("pattern", `${dimension}:${statement}`);
  return {
    id,
    dimension,
    statement,
    confidence: fact.confidence,
    evidenceIds: evidence,
    firstSeenAt: existing?.firstSeenAt ?? fact.firstMentionedAt,
    lastSeenAt: fact.updatedAt,
    status: statusFor(fact.confidence, evidence),
  };
}

function patternFromPreference(preference: UserPreference, existing: UserPattern | undefined): UserPattern | null {
  const dimension = preferenceDimension(preference.aspect);
  const value = preference.preference?.trim();
  if (!dimension || !value || preference.validity === "superseded" || preference.confidence < 0.6) return null;
  const direction = preference.direction === "avoid" ? "Avoid" : "Prefer";
  const statement = normalize(value).startsWith(`${direction.toLocaleLowerCase()} `)
    ? `${direction}${value.slice(direction.length)}` : `${direction} ${value}`;
  const evidence = evidenceIds(`preference:${preference.id}`, preference.timesObserved);
  const id = stableId("pattern", `${dimension}:${preference.aspect}:${preference.direction ?? "prefer"}:${value}`);
  return {
    id,
    dimension,
    statement,
    confidence: preference.confidence,
    evidenceIds: evidence,
    firstSeenAt: existing?.firstSeenAt ?? preference.firstMentionedAt,
    lastSeenAt: preference.updatedAt,
    status: statusFor(preference.confidence, evidence),
  };
}

/** Recompute current patterns from durable evidence while retaining superseded history. */
export function refreshUserModel(ego: EgoState, now = Date.now()): void {
  ego.userModel ??= { patterns: [], guidanceHistory: [], lastUpdatedAt: now };
  const prior = new Map((ego.userModel.patterns ?? []).map((pattern) => [pattern.id, pattern]));
  const current = new Map<string, UserPattern>();
  for (const fact of ego.userFacts ?? []) {
    const candidate = patternFromFact(fact, prior.get(stableId("pattern", `${factDimension(fact.category)}:${fact.content}`)));
    if (candidate) current.set(candidate.id, candidate);
  }
  for (const preference of ego.userPreferences ?? []) {
    const dimension = preferenceDimension(preference.aspect);
    const id = dimension ? stableId("pattern", `${dimension}:${preference.aspect}:${preference.direction ?? "prefer"}:${preference.preference}`) : "";
    const candidate = patternFromPreference(preference, prior.get(id));
    if (candidate) current.set(candidate.id, candidate);
  }
  const ranked = [...current.values()]
    .sort((left, right) => (right.status === "confirmed" ? 1 : 0) - (left.status === "confirmed" ? 1 : 0)
      || right.confidence - left.confidence || right.lastSeenAt - left.lastSeenAt)
    .slice(0, MAX_CURRENT_PATTERNS);
  const superseded = [...prior.values()]
    .filter((pattern) => !current.has(pattern.id))
    .map((pattern) => ({ ...pattern, status: "superseded" as const }))
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
    .slice(0, Math.max(0, MAX_PATTERN_HISTORY - ranked.length));
  const nextPatterns = [...ranked, ...superseded];
  const nextHistory = (ego.userModel.guidanceHistory ?? []).slice(-MAX_GUIDANCE_HISTORY);
  const changed = JSON.stringify(ego.userModel.patterns ?? []) !== JSON.stringify(nextPatterns)
    || (ego.userModel.guidanceHistory ?? []).length !== nextHistory.length;
  ego.userModel.patterns = nextPatterns;
  ego.userModel.guidanceHistory = nextHistory;
  if (changed) ego.userModel.lastUpdatedAt = now;
}

export interface MentorGuidanceCandidate {
  guidanceKey: string;
  patternIds: string[];
  goalId?: string;
  goal: string;
  evidence: string[];
  confidence: number;
}

/** Select a bounded, evidence-backed opportunity for longitudinal guidance. */
export function buildMentorGuidanceCandidate(ego: EgoState, now = Date.now()): MentorGuidanceCandidate | null {
  const patterns = (ego.userModel?.patterns ?? [])
    .filter((pattern) => pattern.status === "confirmed" && pattern.dimension !== "communication")
    .sort((left, right) => right.confidence - left.confidence || right.lastSeenAt - left.lastSeenAt);
  if (patterns.length < 2) return null;

  const goalPattern = patterns.find((pattern) => pattern.dimension === "goal");
  if (!goalPattern) return null;
  const goal = goalPattern.statement;

  const supporting: UserPattern[] = [];
  const usedDimensions = new Set<UserPatternDimension>();
  for (const pattern of patterns) {
    if (pattern.id === goalPattern.id || usedDimensions.has(pattern.dimension)) continue;
    supporting.push(pattern);
    usedDimensions.add(pattern.dimension);
    if (supporting.length >= 3) break;
  }
  if (supporting.length < 2) return null;
  const goalId = goalPattern.id;
  const guidanceKey = stableId("guidance", `${goalId}:${supporting.map((pattern) => pattern.id).sort().join(":")}`);
  const history = ego.userModel?.guidanceHistory ?? [];
  const latestAny = [...history].sort((left, right) => right.createdAt - left.createdAt)[0];
  if (latestAny && now - latestAny.createdAt < GUIDANCE_GLOBAL_COOLDOWN_MS) return null;
  if (history.some((record) => record.guidanceKey === guidanceKey && now - record.createdAt < GUIDANCE_TOPIC_COOLDOWN_MS)) return null;
  const rejected = history.filter((record) => record.guidanceKey === guidanceKey && record.status === "rejected").length;
  if (rejected >= 2) return null;

  return {
    guidanceKey,
    patternIds: supporting.map((pattern) => pattern.id),
    ...(goalId ? { goalId } : {}),
    goal,
    evidence: supporting.map((pattern) => `[${pattern.dimension}] ${pattern.statement}`),
    confidence: Math.min(...supporting.map((pattern) => pattern.confidence)),
  };
}

export function recordGuidanceDelivery(
  ego: EgoState,
  candidate: MentorGuidanceCandidate,
  recommendation: string,
  expressionProposalId: string | undefined,
  now = Date.now(),
): GuidanceRecord {
  ego.userModel ??= { patterns: [], guidanceHistory: [], lastUpdatedAt: now };
  const existing = expressionProposalId
    ? ego.userModel.guidanceHistory.find((item) => item.expressionProposalId === expressionProposalId)
    : undefined;
  if (existing) return existing;
  const record: GuidanceRecord = {
    id: randomBytes(8).toString("hex"),
    guidanceKey: candidate.guidanceKey,
    patternIds: [...candidate.patternIds],
    ...(candidate.goalId ? { goalId: candidate.goalId } : {}),
    recommendation: recommendation.slice(0, 1600),
    evidenceSummary: [...candidate.evidence],
    ...(expressionProposalId ? { expressionProposalId } : {}),
    status: "proposed",
    outcomeScore: 0,
    createdAt: now,
  };
  ego.userModel.guidanceHistory.push(record);
  ego.userModel.guidanceHistory = ego.userModel.guidanceHistory.slice(-MAX_GUIDANCE_HISTORY);
  ego.userModel.lastUpdatedAt = now;
  return record;
}

export function applyGuidanceFeedback(
  ego: EgoState,
  expressionProposalId: string,
  label: string,
  now = Date.now(),
): void {
  const record = [...(ego.userModel?.guidanceHistory ?? [])]
    .reverse().find((item) => item.expressionProposalId === expressionProposalId);
  if (!record) return;
  if (label === "adopted") { record.status = "adopted"; record.outcomeScore = 1; }
  else if (label === "useful" || label === "engaged") { record.status = "engaged"; record.outcomeScore = 0.5; }
  else if (["corrected", "annoying", "bad-timing", "not-useful", "already-known"].includes(label)) {
    record.status = "rejected";
    record.outcomeScore = -1;
  } else record.status = "unknown";
  record.feedbackAt = now;
  ego.userModel!.lastUpdatedAt = now;
}

export function describeUserModel(ego: EgoState): string {
  const confirmed = (ego.userModel?.patterns ?? []).filter((pattern) => pattern.status === "confirmed");
  if (confirmed.length === 0) return "No longitudinal user patterns are confirmed yet.";
  return confirmed.slice(0, 8)
    .map((pattern) => `- [${pattern.dimension}] ${pattern.statement} (evidence=${pattern.evidenceIds.length}, confidence=${pattern.confidence.toFixed(2)})`)
    .join("\n");
}
