import type { KarmaStateFile, LearnedTendency } from "./types.js";

export interface KarmaLabSummary {
  decisions: number;
  shadowDecisions: number;
  disagreements: number;
  disagreementRate: number;
  adaptiveDecisions: number;
  adaptiveApplications: number;
  actionTransitions: number;
  capabilityChanges: number;
  experiences: number;
  successes: number;
  failures: number;
  neutralOutcomes: number;
  groundedOutcomeRate: number;
  tendencies: number;
  positiveTendencies: number;
  negativeTendencies: number;
  strongestTendencies: LearnedTendency[];
}

export function summarizeKarmaState(state: KarmaStateFile): KarmaLabSummary {
  const shadow = state.decisions.filter((decision) => decision.shadowCandidateId);
  const disagreements = shadow.filter((decision) => decision.changedChoice).length;
  const successes = state.experiences.filter((event) => event.outcome === "success").length;
  const failures = state.experiences.filter((event) => event.outcome === "failure").length;
  const neutralOutcomes = state.experiences.length - successes - failures;
  const grounded = state.experiences.filter((event) => event.evidenceIds.length > 0
    && (event.outcome === "success" || event.outcome === "failure")).length;
  return {
    decisions: state.decisions.length,
    shadowDecisions: shadow.length,
    disagreements,
    disagreementRate: shadow.length > 0 ? disagreements / shadow.length : 0,
    adaptiveDecisions: state.decisions.filter((decision) => decision.mode === "adaptive").length,
    adaptiveApplications: state.decisions.filter((decision) => decision.adaptiveApplied).length,
    actionTransitions: state.actionTransitions.length,
    capabilityChanges: state.actionTransitions.filter((transition) => transition.kind === "capability-change").length,
    experiences: state.experiences.length,
    successes,
    failures,
    neutralOutcomes,
    groundedOutcomeRate: state.experiences.length > 0 ? grounded / state.experiences.length : 0,
    tendencies: state.tendencies.length,
    positiveTendencies: state.tendencies.filter((item) => item.weight > 0).length,
    negativeTendencies: state.tendencies.filter((item) => item.weight < 0).length,
    strongestTendencies: [...state.tendencies]
      .sort((left, right) => Math.abs(right.weight * right.confidence) - Math.abs(left.weight * left.confidence))
      .slice(0, 10),
  };
}
