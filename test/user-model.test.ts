import { test } from "node:test";
import assert from "node:assert/strict";
import { createDefaultEgoState } from "../src/ego-store.js";
import { growDesireFromExperience, refreshDesireLifecycle, updateSelfAnchorFromMemory } from "../src/self-awareness.js";
import {
  applyGuidanceFeedback,
  buildMentorGuidanceCandidate,
  recordGuidanceDelivery,
  refreshUserModel,
} from "../src/user-model.js";
import type { UserFact, UserPreference } from "../src/types.js";
import { detectThoughtOpportunities } from "../src/intelligent-thought.js";

function fact(id: string, category: string, content: string, now: number, confirmations = 2): UserFact {
  return {
    id, category, content, confidence: 0.9, source: "explicit",
    firstMentionedAt: now, updatedAt: now, timesConfirmed: confirmations, validity: "active",
  };
}

function preference(id: string, aspect: string, value: string, now: number): UserPreference {
  return {
    id, aspect, preference: value, confidence: 0.9, source: "explicit", direction: "prefer",
    firstMentionedAt: now, updatedAt: now, timesObserved: 2, validity: "active",
  };
}

test("longitudinal model distinguishes hypotheses from confirmed patterns", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact("single", "personality", "Reflective and experimental", now, 1),
    fact("stable", "work_style", "Defines acceptance criteria before implementation", now, 2),
  ];
  ego.userPreferences = [preference("decision", "decision_style", "reversible experiments", now)];
  refreshUserModel(ego, now);

  assert.equal(ego.userModel.patterns.find((item) => item.statement.includes("Reflective"))?.status, "hypothesis");
  assert.equal(ego.userModel.patterns.find((item) => item.statement.includes("acceptance criteria"))?.status, "confirmed");
  assert.equal(ego.userModel.patterns.find((item) => item.statement.includes("reversible"))?.status, "confirmed");
});

test("mentor candidate requires a confirmed user goal and two other confirmed patterns", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact("goal", "goal", "Build a reliable long-term AI companion", now),
    fact("work", "work_style", "Uses logs and tests before accepting a result", now),
    fact("decision", "decision_style", "Prefers reversible experiments before large commitments", now),
  ];
  refreshUserModel(ego, now);
  const candidate = buildMentorGuidanceCandidate(ego, now);
  assert.ok(candidate);
  assert.equal(candidate?.patternIds.length, 2);
  const dimensions = candidate?.patternIds.map((id) => ego.userModel.patterns.find((item) => item.id === id)?.dimension);
  assert.equal(new Set(dimensions).size, 2);
  assert.match(candidate?.goal ?? "", /reliable long-term AI companion/);

  ego.userModel.patterns.find((item) => item.dimension === "goal")!.status = "hypothesis";
  assert.equal(buildMentorGuidanceCandidate(ego, now), null);
});

test("temporary project state cannot become a life-guidance goal or experience desire", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact("project", "project", "Gateway restart acceptance test is in progress", now, 4),
    fact("habit", "habit", "Reviews outcomes weekly", now),
    fact("decision", "decision_style", "Uses reversible experiments", now),
  ];
  updateSelfAnchorFromMemory(ego, now);
  growDesireFromExperience(ego, now);
  assert.equal(buildMentorGuidanceCandidate(ego, now), null);
  assert.equal(ego.desires.some((item) => item.content.includes("Gateway restart")), false);
});

test("confirmed longitudinal patterns become a mentor check-in instead of a generic nudge", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact("goal", "goal", "Build a sustainable creative practice", now),
    fact("habit", "habit", "Works best with a weekly review", now),
    fact("decision", "decision_style", "Tests a small version before committing", now),
  ];
  refreshUserModel(ego, now);
  const opportunities = detectThoughtOpportunities({
    ego,
    recentInteractions: 0,
    timeSinceLastThought: Infinity,
    timeSinceLastInteraction: Infinity,
    currentHour: 10,
    currentMinute: 0,
    dayOfWeek: 2,
    urgentNeeds: [],
    recentMemories: [],
    activeGoals: [],
    contextHints: [],
  });
  const mentor = opportunities.find((item) => item.actionParams?.mentorGuidance === true);
  assert.ok(mentor);
  assert.equal(mentor?.suggestedAction, "proactive-check-in");
  assert.equal(mentor?.priority, 98);
  assert.equal(opportunities.filter((item) => item.actionParams?.dailyHelp === true).length, 1);
});

test("guidance feedback closes the recommendation loop and enforces cooldown", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact("goal", "goal", "Improve sustainable work quality", now),
    fact("habit", "habit", "Reviews outcomes weekly", now),
    fact("value", "value", "Values evidence over confident claims", now),
  ];
  refreshUserModel(ego, now);
  const candidate = buildMentorGuidanceCandidate(ego, now)!;
  const record = recordGuidanceDelivery(ego, candidate, "Run one weekly review experiment.", "proposal-1", now);
  assert.equal(buildMentorGuidanceCandidate(ego, now + 24 * 60 * 60 * 1000), null);
  applyGuidanceFeedback(ego, "proposal-1", "adopted", now + 2 * 24 * 60 * 60 * 1000);
  assert.equal(record.status, "adopted");
  assert.equal(record.outcomeScore, 1);
});

test("desire lifecycle keeps four experience desires active and archives vanished themes", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userFacts = Array.from({ length: 7 }, (_, index) =>
    fact(`f${index}`, "interest", `Durable interest ${index}`, now));
  updateSelfAnchorFromMemory(ego, now);
  growDesireFromExperience(ego, now);
  assert.equal(ego.desires.filter((item) => item.origin === "experience").length, 7);
  assert.equal(ego.desires.filter((item) => item.origin === "experience" && item.status === "active").length, 4);

  ego.userFacts = [];
  updateSelfAnchorFromMemory(ego, now + 1);
  assert.ok(ego.desires.filter((item) => item.origin === "experience").every((item) => item.status === "dormant"));
  refreshDesireLifecycle(ego, now + 46 * 24 * 60 * 60 * 1000);
  assert.ok(ego.desires.filter((item) => item.origin === "experience").every((item) => item.status === "archived"));
});

test("a confirmed long-term goal enters a full library and remains in the diverse active set", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userPreferences = Array.from({ length: 13 }, (_, index) =>
    preference(`p${index}`, `custom_style_${index}`, `communication preference ${index}`, now));
  // Custom preference aspects are self themes but not user-model patterns.
  updateSelfAnchorFromMemory(ego, now);
  growDesireFromExperience(ego, now);
  ego.userFacts.push(fact("goal", "goal", "Build a durable human-AI partnership", now + 1));
  updateSelfAnchorFromMemory(ego, now + 1);
  growDesireFromExperience(ego, now + 1);
  const goalDesire = ego.desires.find((item) => item.content.includes("durable human-AI partnership"));
  assert.ok(goalDesire);
  assert.equal(goalDesire?.status, "active");
  assert.equal(ego.desires.length <= 16, true);
});

test("a superseded preference becomes history and its desire stops being active", () => {
  const now = 1_800_000_000_000;
  const ego = createDefaultEgoState();
  ego.userPreferences = [preference("old", "decision_style", "fast irreversible decisions", now)];
  updateSelfAnchorFromMemory(ego, now);
  growDesireFromExperience(ego, now);
  const oldDesire = ego.desires.find((item) => item.originThemeId);
  ego.userPreferences[0].validity = "superseded";
  ego.userPreferences.push(preference("new", "decision_style", "small reversible experiments", now + 1));
  updateSelfAnchorFromMemory(ego, now + 1);
  growDesireFromExperience(ego, now + 1);
  assert.equal(oldDesire?.status, "dormant");
  assert.ok(ego.userModel.patterns.some((item) => item.statement.includes("fast irreversible") && item.status === "superseded"));
  assert.ok(ego.userModel.patterns.some((item) => item.statement.includes("small reversible") && item.status === "confirmed"));
});
