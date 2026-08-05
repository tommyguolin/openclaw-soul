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
  scenario: "accelerated-plasticity";
  virtualDays: number;
  virtualDecisions: number;
  passed: boolean;
  checks: KarmaSimulationCheck[];
  checkpoints: Record<string, unknown>;
  summary: KarmaLabSummary;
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
