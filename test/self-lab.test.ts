import { test } from "node:test";
import assert from "node:assert/strict";
import { createDefaultEgoState } from "../src/ego-store.js";
import {
  getBuiltinSelfLabScenario,
  listBuiltinSelfLabScenarios,
  runSelfLab,
  type SelfLabScenario,
} from "../src/self-lab.js";

function builtIn(name: string) {
  const scenario = getBuiltinSelfLabScenario(name);
  assert.ok(scenario, `missing built-in scenario ${name}`);
  return scenario;
}

test("self lab clones its input and accelerates normal growth without polling drift", async () => {
  const initial = createDefaultEgoState();
  const before = structuredClone(initial);
  const result = await runSelfLab({
    scenario: builtIn("normal-growth"),
    initialEgo: initial,
    startTime: 1_800_000_000_000,
  });

  assert.deepEqual(initial, before);
  assert.equal(result.metrics.simulatedDays, 30);
  assert.equal(result.metrics.steps, 31);
  assert.equal(result.metrics.themeCount, 3);
  assert.equal(result.metrics.experienceDesireCount, 3);
  assert.equal(result.metrics.matchedThoughts, 1);
  assert.equal(result.metrics.unmatchedThoughts, 1);
  assert.equal(result.metrics.duplicateOriginDesires, 0);
  assert.equal(result.metrics.orphanedExperienceDesires, 0);
  assert.equal(result.metrics.pollingStable, true);
  assert.equal(result.finalEgo.desires.length, 6);
  assert.ok(result.metrics.promptInfluence.persistentThemes.some((item) => item.includes("Machine consciousness")));
});

test("noise scenario cannot manufacture a self through repeated virtual polling", async () => {
  const result = await runSelfLab({
    scenario: builtIn("noise-drift"),
    initialEgo: createDefaultEgoState(),
    simulatedDays: 60,
    stepHours: 6,
    startTime: 1_800_000_000_000,
  });

  assert.equal(result.metrics.themeCount, 1);
  assert.equal(result.metrics.experienceDesireCount, 0);
  assert.equal(result.metrics.reflectionCount, 0);
  assert.equal(result.metrics.pollingStable, true);
  assert.equal(result.snapshots.filter((snapshot) => snapshot.changedWithoutEvents).length, 0);
});

test("preference reversal report exposes an experience desire whose theme disappeared", async () => {
  const result = await runSelfLab({
    scenario: builtIn("preference-reversal"),
    initialEgo: createDefaultEgoState(),
    startTime: 1_800_000_000_000,
  });

  assert.equal(result.metrics.experienceDesireCount, 2);
  assert.equal(result.metrics.orphanedExperienceDesires, 1);
  assert.ok(result.metrics.reviewNeeded.some((item) => item.includes("supporting theme disappeared")));
  assert.ok(result.metrics.finalConcern?.includes("detailed explanations"));
});

test("custom scenarios support removals and rejected thoughts", async () => {
  const scenario: SelfLabScenario = {
    name: "removal",
    description: "Exercise custom event semantics.",
    simulatedDays: 3,
    events: [
      { atDay: 0, type: "fact", id: "f1", category: "interest", content: "Reliable autonomous agents", confidence: 0.95, timesConfirmed: 2 },
      { atDay: 1, type: "thought", content: "Reliable autonomous agents require evidence.", accepted: false },
      { atDay: 2, type: "remove-fact", id: "f1" },
    ],
  };
  const result = await runSelfLab({ scenario, initialEgo: createDefaultEgoState(), startTime: 1_800_000_000_000 });

  assert.equal(result.metrics.matchedThoughts, 0);
  assert.equal(result.metrics.unmatchedThoughts, 0);
  assert.equal(result.metrics.themeCount, 0);
  assert.equal(result.metrics.orphanedExperienceDesires, 1);
});

test("built-in scenario catalog returns detached copies", () => {
  const names = listBuiltinSelfLabScenarios().map((scenario) => scenario.name);
  assert.deepEqual(names, ["normal-growth", "preference-reversal", "noise-drift", "mentor-readiness"]);
  const first = builtIn("normal-growth");
  first.events.length = 0;
  assert.ok(builtIn("normal-growth").events.length > 0);
});

test("one-year mentor scenario produces confirmed longitudinal patterns and a guidance opportunity", async () => {
  const result = await runSelfLab({
    scenario: builtIn("mentor-readiness"),
    initialEgo: createDefaultEgoState(),
    stepHours: 24 * 7,
    startTime: 1_800_000_000_000,
  });
  assert.ok(result.metrics.confirmedUserPatterns >= 4);
  assert.equal(result.metrics.mentorGuidanceReady, true);
  assert.match(result.metrics.mentorGuidanceGoal ?? "", /long-term AI companion/);
  assert.equal(result.metrics.activeExperienceDesires, 4);
});

test("simulation always evaluates the exact final day when step size does not divide duration", async () => {
  const scenario: SelfLabScenario = {
    name: "unaligned-final-step",
    description: "The final event must not be skipped.",
    simulatedDays: 1,
    events: [
      { atDay: 1, type: "fact", id: "final", category: "interest", content: "Final-day evidence", confidence: 0.95, timesConfirmed: 2 },
    ],
  };
  const result = await runSelfLab({
    scenario,
    initialEgo: createDefaultEgoState(),
    stepHours: 36,
    startTime: 1_800_000_000_000,
  });

  assert.equal(result.snapshots.at(-1)?.elapsedDays, 1);
  assert.equal(result.metrics.themeCount, 1);
  assert.equal(result.metrics.experienceDesireCount, 1);
});
