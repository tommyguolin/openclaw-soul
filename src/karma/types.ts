import type { ActionType } from "../types.js";

export type KarmaMode = "off" | "observe" | "shadow" | "adaptive";

export type DriveId = "care" | "competence" | "curiosity" | "honesty" | "continuity" | "restraint";

export interface DriveState {
  id: DriveId;
  tension: number;
  plasticity: number;
  updatedAt: number;
  evidenceIds: string[];
}

export interface LearnedTendency {
  key: string;
  condition: string;
  actionType: ActionType;
  weight: number;
  confidence: number;
  positiveEvidenceIds: string[];
  negativeEvidenceIds: string[];
  /** Larger deduplication window, separate from the small human-readable evidence excerpts. */
  seenEvidenceIds?: string[];
  updates: number;
  lastUpdatedAt: number;
}

export interface KarmaCandidate {
  id: string;
  condition: string;
  actionType: ActionType;
  basePriority: number;
  relatedNeeds: string[];
  selected?: boolean;
  /** Explicit admission bit. Adaptive mode treats an omitted value as protected. */
  adaptiveEligible?: boolean;
}

export interface MotivationContribution {
  source: DriveId | "learned-tendency";
  value: number;
  detail: string;
}

export interface KarmaAppraisal {
  candidateId: string;
  conditionKey: string;
  actionType: ActionType;
  basePriority: number;
  motivationDelta: number;
  shadowScore: number;
  contributions: MotivationContribution[];
}

export interface KarmaDecisionRecord {
  id: string;
  timestamp: number;
  mode: Exclude<KarmaMode, "off">;
  actualCandidateId: string;
  /** Choice made by the established router before Karma was consulted. */
  baselineCandidateId?: string;
  shadowCandidateId?: string;
  changedChoice: boolean;
  adaptiveApplied?: boolean;
  adaptiveReason?: string;
  appraisals: KarmaAppraisal[];
}

export type KarmaActionTransitionKind = "semantic-reroute" | "capability-change";

export interface KarmaActionTransition {
  id: string;
  decisionId: string;
  plannedAction: ActionType;
  actualAction: ActionType;
  kind: KarmaActionTransitionKind;
  evidenceIds: string[];
  observedAt: number;
}

export type ExperienceOutcome = "success" | "failure" | "no-progress" | "unknown";

export interface ExperienceEvent {
  id: string;
  decisionId: string;
  conditionKey: string;
  actionType: ActionType;
  outcome: ExperienceOutcome;
  effect: number;
  evidenceIds: string[];
  observedAt: number;
}

export interface KarmaStateFile {
  version: 1;
  updatedAt: number;
  drives: DriveState[];
  tendencies: LearnedTendency[];
  decisions: KarmaDecisionRecord[];
  actionTransitions: KarmaActionTransition[];
  experiences: ExperienceEvent[];
}

export interface KarmaActionTransitionInput {
  decisionId: string;
  plannedAction: ActionType;
  actualAction: ActionType;
  kind: KarmaActionTransitionKind;
  evidenceIds: string[];
  observedAt?: number;
}

export interface KarmaOutcomeInput {
  decisionId: string;
  outcome: ExperienceOutcome;
  evidenceIds: string[];
  observedAt?: number;
}
