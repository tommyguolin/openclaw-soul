import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildUserDirectiveIntention, isExplicitUserDirective } from "../src/intention/formation.js";
import { IntentionStore } from "../src/intention/store.js";
import { ExpressionStore } from "../src/expression/store.js";
import { ExpressionFeedbackStore } from "../src/expression/feedback-store.js";
import {
  inferExpressionFeedback,
  inferNoReplyFeedback,
  summarizeProactiveHelpQuality,
} from "../src/expression/feedback.js";
import { ThoughtService } from "../src/thought-service.js";
import { WorkHandoffStore } from "../src/handoff/store.js";

test("directive formation separates requested work from explanation questions", () => {
  assert.equal(isExplicitUserDirective("请检查部署日志并定位 timeout"), true);
  assert.equal(isExplicitUserDirective("Please inspect the deployment logs"), true);
  assert.equal(isExplicitUserDirective("如何检查部署日志？"), false);
  assert.equal(isExplicitUserDirective("Why does the timeout happen?"), false);
});

test("IntentionStore persists and deduplicates a user directive by origin", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-intentions-"));
  const store = new IntentionStore(path.join(dir, "intentions.json"));
  const input = buildUserDirectiveIntention("请检查部署日志", "message-1");
  const first = await store.add(input);
  const second = await store.add(input);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.intention.id, second.intention.id);
  assert.equal((await store.load()).intentions.length, 1);
  assert.match(first.intention.evidenceNeeded.join(" "), /clear user-facing outcome report/);
});

test("structured semantics give an Arabic code-change directive concrete completion evidence", () => {
  const intention = buildUserDirectiveIntention(
    "حدّث المكوّن وأصلح الخلل",
    "message-arabic-change",
    undefined,
    ["execution-directive", "code-change"],
  );
  assert(intention.evidenceNeeded.includes("concrete changed files"));
  assert(intention.evidenceNeeded.includes("relevant verification command passes"));
  assert.equal(intention.urgency, 0.8);
});

test("a persisted host-agent handoff restores project scope and acceptance criteria after restart", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-handoff-restart-"));
  try {
    const egoPath = path.join(dir, "ego.json");
    const projectDir = path.join(dir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });
    await fs.promises.writeFile(path.join(projectDir, "package.json"), "{}", "utf8");
    const firstService = new ThoughtService({ storePath: egoPath, cognitionMode: "primary" });
    await firstService.recordInteractionWithText({
      type: "inbound",
      text: "请实现项目修复并运行测试",
      messageId: "handoff-directive-1",
    });
    const intentions = JSON.parse(await fs.promises.readFile(path.join(dir, "intentions.json"), "utf8"));
    const intention = intentions.intentions[0];
    const handoffStore = new WorkHandoffStore(path.join(dir, "work-handoffs.json"));
    const handoff = await handoffStore.upsert({
      intentionId: intention.id,
      objective: intention.desiredState,
      targetProjectRoot: projectDir,
      sessionKey: "agent:main:feishu:direct:user",
      phase: "implementing",
      acceptanceCriteria: intention.evidenceNeeded,
      observedFiles: ["src/app.ts"],
      modifiedFiles: ["src/app.ts"],
      verificationCommands: [],
      failedTools: [],
    });
    const intentionStore = new IntentionStore(path.join(dir, "intentions.json"));
    await intentionStore.add(buildUserDirectiveIntention("请分析另一个项目", "other-directive"));

    const restartedService = new ThoughtService({ storePath: egoPath, cognitionMode: "primary" });
    const thought = {
      id: "handoff-continuation",
      type: "self-improvement-monitor",
      content: "Continue the current verified project work",
      trigger: "opportunity",
      source: "system-monitor",
      triggerDetail: "durable handoff",
      motivation: "Continue the user's project task",
      targetMetrics: [],
      priority: 90,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      executed: false,
      relatedNeeds: [],
      actionType: "observe-and-improve",
      cognitiveKind: "task-continuation",
    } as any;
    const internals = restartedService as unknown as {
      attachIntentionToOperationalWork(item: any): Promise<void>;
    };
    await internals.attachIntentionToOperationalWork(thought);
    assert.equal(thought.actionParams.intentionId, intention.id);
    assert.equal(thought.actionParams.workHandoffId, handoff.id);
    assert.equal(thought.actionParams.projectRoot, projectDir);
    assert.equal(thought.actionParams.priorWorkPhase, "implementing");
    assert.match(thought.actionParams.acceptanceCriteria.join(" "), /concrete changed files/);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("a handoff whose local project disappeared is not restored", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-stale-handoff-"));
  try {
    const project = path.join(dir, "ephemeral-project");
    await fs.promises.mkdir(project, { recursive: true });
    const store = new WorkHandoffStore(path.join(dir, "work-handoffs.json"));
    await store.upsert({
      intentionId: "intent-stale",
      objective: "fix the ephemeral project",
      targetProjectRoot: project,
      phase: "implementing",
      acceptanceCriteria: ["concrete changed files"],
      observedFiles: [],
      modifiedFiles: [],
      verificationCommands: [],
      failedTools: [],
    });
    await fs.promises.rm(project, { recursive: true, force: true });
    assert.equal(await store.latestForIntention("intent-stale"), undefined);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("ExpressionStore separates proposal creation from sent/withheld resolution", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expressions-"));
  const store = new ExpressionStore(path.join(dir, "expression-proposals.json"));
  const proposal = await store.propose({
    sourceType: "task-result", sourceId: "task-1", content: "Root cause found", reason: "result ready",
  });
  assert.equal(proposal.status, "pending");
  const withheld = await store.resolve(proposal.id, false, "bad-timing");
  assert.equal(withheld?.status, "withheld");
  assert.equal(withheld?.withheldReason, "bad-timing");

  const delivered = await store.propose({
    sourceType: "thought", sourceId: "thought-2", content: "Internal draft", reason: "candidate",
  });
  await store.resolve(delivered.id, true, undefined, "The complete text delivered to the user.");
  assert.equal((await store.load()).proposals.find((item) => item.id === delivered.id)?.content,
    "The complete text delivered to the user.");
});

test("expression feedback keeps observations separate and no-reply neutral", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-feedback-"));
  const store = new ExpressionFeedbackStore(path.join(dir, "feedback.json"), "adaptive");
  const proposal = {
    id: "proposal-1", sourceType: "thought" as const, sourceId: "thought-1",
    content: "The timeout may be caused by long embedding input", reason: "mature thought",
    status: "sent" as const, createdAt: Date.now(), evaluatedAt: Date.now(),
  };
  const noReply = await store.observeNoReply(proposal);
  assert.deepEqual(noReply.observations, ["no-reply-window"]);
  assert.equal(noReply.inference.label, "unclear");
  assert.equal((await store.load()).policy.samples, 0);

  const reply = await store.observeReply(proposal, "这个提醒时机不对，请稍后再说", "reply-1");
  assert.equal(reply.observations.includes("explicit-negative"), true);
  assert.equal(reply.inference.label, "bad-timing");
  const adapted = await store.load();
  assert.equal(adapted.policy.samples, 1);
  assert.equal(adapted.policy.minimumAgeMultiplier > 1, true);
});

test("adaptive feedback uses only the latest inference for each proposal", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-latest-feedback-"));
  try {
    const filePath = path.join(dir, "feedback.json");
    await fs.promises.writeFile(filePath, JSON.stringify({
      version: 1,
      updatedAt: 2,
      policy: { minimumAgeMultiplier: 3, valueThresholdDelta: 0.2, interruptionCost: 1, samples: 99 },
      events: [
        { id: "old-negative", proposalId: "proposal-1", observedAt: 1,
          inference: { label: "not-useful", confidence: 0.9 }, observations: ["explicit-negative"] },
        { id: "new-positive", proposalId: "proposal-1", observedAt: 2,
          inference: { label: "useful", confidence: 0.9 }, observations: ["explicit-positive"] },
      ],
    }), "utf8");

    const policy = (await new ExpressionFeedbackStore(filePath, "adaptive").load()).policy;
    assert.deepEqual(policy, {
      minimumAgeMultiplier: 1, valueThresholdDelta: -0.025, interruptionCost: 0.5, samples: 1,
    });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("ExpressionStore repairs legacy sentinel outputs that were falsely marked sent", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-repair-"));
  try {
    const store = new ExpressionStore(path.join(dir, "expressions.json"));
    const falseSend = await store.propose({
      sourceType: "thought", sourceId: "research-empty", content: "no-actionable-topic-found", reason: "legacy result",
    });
    const realSend = await store.propose({
      sourceType: "thought", sourceId: "real-message", content: "A concrete finding", reason: "delivered",
    });
    await store.resolve(falseSend.id, true);
    await store.resolve(realSend.id, true);

    assert.deepEqual(await store.repairLegacyFalseSends(), [falseSend.id]);
    const proposals = (await store.load()).proposals;
    assert.equal(proposals.find((item) => item.id === falseSend.id)?.status, "withheld");
    assert.equal(proposals.find((item) => item.id === realSend.id)?.status, "sent");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("adaptive feedback slows cadence after repeated no-reply without rating content negatively", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-pacing-"));
  const store = new ExpressionFeedbackStore(path.join(dir, "feedback.json"), "adaptive");
  for (let index = 0; index < 3; index += 1) {
    await store.observeNoReply({
      id: `proposal-${index}`, sourceType: "thought", sourceId: `thought-${index}`,
      content: "A grounded proactive suggestion", reason: "mature thought",
      status: "sent", createdAt: Date.now(), evaluatedAt: Date.now(),
    });
  }
  const state = await store.load();
  assert.equal(state.policy.samples, 0);
  assert.equal(state.policy.valueThresholdDelta, 0);
  assert.ok(state.policy.minimumAgeMultiplier > 1);
  assert.ok(state.policy.interruptionCost > 0.5);
  assert.equal(state.events.every((event) => event.inference.label === "unclear"), true);
});

test("adaptive no-reply pacing is bounded and recalibrates after legacy feedback removal", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-recalibration-"));
  try {
    const store = new ExpressionFeedbackStore(path.join(dir, "feedback.json"), "adaptive");
    for (let index = 0; index < 30; index += 1) {
      await store.observeNoReply({
        id: `proposal-${index}`, sourceType: "thought", sourceId: `thought-${index}`,
        content: "A delivered suggestion", reason: "delivered", status: "sent",
        createdAt: Date.now(), evaluatedAt: Date.now(),
      });
    }
    assert.equal((await store.load()).policy.minimumAgeMultiplier, 1.5);

    const policy = await store.recalibrate(Array.from({ length: 30 }, (_, index) => `proposal-${index}`));
    assert.deepEqual(policy, {
      minimumAgeMultiplier: 1, valueThresholdDelta: 0, interruptionCost: 0.5, samples: 0,
    });
    assert.equal((await store.load()).events.length, 0);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("seven-day proactive help quality separates useful, negative, engaged, and unknown outcomes", () => {
  const now = Date.now();
  const proposals = [
    { id: "helpful", sourceType: "thought" as const, sourceId: "t1", content: "a", reason: "r",
      status: "sent" as const, createdAt: now - 1_000, evaluatedAt: now - 1_000 },
    { id: "negative", sourceType: "thought" as const, sourceId: "t2", content: "b", reason: "r",
      status: "sent" as const, createdAt: now - 2_000, evaluatedAt: now - 2_000 },
    { id: "engaged", sourceType: "task-result" as const, sourceId: "task", content: "c", reason: "r",
      status: "sent" as const, createdAt: now - 3_000, evaluatedAt: now - 3_000 },
    { id: "unknown", sourceType: "thought" as const, sourceId: "t4", content: "d", reason: "r",
      status: "sent" as const, createdAt: now - 4_000, evaluatedAt: now - 4_000 },
    { id: "old", sourceType: "thought" as const, sourceId: "t5", content: "e", reason: "r",
      status: "sent" as const, createdAt: now - 8 * 24 * 60 * 60 * 1000 },
  ];
  const events = [
    { id: "e1", proposalId: "helpful", observedAt: now, observations: ["explicit-positive" as const],
      inference: { label: "useful" as const, confidence: 0.9, observations: ["explicit-positive" as const] } },
    { id: "e2", proposalId: "negative", observedAt: now, observations: ["explicit-negative" as const],
      inference: { label: "not-useful" as const, confidence: 0.9, observations: ["explicit-negative" as const] } },
    { id: "e3", proposalId: "engaged", observedAt: now, observations: ["reply-related" as const],
      inference: { label: "engaged" as const, confidence: 0.65, observations: ["reply-related" as const] } },
    { id: "e4", proposalId: "unknown", observedAt: now, observations: ["no-reply-window" as const],
      inference: { label: "unclear" as const, confidence: 0.15, observations: ["no-reply-window" as const] } },
  ];
  const summary = summarizeProactiveHelpQuality(proposals, events, now);
  assert.deepEqual(summary, {
    windowDays: 7,
    sent: 4,
    taskResults: 1,
    confirmedHelpful: 1,
    engaged: 1,
    negative: 1,
    unknown: 1,
    confirmedHelpfulRate: 0.5,
    feedbackCoverage: 0.75,
  });
});

test("model semantics upgrade an earlier unknown-language feedback observation", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-multilingual-upgrade-"));
  const store = new ExpressionFeedbackStore(path.join(dir, "feedback.json"), "adaptive");
  const proposal = {
    id: "proposal-ar", sourceType: "thought" as const, sourceId: "thought-ar",
    content: "اقتراح لتحسين الاستقرار", reason: "mature thought",
    status: "sent" as const, createdAt: Date.now(), evaluatedAt: Date.now(),
  };
  const initial = await store.observeReply(proposal, "هذه الرسالة لم تكن مفيدة", "reply-ar");
  assert.equal(initial.inference.label, "unclear");
  const upgraded = await store.observeReply(
    proposal, "هذه الرسالة لم تكن مفيدة", "reply-ar", ["negative-feedback"],
  );
  assert.equal(upgraded.inference.label, "not-useful");
  assert.equal((await store.load()).policy.samples, 1);
});

test("observe expression policy records explicit feedback without adapting thresholds", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-expression-observe-"));
  const store = new ExpressionFeedbackStore(path.join(dir, "feedback.json"), "observe");
  const proposal = {
    id: "proposal-observe", sourceType: "thought" as const, sourceId: "thought-observe",
    content: "The timeout may be caused by long embedding input", reason: "mature thought",
    status: "sent" as const, createdAt: Date.now(), evaluatedAt: Date.now(),
  };
  const event = await store.observeReply(proposal, "这个提醒时机不对，请稍后再说", "reply-observe");
  assert.equal(event.inference.label, "bad-timing");
  const state = await store.load();
  assert.equal(state.events.length, 1);
  assert.deepEqual(state.policy, {
    minimumAgeMultiplier: 1, valueThresholdDelta: 0, interruptionCost: 0.5, samples: 0,
  });
});

test("non-primary cognition falls back to legacy expression policy", () => {
  const service = new ThoughtService({ cognitionMode: "observe", expressionPolicy: "adaptive" });
  const internals = service as unknown as {
    expressionPolicy: string;
    expressionFeedbackStore?: ExpressionFeedbackStore;
  };
  assert.equal(internals.expressionPolicy, "legacy");
  assert.equal(internals.expressionFeedbackStore, undefined);
});

test("feedback inference does not turn an unrelated reply into negative feedback", () => {
  const inferred = inferExpressionFeedback("今天午饭吃什么？", "Embedding timeout may depend on input length");
  assert.deepEqual(inferred.observations, ["reply-unrelated"]);
  assert.equal(inferred.label, "unclear");
  assert.equal(inferNoReplyFeedback().label, "unclear");
});

test("model semantic feedback works for non-Latin languages", () => {
  const negative = inferExpressionFeedback(
    "هذه الرسالة لم تكن مفيدة",
    "تفاصيل التحسين المقترح",
    ["negative-feedback"],
  );
  assert.equal(negative.label, "not-useful");
  assert.ok(negative.observations.includes("explicit-negative"));
  const adopted = inferExpressionFeedback("طبقت الاقتراح", "الاقتراح", ["adopted"]);
  assert.equal(adopted.label, "adopted");
});

test("operational work receives a traceable Intention before task execution", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-task-intention-"));
  const egoPath = path.join(dir, "ego.json");
  const service = new ThoughtService({ storePath: egoPath, cognitionMode: "primary" });
  await service.recordInteractionWithText({
    type: "inbound", text: "请检查部署日志并定位 timeout", messageId: "directive-task-1",
  });
  const thought = {
    id: "operational-1", type: "opportunity-detected", content: "Inspect deployment logs for timeout",
    trigger: "opportunity", source: "system-monitor", triggerDetail: "directive", motivation: "Locate timeout",
    targetMetrics: [], priority: 90, createdAt: Date.now(), expiresAt: Date.now() + 1000,
    executed: false, relatedNeeds: [], actionType: "analyze-problem", cognitiveKind: "task-continuation",
  } as const;
  const internals = service as unknown as { attachIntentionToOperationalWork(item: object): Promise<void> };
  await internals.attachIntentionToOperationalWork(thought);
  const intentionId = (thought as unknown as { actionParams: { intentionId: string } }).actionParams.intentionId;
  const intentions = JSON.parse(await fs.promises.readFile(path.join(dir, "intentions.json"), "utf8"));
  assert.equal(intentions.intentions[0].id, intentionId);
  assert.equal(intentions.intentions[0].origin, "user-directive");
});

test("primary ingestion records an Intention without duplicating the host task or creating a private Thought", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "soul-primary-intention-"));
  const service = new ThoughtService({ storePath: path.join(dir, "ego.json"), cognitionMode: "primary" });
  await service.recordInteractionWithText({
    type: "inbound", text: "请检查部署日志并定位 timeout", messageId: "directive-1",
  });
  await service.recordInteractionWithText({
    type: "inbound", text: "请检查部署日志并定位 timeout", messageId: "directive-1",
  });
  const file = JSON.parse(await fs.promises.readFile(path.join(dir, "intentions.json"), "utf8"));
  assert.equal(file.intentions.length, 1);
  assert.equal(file.intentions[0].origin, "user-directive");
  const ego = await service.getEgoState();
  assert.equal(ego.totalThoughts, 0);
  assert.equal(ego.activeTasks.length, 0);
});
