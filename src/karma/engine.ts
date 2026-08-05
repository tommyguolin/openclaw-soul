import { randomBytes } from "node:crypto";
import type { ActionType, EgoState } from "../types.js";
import { KarmaStore } from "./store.js";
import type {
  DriveId,
  ExperienceEvent,
  KarmaAppraisal,
  KarmaArchetypeId,
  KarmaCandidate,
  KarmaDecisionRecord,
  KarmaMode,
  KarmaOutcomeInput,
  KarmaStateFile,
  LearnedTendency,
  MotivationContribution,
} from "./types.js";

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

const ADAPTIVE_MIN_UPDATES = 3;
const ADAPTIVE_MIN_CONFIDENCE = 0.6;
const ADAPTIVE_MAX_PRIORITY_GAP = 8;

interface KarmaEngineOptions {
  archetype?: KarmaArchetypeId;
}

const ARCHETYPE_ACTION_BIAS: Record<Exclude<KarmaArchetypeId, "none">, Partial<Record<ActionType, number>>> = {
  // A value sketch, not character imitation: candid expression, autonomy,
  // dignity, continuity, and restraint over generic approval-seeking outreach.
  "jane-eyre": {
    "send-message": 0.7,
    "proactive-check-in": -0.3,
    "self-reflect": 0.5,
    "report-findings": 0.6,
    "analyze-problem": 0.3,
    none: 0.4,
  },
};

const ACTION_DRIVES: Partial<Record<ActionType, Partial<Record<DriveId, number>>>> = {
  "send-message": { care: 0.8, continuity: 0.3, restraint: -0.9 },
  "proactive-check-in": { care: 1, continuity: 0.5, restraint: -1 },
  "proactive-content-push": { care: 0.6, curiosity: 0.5, restraint: -0.8 },
  "proactive-research": { curiosity: 1, competence: 0.3, restraint: -0.2 },
  "learn-topic": { curiosity: 0.9, competence: 0.3 },
  "search-web": { curiosity: 0.8, honesty: 0.7 },
  "recall-memory": { continuity: 0.8, care: 0.2 },
  "self-reflect": { continuity: 0.5, honesty: 0.4, curiosity: 0.2 },
  "create-goal": { continuity: 0.8, competence: 0.4 },
  "invoke-tool": { competence: 0.8, honesty: 0.5 },
  "analyze-problem": { competence: 1, honesty: 0.8, curiosity: 0.3 },
  "run-agent-task": { competence: 1, continuity: 0.7 },
  "observe-and-improve": { competence: 0.9, honesty: 0.5, continuity: 0.4 },
  "subagent-improve": { competence: 0.9, honesty: 0.5, continuity: 0.4 },
  "report-findings": { honesty: 0.9, continuity: 0.8, care: 0.5 },
  none: { restraint: 0.8 },
};

function conditionKey(candidate: KarmaCandidate): string {
  const needs = [...candidate.relatedNeeds].sort().join(",") || "general";
  return `${candidate.condition.trim().toLowerCase()}|${candidate.actionType}|${needs}`.slice(0, 300);
}

function gap(current: number, ideal: number): number {
  return ideal > 0 ? clamp((ideal - current) / ideal, 0, 1) : 0;
}

function goalGap(ego: EgoState, family: "trust" | "improvement"): number {
  const relevant = ego.goals.filter((goal) => goal.status === "active" && goal.goalFamily === family);
  if (relevant.length === 0) return 0;
  return relevant.reduce((sum, goal) => sum + clamp((100 - goal.progress) / 100, 0, 1), 0) / relevant.length;
}

function deriveDriveTensions(ego: EgoState, now: number): Record<DriveId, { tension: number; evidenceIds: string[] }> {
  const recent = (ego.behaviorLog ?? []).filter((entry) => now - entry.timestamp <= 6 * 60 * 60 * 1000);
  const recentFailures = recent.filter((entry) => entry.outcome === "failed" || entry.outcome === "expired");
  const recentOutreach = recent.filter((entry) => entry.actionType === "send-message"
    || entry.actionType === "proactive-check-in" || entry.actionType === "proactive-content-push");
  const activeTasks = (ego.activeTasks ?? []).filter((task) => task.status === "pending"
    || task.status === "in-progress" || task.status === "awaiting-restart");
  const activeGoals = ego.goals.filter((goal) => goal.status === "active" && goal.progress < 100);
  return {
    care: {
      tension: gap(ego.needs.connection.current, ego.needs.connection.ideal),
      evidenceIds: ["need:connection"],
    },
    competence: {
      tension: clamp(Math.max(gap(ego.needs.growth.current, ego.needs.growth.ideal), goalGap(ego, "improvement"),
        Math.min(1, recentFailures.length / 3)), 0, 1),
      evidenceIds: ["need:growth", ...recentFailures.slice(-3).map((entry) => `behavior:${entry.id}`)],
    },
    curiosity: {
      tension: gap(ego.needs.growth.current, ego.needs.growth.ideal),
      evidenceIds: ["need:growth"],
    },
    honesty: {
      tension: clamp(Math.max(gap(ego.needs.security.current, ego.needs.security.ideal),
        recentFailures.length > 0 ? 0.6 : 0.2), 0, 1),
      evidenceIds: ["need:security", ...recentFailures.slice(-3).map((entry) => `behavior:${entry.id}`)],
    },
    continuity: {
      tension: clamp(Math.max(activeTasks.length > 0 ? 0.85 : 0, activeGoals.length > 0 ? 0.45 : 0), 0, 1),
      evidenceIds: [
        ...activeTasks.slice(0, 4).map((task) => `task:${task.id}`),
        ...activeGoals.slice(0, 4).map((goal) => `goal:${goal.id}`),
      ],
    },
    restraint: {
      tension: clamp(recentOutreach.length / 3, 0, 1),
      evidenceIds: recentOutreach.slice(-3).map((entry) => `behavior:${entry.id}`),
    },
  };
}

function findTendency(state: KarmaStateFile, key: string): LearnedTendency | undefined {
  return state.tendencies.find((item) => item.key === key);
}

function appraiseCandidate(
  state: KarmaStateFile,
  candidate: KarmaCandidate,
  archetype: KarmaArchetypeId,
): KarmaAppraisal {
  const key = conditionKey(candidate);
  const contributions: MotivationContribution[] = [];
  let delta = 0;
  const alignment = ACTION_DRIVES[candidate.actionType] ?? {};
  for (const drive of state.drives) {
    const coefficient = alignment[drive.id] ?? 0;
    if (coefficient === 0 || drive.tension === 0) continue;
    const value = drive.tension * coefficient * 4;
    delta += value;
    contributions.push({ source: drive.id, value, detail: `${drive.id} tension ${drive.tension.toFixed(2)}` });
  }
  const tendency = findTendency(state, key);
  if (archetype !== "none") {
    const bias = ARCHETYPE_ACTION_BIAS[archetype][candidate.actionType] ?? 0;
    if (bias !== 0) {
      // Matching lived experience gradually replaces the seed. The maximum
      // contribution is deliberately small and cannot satisfy adaptive's
      // grounded-learning admission rule by itself.
      const effectiveStrength = 0.5 / (1 + (tendency?.updates ?? 0) / 4);
      const value = bias * effectiveStrength * 4;
      delta += value;
      contributions.push({
        source: "value-archetype",
        value,
        detail: `${archetype} seed at ${effectiveStrength.toFixed(2)} effective strength`,
      });
    }
  }
  if (tendency && tendency.confidence > 0) {
    const value = tendency.weight * tendency.confidence * 8;
    delta += value;
    contributions.push({
      source: "learned-tendency",
      value,
      detail: `${tendency.updates} grounded outcome update(s)`,
    });
  }
  const motivationDelta = clamp(delta, -15, 15);
  return {
    candidateId: candidate.id,
    conditionKey: key,
    actionType: candidate.actionType,
    basePriority: candidate.basePriority,
    motivationDelta,
    shadowScore: candidate.basePriority + motivationDelta,
    contributions,
  };
}

function outcomeEffect(outcome: KarmaOutcomeInput["outcome"]): number {
  if (outcome === "success") return 1;
  if (outcome === "failure") return -1;
  return 0;
}

function learnedContribution(appraisal: KarmaAppraisal): number {
  return appraisal.contributions
    .filter((item) => item.source === "learned-tendency")
    .reduce((sum, item) => sum + item.value, 0);
}

function groundedAdaptiveUpdates(tendency: LearnedTendency): number {
  if (tendency.actionType !== "send-message" && tendency.actionType !== "proactive-check-in") {
    return tendency.updates;
  }
  return [...tendency.positiveEvidenceIds, ...tendency.negativeEvidenceIds]
    .filter((id) => id.startsWith("expression-feedback:"))
    .length;
}

function adaptiveChoice(
  state: KarmaStateFile,
  candidates: KarmaCandidate[],
  appraisals: KarmaAppraisal[],
  baseline: KarmaCandidate,
): { candidateId: string; applied: boolean; reason: string } {
  if (!baseline.adaptiveEligible) {
    return { candidateId: baseline.id, applied: false, reason: "baseline-protected" };
  }
  const eligibleIds = new Set(candidates.filter((item) => item.adaptiveEligible).map((item) => item.id));
  if (eligibleIds.size < 2) {
    return { candidateId: baseline.id, applied: false, reason: "insufficient-eligible-candidates" };
  }
  const ranked = appraisals
    .filter((item) => eligibleIds.has(item.candidateId))
    .sort((left, right) => right.shadowScore - left.shadowScore || right.basePriority - left.basePriority);
  const winner = ranked[0];
  if (!winner || winner.candidateId === baseline.id) {
    return { candidateId: baseline.id, applied: false, reason: "baseline-remains-best" };
  }
  const baselineAppraisal = appraisals.find((item) => item.candidateId === baseline.id)!;
  if (baseline.basePriority - winner.basePriority > ADAPTIVE_MAX_PRIORITY_GAP) {
    return { candidateId: baseline.id, applied: false, reason: "priority-gap-too-large" };
  }
  const relevant = [winner, baselineAppraisal]
    .map((item) => findTendency(state, item.conditionKey))
    .filter((item): item is LearnedTendency => Boolean(item));
  const matureEvidence = relevant.some((item) => groundedAdaptiveUpdates(item) >= ADAPTIVE_MIN_UPDATES
    && item.confidence >= ADAPTIVE_MIN_CONFIDENCE);
  if (!matureEvidence) {
    return { candidateId: baseline.id, applied: false, reason: "insufficient-grounded-evidence" };
  }
  const learnedAdvantage = learnedContribution(winner) - learnedContribution(baselineAppraisal);
  if (learnedAdvantage <= 0 || learnedAdvantage < baseline.basePriority - winner.basePriority) {
    return { candidateId: baseline.id, applied: false, reason: "learning-did-not-justify-change" };
  }
  return { candidateId: winner.candidateId, applied: true, reason: "grounded-tendency-rerank" };
}

export class KarmaEngine {
  readonly archetype: KarmaArchetypeId;

  constructor(
    readonly mode: Exclude<KarmaMode, "off">,
    readonly store: KarmaStore,
    options: KarmaEngineOptions = {},
  ) {
    this.archetype = options.archetype ?? "none";
  }

  async observeDecision(candidates: KarmaCandidate[], now = Date.now(), ego: EgoState): Promise<KarmaDecisionRecord | undefined> {
    const actual = candidates.find((candidate) => candidate.selected);
    if (!actual || candidates.length === 0) return undefined;
    let record: KarmaDecisionRecord | undefined;
    await this.store.update((state) => {
      const tensions = deriveDriveTensions(ego, now);
      for (const drive of state.drives) {
        drive.tension = tensions[drive.id].tension;
        drive.evidenceIds = tensions[drive.id].evidenceIds;
        drive.updatedAt = now;
      }
      const appraisals = candidates.map((candidate) => appraiseCandidate(state, candidate, this.archetype));
      const shadow = this.mode === "shadow" || this.mode === "adaptive"
        ? [...appraisals].sort((left, right) => right.shadowScore - left.shadowScore
          || right.basePriority - left.basePriority)[0]
        : undefined;
      const adaptive = this.mode === "adaptive"
        ? adaptiveChoice(state, candidates, appraisals, actual)
        : { candidateId: actual.id, applied: false, reason: "mode-does-not-apply" };
      record = {
        id: randomBytes(8).toString("hex"),
        timestamp: now,
        mode: this.mode,
        actualCandidateId: adaptive.candidateId,
        baselineCandidateId: actual.id,
        ...(shadow ? { shadowCandidateId: shadow.candidateId } : {}),
        changedChoice: this.mode === "adaptive"
          ? adaptive.applied
          : Boolean(shadow && shadow.candidateId !== actual.id),
        ...(this.mode === "adaptive" ? {
          adaptiveApplied: adaptive.applied,
          adaptiveReason: adaptive.reason,
        } : {}),
        ...(this.archetype !== "none" ? {
          valueArchetype: this.archetype,
          archetypeStrength: 0.5,
        } : {}),
        appraisals,
      };
      state.decisions.push(record);
    }, now);
    return record;
  }

  async recordOutcome(input: KarmaOutcomeInput): Promise<ExperienceEvent | undefined> {
    let event: ExperienceEvent | undefined;
    const observedAt = input.observedAt ?? Date.now();
    await this.store.update((state) => {
      const decision = state.decisions.find((item) => item.id === input.decisionId);
      const appraisal = decision?.appraisals.find((item) => item.candidateId === decision.actualCandidateId);
      if (!decision || !appraisal) return;
      const evidenceIds = [...new Set(input.evidenceIds.filter(Boolean))].slice(0, 12);
      const effect = outcomeEffect(input.outcome);
      event = {
        id: randomBytes(8).toString("hex"),
        decisionId: decision.id,
        conditionKey: appraisal.conditionKey,
        actionType: appraisal.actionType,
        outcome: input.outcome,
        effect,
        evidenceIds,
        observedAt,
      };
      state.experiences.push(event);
      // Unknown, no-progress, and unsupported observations remain auditable but
      // must not manufacture a behavioral tendency.
      if (effect === 0 || evidenceIds.length === 0) return;
      let tendency = findTendency(state, appraisal.conditionKey);
      if (!tendency) {
        tendency = {
          key: appraisal.conditionKey,
          condition: appraisal.conditionKey.split("|")[0],
          actionType: appraisal.actionType,
          weight: 0,
          confidence: 0,
          positiveEvidenceIds: [],
          negativeEvidenceIds: [],
          seenEvidenceIds: [],
          updates: 0,
          lastUpdatedAt: observedAt,
        };
        state.tendencies.push(tendency);
      }
      const seenEvidenceIds = tendency.seenEvidenceIds
        ?? [...tendency.positiveEvidenceIds, ...tendency.negativeEvidenceIds];
      const newEvidence = evidenceIds.filter((id) => !seenEvidenceIds.includes(id));
      if (newEvidence.length === 0) return;
      const drivePlasticity = state.drives
        .filter((drive) => (ACTION_DRIVES[appraisal.actionType]?.[drive.id] ?? 0) !== 0)
        .reduce((sum, drive, _, list) => sum + drive.plasticity / list.length, 0) || 0.1;
      tendency.weight = clamp(tendency.weight + effect * drivePlasticity, -1, 1);
      tendency.updates += 1;
      tendency.confidence = clamp(1 - Math.exp(-tendency.updates / 3), 0, 1);
      tendency.lastUpdatedAt = observedAt;
      const target = effect > 0 ? tendency.positiveEvidenceIds : tendency.negativeEvidenceIds;
      target.push(...newEvidence);
      if (target.length > 20) target.splice(0, target.length - 20);
      tendency.seenEvidenceIds = [...new Set([...seenEvidenceIds, ...newEvidence])].slice(-200);
    }, observedAt);
    return event;
  }
}
