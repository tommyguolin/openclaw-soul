import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultEgoState } from "../src/ego-store.js";
import { KarmaEngine } from "../src/karma/engine.js";
import { summarizeKarmaState } from "../src/karma/lab.js";
import { KarmaStore } from "../src/karma/store.js";
import {
  runAcceleratedKarmaSimulation,
  runAdaptiveKarmaSimulation,
} from "../src/karma/simulator.js";
import type { KarmaCandidate } from "../src/karma/types.js";
import { ThoughtService } from "../src/thought-service.js";
import { ExpressionStore } from "../src/expression/store.js";
import { isLLMErrorContent } from "../src/llm-errors.js";
import type { EgoState, Thought } from "../src/types.js";

async function fixture(mode: "observe" | "shadow" = "shadow") {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-"));
  const store = new KarmaStore(path.join(directory, "karma-state.json"));
  return { directory, store, engine: new KarmaEngine(mode, store), ego: createDefaultEgoState() };
}

function candidates(selected = "research"): KarmaCandidate[] {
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
      basePriority: 71,
      relatedNeeds: ["connection", "meaning"],
      selected: selected === "message",
    },
  ];
}

test("observe records the actual choice without claiming a counterfactual choice", async () => {
  const { directory, engine, store, ego } = await fixture("observe");
  try {
    const decision = await engine.observeDecision(candidates("message"), 1_000, ego);
    assert.equal(decision?.actualCandidateId, "message");
    assert.equal(decision?.shadowCandidateId, undefined);
    assert.equal(decision?.changedChoice, false);
    const persisted = await store.load();
    assert.equal(persisted.decisions.length, 1);
    assert.equal(persisted.tendencies.length, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("shadow computes an auditable ranking but leaves the actual choice unchanged", async () => {
  const { directory, engine, ego } = await fixture();
  try {
    const decision = await engine.observeDecision(candidates("message"), 2_000, ego);
    assert.equal(decision?.actualCandidateId, "message");
    assert.ok(decision?.shadowCandidateId);
    assert.equal(decision?.appraisals.length, 2);
    assert.ok(decision?.appraisals.every((item) => Number.isFinite(item.shadowScore)));
    assert.equal(candidates("message").find((item) => item.selected)?.id, "message");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("distinct grounded success changes future motivation and survives restart", async () => {
  const { directory, engine, store, ego } = await fixture();
  try {
    const before = await engine.observeDecision(candidates(), 3_000, ego);
    const beforeDelta = before!.appraisals.find((item) => item.candidateId === "research")!.motivationDelta;
    for (let index = 0; index < 5; index += 1) {
      const decision = await engine.observeDecision(candidates(), 4_000 + index, ego);
      await engine.recordOutcome({
        decisionId: decision!.id,
        outcome: "success",
        evidenceIds: [`tool-result:${index}`],
        observedAt: 5_000 + index,
      });
    }
    const restarted = new KarmaEngine("shadow", new KarmaStore(store.filePath));
    const after = await restarted.observeDecision(candidates(), 6_000, ego);
    const afterDelta = after!.appraisals.find((item) => item.candidateId === "research")!.motivationDelta;
    assert.ok(afterDelta > beforeDelta);
    const persisted = await store.load();
    assert.equal(persisted.tendencies[0]?.updates, 5);
    assert.equal(persisted.tendencies[0]?.positiveEvidenceIds.length, 5);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("failure can reverse a learned tendency while no-progress and duplicate evidence stay neutral", async () => {
  const { directory, engine, store, ego } = await fixture();
  try {
    const successful = await engine.observeDecision(candidates(), 7_000, ego);
    await engine.recordOutcome({ decisionId: successful!.id, outcome: "success", evidenceIds: ["result:one"], observedAt: 7_001 });
    const afterSuccess = (await store.load()).tendencies[0];
    assert.ok(afterSuccess.weight > 0);

    const noProgress = await engine.observeDecision(candidates(), 8_000, ego);
    await engine.recordOutcome({ decisionId: noProgress!.id, outcome: "no-progress", evidenceIds: ["result:noop"], observedAt: 8_001 });
    assert.equal((await store.load()).tendencies[0].updates, 1);

    const duplicate = await engine.observeDecision(candidates(), 9_000, ego);
    await engine.recordOutcome({ decisionId: duplicate!.id, outcome: "success", evidenceIds: ["result:one"], observedAt: 9_001 });
    assert.equal((await store.load()).tendencies[0].updates, 1);

    for (let index = 0; index < 3; index += 1) {
      const failed = await engine.observeDecision(candidates(), 10_000 + index, ego);
      await engine.recordOutcome({
        decisionId: failed!.id,
        outcome: "failure",
        evidenceIds: [`error:${index}`],
        observedAt: 11_000 + index,
      });
    }
    const reversed = (await store.load()).tendencies[0];
    assert.ok(reversed.weight < 0);
    assert.equal(reversed.negativeEvidenceIds.length, 3);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("repeated polling does not manufacture drive tension or learning", async () => {
  const { directory, engine, store, ego } = await fixture();
  try {
    await engine.observeDecision(candidates(), 12_000, ego);
    const first = await store.load();
    await engine.observeDecision(candidates(), 13_000, ego);
    const second = await store.load();
    assert.deepEqual(second.drives.map((drive) => drive.tension), first.drives.map((drive) => drive.tension));
    assert.equal(second.tendencies.length, 0);
    assert.equal(second.experiences.length, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("Karma Lab reports disagreement and outcome coverage without mutating state", async () => {
  const { directory, engine, store, ego } = await fixture();
  try {
    const decision = await engine.observeDecision(candidates("message"), 14_000, ego);
    await engine.recordOutcome({
      decisionId: decision!.id,
      outcome: "success",
      evidenceIds: ["verified:one"],
      observedAt: 14_001,
    });
    const state = await store.load();
    const before = JSON.stringify(state);
    const summary = summarizeKarmaState(state);
    assert.equal(summary.decisions, 1);
    assert.equal(summary.shadowDecisions, 1);
    assert.equal(summary.experiences, 1);
    assert.equal(summary.groundedOutcomeRate, 1);
    assert.equal(summary.positiveTendencies, 1);
    assert.equal(JSON.stringify(state), before);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("action routing transitions remain auditable without creating false outcome credit", async () => {
  const { directory, engine, store, ego } = await fixture("shadow");
  try {
    const decision = await engine.observeDecision(candidates("research"), 15_000, ego);
    const transition = await engine.recordActionTransition({
      decisionId: decision!.id,
      plannedAction: "search-web",
      actualAction: "analyze-problem",
      kind: "semantic-reroute",
      evidenceIds: ["thought:routing"],
      observedAt: 15_001,
    });
    assert.equal(transition?.plannedAction, "search-web");
    assert.equal(transition?.actualAction, "analyze-problem");
    const state = await store.load();
    assert.equal(state.actionTransitions.length, 1);
    assert.equal(state.experiences.length, 0);
    assert.equal(state.tendencies.length, 0);
    const summary = summarizeKarmaState(state);
    assert.equal(summary.actionTransitions, 1);
    assert.equal(summary.capabilityChanges, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("ThoughtService shadow glue records the executed action without changing the selected opportunity", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-service-"));
  try {
    const egoPath = path.join(directory, "ego.json");
    const service = new ThoughtService({ storePath: egoPath, karmaMode: "shadow" });
    const ego = createDefaultEgoState();
    const opportunities = [
      {
        type: "conversation-replay", trigger: "curiosity", source: "user-interaction",
        triggerDetail: "Investigate a recurring timeout", priority: 70, relatedNeeds: ["growth"],
        motivation: "Investigate", suggestedAction: "proactive-research",
      },
      {
        type: "help-offer", trigger: "opportunity", source: "user-interaction",
        triggerDetail: "Share a useful update", priority: 72, relatedNeeds: ["connection"],
        motivation: "Share", suggestedAction: "proactive-check-in",
      },
    ] as any[];
    const thought: Thought = {
      id: "karma-service-thought", type: "conversation-replay", content: "Investigate the timeout",
      trigger: "curiosity", source: "user-interaction", triggerDetail: "timeout", motivation: "investigate",
      targetMetrics: [], priority: 70, createdAt: 1, expiresAt: 2, executed: false,
      relatedNeeds: ["growth"], actionType: "proactive-research",
    };
    const internals = service as unknown as {
      observeKarmaSelection(opportunities: any[], selected: any, thought: Thought, ego: EgoState): Promise<void>;
      recordKarmaOutcome(thought: Thought, result: any, expressionProposalId?: string): Promise<void>;
    };
    await internals.observeKarmaSelection(opportunities, opportunities[0], thought, ego);
    assert.equal(typeof thought.actionParams?.karmaDecisionId, "string");
    assert.equal(opportunities[0].suggestedAction, "proactive-research");
    await internals.recordKarmaOutcome(thought, {
      result: { type: "proactive-research", success: true, result: "verified finding" },
      metricsChanged: [{ need: "growth", delta: 1, reason: "verified research" }],
      behaviorEntryId: "behavior-one",
    });
    const state = await new KarmaStore(path.join(directory, "karma-state.json")).load();
    assert.equal(state.decisions.length, 1);
    assert.equal(state.experiences[0]?.outcome, "success");
    assert.equal(state.tendencies[0]?.actionType, "proactive-research");
    assert.ok(state.experiences[0]?.evidenceIds.includes("behavior:behavior-one"));
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("ThoughtService never manufactures a post-hoc adaptive decision after generation", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-adaptive-service-"));
  try {
    const egoPath = path.join(directory, "ego.json");
    const service = new ThoughtService({ storePath: egoPath, karmaMode: "adaptive" });
    const opportunity = {
      type: "help-offer", trigger: "opportunity", source: "user-interaction",
      triggerDetail: "Offer direct help", priority: 72, relatedNeeds: ["connection"],
      motivation: "Help", suggestedAction: "send-message",
    } as any;
    const thought: Thought = {
      id: "post-hoc-adaptive", type: "help-offer", content: "A generated action changed shape",
      trigger: "opportunity", source: "user-interaction", triggerDetail: "help", motivation: "help",
      targetMetrics: [], priority: 72, createdAt: 1, expiresAt: 2, executed: false,
      relatedNeeds: ["connection"], actionType: "proactive-check-in",
    };
    const internals = service as unknown as {
      observeKarmaSelection(opportunities: any[], selected: any, thought: Thought, ego: EgoState): Promise<void>;
    };
    await internals.observeKarmaSelection([opportunity], opportunity, thought, createDefaultEgoState());
    const state = await new KarmaStore(path.join(directory, "karma-state.json")).load();
    assert.equal(state.decisions.length, 0);
    assert.equal(thought.actionParams?.karmaDecisionId, undefined);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("delivered outreach stays neutral until explicit expression feedback reaches Karma", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-feedback-"));
  try {
    const egoPath = path.join(directory, "ego.json");
    const service = new ThoughtService({
      storePath: egoPath, karmaMode: "shadow", cognitionMode: "primary", expressionPolicy: "adaptive",
    });
    const ego = createDefaultEgoState();
    const opportunity = {
      type: "help-offer", trigger: "need", source: "scheduled", triggerDetail: "Offer useful help",
      priority: 75, relatedNeeds: ["connection", "meaning"], motivation: "Help",
      suggestedAction: "proactive-check-in",
    } as any;
    const thought: Thought = {
      id: "feedback-gated-thought", type: "help-offer", content: "Here is a concrete suggestion.",
      trigger: "need", source: "scheduled", triggerDetail: "help", motivation: "help",
      targetMetrics: [], priority: 75, createdAt: 1, expiresAt: 2, executed: false,
      relatedNeeds: ["connection", "meaning"], actionType: "proactive-check-in",
    };
    const internals = service as unknown as {
      observeKarmaSelection(items: any[], selected: any, thought: Thought, ego: EgoState): Promise<void>;
      recordExpressionOutcome(thought: Thought, result: any): Promise<string | undefined>;
      recordKarmaOutcome(thought: Thought, result: any, expressionProposalId?: string): Promise<void>;
      recordKarmaExpressionFeedback(proposal: any, feedback: any): Promise<void>;
    };
    await internals.observeKarmaSelection([opportunity], opportunity, thought, ego);
    const delivered = {
      result: { type: "proactive-check-in", success: true, result: "sent suggestion" },
      metricsChanged: [], behaviorEntryId: "delivered-behavior",
    };
    const proposalId = await internals.recordExpressionOutcome(thought, delivered);
    await internals.recordKarmaOutcome(thought, delivered, proposalId);
    const karmaStore = new KarmaStore(path.join(directory, "karma-state.json"));
    const neutral = await karmaStore.load();
    assert.equal(neutral.experiences[0]?.outcome, "no-progress");
    assert.equal(neutral.tendencies.length, 0);

    const proposal = (await new ExpressionStore(path.join(directory, "expression-proposals.json")).load())
      .proposals.find((item) => item.id === proposalId)!;
    assert.equal(proposal.karmaDecisionId, thought.actionParams?.karmaDecisionId);
    await internals.recordKarmaExpressionFeedback(proposal, {
      id: "feedback-positive", proposalId, replySourceId: "reply-positive", observedAt: 10,
      observations: ["explicit-positive", "reply-related"],
      inference: { label: "useful", confidence: 0.9, observations: ["explicit-positive", "reply-related"] },
    });
    const positive = await karmaStore.load();
    assert.equal(positive.tendencies[0]?.updates, 1);
    assert.ok((positive.tendencies[0]?.weight ?? 0) > 0);

    await internals.recordKarmaExpressionFeedback(proposal, {
      id: "feedback-negative", proposalId, replySourceId: "reply-negative", observedAt: 20,
      observations: ["explicit-negative", "reply-related"],
      inference: { label: "not-useful", confidence: 0.9, observations: ["explicit-negative", "reply-related"] },
    });
    const corrected = await karmaStore.load();
    assert.equal(corrected.tendencies[0]?.updates, 2);
    assert.ok((corrected.tendencies[0]?.weight ?? 1) <= 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("model-only search is neutral for Karma while grounded web results may reinforce", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-search-"));
  try {
    const egoPath = path.join(directory, "ego.json");
    const service = new ThoughtService({ storePath: egoPath, karmaMode: "shadow" });
    const ego = createDefaultEgoState();
    const opportunity = {
      type: "conversation-replay", trigger: "curiosity", source: "user-interaction",
      triggerDetail: "Research a claim", priority: 70, relatedNeeds: ["growth"],
      motivation: "Research", suggestedAction: "search-web",
    } as any;
    const internals = service as unknown as {
      observeKarmaSelection(items: any[], selected: any, thought: Thought, ego: EgoState): Promise<void>;
      recordKarmaOutcome(thought: Thought, result: any): Promise<void>;
    };
    const makeThought = (id: string): Thought => ({
      id, type: "conversation-replay", content: "Research the claim", trigger: "curiosity",
      source: "user-interaction", triggerDetail: "claim", motivation: "research", targetMetrics: [],
      priority: 70, createdAt: 1, expiresAt: 2, executed: false, relatedNeeds: ["growth"], actionType: "search-web",
    });
    const fallback = makeThought("fallback-search");
    await internals.observeKarmaSelection([opportunity], opportunity, fallback, ego);
    await internals.recordKarmaOutcome(fallback, {
      result: { type: "search-web", success: true, result: "model answer", data: { fallback: true } },
      metricsChanged: [{ need: "growth", delta: 2, reason: "model fallback" }],
    });
    const store = new KarmaStore(path.join(directory, "karma-state.json"));
    assert.equal((await store.load()).tendencies.length, 0);

    const grounded = makeThought("grounded-search");
    await internals.observeKarmaSelection([opportunity], opportunity, grounded, ego);
    await internals.recordKarmaOutcome(grounded, {
      result: { type: "search-web", success: true, result: "verified web result", data: { resultCount: 3 } },
      metricsChanged: [{ need: "growth", delta: 8, reason: "web evidence" }],
    });
    assert.equal((await store.load()).tendencies[0]?.updates, 1);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("legacy delivery-only outreach evidence cannot satisfy adaptive maturity", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-karma-legacy-outreach-"));
  try {
    const store = new KarmaStore(path.join(directory, "karma-state.json"));
    const ego = createDefaultEgoState();
    const trainer = new KarmaEngine("shadow", store);
    const items: KarmaCandidate[] = [
      { id: "message", condition: "direct", actionType: "send-message", basePriority: 75,
        relatedNeeds: ["connection"], adaptiveEligible: true },
      { id: "check-in", condition: "scheduled", actionType: "proactive-check-in", basePriority: 71,
        relatedNeeds: ["connection"], adaptiveEligible: true, selected: true },
    ];
    for (let index = 0; index < 7; index += 1) {
      const decision = await trainer.observeDecision(items, 100 + index, ego);
      await trainer.recordOutcome({
        decisionId: decision!.id, outcome: "success", evidenceIds: [`action-result:legacy-${index}`],
      });
    }
    const candidateItems = items.map((item) => ({ ...item, selected: item.id === "message" }));
    const decision = await new KarmaEngine("adaptive", store).observeDecision(candidateItems, 200, ego);
    assert.equal(decision?.actualCandidateId, "message");
    assert.equal(decision?.adaptiveApplied, false);
    assert.equal(decision?.adaptiveReason, "insufficient-grounded-evidence");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("OpenClaw empty-response sentinel is rejected without matching ordinary prose", () => {
  assert.equal(isLLMErrorContent("No response from OpenClaw."), true);
  assert.equal(isLLMErrorContent("No response from the model"), true);
  assert.equal(isLLMErrorContent("There was no response from OpenClaw yesterday, so I investigated it."), false);
});

test("accelerated Karma simulation passes reinforcement, reversal, neutrality, persistence, and safety checks", async () => {
  const report = await runAcceleratedKarmaSimulation();
  assert.equal(report.passed, true, report.checks.filter((item) => !item.passed)
    .map((item) => `${item.name}: ${item.actual}`).join("; "));
  assert.equal(report.checks.length, 13);
  assert.ok(report.virtualDays >= 29);
  assert.ok(report.virtualDecisions >= 60);
  assert.equal(report.checks.find((item) => item.name === "long-window-evidence-dedup")?.passed, true);
});

test("restricted adaptive simulation admits grounded proactive reranking but preserves protected routing", async () => {
  const report = await runAdaptiveKarmaSimulation();
  assert.equal(report.passed, true, report.checks.filter((item) => !item.passed)
    .map((item) => `${item.name}: ${item.actual}`).join("; "));
  assert.equal(report.checks.length, 5);
  assert.equal(report.checks.find((item) => item.name === "protected-baseline")?.passed, true);
  assert.equal(report.checks.find((item) => item.name === "contrary-evidence-rollback")?.passed, true);
});
