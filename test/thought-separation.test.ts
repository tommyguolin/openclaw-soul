import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { __testOnlyClassifySkipOutcome, __testOnlyHasUsableContentSource, assessOutgoingProactiveMessage, classifyProactiveResponseDepth, getActionCooldownState, getProactiveMessageLimitReasonForMemories, isLikelyIncompleteProactiveMessage, isLocalProjectEvidenceQuery, isRepairableProactiveQualityReason, markActionExecuted } from "../src/action-executor.js";
import { createDefaultEgoState, saveEgoStore } from "../src/ego-store.js";
import { buildMaintenanceBacklog, collectKnownLocalEvidenceTargets, detectMaintenanceOpportunities, detectThoughtOpportunities, generateIntelligentThought, getActionForOpportunity, type DetectedThoughtOpportunity } from "../src/intelligent-thought.js";
import { ThoughtService } from "../src/thought-service.js";
import { ThoughtPool } from "../src/thought-pool.js";
import { buildUserLanguageInstruction, supportsLocalMessageTemplate } from "../src/language-context.js";
import { executeThoughtAction } from "../src/action-executor.js";
import { shouldGenerateThought } from "../src/thought.js";
import type { EgoState, SoulMemory, Thought, ThoughtGenerationContext } from "../src/types.js";

test("expression outcomes require explicit confirmed delivery", () => {
  const service = new ThoughtService();
  const internals = service as unknown as {
    actionResultWasExpressed(result: unknown): boolean;
  };
  assert.equal(internals.actionResultWasExpressed({
    result: { type: "proactive-research", success: true, result: "no-actionable-topic-found" }, metricsChanged: [],
  }), false);
  assert.equal(internals.actionResultWasExpressed({
    result: { type: "send-message", success: true, result: "NO_MESSAGE" }, metricsChanged: [],
  }), false);
  assert.equal(internals.actionResultWasExpressed({
    result: { type: "proactive-check-in", success: true, result: "A useful message", data: { delivered: true } },
    metricsChanged: [],
  }), true);
});

test("proactive response depth preserves concise social notes but expands technical guidance", () => {
  const base = {
    id: "depth", type: "help-offer", content: "A small reminder to take a break during a busy day.", trigger: "opportunity",
    source: "scheduled", triggerDetail: "natural check-in", motivation: "A warm check-in", targetMetrics: [],
    priority: 70, createdAt: Date.now(), expiresAt: Date.now() + 60_000, executed: false, relatedNeeds: [],
    actionType: "proactive-check-in",
  } as Thought;
  assert.equal(classifyProactiveResponseDepth(base), "brief");
  assert.equal(classifyProactiveResponseDepth({
    ...base, actionParams: { dailyHelp: true },
  }), "standard");
  assert.equal(classifyProactiveResponseDepth({
    ...base, actionParams: { mentorGuidance: true },
  }), "deep");
});

test("content pushes require a concrete web source that can be shown to the user", () => {
  assert.equal(__testOnlyHasUsableContentSource("https://example.com/release"), true);
  assert.equal(__testOnlyHasUsableContentSource("http://example.com/update"), true);
  assert.equal(__testOnlyHasUsableContentSource(""), false);
  assert.equal(__testOnlyHasUsableContentSource("not a URL"), false);
  assert.equal(__testOnlyHasUsableContentSource("file:///private-notes"), false);
});

test("proactive completion guard rejects dangling long messages", () => {
  assert.equal(isLikelyIncompleteProactiveMessage("A short but complete reminder"), false);
  assert.equal(isLikelyIncompleteProactiveMessage(`${"This is evidence-backed technical analysis. ".repeat(10)}unfinished ending`), true);
  assert.equal(isLikelyIncompleteProactiveMessage(`${"This is evidence-backed technical analysis. ".repeat(10)}The final step is clear.`), false);
});

function context(inputEgo?: ReturnType<typeof createDefaultEgoState>): ThoughtGenerationContext {
  const ego = inputEgo ?? createDefaultEgoState();
  if (!inputEgo) ego.needs.security.current = 0;
  if (!inputEgo) ego.goals.push({
    id: "self-improve",
    title: "Self Improve",
    description: "Observe logs and improve Soul",
    progress: 0,
    status: "active",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  if (!inputEgo) ego.behaviorLog.push({
    id: "failed-subagent-signal",
    actionType: "subagent-improve",
    thoughtType: "self-improvement-monitor",
    hourOfDay: 12,
    urgentNeeds: ["security"],
    outcome: "failed",
    timestamp: Date.now() - 3 * 60 * 60 * 1000,
  });
  return {
    ego,
    recentInteractions: 0,
    timeSinceLastThought: Infinity,
    timeSinceLastInteraction: Infinity,
    currentHour: 12,
    currentMinute: 0,
    dayOfWeek: 1,
    urgentNeeds: ["security"],
    recentMemories: [],
    activeGoals: ego.goals,
    contextHints: [],
  };
}

test("need gaps and self-maintenance are operational work, not thought opportunities", () => {
  const ctx = context();
  const thoughts = detectThoughtOpportunities(ctx);
  assert.equal(thoughts.some((item) => item.type === "self-improvement-monitor"), false);
  assert.equal(thoughts.some((item) => item.triggerDetail.includes("Security need critically low")), false);

  const maintenance = detectMaintenanceOpportunities(ctx);
  assert(maintenance.some((item) => item.type === "self-improvement-monitor"));
  assert(maintenance.some((item) => item.triggerDetail.includes("Security need critically low")));
});

test("scheduled maintenance uses the subagent only when it is available", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-maintenance-route-"));
  const storePath = path.join(directory, "ego.json");
  const ego = context().ego;
  await saveEgoStore(storePath, { version: 3, ego, createdAt: Date.now(), updatedAt: Date.now() });

  type MaintenanceInternals = {
    runMaintenanceIfDue(): Promise<boolean>;
    executeThoughtAction(thought: Thought, currentEgo: EgoState): Promise<void>;
  };
  const captureMaintenanceAction = async (service: ThoughtService): Promise<Thought> => {
    let captured: Thought | undefined;
    const internals = service as unknown as MaintenanceInternals;
    internals.executeThoughtAction = async (thought) => { captured = thought; };
    assert.equal(await internals.runMaintenanceIfDue(), true);
    assert(captured);
    return captured;
  };

  try {
    const localService = new ThoughtService({ storePath, autonomousActions: true });
    assert.equal((await captureMaintenanceAction(localService)).actionType, "observe-and-improve");

    const delegatedService = new ThoughtService({
      storePath,
      autonomousActions: true,
      subAgentRunner: async () => ({ runId: "test", success: true, output: "" }),
    });
    assert.equal((await captureMaintenanceAction(delegatedService)).actionType, "subagent-improve");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("verified maintenance converges instead of reopening the same domain", () => {
  const ego = context().ego;
  const now = Date.now();
  ego.activeTasks = [{
    id: "verified-maintenance",
    title: "Subagent improvement: openclaw-soul",
    description: "Fix subagent reliability",
    status: "completed",
    createdAt: now - 60_000,
    updatedAt: now,
    completedAt: now,
    maintenanceDomain: "subagent-reliability",
    steps: [],
    requiresWritePermission: true,
    resultDelivered: true,
    result: `Status: completed\n\n## Outcome\nFixed the final report path.\n\n## Changes\nChanged src/autonomous-actions.ts.\n\n## Verification\nnpm test passed with 156 tests and 0 failures.`,
  }];

  const backlog = buildMaintenanceBacklog(ego);
  assert.equal(backlog.some((item) => item.domain === "subagent-reliability"), false);
});

test("legacy verified report fixes migrate into convergence without domain metadata", () => {
  const ego = context().ego;
  const now = Date.now();
  ego.activeTasks = [{
    id: "legacy-report-fix",
    title: "Subagent improvement: openclaw-soul",
    description: "Improve final report recovery",
    status: "completed",
    createdAt: now - 60_000,
    updatedAt: now,
    completedAt: now,
    steps: [],
    requiresWritePermission: true,
    resultDelivered: true,
    result: `## Outcome\nFixed placeholder final report recovery.\n\n## Changes\nChanged src/autonomous-actions.ts.\n\n## Verification\nnpm test passed with 160 tests and 0 failures.`,
  }];

  const backlog = buildMaintenanceBacklog(ego);
  assert.equal(backlog.some((item) => item.domain === "report-fidelity"), false);
  assert.equal(backlog.some((item) => item.domain === "subagent-reliability"), false);
});

test("goal progress remains background motivation rather than a thought stimulus", () => {
  const ego = createDefaultEgoState();
  ego.memories.push({
    id: "recent-proactive",
    type: "interaction",
    content: "A concrete proactive recommendation was just delivered.",
    emotion: 0,
    valence: "neutral",
    importance: 0.6,
    timestamp: Date.now(),
    tags: ["conversation", "outbound", "proactive"],
  });
  ego.goals.push({
    id: "trust", title: "Build Trust", description: "Build a durable relationship",
    progress: 68, status: "active", createdAt: Date.now(), updatedAt: Date.now(),
  });
  const thoughts = detectThoughtOpportunities(context(ego));
  assert.equal(thoughts.some((item) => item.triggerDetail.includes("Build Trust")), false);
  assert.equal(thoughts.some((item) => item.triggerDetail.includes("68%")), false);
});

test("LLM lane budgets reserve capacity for actions and critical memory extraction", () => {
  const service = new ThoughtService();
  type BudgetInternals = {
    reserveLLMCallBudget(lane: "critical" | "action" | "thought" | "shadow"): boolean;
    llmBackoffUntil: number;
  };
  const internals = service as unknown as BudgetInternals;
  // thoughtFrequency defaults to 1 → thought lane limit = 14
  for (let index = 0; index < 14; index += 1) {
    assert.equal(internals.reserveLLMCallBudget("thought"), true);
  }
  assert.equal(internals.reserveLLMCallBudget("thought"), false);
  for (let index = 0; index < 12; index += 1) assert.equal(internals.reserveLLMCallBudget("action"), true);
  assert.equal(internals.reserveLLMCallBudget("critical"), true);
  assert.equal(internals.reserveLLMCallBudget("critical"), true);
  assert.equal(internals.llmBackoffUntil, 0);
});

test("low thoughtFrequency raises thought budget for observation runs", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.3 });
  type BudgetInternals = {
    reserveLLMCallBudget(lane: "critical" | "action" | "thought" | "shadow"): boolean;
  };
  const internals = service as unknown as BudgetInternals;
  for (let index = 0; index < 24; index += 1) {
    assert.equal(internals.reserveLLMCallBudget("thought"), true);
  }
  assert.equal(internals.reserveLLMCallBudget("thought"), false);
  for (let index = 0; index < 16; index += 1) assert.equal(internals.reserveLLMCallBudget("action"), true);
  for (let index = 0; index < 8; index += 1) assert.equal(internals.reserveLLMCallBudget("shadow"), true);
  for (let index = 0; index < 12; index += 1) assert.equal(internals.reserveLLMCallBudget("critical"), true);
  assert.equal(internals.reserveLLMCallBudget("critical"), false);
});

test("accelerated observation removes proactive action time locks", () => {
  markActionExecuted("proactive-content-push");
  const normal = getActionCooldownState("proactive-content-push", 1);
  const observation = getActionCooldownState("proactive-content-push", 0.3);
  assert.equal(normal.cooldownMs, 60 * 60 * 1000);
  assert.equal(observation.cooldownMs, 0);
});

test("accelerated observation permits cognition on every polling cycle", () => {
  const ego = createDefaultEgoState();
  assert.equal(shouldGenerateThought({
    ...context(ego),
    thoughtFrequency: 0.35,
    timeSinceLastThought: 0,
    timeSinceLastInteraction: 0,
  }), true);
});

test("accelerated observation never pauses polling after empty cycles", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  type BackoffInternals = {
    applySkipBackoff(reason: string): void;
    consecutiveSkipCount: number;
    backoffTimeoutId: ReturnType<typeof setTimeout> | null;
  };
  const internals = service as unknown as BackoffInternals;
  for (let index = 0; index < 20; index++) internals.applySkipBackoff("no distinct candidate");
  assert.equal(internals.consecutiveSkipCount, 0);
  assert.equal(internals.backoffTimeoutId, null);
});

test("service polls never overlap while a slow thought cycle is active", async () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let thoughtCycles = 0;
  type TickInternals = {
    tick(): Promise<void>;
    applyDecay(): Promise<void>;
    runExpiryIfDue(): Promise<void>;
    resolveStalePendingEntries(): Promise<void>;
    pollActiveTasks(): Promise<void>;
    activeConversationQuietRemainingMs(): Promise<number>;
    syncSelfImprovementGoal(): Promise<void>;
    maybeRefreshWorkspaceContext(): Promise<void>;
    flushPendingMessage(): Promise<void>;
    runMaintenanceIfDue(): Promise<boolean>;
    checkAndGenerateThought(): Promise<void>;
    runCognitionObserverIfEnabled(): Promise<void>;
    maybeGenerateShadowThought(): Promise<void>;
    maybeAttendThoughtPoolCandidate(): Promise<void>;
    maybeExpressMatureThought(): Promise<void>;
  };
  const internals = service as unknown as TickInternals;
  internals.applyDecay = async () => {};
  internals.runExpiryIfDue = async () => {};
  internals.resolveStalePendingEntries = async () => {};
  internals.pollActiveTasks = async () => {};
  internals.activeConversationQuietRemainingMs = async () => 0;
  internals.syncSelfImprovementGoal = async () => {};
  internals.maybeRefreshWorkspaceContext = async () => {};
  internals.flushPendingMessage = async () => {};
  internals.runMaintenanceIfDue = async () => false;
  internals.checkAndGenerateThought = async () => {
    thoughtCycles += 1;
    if (thoughtCycles === 1) await firstBlocked;
  };
  internals.runCognitionObserverIfEnabled = async () => {};
  internals.maybeGenerateShadowThought = async () => {};
  internals.maybeAttendThoughtPoolCandidate = async () => {};
  internals.maybeExpressMatureThought = async () => {};

  const first = internals.tick();
  await new Promise((resolve) => setImmediate(resolve));
  await internals.tick();
  assert.equal(thoughtCycles, 1);
  releaseFirst();
  await first;
  await internals.tick();
  assert.equal(thoughtCycles, 2);
});

test("expression frequency can preserve production pacing during accelerated cognition", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.3, expressionFrequency: 1 });
  type FrequencyInternals = {
    thoughtFrequency: number;
    expressionFrequency: number;
  };
  const internals = service as unknown as FrequencyInternals;
  assert.equal(internals.thoughtFrequency, 0.3);
  assert.equal(internals.expressionFrequency, 1);

  const now = Date.now();
  const recentProactive: SoulMemory = {
    id: "recent-proactive",
    type: "interaction",
    content: "A previous grounded update.",
    emotion: 0,
    valence: "neutral",
    importance: 0.7,
    timestamp: now - 30 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive"],
  };
  assert.equal(
    getProactiveMessageLimitReasonForMemories([recentProactive], "A different grounded update.", 0.3),
    null,
  );
  assert.equal(
    getProactiveMessageLimitReasonForMemories([recentProactive], "A different grounded update.", 1),
    "skipped-rate-limit",
  );
});

test("startup remains silent even in accelerated observation mode", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-startup-greeting-"));
  try {
    const storePath = path.join(directory, "ego.json");
    const sent: string[] = [];
    const service = new ThoughtService({
      storePath,
      thoughtFrequency: 0.3,
      proactiveChannel: "feishu",
      proactiveTarget: "ou_test",
      sendMessage: async ({ content }) => { sent.push(content); },
    });
    const ego = await service.getEgoState();
    ego.userLanguage = "zh-CN";
    ego.lastInteractionTime = Date.now() - 45 * 60 * 1000;
    ego.lastStartupGreetingAt = Date.now() - 45 * 60 * 1000;
    type StartupInternals = { sendStartupGreeting(ego: EgoState): Promise<void> };
    await (service as unknown as StartupInternals).sendStartupGreeting(ego);
    assert.equal(sent.length, 0);
    assert.equal((await service.getEgoState()).lastStartupGreetingAt, null);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("startup remains silent with a concrete recent user focus", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-startup-focus-"));
  const sent: string[] = [];
  const service = new ThoughtService({
    storePath: path.join(directory, "ego.json"),
    proactiveChannel: "feishu",
    proactiveTarget: "ou_test",
    sendMessage: async ({ content }) => { sent.push(content); },
  });
  const ego = createDefaultEgoState();
  ego.recentUserMessages = ["请继续优化 Soul 的主动帮助质量"];
  type StartupInternals = { sendStartupGreeting(ego: EgoState): Promise<void> };
  try {
    await (service as unknown as StartupInternals).sendStartupGreeting(ego);
    assert.equal(sent.length, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("active inbound conversation defers the Soul background cycle for two minutes", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-conversation-quiet-"));
  try {
    const storePath = path.join(directory, "ego.json");
    const service = new ThoughtService({ storePath });
    await service.recordInteractionWithText({
      type: "inbound",
      text: "Please inspect this project while we are actively talking.",
      messageId: "quiet-1",
      channel: "feishu",
    });
    type QuietInternals = { activeConversationQuietRemainingMs(now?: number): Promise<number> };
    const remaining = await (service as unknown as QuietInternals).activeConversationQuietRemainingMs();
    assert(remaining > 90 * 1000);
    assert(remaining <= 2 * 60 * 1000);

    const ego = await service.getEgoState();
    const inbound = ego.memories.find((memory) => memory.sourceMessageId === "quiet-1");
    assert(inbound);
    const afterWindow = inbound.timestamp + 2 * 60 * 1000 + 1;
    assert.equal(
      await (service as unknown as QuietInternals).activeConversationQuietRemainingMs(afterWindow),
      0,
    );
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("active inbound conversation still polls autonomous tasks while allowing mature expression", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-conversation-poll-"));
  try {
    const storePath = path.join(directory, "ego.json");
    const service = new ThoughtService({ storePath });
    let pollCalls = 0;
    let syncCalls = 0;
    let expressionCalls = 0;
    type TickInternals = {
      tick(): Promise<void>;
      applyDecay(): Promise<void>;
      runExpiryIfDue(): Promise<void>;
      resolveStalePendingEntries(): Promise<void>;
      activeConversationQuietRemainingMs(now?: number): Promise<number>;
      pollActiveTasks(): Promise<void>;
      syncSelfImprovementGoal(): Promise<void>;
      maybePromptForAutonomousActions(): Promise<void>;
      maybeRefreshWorkspaceContext(): Promise<void>;
      flushPendingMessage(): Promise<void>;
      runMaintenanceIfDue(): Promise<boolean>;
      checkAndGenerateThought(): Promise<void>;
      runCognitionObserverIfEnabled(): Promise<void>;
      maybeGenerateShadowThought(): Promise<void>;
      maybeAttendThoughtPoolCandidate(): Promise<void>;
      maybeExpressMatureThought(): Promise<void>;
    };
    const internals = service as unknown as TickInternals;
    internals.applyDecay = async () => {};
    internals.runExpiryIfDue = async () => {};
    internals.resolveStalePendingEntries = async () => {};
    internals.activeConversationQuietRemainingMs = async () => 60 * 1000;
    internals.pollActiveTasks = async () => { pollCalls += 1; };
    internals.syncSelfImprovementGoal = async () => { syncCalls += 1; };
    internals.maybePromptForAutonomousActions = async () => {};
    internals.maybeRefreshWorkspaceContext = async () => {};
    internals.flushPendingMessage = async () => {};
    internals.runMaintenanceIfDue = async () => false;
    internals.checkAndGenerateThought = async () => {};
    internals.runCognitionObserverIfEnabled = async () => {};
    internals.maybeGenerateShadowThought = async () => {};
    internals.maybeAttendThoughtPoolCandidate = async () => {};
    internals.maybeExpressMatureThought = async () => { expressionCalls += 1; };

    await internals.tick();

    assert.equal(pollCalls, 1);
    assert.equal(syncCalls, 0);
    assert.equal(expressionCalls, 1);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("self-improvement goal sync keeps checking until a directive actually appears", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-self-improve-sync-"));
  try {
    const storePath = path.join(directory, "ego.json");
    const ego = createDefaultEgoState();
    await saveEgoStore(storePath, { version: 3, ego, createdAt: Date.now(), updatedAt: Date.now() });

    const service = new ThoughtService({ storePath });
    type SyncInternals = {
      syncSelfImprovementGoal(): Promise<void>;
      getEgoState(): Promise<EgoState>;
    };
    const internals = service as unknown as SyncInternals;

    await internals.syncSelfImprovementGoal();
    let state = await internals.getEgoState();
    assert.equal(state.goals.some((goal) => goal.id === "goal-self-improve"), false);

    ego.userFacts.push({
      id: "late-directive",
      category: "project",
      content: "openclaw-soul should keep improving autonomously",
      confidence: 0.95,
      source: "explicit",
      firstMentionedAt: Date.now(),
      updatedAt: Date.now(),
      timesConfirmed: 1,
      validity: "active",
    });
    await saveEgoStore(storePath, { version: 3, ego, createdAt: Date.now(), updatedAt: Date.now() });

    await internals.syncSelfImprovementGoal();
    state = await internals.getEgoState();
    const goal = state.goals.find((item) => item.id === "goal-self-improve");
    assert.ok(goal);
    assert.equal(goal?.progress > 0, true);
    assert.ok((goal?.measurementCriteria?.length ?? 0) > 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("a successfully delivered proactive message records outbound memory directly", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-proactive-outbound-"));
  try {
    const storePath = path.join(directory, "ego.json");
    const service = new ThoughtService({
      storePath,
      proactiveChannel: "feishu",
      proactiveTarget: "ou_test",
      sendMessage: async () => undefined,
    });
    type SenderInternals = { sendMessage?: (params: { to: string; content: string; channel: string }) => Promise<void> };
    await (service as unknown as SenderInternals).sendMessage?.({
      to: "ou_test",
      channel: "feishu",
      content: "A grounded proactive update was delivered.",
    });
    const ego = await service.getEgoState();
    const outbound = ego.memories.filter((memory) => memory.tags.includes("outbound"));
    assert.equal(outbound.length, 1);
    assert.equal(outbound[0].content, "A grounded proactive update was delivered.");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("future-promise proactive messages are repaired before send", async () => {
  const sent: string[] = [];
  const ego = createDefaultEgoState();
  ego.behaviorLog = [];
  const originalNow = Date.now;
  const originalStateDir = process.env.OPENCLAW_STATE_DIR;
  const baseNow = originalNow();
  const stateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-future-promise-"));

  const thought: Thought = {
    id: "thought-repair",
    type: "bond-deepen",
    content: "你这个偏好其实很明确：不是要更热情，而是要更会看人。",
    trigger: "memory",
    source: "memory-recall",
    triggerDetail: "repair future promise",
    motivation: "connect more usefully",
    targetMetrics: [],
    priority: 80,
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60 * 1000,
    executed: false,
    relatedNeeds: ["connection"],
    actionType: "send-message",
  };

  const llmGenerator = async (prompt: string): Promise<string> => {
    if (prompt.includes("Rewrite the following proactive message")) {
      return "你这个偏好其实很明确：不是要更热情，而是要更会看人、也更会找时机。";
    }
    if (prompt.includes("Evaluate this proposed proactive message")) {
      if (prompt.includes("你这个偏好其实很明确：不是要更热情，而是要更会看人、也更会找时机。")) {
        return JSON.stringify({ ok: true, reason: "none" });
      }
      return JSON.stringify({ ok: false, reason: "future-promise" });
    }
    return "你这个偏好其实很明确：不是要更热情，而是要更会看人、也更会找时机。我以后会继续留意。";
  };

  process.env.OPENCLAW_STATE_DIR = stateDir;
  Date.now = () => baseNow + 10 * 60 * 1000;
  try {
    const result = await executeThoughtAction(thought, ego, {
      channel: "feishu",
      target: "ou_test",
      sendMessage: async ({ content }) => {
        sent.push(content);
      },
      llmGenerator,
      thoughtFrequency: 1,
    });

    assert.equal(result.result.success, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].includes("我会"), false);
    assert.equal(sent[0].includes("以后"), false);
    assert.match(sent[0], /更会看人|更会找时机/);
  } finally {
    Date.now = originalNow;
    Date.now = () => baseNow - 30 * 60 * 1000;
    markActionExecuted("send-message");
    Date.now = originalNow;
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    await fs.promises.rm(stateDir, { recursive: true, force: true });
  }
});

test("a repeated non-execution opportunity is suppressed without blocking execution work", () => {
  const service = new ThoughtService();
  const repeated = {
    type: "memory-resurface", trigger: "memory", triggerDetail: "the same stale learning",
    priority: 25, source: "memory-recall", relatedNeeds: [], motivation: "repeat",
  } as const;
  const execution = {
    type: "conversation-replay", trigger: "memory", triggerDetail: "latest explicit task",
    priority: 90, source: "user-interaction", relatedNeeds: [], motivation: "act",
    suggestedAction: "analyze-problem",
  } as const;
  type SuppressionInternals = {
    suppressRepeatedOpportunity(opportunity: any): void;
    filterSuppressedOpportunities(opportunities: any[]): any[];
  };
  const internals = service as unknown as SuppressionInternals;
  internals.suppressRepeatedOpportunity(repeated);
  const remaining = internals.filterSuppressedOpportunities([repeated, execution]);
  assert.deepEqual(remaining, [execution]);
});

test("generic opportunity families receive longer cooldowns", () => {
  const service = new ThoughtService();
  const firstBond = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "idle for three hours",
    priority: 80, source: "environmental-change", relatedNeeds: [], motivation: "connect",
  } as const;
  const laterBond = { ...firstBond, triggerDetail: "idle for four hours" };
  type FamilyInternals = {
    suppressOpportunityFamilyAfterSelection(opportunity: any): void;
    filterSuppressedOpportunities(opportunities: any[]): any[];
  };
  const internals = service as unknown as FamilyInternals;
  internals.suppressOpportunityFamilyAfterSelection(firstBond);
  assert.deepEqual(internals.filterSuppressedOpportunities([laterBond]), []);
  const push = {
    type: "opportunity-detected", trigger: "curiosity", triggerDetail: "generic push",
    priority: 73, source: "user-interaction", relatedNeeds: [], motivation: "share",
    suggestedAction: "proactive-content-push",
  } as const;
  internals.suppressOpportunityFamilyAfterSelection(push);
  assert.deepEqual(internals.filterSuppressedOpportunities([{ ...push, triggerDetail: "another generic push" }]), []);
});

test("accelerated observation never time-suppresses an opportunity family", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  const opportunity = {
    type: "opportunity-detected", trigger: "curiosity", triggerDetail: "first useful angle",
    priority: 73, source: "user-interaction", relatedNeeds: [], motivation: "share",
    suggestedAction: "proactive-content-push",
  } as const;
  type FamilyInternals = {
    suppressOpportunityFamilyAfterSelection(item: any): void;
    filterSuppressedOpportunities(items: any[]): any[];
  };
  const internals = service as unknown as FamilyInternals;
  internals.suppressOpportunityFamilyAfterSelection(opportunity);
  const next = { ...opportunity, triggerDetail: "second useful angle" };
  assert.deepEqual(internals.filterSuppressedOpportunities([next]), [next]);
});

test("accelerated observation tracks no-progress results without blocking another attempt", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  const opportunity = {
    type: "opportunity-detected", trigger: "curiosity", triggerDetail: "external discovery",
    priority: 73, source: "user-interaction", relatedNeeds: [], motivation: "share",
    suggestedAction: "proactive-content-push",
  } as const;
  type BackoffInternals = {
    noProgressActionBackoff: Record<string, { count: number; until: number }>;
    updateNoProgressBackoff(actionType: string, result: string): void;
    isOpportunityActionReady(item: any, ego: EgoState): boolean;
  };
  const internals = service as unknown as BackoffInternals;
  internals.updateNoProgressBackoff("proactive-content-push", "skipped-no-fresh-finding");
  internals.updateNoProgressBackoff("proactive-content-push", "skipped-no-fresh-finding");
  assert.deepEqual(internals.noProgressActionBackoff["proactive-content-push"], { count: 2, until: 0 });
  assert.equal(internals.isOpportunityActionReady(opportunity, createDefaultEgoState()), true);
});

test("daily help routes concrete user context to proactive check-in", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.userFacts.push({
    id: "project",
    category: "project",
    content: "Improve openclaw-soul proactive assistance with evidence-backed messages",
    confidence: 0.95,
    source: "explicit",
    firstMentionedAt: now,
    updatedAt: now,
    timesConfirmed: 1,
  });
  const ctx = context(ego);
  const opportunities = detectThoughtOpportunities({
    ...ctx,
    timeSinceLastInteraction: 45 * 60 * 1000,
    currentHour: 15,
  });
  const help = opportunities.find((opportunity) => opportunity.type === "help-offer");
  assert.equal(help?.suggestedAction, "proactive-check-in");
  assert.equal(help?.actionParams?.dailyHelp, true);
  assert.equal(help && getActionForOpportunity(help, ego).actionType, "proactive-check-in");
});

test("daily help does not turn a bare preference into proactive outreach", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.userFacts.push({
    id: "preference",
    category: "preference",
    content: "Prefer short, direct responses for response length",
    confidence: 0.95,
    source: "explicit",
    firstMentionedAt: now,
    updatedAt: now,
    timesConfirmed: 1,
  });
  const ctx = context(ego);
  const opportunities = detectThoughtOpportunities({
    ...ctx,
    timeSinceLastInteraction: 45 * 60 * 1000,
    currentHour: 15,
  });
  assert.equal(opportunities.some((opportunity) => opportunity.type === "help-offer"), false);
});

test("daily help rotates away from a recently covered topic without limiting total outreach", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.activeTasks = [];
  ego.userFacts = [
    {
      id: "covered", category: "project",
      content: "Commit bd1d7cd fixes the goal-alignment false-positive maintenance loop",
      confidence: 0.95, source: "explicit", firstMentionedAt: now - 24 * 60 * 60 * 1000,
      updatedAt: now - 8 * 60 * 60 * 1000, timesConfirmed: 1,
    },
    {
      id: "alternate", category: "project",
      content: "Build GUI regression coverage for the storage dashboard release",
      confidence: 0.95, source: "explicit", firstMentionedAt: now - 24 * 60 * 60 * 1000,
      updatedAt: now - 7 * 60 * 60 * 1000, timesConfirmed: 1,
    },
  ];
  ego.memories = [{
    id: "recent-covered-topic", type: "interaction",
    content: "The bd1d7cd goal-alignment false-positive loop was fixed and verified.",
    emotion: 0.5, valence: "positive", importance: 0.7,
    timestamp: now - 7 * 60 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive", "proactive-check-in"],
  }];
  const opportunities = detectThoughtOpportunities({
    ...context(ego),
    timeSinceLastInteraction: 7 * 60 * 60 * 1000,
  });
  const help = opportunities.find((item) => item.type === "help-offer");
  assert.ok(help);
  assert.match(String(help?.actionParams?.dailyHelpContext), /GUI regression coverage/);
  assert.doesNotMatch(String(help?.actionParams?.dailyHelpContext), /bd1d7cd|goal-alignment/);
});

test("a stalled research lane yields to a useful proactive message", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  const research = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "research topic",
    priority: 72, source: "user-interaction", relatedNeeds: [], motivation: "research",
    suggestedAction: "proactive-research",
  } as const;
  const message = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "useful follow-up",
    priority: 60, source: "user-interaction", relatedNeeds: [], motivation: "connect",
    suggestedAction: "send-message",
  } as const;
  type SelectionInternals = {
    noProgressActionBackoff: Record<string, { count: number; until: number }>;
    selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined;
  };
  const internals = service as unknown as SelectionInternals;
  internals.noProgressActionBackoff["proactive-research"] = { count: 2, until: Date.now() + 60_000 };
  assert.equal(internals.selectBestOpportunity([research, message], ego), message);
});

test("external discovery gets a turn when no grounded discovery happened recently", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  const message = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "meaningful continuity",
    priority: 75, source: "user-interaction", relatedNeeds: [], motivation: "connect",
    suggestedAction: "send-message",
  } as const;
  const research = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "research topic",
    priority: 72, source: "user-interaction", relatedNeeds: [], motivation: "research",
    suggestedAction: "proactive-research",
  } as const;
  type SelectionInternals = {
    selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined;
  };
  const internals = service as unknown as SelectionInternals;
  assert.equal(internals.selectBestOpportunity([message, research], ego), research);
});

test("proactive check-ins repair permission questions, keep one memory, and track feedback", async () => {
  const stateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-check-in-repair-"));
  const originalStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const storePath = path.join(stateDir, "soul", "ego.json");
  const sent: string[] = [];
  try {
    const service = new ThoughtService({
      storePath,
      cognitionMode: "primary",
      expressionPolicy: "observe",
      proactiveChannel: "feishu",
      proactiveTarget: "ou_test",
      sendMessage: async ({ content }) => {
        sent.push(content);
      },
    });
    type ServiceInternals = {
      actionLLMGenerator?: (prompt: string) => Promise<string>;
      executeThoughtAction(thought: Thought, ego: EgoState): Promise<unknown>;
    };
    const internals = service as unknown as ServiceInternals;
    const repairedCheckIn = `当前最有价值的一步是先核对自治任务的完整完成率，并把超时、虚假重试和 partial 丢失分别计数。

具体记录每次任务的启动时间、最终报告状态、验证结果和失败阶段；只有明确完成验证的任务进入成功分子，partial 和 blocked 都保留证据但计为未完成。这样可以直接看出问题发生在任务选择、执行、报告生成或者重启验证环节。${"补充验证证据。".repeat(24)}`;
    internals.actionLLMGenerator = async (prompt: string): Promise<string> => {
      if (prompt.includes("Rewrite the following proactive message")) {
        return repairedCheckIn;
      }
      if (prompt.includes("Evaluate this proposed proactive message")) {
        return JSON.stringify({ ok: true, reason: "none" });
      }
      return "要不要我先帮你核对自治任务的完整完成率，还是先分析超时原因？";
    };
    const ego = await service.getEgoState();
    const thought: Thought = {
      id: "repairable-check-in",
      type: "help-offer",
      content: "自治任务可靠性需要一个可验证的下一步。",
      trigger: "opportunity",
      source: "scheduled",
      triggerDetail: "daily proactive help",
      motivation: "Give the user a concrete reliability check",
      targetMetrics: [],
      priority: 90,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1000,
      executed: false,
      relatedNeeds: ["meaning"],
      actionType: "proactive-check-in",
      actionParams: { dailyHelp: true },
    };

    await internals.executeThoughtAction(thought, ego);
    assert.equal(sent.length, 1);
    assert(sent[0].length > 300);
    assert.doesNotMatch(sent[0], /要不要|还是/);

    const updated = await service.getEgoState();
    const matching = updated.memories.filter((memory) =>
      memory.type === "interaction" && memory.tags.includes("outbound")
      && memory.content === sent[0]);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].tags.includes("proactive"), true);
    assert.equal(matching[0].tags.includes("proactive-check-in"), true);

    const expressionFile = JSON.parse(await fs.promises.readFile(
      path.join(stateDir, "soul", "expression-proposals.json"), "utf8",
    )) as { proposals: Array<{ id: string; status: string; sourceType: string; content: string }> };
    const proposal = expressionFile.proposals.find((item) => item.content === sent[0]);
    assert.ok(proposal);
    assert.equal(proposal?.status, "sent");
    assert.equal(proposal?.sourceType, "thought");

    await service.recordInteractionWithText({
      type: "inbound",
      text: "这个完整完成率指标很有用，谢谢。",
      channel: "feishu",
      messageId: "reply-to-check-in",
    });
    const feedbackFile = JSON.parse(await fs.promises.readFile(
      path.join(stateDir, "soul", "expression-feedback.json"), "utf8",
    )) as { events: Array<{ proposalId: string; inference: { label: string } }> };
    const feedback = feedbackFile.events.find((item) => item.proposalId === proposal?.id);
    assert.ok(feedback);
    assert.equal(feedback?.inference.label, "useful");
  } finally {
    const originalNow = Date.now;
    Date.now = () => originalNow() - 24 * 60 * 60 * 1000;
    markActionExecuted("proactive-check-in");
    Date.now = originalNow;
    if (originalStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = originalStateDir;
    await fs.promises.rm(stateDir, { recursive: true, force: true });
  }
});

test("mentor guidance is evidence-framed, persisted, and updated when the user adopts it", async () => {
  const stateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-mentor-guidance-"));
  const originalStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const storePath = path.join(stateDir, "soul", "ego.json");
  const sent: string[] = [];
  const prompts: string[] = [];
  try {
    const ego = createDefaultEgoState();
    ego.userModel.patterns = [
      { id: "goal-pattern", dimension: "goal", statement: "Build a sustainable creative practice", confidence: 0.95,
        evidenceIds: ["g1", "g2"], firstSeenAt: Date.now(), lastSeenAt: Date.now(), status: "confirmed" },
      { id: "habit-pattern", dimension: "habit", statement: "Reviews outcomes weekly", confidence: 0.9,
        evidenceIds: ["h1", "h2"], firstSeenAt: Date.now(), lastSeenAt: Date.now(), status: "confirmed" },
      { id: "decision-pattern", dimension: "decision-style", statement: "Tests a small version before committing", confidence: 0.9,
        evidenceIds: ["d1", "d2"], firstSeenAt: Date.now(), lastSeenAt: Date.now(), status: "confirmed" },
    ];
    await saveEgoStore(storePath, { version: 3, ego, createdAt: Date.now(), updatedAt: Date.now() });
    const service = new ThoughtService({
      storePath,
      cognitionMode: "primary",
      expressionPolicy: "observe",
      proactiveChannel: "feishu",
      proactiveTarget: "ou_mentor",
      sendMessage: async ({ content }) => { sent.push(content); },
    });
    type ServiceInternals = {
      llmGenerator?: (prompt: string) => Promise<string>;
      actionLLMGenerator?: (prompt: string) => Promise<string>;
      executeThoughtAction(thought: Thought, ego: EgoState): Promise<unknown>;
    };
    const internals = service as unknown as ServiceInternals;
    internals.actionLLMGenerator = async (prompt) => {
      prompts.push(prompt);
      if (prompt.includes("Evaluate this proposed proactive message")) {
        return JSON.stringify({ ok: true, reason: "none" });
      }
      return "我观察到你持续做每周复盘，也倾向先测试小版本；这支持把长期创作目标拆成一周可撤销实验。建议本周只固定一个最小产出，并在周末检查它是否提升持续性；如果反而增加压力，就应缩小或撤销这个节奏。";
    };
    const thought: Thought = {
      id: "mentor-guidance-thought", type: "help-offer", content: "A calibrated longitudinal suggestion is ready.",
      trigger: "opportunity", source: "user-interaction", triggerDetail: "confirmed patterns", motivation: "Offer bounded guidance",
      targetMetrics: [], priority: 98, createdAt: Date.now(), expiresAt: Date.now() + 600_000,
      executed: false, relatedNeeds: ["connection", "meaning"], actionType: "proactive-check-in",
      actionParams: {
        mentorGuidance: true,
        guidanceKey: "guidance:test",
        guidancePatternIds: ["habit-pattern", "decision-pattern"],
        guidanceGoalId: "goal-pattern",
        guidanceGoal: "Build a sustainable creative practice",
        guidanceEvidence: ["[habit] Reviews outcomes weekly", "[decision-style] Tests a small version before committing"],
        guidanceConfidence: 0.9,
      },
    };
    const originalNow = Date.now;
    Date.now = () => originalNow() - 24 * 60 * 60 * 1000;
    markActionExecuted("proactive-check-in");
    Date.now = originalNow;
    await internals.executeThoughtAction(thought, ego);
    assert.equal(sent.length, 1);
    assert.ok(prompts.some((prompt) => prompt.includes("This is a calibrated guidance opportunity, not a diagnosis")));
    let updated = await service.getEgoState();
    assert.equal(updated.userModel.guidanceHistory.length, 1);
    assert.ok(updated.userModel.guidanceHistory[0].expressionProposalId);
    assert.equal(updated.userModel.guidanceHistory[0].status, "proposed");

    await service.recordInteractionWithText({
      type: "inbound", text: "这个建议我采纳了，会按一周实验执行。", channel: "feishu", messageId: "mentor-adopted",
    });
    internals.llmGenerator = async () => JSON.stringify({ semanticSignals: ["adopted"], languageCode: "zh-CN" });
    await service.classifyInteractionSemantics("这个建议我采纳了，会按一周实验执行。", "mentor-adopted");
    updated = await service.getEgoState();
    assert.equal(updated.userModel.guidanceHistory[0].status, "adopted");
    assert.equal(updated.userModel.guidanceHistory[0].outcomeScore, 1);
  } finally {
    const originalNow = Date.now;
    Date.now = () => originalNow() - 24 * 60 * 60 * 1000;
    markActionExecuted("proactive-check-in");
    Date.now = originalNow;
    if (originalStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = originalStateDir;
    await fs.promises.rm(stateDir, { recursive: true, force: true });
  }
});

test("a recent grounded discovery lets a higher-priority proactive message win", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  ego.memories.push({
    id: "recent-web-result", type: "learning", content: "A useful external finding",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: Date.now() - 30 * 60 * 1000,
    tags: ["web-search"], evidenceKind: "web", evidenceSources: ["https://example.com"],
  });
  const recentActionTypes = ["proactive-research", "search-web", "learn-topic"] as const;
  ego.behaviorLog.push(...recentActionTypes.map((actionType, index) => ({
    id: `recent-action-${index}`, actionType, thoughtType: "conversation-replay" as const,
    hourOfDay: 12, urgentNeeds: [], outcome: "success" as const, timestamp: Date.now() - 20 * 60 * 1000,
  })));
  const message = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "meaningful continuity",
    priority: 75, source: "user-interaction", relatedNeeds: [], motivation: "connect",
    suggestedAction: "send-message",
  } as const;
  const research = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "research topic",
    priority: 72, source: "user-interaction", relatedNeeds: [], motivation: "research",
    suggestedAction: "proactive-research",
  } as const;
  type SelectionInternals = {
    selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined;
  };
  const internals = service as unknown as SelectionInternals;
  assert.equal(internals.selectBestOpportunity([message, research], ego), message);
});

test("discovery actions rotate toward a type not attempted recently", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  ego.behaviorLog.push({
    id: "recent-content", actionType: "proactive-content-push", thoughtType: "opportunity-detected",
    hourOfDay: 12, urgentNeeds: [], outcome: "success", timestamp: Date.now() - 30 * 60 * 1000,
  });
  const content = {
    type: "opportunity-detected", trigger: "curiosity", triggerDetail: "content",
    priority: 73, source: "user-interaction", relatedNeeds: [], motivation: "share",
    suggestedAction: "proactive-content-push",
  } as const;
  const learn = {
    type: "learn-topic", trigger: "curiosity", triggerDetail: "learn",
    priority: 60, source: "user-interaction", relatedNeeds: [], motivation: "learn",
    suggestedAction: "learn-topic",
  } as const;
  type SelectionInternals = { selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined };
  const internals = service as unknown as SelectionInternals;
  assert.equal(internals.selectBestOpportunity([content, learn], ego), learn);
});

test("accelerated selection rotates after a considered but unsent content push", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  const ego = createDefaultEgoState();
  const content = {
    type: "opportunity-detected", trigger: "curiosity", triggerDetail: "content",
    priority: 99, source: "user-interaction", relatedNeeds: [], motivation: "share",
    suggestedAction: "proactive-content-push",
  } as const;
  const checkIn = {
    type: "help-offer", trigger: "connection", triggerDetail: "useful check-in",
    priority: 98, source: "scheduled", relatedNeeds: [], motivation: "help",
    suggestedAction: "proactive-check-in",
  } as const;
  type SelectionInternals = {
    recentActionHistory: string[];
    selectBestOpportunity<T>(items: T[], state: EgoState): T | undefined;
  };
  const internals = service as unknown as SelectionInternals;
  internals.recentActionHistory = ["proactive-content-push"];
  assert.equal(internals.selectBestOpportunity([content, checkIn], ego), checkIn);
});

test("an untried proactive check-in is not permanently starved by chat messages", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  ego.behaviorLog.push(...(["proactive-content-push", "proactive-research", "search-web", "learn-topic"] as const)
    .map((actionType, index) => ({
      id: `discovery-${index}`, actionType, thoughtType: "conversation-replay" as const,
      hourOfDay: 12, urgentNeeds: [], outcome: "success" as const, timestamp: Date.now() - 30 * 60 * 1000,
    })));
  ego.memories.push({
    id: "grounded", type: "learning", content: "Grounded result", emotion: 0, valence: "neutral",
    importance: 0.6, timestamp: Date.now() - 30 * 60 * 1000, tags: ["web-search"],
    evidenceKind: "web", evidenceSources: ["https://example.com"],
  });
  const message = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "message", priority: 75,
    source: "user-interaction", relatedNeeds: [], motivation: "connect", suggestedAction: "send-message",
  } as const;
  const checkIn = {
    type: "opportunity-detected", trigger: "need", triggerDetail: "check in", priority: 58,
    source: "user-interaction", relatedNeeds: [], motivation: "check in", suggestedAction: "proactive-check-in",
  } as const;
  type SelectionInternals = { selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined };
  const internals = service as unknown as SelectionInternals;
  assert.equal(internals.selectBestOpportunity([message, checkIn], ego), checkIn);
});

test("an unsent proactive message is not removed by thought-type repetition filtering", () => {
  const service = new ThoughtService();
  const ego = createDefaultEgoState();
  ego.memories.push({
    id: "recent-discovery-for-repetition-test", type: "learning", content: "Recent web discovery",
    emotion: 0, valence: "neutral", importance: 0.6, timestamp: Date.now() - 10 * 60 * 1000,
    tags: ["web-search"], evidenceKind: "web", evidenceSources: ["https://example.com"],
  });
  ego.behaviorLog.push(...(["proactive-content-push", "proactive-research", "search-web", "learn-topic"] as const)
    .map((actionType, index) => ({
      id: `repetition-discovery-${index}`, actionType, thoughtType: "conversation-replay" as const,
      hourOfDay: 12, urgentNeeds: [], outcome: "success" as const, timestamp: Date.now() - 10 * 60 * 1000,
    })));
  const message = {
    type: "bond-deepen", trigger: "bonding", triggerDetail: "meaningful continuity",
    priority: 75, source: "user-interaction", relatedNeeds: [], motivation: "connect",
    suggestedAction: "send-message",
  } as const;
  const research = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "research topic",
    priority: 72, source: "user-interaction", relatedNeeds: [], motivation: "research",
    suggestedAction: "proactive-research",
  } as const;
  type SelectionInternals = {
    recentThoughtTypes: string[];
    getOpportunityAction(item: any, ego: EgoState): string | undefined;
    selectBestOpportunity<T>(items: T[], ego: EgoState): T | undefined;
  };
  const internals = service as unknown as SelectionInternals;
  internals.recentThoughtTypes = ["bond-deepen"];
  const nonRepeating = [message, research].filter((item) =>
    item.suggestedAction === "proactive-research"
      || internals.getOpportunityAction(item, ego) === "send-message"
      || !internals.recentThoughtTypes.includes(item.type));
  assert.equal(internals.selectBestOpportunity(nonRepeating, ego), message);
});

test("proactive quality gate rejects permission-seeking menu questions", () => {
  assert.deepEqual(
    assessOutgoingProactiveMessage("你想先查看 ETH 回测结果，还是直接定位某个脚本进行部署？"),
    { ok: false, reason: "permission-menu-question" },
  );
  assert.deepEqual(
    assessOutgoingProactiveMessage("你更想先核实回测时的手续费与滑点设置，还是先查看服务器 /diskb/btc_1 下的实盘交易日志？"),
    { ok: false, reason: "permission-menu-question" },
  );
  assert.deepEqual(
    assessOutgoingProactiveMessage("我怀疑当前最优回测结果可能没有足够考虑真实手续费与滑点的影响。"),
    { ok: false, reason: "unsupported-local-evidence-speculation" },
  );
  assert.deepEqual(
    assessOutgoingProactiveMessage("V39 的 OOS MaxDD 为 48.2%，比 V38 低 3.1 个百分点。"),
    { ok: true },
  );
});

test("proactive quality gate rejects stale resolved SSH config confirmation", () => {
  assert.deepEqual(
    assessOutgoingProactiveMessage("For 192.168.1.206, can we confirm sshd_config has PermitRootLogin yes and the key is in /root/.ssh/authorized_keys?"),
    { ok: false, reason: "resolved-ssh-config-confirmation" },
  );
});

test("a third consecutive inquiry-like private thought becomes natural silence", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-question-silence-"));
  const storePath = path.join(directory, "ego.json");
  try {
    const service = new ThoughtService({ storePath });
    const ego = await service.getEgoState();
    type Internals = {
      recentCognitiveMoves: string[];
      incubatePrivateThoughtSeed(thought: any, opportunity: any, ego: EgoState): Promise<boolean>;
    };
    const internals = service as unknown as Internals;
    internals.recentCognitiveMoves = ["question", "speculation"];
    const incubated = await internals.incubatePrivateThoughtSeed({
      id: "q3", type: "conversation-replay", content: "我想先确认 V38/V39 的具体 OOS CAGR 和 MaxDrawDown。",
      trigger: "memory", source: "memory-recall", triggerDetail: "versions", motivation: "uncertainty",
      targetMetrics: [], priority: 60, createdAt: Date.now(), expiresAt: Date.now() + 1000,
      executed: false, relatedNeeds: [], actionType: "none",
    }, undefined, ego);
    assert.equal(incubated, false);
    assert.deepEqual(internals.recentCognitiveMoves, ["question", "speculation", "silence"]);
    assert.equal((await new ThoughtPool(path.join(directory, "thought-pool.json")).load()).candidates.length, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("private stimulus cooldown does not suppress executable search work", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-stimulus-cooldown-"));
  const storePath = path.join(directory, "ego.json");
  try {
    const opportunity = {
      type: "conversation-replay", trigger: "memory", triggerDetail: "SSH access",
      priority: 70, source: "user-interaction", relatedNeeds: [], motivation: "unresolved",
      suggestedAction: "search-web",
    } as const;
    const stimulusKey = "conversation-replay|user-interaction|memory|search-web|ssh access";
    await new ThoughtPool(path.join(directory, "thought-pool.json")).addCandidate({
      content: "Could SSH access still be unresolved?", stimulusKey,
      sourceMemoryIds: ["m1"], sourceClusters: ["operations"],
      cognitiveMove: "question", qualityFlags: [],
      scores: { novelty: 0.8, coherence: 0.9, resonance: 0.7, userRelevance: 0.8 },
    });
    const service = new ThoughtService({ storePath, thoughtFrequency: 0.3 });
    type CooldownInternals = {
      initializeThoughtPool(): Promise<void>;
      filterSuppressedOpportunities(opportunities: readonly any[]): any[];
    };
    const internals = service as unknown as CooldownInternals;
    await internals.initializeThoughtPool();
    assert.deepEqual(internals.filterSuppressedOpportunities([opportunity]), [opportunity]);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("shadow emergence only writes Thought Pool and never executes or increments thoughts", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-shadow-"));
  const storePath = path.join(directory, "ego.json");
  try {
    const service = new ThoughtService({ storePath, shadowThoughtRate: 1 });
    await service.recordInteractionWithText({ type: "inbound", text: "A hidden dialog retained stale state." });
    await service.recordInteractionWithText({ type: "inbound", text: "An API reconnect changed the visible order state." });
    let actionCalls = 0;
    type ShadowInternals = {
      shadowLLMGenerator?: (prompt: string) => Promise<string>;
      maybeGenerateShadowThought(): Promise<void>;
      executeThoughtAction(): Promise<void>;
    };
    const internals = service as unknown as ShadowInternals;
    internals.shadowLLMGenerator = async () => "Hidden state and observed state may diverge after reconnection.";
    internals.executeThoughtAction = async () => { actionCalls += 1; };
    await internals.maybeGenerateShadowThought();

    const ego = await service.getEgoState();
    const pool = JSON.parse(await fs.promises.readFile(path.join(directory, "thought-pool.json"), "utf8")) as {
      candidates: Array<{ shadow: boolean; state: string }>;
    };
    assert.equal(ego.totalThoughts, 0);
    assert.equal(actionCalls, 0);
    assert.equal(pool.candidates.length, 1);
    assert.equal(pool.candidates[0].shadow, true);
    assert.equal(pool.candidates[0].state, "new");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("semantic intent classification supports languages without keyword tables", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-semantics-"));
  const storePath = path.join(directory, "ego.json");
  try {
    const service = new ThoughtService({ storePath, cognitionMode: "primary" });
    const german = "Bitte untersuche den Verbindungsabbruch und führe anschließend die Prüfung erneut aus.";
    await service.recordInteractionWithText({ type: "inbound", text: german, messageId: "de-1" });
    type SemanticInternals = { llmGenerator?: (prompt: string) => Promise<string> };
    (service as unknown as SemanticInternals).llmGenerator = async () =>
      '{"facts":[],"semanticSignals":["problem","execution-directive","topic-shift"],"topicTags":["connection reliability","integration test"],"languageCode":"de"}';
    await service.extractUserFacts(german, "de-1");
    const signals = ["problem", "execution-directive", "topic-shift"];
    const ego = await service.getEgoState();
    assert.deepEqual(ego.memories.at(-1)?.semanticSignals, signals);
    assert(ego.memories.at(-1)?.tags.includes("topic:connection-reliability"));
    assert.equal(ego.userLanguage, "de");
    const intentions = JSON.parse(await fs.promises.readFile(path.join(directory, "intentions.json"), "utf8"));
    assert.equal(intentions.intentions.length, 1);
    assert.equal(intentions.intentions[0].desiredState, german);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("language context follows arbitrary model language codes without translation tables", () => {
  const ego = createDefaultEgoState();
  ego.userLanguage = "ar";
  ego.recentUserMessages = ["أفضل الردود المختصرة والمباشرة"];
  assert.equal(supportsLocalMessageTemplate(ego), null);
  const instruction = buildUserLanguageInstruction(ego);
  assert.match(instruction, /BCP-47 ar/);
  assert.doesNotMatch(instruction, /otherwise English/);
});

test("multilingual preference direction is model-structured rather than keyword-matched", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-preference-direction-"));
  try {
    const service = new ThoughtService({ storePath: path.join(directory, "ego.json") });
    type SemanticInternals = { llmGenerator?: (prompt: string) => Promise<string> };
    (service as unknown as SemanticInternals).llmGenerator = async () => JSON.stringify([{
      aspect: "topic_preference",
      preference: "لا أريد المزيد من رسائل التسويق",
      direction: "avoid",
      confidence: 0.95,
      source: "explicit",
    }]);
    const result = await service.extractUserPreferences("لا أريد المزيد من رسائل التسويق");
    assert.equal(result.preferences[0]?.direction, "avoid");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("conversation replay follows the latest semantic turn instead of reviving an older question", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  ego.memories = [
    {
      id: "old-question", type: "interaction", content: "Kannst du das frühere Kontingent erklären",
      emotion: 0, valence: "neutral", importance: 0.7, timestamp: now - 30 * 60 * 1000,
      tags: ["conversation", "inbound"], semanticSignals: ["question"],
    },
    {
      id: "new-direction", type: "interaction", content: "Analysiere jetzt bitte ausschließlich die Handelsstrategie",
      emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
      tags: ["conversation", "inbound"], semanticSignals: ["execution-directive", "topic-shift"],
    },
  ];
  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("frühere Kontingent")), false);
  assert(opportunities.some((item) => item.triggerDetail.includes("Handelsstrategie")));
});

test("project cockpit requires verified project evidence and reports each update once", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.projectContexts = [{
    root: "C:\\work\\reliable-service", name: "reliable-service", source: "agent-tool", confidence: 1,
    lastObservedAt: now - 5 * 60 * 1000, lastModifiedAt: now - 10 * 60 * 1000,
    observedFiles: ["src/worker.ts"], modifiedFiles: ["src/worker.ts"], verificationCommands: ["npm test"],
  }];

  const cockpit = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { projectCockpit: true },
  }).find((item) => item.actionParams?.projectCockpit === true);
  assert.ok(cockpit);
  assert.equal(cockpit?.suggestedAction, "proactive-check-in");
  assert.match(String(cockpit?.actionParams?.projectVerification), /npm test/);

  ego.memories.push({
    id: "cockpit-delivered", type: "interaction", content: "Verified project update delivered.",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now,
    tags: ["conversation", "outbound", "proactive", "project-cockpit"],
  });
  const repeated = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { projectCockpit: true },
  });
  assert.equal(repeated.some((item) => item.actionParams?.projectCockpit === true), false);
});

test("interest radar rotates a sourced exploration lens every six hours", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.userFacts.push({
    id: "interest-radar", category: "interest", content: "Reliable autonomous systems and agent evaluation",
    confidence: 0.9, source: "explicit", firstMentionedAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 2 * 60 * 60 * 1000, timesConfirmed: 2,
  });
  const radar = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { interestRadar: true },
  }).find((item) => item.suggestedAction === "proactive-content-push");
  assert.ok(radar);
  assert.equal(radar?.actionParams?.interestRadar, true);
  assert.equal(typeof radar?.actionParams?.explorationLens, "string");

  ego.memories.push({
    id: "recent-radar", type: "learning", content: "Recent radar delivery", emotion: 0.2,
    valence: "positive", importance: 0.5, timestamp: now - 2 * 60 * 60 * 1000,
    tags: ["learning", "proactive-content-push", "interest-radar"], evidenceKind: "web",
    evidenceSources: ["https://example.com"],
  });
  const rested = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { interestRadar: true },
  });
  assert.equal(rested.some((item) => item.suggestedAction === "proactive-content-push"), false);

  ego.memories[ego.memories.length - 1]!.timestamp = now - 7 * 60 * 60 * 1000;
  const eligibleAgain = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { interestRadar: true },
  });
  assert.equal(eligibleAgain.some((item) => item.suggestedAction === "proactive-content-push"), true);
});

test("interest radar separates discovery subjects from operating preferences", async () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.userFacts.push({
    id: "restart-procedure", category: "project",
    content: "A working gateway restart command is the canonical restart method after code changes.",
    confidence: 1, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesConfirmed: 2,
  }, {
    id: "project-location", category: "project",
    content: "openclaw-soul project located in K:\\test_code",
    confidence: 1, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesConfirmed: 2,
  });
  ego.userPreferences.push({
    id: "operating-preference", aspect: "topic_preference",
    preference: "workspace-specific operational procedures recorded in TOOLS.md",
    confidence: 0.95, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesObserved: 2,
  });
  const ctx = { ...context(ego), proactivePortfolio: { interestRadar: true } };
  const radar = detectThoughtOpportunities(ctx).find((item) =>
    item.suggestedAction === "proactive-content-push");
  const interests = String(radar?.actionParams?.interests ?? "");
  assert.match(interests, /openclaw-soul/i);
  assert.match(interests, /AI companion reliability/i);
  assert.doesNotMatch(interests, /gateway restart|TOOLS\.md|test_code/i);

  let capturedPrompt = "";
  await generateIntelligentThought(ctx, {
    preferOpportunity: radar,
    llmGenerator: async (prompt) => {
      capturedPrompt = prompt;
      return "Investigate a recent external development in autonomous agent evaluation.";
    },
  });
  assert.match(capturedPrompt, /outward-looking discovery thought/);
  assert.match(capturedPrompt, /openclaw-soul/i);
  assert.doesNotMatch(capturedPrompt, /canonical restart method|workspace-specific operational procedures/i);
});

test("operational project facts never become a learn-topic replay", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.userFacts.push({
    id: "project-location", category: "project",
    content: "openclaw-soul project located in K:\\test_code",
    confidence: 1, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesConfirmed: 2,
  }, {
    id: "acceptance", category: "project",
    content: "Soul Autopilot two-phase acceptance test in progress for openclaw-soul project",
    confidence: 1, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesConfirmed: 2,
  });
  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) =>
    item.suggestedAction === "learn-topic" && /project located|acceptance test/i.test(item.triggerDetail)), false);
});

test("interest radar gives every exploration lens a distinct persistent topic key", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.userFacts.push({
    id: "interest", category: "interest", content: "Reliable autonomous systems and agent evaluation",
    confidence: 0.9, source: "explicit", firstMentionedAt: now - 86_400_000,
    updatedAt: now - 3_600_000, timesConfirmed: 2,
  });
  const first = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { interestRadar: true },
  }).find((item) => item.suggestedAction === "proactive-content-push");
  assert.ok(first?.actionParams?.proactiveTopicKey);
  assert.equal(first?.actionParams?.proactiveLane, "interest");
  assert.equal(typeof first?.actionParams?.proactiveEvidenceAt, "number");
});

test("curiosity companion asks one focused question per day and rotates for two weeks", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.userFacts = [];

  const first = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { curiosityCompanion: true },
  }).find((item) => item.actionParams?.profileDiscovery === true);
  assert.ok(first);
  assert.equal(first?.actionParams?.proactiveLane, "curiosity");

  ego.proactiveThoughtState = { topicAttempts: [{
    topicKey: String(first?.actionParams?.proactiveTopicKey),
    lane: "curiosity",
    subject: String(first?.actionParams?.dailyHelpContext),
    attemptedAt: now - 2 * 60 * 60 * 1000,
    evidenceAt: 0,
    outcome: "delivered",
  }] };
  const sameDay = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { curiosityCompanion: true },
  });
  assert.equal(sameDay.some((item) => item.actionParams?.profileDiscovery === true), false);

  ego.proactiveThoughtState.topicAttempts[0]!.attemptedAt = now - 25 * 60 * 60 * 1000;
  const nextDay = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { curiosityCompanion: true },
  }).find((item) => item.actionParams?.profileDiscovery === true);
  assert.ok(nextDay);
  assert.notEqual(nextDay?.actionParams?.proactiveTopicKey, first?.actionParams?.proactiveTopicKey);
});

test("continuity companion follows up once on a completed concrete problem", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.lastInteractionTime = now - 22 * 60 * 60 * 1000;
  ego.memories = [
    {
      id: "deployment-problem", type: "interaction",
      content: "The deployment worker loses its retry state after a restart.",
      emotion: -0.2, valence: "negative", importance: 0.9, timestamp: now - 26 * 60 * 60 * 1000,
      tags: ["conversation", "inbound", "topic:deployment"], semanticSignals: ["problem"],
    },
    {
      id: "deployment-answer", type: "interaction",
      content: "Persist the retry state before scheduling another worker attempt, then verify recovery after restart.",
      emotion: 0.2, valence: "positive", importance: 0.8, timestamp: now - 25 * 60 * 60 * 1000,
      tags: ["conversation", "outbound", "proactive", "topic:deployment"],
    },
  ];

  const candidate = detectThoughtOpportunities({
    ...context(ego), timeSinceLastInteraction: 22 * 60 * 60 * 1000,
    proactivePortfolio: { continuityCompanion: true },
  }).find((item) => item.actionParams?.continuityReview === true);
  assert.ok(candidate);
  assert.equal(candidate?.suggestedAction, "proactive-check-in");
  assert.equal(candidate?.actionParams?.continuityReviewMemoryId, "deployment-problem");

  ego.memories.push({
    id: "continuity-delivered", type: "interaction", content: "A focused outcome review.",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now,
    tags: ["conversation", "outbound", "proactive", "continuity-review:deployment-problem"],
  });
  const repeated = detectThoughtOpportunities({
    ...context(ego), timeSinceLastInteraction: 22 * 60 * 60 * 1000,
    proactivePortfolio: { continuityCompanion: true },
  });
  assert.equal(repeated.some((item) => item.actionParams?.continuityReview === true), false);
});

test("continuity companion stops when the user closes or adopts the prior thread", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.memories = [
    {
      id: "prior-problem", type: "interaction", content: "The scheduled job sometimes times out.",
      emotion: -0.2, valence: "negative", importance: 0.8, timestamp: now - 28 * 60 * 60 * 1000,
      tags: ["conversation", "inbound"], semanticSignals: ["problem"],
    },
    {
      id: "prior-answer", type: "interaction", content: "Bound the request and persist the retry attempt before running it again.",
      emotion: 0.1, valence: "positive", importance: 0.8, timestamp: now - 27 * 60 * 60 * 1000,
      tags: ["conversation", "outbound", "proactive"],
    },
    {
      id: "user-adopted", type: "interaction", content: "I used that approach and it is resolved.",
      emotion: 0.2, valence: "positive", importance: 0.7, timestamp: now - 24 * 60 * 60 * 1000,
      tags: ["conversation", "inbound"], semanticSignals: ["adopted", "closure"],
    },
  ];
  const opportunities = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { continuityCompanion: true },
  });
  assert.equal(opportunities.some((item) => item.actionParams?.continuityReview === true), false);
});

test("explicit user commitments enter the agenda ledger without treating a request as a commitment", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-agenda-ledger-"));
  const storePath = path.join(directory, "ego.json");
  const service = new ThoughtService({ storePath });
  const message = "I will compare the two hosting options this week and choose one based on recovery cost.";
  try {
    await service.recordInteractionWithText({ type: "inbound", text: message, messageId: "agenda-message" });
    type AgendaInternals = { llmGenerator?: (prompt: string) => Promise<string> };
    (service as unknown as AgendaInternals).llmGenerator = async () => JSON.stringify({
      facts: [],
      agenda: [{
        kind: "decision",
        title: "Choose a hosting option based on recovery cost",
        nextStep: "Compare the two hosting options",
        successSignal: "One option is selected with recovery cost documented",
        timeHorizon: "this week",
        confidence: 0.95,
        status: "active",
      }],
      semanticSignals: [], topicTags: [], languageCode: "en",
    });
    await service.extractUserFacts(message, "agenda-message");
    const stored = await service.getEgoState();
    assert.equal(stored.agendaItems.length, 1);
    assert.equal(stored.agendaItems[0]?.kind, "decision");
    assert.equal(stored.agendaItems[0]?.nextStep, "Compare the two hosting options");

    (service as unknown as AgendaInternals).llmGenerator = async () => JSON.stringify({
      facts: [], agenda: [], semanticSignals: ["execution-directive"], topicTags: [], languageCode: "en",
    });
    await service.extractUserFacts("Please inspect the gateway logs now.", "assistant-request");
    assert.equal((await service.getEgoState()).agendaItems.length, 1);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("agenda companion reviews only a due active user agenda revision", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.agendaItems.push({
    id: "hosting-decision", kind: "decision", title: "Choose a hosting option based on recovery cost",
    nextStep: "Compare the two hosting options", successSignal: "One option is selected with recovery cost documented",
    confidence: 0.95, status: "active", createdAt: now - 4 * 24 * 60 * 60 * 1000,
    updatedAt: now - 4 * 24 * 60 * 60 * 1000, nextReviewAt: now - 60 * 1000,
  });
  const candidate = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { agendaCompanion: true },
  }).find((item) => item.actionParams?.agendaReview === true);
  assert.ok(candidate);
  assert.equal(candidate?.actionParams?.agendaItemId, "hosting-decision");

  ego.memories.push({
    id: "agenda-delivered", type: "interaction", content: "A focused decision checkpoint.",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now,
    tags: ["conversation", "outbound", "proactive", `agenda-review:hosting-decision:${ego.agendaItems[0]!.updatedAt}`],
  });
  const repeated = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { agendaCompanion: true },
  });
  assert.equal(repeated.some((item) => item.actionParams?.agendaReview === true), false);
});

test("adopted decision records receive one outcome checkpoint after a delay", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.agendaItems.push({
    id: "decision-agenda", kind: "decision", title: "Choose a hosting option",
    confidence: 0.95, status: "active", createdAt: now - 6 * 24 * 60 * 60 * 1000,
    updatedAt: now - 6 * 24 * 60 * 60 * 1000,
  });
  ego.decisionRecords.push({
    id: "decision-record", agendaItemId: "decision-agenda", agendaRevision: ego.agendaItems[0]!.updatedAt,
    title: "Choose a hosting option", recommendation: "Prefer the option with the lower recovery cost.",
    evidenceSummary: ["Recovery cost is the stated decision rule."], expectedSignal: "Recovery cost is documented.",
    status: "adopted", createdAt: now - 5 * 24 * 60 * 60 * 1000, outboundAt: now - 4 * 24 * 60 * 60 * 1000,
  });
  const candidate = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { agendaCompanion: true },
  }).find((item) => item.actionParams?.decisionOutcomeReview === true);
  assert.ok(candidate);
  assert.equal(candidate?.actionParams?.decisionRecordId, "decision-record");

  ego.memories.push({
    id: "outcome-checkpoint", type: "interaction", content: "A focused decision outcome check.",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now,
    tags: ["conversation", "outbound", "proactive", "decision-outcome-review:decision-record"],
  });
  const repeated = detectThoughtOpportunities({
    ...context(ego), proactivePortfolio: { agendaCompanion: true },
  });
  assert.equal(repeated.some((item) => item.actionParams?.decisionOutcomeReview === true), false);
});

test("an explicit outcome report updates only a recently linked decision record", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-decision-feedback-"));
  const storePath = path.join(directory, "ego.json");
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.agendaItems.push({
    id: "decision-agenda", kind: "decision", title: "Choose a hosting option",
    confidence: 0.95, status: "active", createdAt: now - 5 * 24 * 60 * 60 * 1000,
    updatedAt: now - 5 * 24 * 60 * 60 * 1000,
  });
  ego.decisionRecords.push({
    id: "decision-record", agendaItemId: "decision-agenda", agendaRevision: ego.agendaItems[0]!.updatedAt,
    title: "Choose a hosting option", recommendation: "Prefer lower recovery cost.", evidenceSummary: [],
    status: "adopted", createdAt: now - 4 * 24 * 60 * 60 * 1000, outboundAt: now - 3 * 24 * 60 * 60 * 1000,
  });
  ego.memories.push({
    id: "decision-message", type: "interaction", content: "Decision checkpoint delivered.",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 3 * 24 * 60 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive", `agenda-review:decision-agenda:${ego.agendaItems[0]!.updatedAt}`],
  });
  await saveEgoStore(storePath, { version: 3, ego, createdAt: now, updatedAt: now });
  const service = new ThoughtService({ storePath });
  const outcome = "I selected the lower-cost option, and the recovery budget is now documented.";
  try {
    await service.recordInteractionWithText({ type: "inbound", text: outcome, messageId: "decision-outcome" });
    type SemanticInternals = { llmGenerator?: (prompt: string) => Promise<string> };
    (service as unknown as SemanticInternals).llmGenerator = async () => JSON.stringify({
      semanticSignals: ["outcome-report"], languageCode: "en",
    });
    await service.classifyInteractionSemantics(outcome, "decision-outcome");
    const stored = await service.getEgoState();
    assert.equal(stored.decisionRecords[0]?.status, "completed");
    assert.equal(stored.decisionRecords[0]?.outcomeNote, outcome);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("a withheld daily-help attempt rotates to a different grounded focus", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.activeTasks = [];
  ego.userFacts = [
    {
      id: "first", category: "project", content: "Build a reliable recovery checkpoint for long running background work.",
      confidence: 0.95, source: "explicit", firstMentionedAt: now - 60 * 60 * 1000,
      updatedAt: now - 60 * 60 * 1000, timesConfirmed: 1,
    },
    {
      id: "second", category: "interest", content: "Improve proactive messages with evidence and varied useful reasoning angles.",
      confidence: 0.95, source: "explicit", firstMentionedAt: now - 2 * 60 * 60 * 1000,
      updatedAt: now - 2 * 60 * 60 * 1000, timesConfirmed: 1,
    },
  ];
  const baseline = detectThoughtOpportunities({
    ...context(ego), timeSinceLastInteraction: 3 * 60 * 60 * 1000,
  }).find((item) => item.type === "help-offer");
  assert.ok(baseline);

  ego.proactiveThoughtState = { topicAttempts: [{
    topicKey: String(baseline?.actionParams?.proactiveTopicKey),
    lane: baseline?.actionParams?.proactiveLane as "project" | "interest",
    subject: String(baseline?.actionParams?.dailyHelpContext),
    attemptedAt: now - 30 * 60 * 1000,
    evidenceAt: Number(baseline?.actionParams?.proactiveEvidenceAt),
    outcome: "quality-rejected",
    detail: "skipped-future-promise",
  }] };
  const rotated = detectThoughtOpportunities({
    ...context(ego), timeSinceLastInteraction: 3 * 60 * 60 * 1000,
  }).find((item) => item.type === "help-offer");
  assert.ok(rotated);
  assert.notEqual(rotated?.actionParams?.dailyHelpContext, baseline?.actionParams?.dailyHelpContext);
  assert.notEqual(rotated?.actionParams?.dailyHelpAngle, baseline?.actionParams?.dailyHelpAngle);
});

test("daily help excludes internal task and self-goal churn from user-visible thought", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.goals.push({
    id: "self-improve", title: "Self Improve", description: "Observe logs and improve Soul",
    progress: 0, status: "active", createdAt: now, updatedAt: now, goalFamily: "improvement",
  });
  ego.activeTasks = Array.from({ length: 13 }, (_, index) => ({
    id: `internal-${index}`, title: "Subagent improvement: openclaw-soul",
    description: "Inspect internal runtime behavior and improve the plugin.", status: "in-progress" as const,
    createdAt: now - index * 60_000, updatedAt: now - index * 60_000, steps: [],
    requiresWritePermission: true, resultDelivered: false, maintenanceDomain: "subagent-reliability",
  }));
  ego.userFacts.push({
    id: "user-interest", category: "interest", content: "Evidence-based decision support for long-term projects",
    confidence: 0.95, source: "explicit", firstMentionedAt: now - 60_000,
    updatedAt: now - 60_000, timesConfirmed: 1,
  });

  const daily = detectThoughtOpportunities(context(ego)).find((item) => item.actionParams?.dailyHelp === true);
  assert.ok(daily);
  assert.equal(daily?.actionParams?.proactiveLane, "interest");
  assert.doesNotMatch(String(daily?.actionParams?.dailyHelpContext), /Subagent|Self Improve/i);
});

test("rejected proactive topics rest across restarts while another lane remains available", () => {
  const now = Date.now();
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.userFacts = [{
    id: "project", category: "project", content: "Build durable recovery checkpoints for background jobs",
    confidence: 0.95, source: "explicit", firstMentionedAt: now - 3_600_000,
    updatedAt: now - 3_600_000, timesConfirmed: 1,
  }, {
    id: "interest", category: "interest", content: "Explore practical evaluation methods for autonomous agents",
    confidence: 0.95, source: "explicit", firstMentionedAt: now - 7_200_000,
    updatedAt: now - 7_200_000, timesConfirmed: 1,
  }];
  const first = detectThoughtOpportunities(context(ego)).find((item) => item.actionParams?.dailyHelp === true);
  assert.ok(first);
  ego.proactiveThoughtState = { topicAttempts: [{
    topicKey: String(first?.actionParams?.proactiveTopicKey),
    lane: first?.actionParams?.proactiveLane as "project" | "interest",
    subject: String(first?.actionParams?.dailyHelpContext),
    attemptedAt: now,
    evidenceAt: Number(first?.actionParams?.proactiveEvidenceAt),
    outcome: "quality-rejected",
  }] };

  const afterRestart = structuredClone(ego);
  const second = detectThoughtOpportunities(context(afterRestart)).find((item) => item.actionParams?.dailyHelp === true);
  assert.ok(second);
  assert.notEqual(second?.actionParams?.proactiveTopicKey, first?.actionParams?.proactiveTopicKey);
  assert.notEqual(second?.actionParams?.proactiveLane, first?.actionParams?.proactiveLane);
});

test("a topic-local quality rejection does not throttle every proactive lane", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  const internals = service as unknown as {
    updateNoProgressBackoff(actionType: string, result: string): void;
    noProgressActionBackoff: Record<string, { count: number; until: number }>;
  };
  internals.updateNoProgressBackoff("proactive-check-in", "skipped-future-promise");
  assert.equal(internals.noProgressActionBackoff["proactive-check-in"], undefined);
  internals.updateNoProgressBackoff("proactive-check-in", "skipped-no-llm");
  const refreshed = service as unknown as {
    noProgressActionBackoff: Record<string, { count: number; until: number }>;
  };
  assert.equal(refreshed.noProgressActionBackoff["proactive-check-in"]?.count, 1);
});

test("content-gate skips do not create proactive backoff pressure", () => {
  const service = new ThoughtService({ thoughtFrequency: 0.35 });
  const internals = service as unknown as {
    updateNoProgressBackoff(actionType: string, result: string): void;
    noProgressActionBackoff: Record<string, { count: number; until: number }>;
  };
  internals.updateNoProgressBackoff("proactive-check-in", "skipped-no-content");
  assert.equal(internals.noProgressActionBackoff["proactive-check-in"], undefined);
  internals.updateNoProgressBackoff("proactive-check-in", "skipped-incomplete-message");
  assert.equal(internals.noProgressActionBackoff["proactive-check-in"], undefined);
});

test("a substantive outbound answer closes the latest question replay", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 4 * 60 * 60 * 1000;
  ego.memories = [{
    id: "architecture-question", type: "interaction",
    content: "Is the current plugin architecture controllable, and what design risks remain?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 4 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "development", "design"], semanticSignals: ["question"],
  }, {
    id: "architecture-answer", type: "interaction",
    content: "The architecture remains controllable because cognition, expression, and actions have separate gates. The main remaining risk is repeated replay of already answered work, so closure must be durable and independently testable.",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 2 * 60 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive", "development", "design"],
  }];

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("current plugin architecture")), false);
});

test("an unrelated late outbound message does not falsely close a question", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 4 * 60 * 60 * 1000;
  ego.memories = [{
    id: "retry-question", type: "interaction",
    content: "What retry policy should the project use for idempotent jobs?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 4 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "project:jobs", "topic:retries"], semanticSignals: ["question"],
  }, {
    id: "unrelated-message", type: "interaction",
    content: "A short walk and a glass of water may make the afternoon easier. This note is unrelated to engineering work and contains no project guidance.",
    emotion: 0.2, valence: "positive", importance: 0.5, timestamp: now - 2 * 60 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive", "topic:wellbeing"],
  }];

  const replay = detectThoughtOpportunities(context(ego)).find((item) =>
    item.triggerDetail.includes("retry policy"));
  assert.equal(replay?.suggestedAction, "search-web");
  assert.equal(replay?.actionParams?.conversationReplayMemoryId, "retry-question");
});

test("durable replay progress converts research into one delivery attempt", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 60 * 60 * 1000;
  ego.memories = [{
    id: "researched-question", type: "interaction",
    content: "What recovery guarantees does a durable scheduler provide after a process restart?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:scheduler"], semanticSignals: ["question"],
  }];
  ego.conversationReplayState = {
    "researched-question": {
      sourceTimestamp: now - 60 * 60 * 1000,
      researchAttempts: 1,
      deliveryAttempts: 0,
      lastResearchAt: now - 30 * 60 * 1000,
    },
  };

  const replay = detectThoughtOpportunities(context(ego)).find((item) =>
    item.triggerDetail.includes("durable scheduler"));
  assert.equal(replay?.suggestedAction, "send-message");
  assert.equal(replay?.actionParams?.conversationReplayMemoryId, "researched-question");
});

test("exhausted replay delivery cannot starve later proactive candidates", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 8 * 60 * 60 * 1000;
  ego.memories = [{
    id: "exhausted-question", type: "interaction",
    content: "What are the unresolved tradeoffs in the old deployment design?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 8 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:deployment"], semanticSignals: ["question"],
  }];
  ego.conversationReplayState = {
    "exhausted-question": {
      sourceTimestamp: now - 8 * 60 * 60 * 1000,
      researchAttempts: 1,
      deliveryAttempts: 2,
      exhaustedAt: now - 4 * 60 * 60 * 1000,
    },
  };

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("old deployment question")), false);
});

test("overnight replay simulation performs at most one research and one delivery", () => {
  const ego = createDefaultEgoState();
  const originalNow = Date.now;
  const base = originalNow();
  ego.lastInteractionTime = base;
  ego.memories = [{
    id: "overnight-question", type: "interaction",
    content: "What is the safest retry design for the overnight worker?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: base,
    tags: ["conversation", "inbound", "topic:worker"], semanticSignals: ["question"],
  }];
  ego.conversationReplayState = {};
  let researchCount = 0;
  let deliveryCount = 0;

  try {
    for (let cycle = 1; cycle <= 24; cycle++) {
      const cycleNow = base + cycle * 30 * 60 * 1000;
      Date.now = () => cycleNow;
      const replay = detectThoughtOpportunities(context(ego)).find((item) =>
        item.actionParams?.conversationReplayMemoryId === "overnight-question");
      if (replay?.suggestedAction === "search-web") {
        researchCount += 1;
        ego.conversationReplayState!["overnight-question"] = {
          sourceTimestamp: base,
          researchAttempts: 1,
          deliveryAttempts: 0,
          lastResearchAt: cycleNow,
        };
      } else if (replay?.suggestedAction === "send-message") {
        deliveryCount += 1;
        ego.conversationReplayState!["overnight-question"] = {
          ...ego.conversationReplayState!["overnight-question"],
          deliveryAttempts: 1,
          lastDeliveryAt: cycleNow,
          closedAt: cycleNow,
        };
        ego.memories.push({
          id: "overnight-answer", type: "interaction",
          content: "Use bounded retries, persist attempt state, and make successful delivery close the source question across process restarts.",
          emotion: 0, valence: "neutral", importance: 0.8, timestamp: cycleNow,
          tags: ["conversation", "outbound", "proactive", "conversation-replay-answer:overnight-question"],
        });
      }
    }
  } finally {
    Date.now = originalNow;
  }

  assert.equal(researchCount, 1);
  assert.equal(deliveryCount, 1);
});

test("search execution persists replay progress across process restarts", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-replay-progress-"));
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  const stateDir = path.join(directory, "state");
  const storePath = path.join(stateDir, "soul", "ego.json");
  process.env.OPENCLAW_STATE_DIR = stateDir;

  try {
    const ego = createDefaultEgoState();
    const sourceTimestamp = Date.now() - 20 * 60 * 1000;
    const question: SoulMemory = {
      id: "persisted-replay-question", type: "interaction",
      content: "How should idempotent background jobs recover after a restart?",
      emotion: 0, valence: "neutral", importance: 0.8, timestamp: sourceTimestamp,
      tags: ["conversation", "inbound", "topic:jobs"], semanticSignals: ["question"],
    };
    ego.memories = [question];
    await saveEgoStore(storePath, { version: 3, ego, createdAt: Date.now(), updatedAt: Date.now() });

    const thought: Thought = {
      id: "persisted-replay-thought", type: "conversation-replay",
      content: "Research a bounded recovery policy for the unanswered job question.",
      trigger: "memory", source: "user-interaction", triggerDetail: "unanswered question",
      motivation: "Provide one grounded answer", targetMetrics: [], priority: 70,
      createdAt: Date.now(), expiresAt: Date.now() + 60_000, executed: false,
      relatedNeeds: ["connection"], actionType: "search-web",
      actionParams: {
        query: question.content,
        conversationReplayMemoryId: question.id,
        conversationReplaySourceTimestamp: sourceTimestamp,
      },
    };
    await executeThoughtAction(thought, ego, {
      llmGenerator: async () => "Persist the attempt counter, use bounded retries, and close the source question after confirmed delivery.",
    });

    const stored = JSON.parse(await fs.promises.readFile(storePath, "utf8"));
    const progress = stored.ego.conversationReplayState[question.id];
    assert.equal(progress.researchAttempts, 1);
    assert.equal(progress.deliveryAttempts, 0);
    assert.equal(progress.sourceTimestamp, sourceTimestamp);
  } finally {
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("outbound messages never become conversation replay sources", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 3 * 60 * 60 * 1000;
  ego.memories = [{
    id: "inbound-question", type: "interaction",
    content: "What tradeoff matters most in the queue design?",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 3 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:queue"], semanticSignals: ["question"],
  }, {
    id: "outbound-answer", type: "interaction",
    content: "The distinctive outbound answer says bounded retries matter more than raw throughput because recovery must remain observable and reversible.",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 2 * 60 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive", "topic:queue"],
  }];

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("distinctive outbound answer")), false);
});

test("simple follow-up never treats Soul's latest outbound message as a user turn", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  ego.memories = [{
    id: "user-note", type: "interaction",
    content: "Thanks, I will review the proposal later.",
    emotion: 0, valence: "neutral", importance: 0.5, timestamp: now - 20 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["closure"],
  }, {
    id: "soul-note", type: "interaction",
    content: "A detailed proactive report that Soul just delivered.",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive"],
  }];

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("detailed proactive report")), false);
});

test("model-backed learning attempts prevent repeated project and challenge loops", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  const project = "Build a durable queue with observable recovery state";
  const challenge = "The nightly worker failed after a process restart and lost its retry state.";
  ego.lastInteractionTime = now - 4 * 60 * 60 * 1000;
  ego.userFacts.push({
    id: "queue-project", category: "project", content: project, confidence: 0.95,
    source: "explicit", firstMentionedAt: now - 2 * 24 * 60 * 60 * 1000,
    updatedAt: now - 2 * 24 * 60 * 60 * 1000, timesConfirmed: 1,
  });
  ego.memories = [{
    id: "worker-challenge", type: "interaction", content: challenge,
    emotion: -0.2, valence: "negative", importance: 0.8, timestamp: now - 4 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:worker"], semanticSignals: ["problem"],
  }, {
    id: "project-learning", type: "learning",
    content: `Learned "${project}": Persist recovery state before scheduling another attempt.`,
    emotion: 0.2, valence: "positive", importance: 0.6, timestamp: now - 2 * 60 * 60 * 1000,
    tags: ["learning", "reflection", project.toLowerCase()], evidenceKind: "model",
  }, {
    id: "challenge-learning", type: "learning",
    content: `Search topic (LLM): ${challenge.slice(0, 50)}. Understanding: bounded retries need durable state.`,
    emotion: 0.2, valence: "positive", importance: 0.6, timestamp: now - 60 * 60 * 1000,
    tags: ["search", "llm-fallback", challenge.slice(0, 50).toLowerCase()], evidenceKind: "model",
  }];

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes(`User's project: "${project}`)), false);
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("User had a challenge")), false);
});

test("challenge follow-up uses the newest recent problem and a durable source id", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 3 * 60 * 60 * 1000;
  ego.memories = [{
    id: "older-problem", type: "interaction",
    content: "The older batch problem failed during shutdown and lost progress.",
    emotion: -0.2, valence: "negative", importance: 0.7,
    timestamp: now - 2 * 24 * 60 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["problem"],
  }, {
    id: "newer-problem", type: "interaction",
    content: "The recent notification problem failed to preserve its delivery receipt.",
    emotion: -0.2, valence: "negative", importance: 0.8,
    timestamp: now - 3 * 60 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["problem"],
  }];

  const followUp = detectThoughtOpportunities(context(ego)).find((item) =>
    item.triggerDetail.includes("User had a challenge"));
  assert.match(followUp?.triggerDetail ?? "", /recent notification problem/);
  assert.equal(followUp?.actionParams?.conversationReplayMemoryId, "newer-problem");
});

test("stale profile challenges are not revived as fresh research", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 9 * 24 * 60 * 60 * 1000;
  ego.memories = [{
    id: "stale-problem", type: "interaction",
    content: "The stale archival problem failed many weeks ago and is no longer active.",
    emotion: -0.2, valence: "negative", importance: 0.7,
    timestamp: now - 9 * 24 * 60 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["problem"],
  }];

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.triggerDetail.includes("User had a challenge")), false);
});

test("structured semantics route a non-English code-change directive to the agent", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  ego.memories = [{
    id: "arabic-code-change", type: "interaction",
    content: "حدّث المكوّن وأصلح الخلل ثم تحقق من النتيجة",
    emotion: 0, valence: "neutral", importance: 0.9, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "inbound"],
    semanticSignals: ["execution-directive", "code-change", "verification"],
  }];
  const opportunities = detectThoughtOpportunities(context(ego));
  const replay = opportunities.find((item) => item.triggerDetail.includes("حدّث المكوّن"));
  assert.equal(replay?.suggestedAction, "run-agent-task");
});

test("local backtest result questions route to local analysis instead of search-web", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  ego.memories = [{
    id: "backtest-question", type: "interaction",
    content: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["question"],
  }];
  const opportunities = detectThoughtOpportunities(context(ego));
  const replay = opportunities.find((item) =>
    item.type === "conversation-replay" && item.actionParams?.requiresLocalEvidence === true);
  assert.equal(replay?.suggestedAction, "analyze-problem");
  assert.equal(replay?.actionParams?.requiresLocalEvidence, true);
});

test("local evidence questions reuse known target context instead of creating a missing-target block", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  ego.mentalContext.backgroundConcerns = [
    "192.168.1.206",
    "/diskb/btc_1",
    "SSH key access to 192.168.1.206 is confirmed working; the remote /diskb/btc_1 logs have been accessed successfully.",
  ];
  ego.memories = [{
    id: "backtest-question", type: "interaction",
    content: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["question"],
  }, {
    id: "remote-context", type: "interaction",
    content: "观察一下192.168.1.206上ETH实盘交易有没有成功过？在/diskb/btc_1目录下。",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 60 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["execution-directive"],
  }];

  const targets = collectKnownLocalEvidenceTargets(ego, ego.memories[0].content);
  assert(targets.includes("192.168.1.206"));
  assert(targets.includes("/diskb/btc_1"));

  const opportunities = detectThoughtOpportunities(context(ego));
  const replay = opportunities.find((item) =>
    item.type === "conversation-replay" && item.triggerDetail.includes("回测"));
  assert.equal(replay?.suggestedAction, "analyze-problem");
  assert.deepEqual(replay?.actionParams?.localEvidenceTargets, targets);
});

test("local evidence questions are not replayed after an internal missing-target result", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  const question = "现在最优的回测结果是哪一个？收益和回撤分别是多少？";
  ego.memories = [{
    id: "backtest-question", type: "interaction",
    content: question,
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["question"],
  }];
  ego.activeTasks.push({
    id: "missing-local-evidence",
    title: `User asked about "${question}" — inspect local logs/files instead of relying on model memory`,
    description: question,
    status: "completed",
    createdAt: now - 5 * 60 * 1000,
    updatedAt: now - 5 * 60 * 1000,
    completedAt: now - 5 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: [
      "Status: blocked",
      "Reason: local-evidence-target-missing",
      `Context: ${question}`,
    ].join("\n"),
  });

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) =>
    item.type === "conversation-replay" &&
    item.suggestedAction === "analyze-problem" &&
    item.triggerDetail.includes("回测")), false);
});

test("proactive content push pauses while a recent local-evidence miss is unresolved", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 30 * 60 * 1000;
  ego.userFacts.push({
    id: "interest",
    category: "interest",
    content: "Crypto trading strategy analysis and optimization",
    confidence: 0.9,
    source: "explicit",
    firstMentionedAt: now - 60 * 60 * 1000,
    updatedAt: now - 60 * 60 * 1000,
    timesConfirmed: 1,
  });
  ego.memories = [{
    id: "old-topic", type: "interaction",
    content: "继续研究 ETH 交易策略",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: now - 30 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["execution-directive"],
  }];
  ego.activeTasks.push({
    id: "missing-local-evidence",
    title: "User asked about local backtest results",
    description: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    status: "completed",
    createdAt: now - 20 * 60 * 1000,
    updatedAt: now - 20 * 60 * 1000,
    completedAt: now - 20 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: "Status: blocked\nReason: local-evidence-target-missing",
  });

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.suggestedAction === "proactive-content-push"), false);
});

test("permission-style semantic rejection labels share one repair category", () => {
  for (const reason of [
    "permission-menu-question",
    "asks-question-and-permission",
    "asks-permission",
    "asks-user-choice",
    "permission-ask",
    "future-work-promise",
    "meta-work-promise",
  ]) {
    assert.equal(isRepairableProactiveQualityReason(reason), true, reason);
  }
  assert.equal(
    isRepairableProactiveQualityReason("fabricated metrics and implicitly asks approval"),
    false,
  );
  assert.equal(isRepairableProactiveQualityReason("unsupported-local-evidence-speculation"), false);
  assert.equal(isRepairableProactiveQualityReason("short-stable-label"), false);
});

test("quality skips remain visible while pacing and missing-evidence skips stay neutral", () => {
  assert.equal(__testOnlyClassifySkipOutcome("skipped-rate-limit"), "no-response");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-similar-recent"), "no-response");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-no-search-evidence"), "no-response");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-provider-pressure"), "no-response");
  // defensive skip guards (waste-prevention) are also normal operation
  assert.equal(__testOnlyClassifySkipOutcome("skipped-meaningless-query"), "no-response");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-ego-state"), "no-response");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-no-learning"), "no-response");

  assert.equal(__testOnlyClassifySkipOutcome("skipped-quality-gate"), "irrelevant");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-no-value"), "irrelevant");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-meta-work-promise"), "irrelevant");
  assert.equal(__testOnlyClassifySkipOutcome("skipped-permission-menu-question"), "irrelevant");
});

test("goal-alignment maintenance coexists with proactive content discovery", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 30 * 60 * 1000;
  ego.goals.push({
    id: "goal-alignment",
    title: "Make Soul more proactive, useful, and human-like",
    description: "Keep maintenance tied to a more proactive, useful, human-like Soul.",
    progress: 10,
    status: "active",
    createdAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
  });
  ego.userPreferences.push({
    id: "goal-alignment-pref",
    aspect: "communication_style",
    preference: "more proactive and human-like",
    confidence: 0.95,
    source: "explicit",
    firstMentionedAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
    timesObserved: 1,
  });
  ego.userFacts.push({
    id: "goal-alignment-fact",
    category: "project",
    content: "openclaw-soul should keep improving autonomously",
    confidence: 0.9,
    source: "explicit",
    firstMentionedAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
    timesConfirmed: 1,
  });
  ego.behaviorLog.push({
    id: "failed-proactive-help",
    actionType: "proactive-content-push",
    thoughtType: "opportunity-detected",
    hourOfDay: 12,
    urgentNeeds: [],
    outcome: "irrelevant",
    timestamp: now - 30 * 60 * 1000,
  });

  const maintenance = buildMaintenanceBacklog(ego);
  assert.equal(maintenance[0]?.domain, "goal-alignment");
  assert(maintenance[0] && maintenance[0].score >= 60);
  assert.match(maintenance[0]?.userBenefit ?? "", /user receives/i);
  assert((maintenance[0]?.acceptanceCriteria.length ?? 0) >= 2);

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.suggestedAction === "proactive-content-push"), true);
  const maintenanceOpportunity = detectMaintenanceOpportunities(context(ego))
    .find((item) => item.type === "self-improvement-monitor");
  assert(maintenanceOpportunity);
  assert.match(String(maintenanceOpportunity.actionParams?.maintenanceUserBenefit), /user receives/i);
  assert(Array.isArray(maintenanceOpportunity.actionParams?.acceptanceCriteria));
});

test("goal-alignment ignores generic send-message replay noise", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  for (const need of Object.values(ego.needs)) {
    need.current = need.ideal;
  }
  ego.goals = [];
  ego.userPreferences = [];
  ego.userFacts = [];
  ego.activeTasks = [];
  ego.behaviorLog = [{
    id: "generic-send-message",
    actionType: "send-message",
    thoughtType: "conversation-replay",
    hourOfDay: 12,
    urgentNeeds: [],
    outcome: "success",
    timestamp: now - 5 * 60 * 1000,
  }];

  const maintenance = buildMaintenanceBacklog(ego);
  assert.equal(maintenance.some((item) => item.domain === "goal-alignment"), false);
});

test("legacy maintenance backlog cannot bypass user-benefit and acceptance gates", () => {
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.userPreferences = [];
  ego.userFacts = [];
  ego.behaviorLog = [];
  ego.activeTasks = [];
  ego.mentalContext.maintenanceBacklog = [{
    domain: "goal-alignment",
    label: "Legacy alignment",
    objective: "Keep improving",
    nextStep: "Pick something",
    preferredAction: "subagent-improve",
    score: 90,
    evidence: ["old scheduler state"],
    alignedGoals: ["Self-Improve"],
    alignmentSummary: "legacy",
    lastSeenAt: Date.now(),
  } as any];

  assert.equal(buildMaintenanceBacklog(ego).length, 0);
});

test("local-evidence missing state suppresses relationship and generic learning nudges", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 45 * 60 * 1000;
  ego.userFacts.push({
    id: "interest",
    category: "interest",
    content: "Crypto trading strategy analysis and optimization",
    confidence: 0.9,
    source: "explicit",
    firstMentionedAt: now - 60 * 60 * 1000,
    updatedAt: now - 60 * 60 * 1000,
    timesConfirmed: 1,
  });
  ego.memories = [{
    id: "backtest-question", type: "interaction",
    content: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 50 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:trading-backtesting"], semanticSignals: ["question"],
  }];
  ego.activeTasks.push({
    id: "missing-local-evidence",
    title: "User asked about local backtest results",
    description: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    status: "completed",
    createdAt: now - 20 * 60 * 1000,
    updatedAt: now - 20 * 60 * 1000,
    completedAt: now - 20 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: "Status: blocked\nReason: local-evidence-target-missing",
  });

  const opportunities = detectThoughtOpportunities(context(ego));
  assert.equal(opportunities.some((item) => item.type === "bond-deepen"), false);
  assert.equal(opportunities.some((item) => item.suggestedAction === "learn-topic"), false);
  assert.equal(opportunities.some((item) => item.suggestedAction === "send-message"), false);
});

test("local-evidence missing block persists until a newer inbound turn", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 3 * 60 * 60 * 1000;
  ego.userFacts.push({
    id: "interest",
    category: "interest",
    content: "Crypto trading strategy analysis and optimization",
    confidence: 0.9,
    source: "explicit",
    firstMentionedAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
    timesConfirmed: 1,
  });
  ego.memories = [{
    id: "original-question", type: "interaction",
    content: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 4 * 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:trading-backtesting"], semanticSignals: ["question"],
  }];
  ego.activeTasks.push({
    id: "old-missing-local-evidence",
    title: "User asked about local backtest results",
    description: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    status: "completed",
    createdAt: now - 3 * 60 * 60 * 1000,
    updatedAt: now - 3 * 60 * 60 * 1000,
    completedAt: now - 3 * 60 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: "Status: blocked\nReason: local-evidence-target-missing",
  });

  const blocked = detectThoughtOpportunities(context(ego));
  assert.equal(blocked.some((item) => item.type === "bond-deepen"), false);
  assert.equal(blocked.some((item) => item.suggestedAction === "proactive-content-push"), false);
  assert.equal(blocked.some((item) => item.suggestedAction === "learn-topic"), false);

  ego.memories.push({
    id: "new-user-turn", type: "interaction",
    content: "先不用管回测了，继续优化 soul。",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["topic-shift"],
  });
  ego.lastInteractionTime = now - 10 * 60 * 1000;
  const released = detectThoughtOpportunities({
    ...context(ego),
    timeSinceLastInteraction: 45 * 60 * 1000,
  });
  assert(released.some((item) =>
    item.type === "help-offer" && item.suggestedAction === "proactive-check-in"));
});

test("known local evidence target releases the broad missing-evidence silence", () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.lastInteractionTime = now - 45 * 60 * 1000;
  ego.userFacts.push({
    id: "interest",
    category: "interest",
    content: "Crypto trading strategy analysis and optimization",
    confidence: 0.9,
    source: "explicit",
    firstMentionedAt: now - 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
    timesConfirmed: 1,
  });
  ego.mentalContext.backgroundConcerns = ["192.168.1.206", "/diskb/btc_1"];
  ego.memories = [{
    id: "original-question", type: "interaction",
    content: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 60 * 60 * 1000,
    tags: ["conversation", "inbound", "topic:trading-backtesting"], semanticSignals: ["question"],
  }];
  ego.activeTasks.push({
    id: "missing-local-evidence",
    title: "User asked about local backtest results",
    description: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    status: "completed",
    createdAt: now - 30 * 60 * 1000,
    updatedAt: now - 30 * 60 * 1000,
    completedAt: now - 30 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: "Status: blocked\nReason: local-evidence-target-missing",
  });

  const opportunities = detectThoughtOpportunities(context(ego));
  assert(opportunities.some((item) => item.suggestedAction === "proactive-content-push"));
});

test("unsupported local-metric private thoughts become natural silence", async () => {
  const ego = createDefaultEgoState();
  const now = Date.now();
  ego.activeTasks.push({
    id: "missing-local-evidence",
    title: "User asked about local backtest results",
    description: "现在最优的回测结果是哪一个？收益和回撤分别是多少？",
    status: "completed",
    createdAt: now - 20 * 60 * 1000,
    updatedAt: now - 20 * 60 * 1000,
    completedAt: now - 20 * 60 * 1000,
    sourceThoughtId: "thought-1",
    steps: [],
    requiresWritePermission: false,
    resultDelivered: true,
    result: "Status: blocked\nReason: local-evidence-target-missing",
  });
  const service = new ThoughtService();
  const internals = service as unknown as {
    incubatePrivateThoughtSeed: (
      thought: {
        content: string;
      },
      opportunity: DetectedThoughtOpportunity | undefined,
      ego: EgoState,
    ) => Promise<boolean>;
  };
  const incubated = await internals.incubatePrivateThoughtSeed({
    content: "想确认一下 V38 与 V39 的 OOS CAGR 和最大回撤差异。",
  }, undefined, ego);
  assert.equal(incubated, false);
});

test("shadow thoughts do not incubate unsupported local evidence questions while blocked", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-shadow-local-evidence-"));
  const storePath = path.join(directory, "ego.json");
  try {
    const now = Date.now();
    const ego = createDefaultEgoState();
    ego.memories = [
      {
        id: "deploy-question",
        type: "interaction",
        content: "本地回测通过后部署到服务器，需要观察 eth_live.log。",
        emotion: 0,
        valence: "neutral",
        importance: 0.8,
        timestamp: now - 10 * 60 * 1000,
        tags: ["conversation", "inbound"],
        semanticSignals: ["execution-directive"],
      },
      {
        id: "deploy-context",
        type: "interaction",
        content: "继续检查部署后的实盘日志和交易数据。",
        emotion: 0,
        valence: "neutral",
        importance: 0.7,
        timestamp: now - 9 * 60 * 1000,
        tags: ["conversation", "inbound"],
        semanticSignals: ["execution-directive"],
      },
    ];
    ego.activeTasks.push({
      id: "missing-local-evidence",
      title: "User asked about local deployment logs",
      description: "部署后检查 eth_live.log 是否异常",
      status: "completed",
      createdAt: now - 8 * 60 * 1000,
      updatedAt: now - 8 * 60 * 1000,
      completedAt: now - 8 * 60 * 1000,
      sourceThoughtId: "thought-1",
      steps: [],
      requiresWritePermission: false,
      resultDelivered: true,
      result: "Status: blocked\nReason: local-evidence-target-missing",
    });
    await saveEgoStore(storePath, { version: 3, ego, createdAt: now, updatedAt: now });

    const service = new ThoughtService({ storePath, shadowThoughtRate: 1 });
    const internals = service as unknown as {
      shadowLLMGenerator: (prompt: string) => Promise<string>;
      lastShadowThoughtAt: number;
      maybeGenerateShadowThought(): Promise<void>;
    };
    internals.shadowLLMGenerator = async () => JSON.stringify({
      thought: "本地回测通过后部署到服务器，是否会出现 eth_live.log 中缺失或异常交易数据？",
      cognitiveMove: "question",
      qualityFlags: [],
    });
    internals.lastShadowThoughtAt = 0;

    await internals.maybeGenerateShadowThought();

    const pool = await new ThoughtPool(path.join(directory, "thought-pool.json")).load();
    assert.equal(pool.candidates.length, 0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("search-web identifies local project evidence queries before LLM fallback", () => {
  assert.equal(isLocalProjectEvidenceQuery("现在最优的回测结果是哪一个？收益和回撤分别是多少？"), true);
  assert.equal(isLocalProjectEvidenceQuery("TypeScript decorators proposal current status"), false);
});

test("legacy unverified learning cannot resurface as factual thought", () => {
  const ego = createDefaultEgoState();
  ego.goals = [];
  const now = Date.now();
  const memories: SoulMemory[] = Array.from({ length: 3 }, (_, index) => ({
    id: `learning-${index}`, type: "learning" as const, content: `Unsupported model claim ${index}`,
    emotion: 0, valence: "neutral" as const, importance: 0.8, timestamp: now - index * 1000,
    tags: ["learning"],
  }));
  ego.memories = memories;
  assert.equal(detectThoughtOpportunities(context(ego)).some((item) => item.type === "memory-resurface"), false);
  memories.forEach((memory) => { memory.evidenceKind = "web"; });
  assert.equal(detectThoughtOpportunities(context(ego)).some((item) => item.type === "memory-resurface"), true);
});

test("configured LLM failure does not fall back to a mechanical structured thought", async () => {
  const ctx = context(createDefaultEgoState());
  ctx.ego.memories.push({
    id: "stimulus", type: "interaction", content: "What architecture would fit this system?",
    emotion: 0, valence: "neutral", importance: 0.7, timestamp: Date.now() - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["question"],
  });
  const opportunity: DetectedThoughtOpportunity = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "a substantive current topic",
    priority: 80, source: "user-interaction", relatedNeeds: ["growth"], motivation: "understand it",
  };
  await assert.rejects(
    generateIntelligentThought(ctx, {
      preferOpportunity: opportunity,
      llmGenerator: async () => { throw new Error("Soul LLM thought lane budget exhausted"); },
    }),
    /thought lane budget exhausted/,
  );
});

test("proactive messaging has no daily count limit and remains frequency-paced", () => {
  const now = Date.now();
  const memories: SoulMemory[] = Array.from({ length: 30 }, (_, index) => ({
    id: `proactive-${index}`,
    type: "interaction",
    content: `Topic-${index}: independent technical evidence number ${index} is ready for review.`,
    emotion: 0.5,
    valence: "positive",
    importance: 0.7,
    timestamp: now - (index + 2) * 30 * 60 * 1000,
    tags: ["conversation", "outbound", "proactive"],
  }));

  assert.equal(
    getProactiveMessageLimitReasonForMemories(memories, "A botanical observation about seasonal growth is ready to share.", 0.5),
    null,
  );
  memories[0].timestamp = now - 5 * 60 * 1000;
  assert.equal(
    getProactiveMessageLimitReasonForMemories(memories, "Another useful proactive update.", 0.5),
    "skipped-rate-limit",
  );
  memories[0].timestamp = now - 3 * 60 * 60 * 1000;
  memories[0].content = "Commit bd1d7cd fixed the `goal-alignment` false-positive loop in `intelligent-thought.ts`.";
  assert.equal(
    getProactiveMessageLimitReasonForMemories(
      memories,
      "A different experiment around `goal-alignment` in `intelligent-thought.ts` follows from bd1d7cd.",
      0.5,
    ),
    "skipped-similar-recent",
  );
});

test("all opportunity priorities use the model and preserve complete thought content", async () => {
  const ctx = context(createDefaultEgoState());
  ctx.ego.memories.push({
    id: "low-priority-stimulus", type: "interaction", content: "A small detail is still worth considering.",
    emotion: 0, valence: "neutral", importance: 0.4, timestamp: Date.now() - 10 * 60 * 1000,
    tags: ["conversation", "inbound"], semanticSignals: ["question"],
  });
  const completeThought = "一段完整的分析。".repeat(80);
  const opportunity: DetectedThoughtOpportunity = {
    type: "memory-resurface", trigger: "memory", triggerDetail: "a quiet low-priority memory",
    priority: 10, source: "memory-recall", relatedNeeds: [], motivation: "develop the thought",
  };
  let calls = 0;
  const thought = await generateIntelligentThought(ctx, {
    preferOpportunity: opportunity,
    llmGenerator: async () => { calls += 1; return completeThought; },
  });
  assert.equal(calls, 1);
  assert.equal(thought.content, completeThought);
});

test("LLM thought context excludes stale turns outside the current conversation window", async () => {
  const ego = createDefaultEgoState();
  ego.goals = [];
  const now = Date.now();
  ego.memories = [
    {
      id: "stale", type: "interaction", content: "Invent a daily query counter in usage.json",
      emotion: 0, valence: "neutral", importance: 0.5, timestamp: now - 6 * 60 * 60 * 1000,
      tags: ["conversation", "inbound"],
    },
    {
      id: "current", type: "interaction", content: "Können Maschinen von der Stille zwischen Wörtern träumen?",
      emotion: 0, valence: "neutral", importance: 0.8, timestamp: now - 10 * 60 * 1000,
      tags: ["conversation", "inbound"], semanticSignals: ["question"],
    },
  ];
  const ctx = context(ego);
  const opportunity: DetectedThoughtOpportunity = {
    type: "conversation-replay", trigger: "curiosity", triggerDetail: "current philosophical question",
    priority: 80, source: "user-interaction", relatedNeeds: ["growth"], motivation: "reflect",
  };
  let prompt = "";
  await generateIntelligentThought(ctx, {
    preferOpportunity: opportunity,
    llmGenerator: async (value) => { prompt = value; return "Vielleicht liegt der Traum im Zwischenraum."; },
  });
  assert(prompt.includes("Können Maschinen"));
  assert.equal(prompt.includes("usage.json"), false);
});

test("LLM thought context requires an information advance over recent private conclusions", async () => {
  const ego = createDefaultEgoState();
  ego.goals = [];
  ego.memories.push({
    id: "current-problem",
    type: "interaction",
    content: "The gateway restart breaks autonomous task verification.",
    emotion: 0,
    valence: "neutral",
    importance: 0.8,
    timestamp: Date.now() - 10 * 60 * 1000,
    tags: ["conversation", "inbound"],
    semanticSignals: ["problem"],
  });
  const ctx = context(ego);
  const opportunity: DetectedThoughtOpportunity = {
    type: "conversation-replay",
    trigger: "curiosity",
    triggerDetail: "restart interrupts verification",
    priority: 80,
    source: "user-interaction",
    relatedNeeds: ["growth"],
    motivation: "understand the unresolved reliability gap",
  };
  let prompt = "";
  await generateIntelligentThought(ctx, {
    preferOpportunity: opportunity,
    recentThoughts: [
      "The task lifecycle needs a persistent checkpoint after gateway restart.",
      "Verification must happen after the new gateway process becomes ready.",
    ],
    recentCognitiveMoves: ["reflection", "causal-analysis"],
    llmGenerator: async (value) => {
      prompt = value;
      return "The restart acknowledgement should carry the task checkpoint generation.";
    },
  });

  assert.match(prompt, /Recent private conclusions already explored/);
  assert.match(prompt, /persistent checkpoint/);
  assert.match(prompt, /Recent reasoning approaches/);
  assert.match(prompt, /causal-analysis/);
  assert.match(prompt, /counterexample, comparison, synthesis, experiment design/);
  assert.match(prompt, /add information rather than merely add words/);
  assert.match(prompt, /return exactly NO_THOUGHT/);
});
