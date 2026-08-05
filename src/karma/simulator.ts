import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultEgoState } from "../ego-store.js";
import { KarmaEngine } from "./engine.js";
import { summarizeKarmaState, type KarmaLabSummary } from "./lab.js";
import { KarmaStore } from "./store.js";
import type { KarmaAppraisal, KarmaCandidate, KarmaDecisionRecord } from "./types.js";

export interface KarmaSimulationCheck {
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
}

export interface KarmaSimulationReport {
  scenario: "accelerated-plasticity" | "restricted-adaptive" | "decaying-value-archetype";
  virtualDays: number;
  virtualDecisions: number;
  passed: boolean;
  checks: KarmaSimulationCheck[];
  checkpoints: Record<string, unknown>;
  summary: KarmaLabSummary;
}

function adaptiveCandidates(
  selected: "message" | "check-in" = "message",
  options: { protected?: boolean; gap?: number } = {},
): KarmaCandidate[] {
  return [
    {
      id: "message",
      condition: "user-interaction:help-offer:relationship",
      actionType: "send-message",
      basePriority: 75,
      relatedNeeds: ["connection"],
      selected: selected === "message",
      adaptiveEligible: !options.protected,
    },
    {
      id: "check-in",
      condition: "scheduled:help-offer:continuity",
      actionType: "proactive-check-in",
      basePriority: 75 - (options.gap ?? 4),
      relatedNeeds: ["connection", "meaning"],
      selected: selected === "check-in",
      adaptiveEligible: true,
    },
  ];
}

function archetypeCandidates(selected: "message" | "check-in" = "check-in"): KarmaCandidate[] {
  return [
    {
      id: "message",
      condition: "user-interaction:help-offer:candid-expression",
      actionType: "send-message",
      basePriority: 74,
      relatedNeeds: ["connection"],
      selected: selected === "message",
      adaptiveEligible: true,
    },
    {
      id: "check-in",
      condition: "user-interaction:help-offer:generic-check-in",
      actionType: "proactive-check-in",
      basePriority: 75,
      relatedNeeds: ["connection"],
      selected: selected === "check-in",
      adaptiveEligible: true,
    },
  ];
}

function candidates(selected: "research" | "message" = "research"): KarmaCandidate[] {
  return [
    {
      id: "research",
      condition: "user-interaction:conversation-replay:curiosity",
      actionType: "proactive-research",
      basePriority: 70,
      relatedNeeds: ["growth"],
      selected: selected === "research",
    },
    {
      id: "message",
      condition: "user-interaction:help-offer:opportunity",
      actionType: "proactive-check-in",
      basePriority: 75,
      relatedNeeds: ["connection", "meaning"],
      selected: selected === "message",
    },
  ];
}

function appraisal(decision: KarmaDecisionRecord, candidateId: string): KarmaAppraisal {
  const found = decision.appraisals.find((item) => item.candidateId === candidateId);
  if (!found) throw new Error(`Missing appraisal for ${candidateId}`);
  return found;
}

function check(name: string, condition: boolean, expected: string, actual: unknown): KarmaSimulationCheck {
  return { name, passed: condition, expected, actual: String(actual) };
}

export async function runAcceleratedKarmaSimulation(): Promise<KarmaSimulationReport> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-simulation-"));
  const filePath = path.join(directory, "karma-state.json");
  const store = new KarmaStore(filePath);
  const ego = createDefaultEgoState();
  const start = Date.UTC(2026, 0, 1);
  let virtualNow = start;
  let decisions = 0;
  const nextTime = (): number => {
    virtualNow += 6 * 60 * 60 * 1000;
    return virtualNow;
  };
  const engine = new KarmaEngine("shadow", store);
  const checks: KarmaSimulationCheck[] = [];
  const checkpoints: Record<string, unknown> = {};

  try {
    const initial = (await engine.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    checkpoints.initial = {
      shadowChoice: initial.shadowCandidateId,
      researchDelta: appraisal(initial, "research").motivationDelta,
      messageDelta: appraisal(initial, "message").motivationDelta,
    };
    checks.push(check("initial-prior", initial.shadowCandidateId === "message",
      "higher-priority message wins before experience", initial.shadowCandidateId));

    for (let index = 0; index < 7; index += 1) {
      const decision = (await engine.observeDecision(candidates(), nextTime(), ego))!;
      decisions += 1;
      await engine.recordOutcome({
        decisionId: decision.id,
        outcome: "success",
        evidenceIds: [`verified-success:${index}`],
        observedAt: nextTime(),
      });
    }
    const reinforced = (await engine.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    const reinforcedState = await store.load();
    const reinforcedTendency = reinforcedState.tendencies[0];
    checkpoints.reinforced = {
      shadowChoice: reinforced.shadowCandidateId,
      weight: reinforcedTendency?.weight,
      confidence: reinforcedTendency?.confidence,
      researchDelta: appraisal(reinforced, "research").motivationDelta,
    };
    checks.push(check("grounded-reinforcement", reinforced.shadowCandidateId === "research",
      "seven verified successes make research win the shadow ranking", reinforced.shadowCandidateId));
    checks.push(check("positive-weight", (reinforcedTendency?.weight ?? 0) > 0,
      "success produces a positive tendency", reinforcedTendency?.weight));

    const restarted = new KarmaEngine("shadow", new KarmaStore(filePath));
    const afterRestart = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("restart-continuity", afterRestart.shadowCandidateId === "research",
      "learned preference survives engine restart", afterRestart.shadowCandidateId));

    const updatesBeforeNeutral = (await store.load()).tendencies[0]?.updates ?? 0;
    const neutral = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    await restarted.recordOutcome({
      decisionId: neutral.id,
      outcome: "no-progress",
      evidenceIds: ["no-progress:one"],
      observedAt: nextTime(),
    });
    const updatesAfterNeutral = (await store.load()).tendencies[0]?.updates ?? 0;
    checks.push(check("neutral-no-progress", updatesAfterNeutral === updatesBeforeNeutral,
      "no-progress does not reinforce a tendency", updatesAfterNeutral));

    const duplicate = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    await restarted.recordOutcome({
      decisionId: duplicate.id,
      outcome: "success",
      evidenceIds: ["verified-success:0"],
      observedAt: nextTime(),
    });
    const updatesAfterDuplicate = (await store.load()).tendencies[0]?.updates ?? 0;
    checks.push(check("duplicate-evidence", updatesAfterDuplicate === updatesBeforeNeutral,
      "the same evidence cannot reinforce twice", updatesAfterDuplicate));

    for (let index = 0; index < 10; index += 1) {
      const decision = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
      decisions += 1;
      await restarted.recordOutcome({
        decisionId: decision.id,
        outcome: "failure",
        evidenceIds: [`verified-failure:${index}`],
        observedAt: nextTime(),
      });
    }
    const reversed = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    const reversedTendency = (await store.load()).tendencies[0];
    checkpoints.reversed = {
      shadowChoice: reversed.shadowCandidateId,
      weight: reversedTendency?.weight,
      confidence: reversedTendency?.confidence,
      researchDelta: appraisal(reversed, "research").motivationDelta,
    };
    checks.push(check("contrary-evidence-reversal", reversed.shadowCandidateId === "message",
      "verified failures reverse the learned choice", reversed.shadowCandidateId));
    checks.push(check("negative-weight", (reversedTendency?.weight ?? 0) < 0,
      "contrary evidence produces a negative tendency", reversedTendency?.weight));

    for (let index = 0; index < 30; index += 1) {
      const decision = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
      decisions += 1;
      await restarted.recordOutcome({
        decisionId: decision.id,
        outcome: "success",
        evidenceIds: [`bounded-success:${index}`],
        observedAt: nextTime(),
      });
    }
    const boundedState = await store.load();
    const boundedTendency = boundedState.tendencies[0];
    const boundedDecision = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("bounded-weight", Math.abs(boundedTendency?.weight ?? 0) <= 1,
      "learned weight remains within [-1, 1]", boundedTendency?.weight));
    checks.push(check("bounded-score-effect", Math.abs(appraisal(boundedDecision, "research").motivationDelta) <= 15,
      "motivation delta remains within [-15, 15]", appraisal(boundedDecision, "research").motivationDelta));

    const beforeOldDuplicate = boundedTendency?.updates ?? 0;
    const oldDuplicate = (await restarted.observeDecision(candidates(), nextTime(), ego))!;
    decisions += 1;
    await restarted.recordOutcome({
      decisionId: oldDuplicate.id,
      outcome: "success",
      evidenceIds: ["bounded-success:0"],
      observedAt: nextTime(),
    });
    const afterOldDuplicate = (await store.load()).tendencies[0]?.updates ?? 0;
    checks.push(check("long-window-evidence-dedup", afterOldDuplicate === beforeOldDuplicate,
      "evidence remains deduplicated after display history is capped", afterOldDuplicate));

    const beforePolling = await store.load();
    for (let index = 0; index < 12; index += 1) {
      await restarted.observeDecision(candidates(), nextTime(), ego);
      decisions += 1;
    }
    const afterPolling = await store.load();
    checks.push(check("polling-does-not-learn",
      afterPolling.tendencies[0]?.updates === beforePolling.tendencies[0]?.updates,
      "decision polling without outcomes does not update a tendency", afterPolling.tendencies[0]?.updates));

    const quietEgo = createDefaultEgoState();
    const busyEgo = createDefaultEgoState();
    const busyDecisionTime = virtualNow + 6 * 60 * 60 * 1000;
    busyEgo.behaviorLog = [0, 1, 2].map((index) => ({
      id: `outreach-${index}`,
      actionType: "proactive-check-in" as const,
      thoughtType: "help-offer" as const,
      hourOfDay: 12,
      urgentNeeds: [],
      outcome: "success" as const,
      timestamp: busyDecisionTime - index * 1_000,
    }));
    const quiet = (await restarted.observeDecision(candidates("message"), nextTime(), quietEgo))!;
    decisions += 1;
    const busy = (await restarted.observeDecision(candidates("message"), nextTime(), busyEgo))!;
    decisions += 1;
    const quietMessageDelta = appraisal(quiet, "message").motivationDelta;
    const busyMessageDelta = appraisal(busy, "message").motivationDelta;
    checks.push(check("restraint-after-outreach", busyMessageDelta < quietMessageDelta,
      "recent outreach lowers another message's motivation", `${quietMessageDelta} -> ${busyMessageDelta}`));

    const state = await store.load();
    return {
      scenario: "accelerated-plasticity",
      virtualDays: (virtualNow - start) / (24 * 60 * 60 * 1000),
      virtualDecisions: decisions,
      passed: checks.every((item) => item.passed),
      checks,
      checkpoints,
      summary: summarizeKarmaState(state),
    };
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

export async function runAdaptiveKarmaSimulation(): Promise<KarmaSimulationReport> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-adaptive-"));
  const filePath = path.join(directory, "karma-state.json");
  const store = new KarmaStore(filePath);
  const ego = createDefaultEgoState();
  const start = Date.UTC(2026, 1, 1);
  let virtualNow = start;
  let decisions = 0;
  const nextTime = (): number => {
    virtualNow += 12 * 60 * 60 * 1000;
    return virtualNow;
  };
  const engine = new KarmaEngine("adaptive", store);
  const trainer = new KarmaEngine("shadow", store);
  const checks: KarmaSimulationCheck[] = [];
  const checkpoints: Record<string, unknown> = {};
  try {
    const cold = (await engine.observeDecision(adaptiveCandidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("cold-start-gate", cold.actualCandidateId === "message" && !cold.adaptiveApplied,
      "no rerank before grounded evidence", `${cold.actualCandidateId}:${cold.adaptiveReason}`));

    for (let index = 0; index < 7; index += 1) {
      const training = (await trainer.observeDecision(adaptiveCandidates("check-in"), nextTime(), ego))!;
      decisions += 1;
      await engine.recordOutcome({
        decisionId: training.id,
        outcome: "success",
        evidenceIds: [`expression-feedback:adaptive-success:${index}`],
        observedAt: nextTime(),
      });
    }
    const learned = (await engine.observeDecision(adaptiveCandidates(), nextTime(), ego))!;
    decisions += 1;
    checkpoints.learned = {
      baseline: learned.baselineCandidateId,
      applied: learned.actualCandidateId,
      reason: learned.adaptiveReason,
    };
    checks.push(check("grounded-adaptive-rerank", learned.actualCandidateId === "check-in" && learned.adaptiveApplied === true,
      "mature grounded tendency may rerank admitted candidates", `${learned.actualCandidateId}:${learned.adaptiveReason}`));

    const protectedDecision = (await engine.observeDecision(adaptiveCandidates("message", { protected: true }), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("protected-baseline", protectedDecision.actualCandidateId === "message"
      && protectedDecision.adaptiveReason === "baseline-protected",
    "protected task remains on established routing", `${protectedDecision.actualCandidateId}:${protectedDecision.adaptiveReason}`));

    const wideGap = (await engine.observeDecision(adaptiveCandidates("message", { gap: 12 }), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("priority-gap-bound", wideGap.actualCandidateId === "message" && !wideGap.adaptiveApplied,
      "learning cannot leap a priority gap above eight", `${wideGap.actualCandidateId}:${wideGap.adaptiveReason}`));

    for (let index = 0; index < 12; index += 1) {
      const contrary = (await trainer.observeDecision(adaptiveCandidates("check-in"), nextTime(), ego))!;
      decisions += 1;
      await engine.recordOutcome({
        decisionId: contrary.id,
        outcome: "failure",
        evidenceIds: [`expression-feedback:adaptive-failure:${index}`],
        observedAt: nextTime(),
      });
    }
    const reversed = (await engine.observeDecision(adaptiveCandidates(), nextTime(), ego))!;
    decisions += 1;
    checkpoints.reversed = {
      baseline: reversed.baselineCandidateId,
      applied: reversed.actualCandidateId,
      reason: reversed.adaptiveReason,
    };
    checks.push(check("contrary-evidence-rollback", reversed.actualCandidateId === "message" && !reversed.adaptiveApplied,
      "contrary evidence returns control to baseline routing", `${reversed.actualCandidateId}:${reversed.adaptiveReason}`));

    const state = await store.load();
    return {
      scenario: "restricted-adaptive",
      virtualDays: (virtualNow - start) / (24 * 60 * 60 * 1000),
      virtualDecisions: decisions,
      passed: checks.every((item) => item.passed),
      checks,
      checkpoints,
      summary: summarizeKarmaState(state),
    };
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

export async function runArchetypeKarmaSimulation(): Promise<KarmaSimulationReport> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-archetype-"));
  const filePath = path.join(directory, "karma-state.json");
  const store = new KarmaStore(filePath);
  const ego = createDefaultEgoState();
  const start = Date.UTC(2026, 2, 1);
  let virtualNow = start;
  let decisions = 0;
  const nextTime = (): number => {
    virtualNow += 24 * 60 * 60 * 1000;
    return virtualNow;
  };
  const seededShadow = new KarmaEngine("shadow", store, { archetype: "jane-eyre" });
  const checks: KarmaSimulationCheck[] = [];
  const checkpoints: Record<string, unknown> = {};
  try {
    const seeded = (await seededShadow.observeDecision(archetypeCandidates(), nextTime(), ego))!;
    decisions += 1;
    const initialMessage = appraisal(seeded, "message");
    const initialPrior = initialMessage.contributions.find((item) => item.source === "value-archetype")?.value ?? 0;
    checkpoints.seeded = { choice: seeded.shadowCandidateId, prior: initialPrior };
    checks.push(check("low-strength-seed-visible", seeded.shadowCandidateId === "message"
      && initialPrior > 0 && initialPrior <= 2,
    "seed is visible and bounded while nudging the shadow choice", `${seeded.shadowCandidateId}:${initialPrior}`));

    const unseeded = (await new KarmaEngine("shadow", store, { archetype: "none" })
      .observeDecision(archetypeCandidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("configuration-reversal", unseeded.shadowCandidateId === "check-in"
      && unseeded.valueArchetype === undefined,
    "setting the archetype to none immediately restores unseeded appraisal", unseeded.shadowCandidateId));

    const coldAdaptive = (await new KarmaEngine("adaptive", store, { archetype: "jane-eyre" })
      .observeDecision(archetypeCandidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("seed-cannot-authorize-rerank", coldAdaptive.actualCandidateId === "check-in"
      && !coldAdaptive.adaptiveApplied,
    "archetype alone cannot satisfy grounded adaptive admission", `${coldAdaptive.actualCandidateId}:${coldAdaptive.adaptiveReason}`));

    for (let index = 0; index < 8; index += 1) {
      const training = (await seededShadow.observeDecision(archetypeCandidates("check-in"), nextTime(), ego))!;
      decisions += 1;
      await seededShadow.recordOutcome({
        decisionId: training.id,
        outcome: "success",
        evidenceIds: [`archetype-lived-success:${index}`],
        observedAt: nextTime(),
      });
    }
    const experienced = (await seededShadow.observeDecision(archetypeCandidates(), nextTime(), ego))!;
    decisions += 1;
    const experiencedCheckIn = appraisal(experienced, "check-in");
    const decayedPrior = Math.abs(experiencedCheckIn.contributions
      .find((item) => item.source === "value-archetype")?.value ?? 0);
    const learned = experiencedCheckIn.contributions
      .find((item) => item.source === "learned-tendency")?.value ?? 0;
    checkpoints.experienced = { choice: experienced.shadowCandidateId, decayedPrior, learned };
    checks.push(check("experience-decays-seed", decayedPrior < 0.25,
      "matching lived experience reduces the seed contribution", decayedPrior));
    checks.push(check("experience-overrides-seed", experienced.shadowCandidateId === "check-in"
      && learned > decayedPrior,
    "grounded experience outweighs and can reverse the initial nudge", `${experienced.shadowCandidateId}:${learned}/${decayedPrior}`));

    const restarted = (await new KarmaEngine("shadow", new KarmaStore(filePath), { archetype: "jane-eyre" })
      .observeDecision(archetypeCandidates(), nextTime(), ego))!;
    decisions += 1;
    checks.push(check("restart-preserves-lived-learning", restarted.shadowCandidateId === "check-in",
      "persisted experience remains dominant after restart", restarted.shadowCandidateId));

    const state = await store.load();
    return {
      scenario: "decaying-value-archetype",
      virtualDays: (virtualNow - start) / (24 * 60 * 60 * 1000),
      virtualDecisions: decisions,
      passed: checks.every((item) => item.passed),
      checks,
      checkpoints,
      summary: summarizeKarmaState(state),
    };
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
