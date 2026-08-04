import { test } from "node:test";
import assert from "node:assert/strict";
import { createDefaultEgoState } from "../src/ego-store.js";
import type { EgoState, SoulMemory, UserFact, UserPreference } from "../src/types.js";
import {
  updateSelfAnchorFromMemory,
  growDesireFromExperience,
  ownThought,
  selfThemeLabel,
} from "../src/self-awareness.js";
import { migrateSelfModelSlugLeaks } from "../src/self-awareness-migration.js";

function memory(content: string): SoulMemory {
  return {
    id: Math.random().toString(36).slice(2), type: "interaction", content,
    emotion: 0, valence: "neutral", importance: 0.6, timestamp: Date.now(),
    tags: ["inbound", "conversation"], evidenceKind: "user",
  };
}

function fact(overrides: Partial<UserFact> = {}): UserFact {
  const now = Date.now();
  return {
    id: Math.random().toString(36).slice(2), category: "interest",
    content: "Consciousness and Buddhist philosophy", confidence: 0.95,
    source: "explicit", firstMentionedAt: now, updatedAt: now, timesConfirmed: 2,
    ...overrides,
  };
}

function preference(overrides: Partial<UserPreference> = {}): UserPreference {
  const now = Date.now();
  return {
    id: Math.random().toString(36).slice(2), aspect: "communication_style",
    preference: "clear and concise communication", confidence: 0.9,
    source: "explicit", firstMentionedAt: now, updatedAt: now, timesObserved: 2,
    direction: "prefer", ...overrides,
  };
}

function makeEgo(): EgoState {
  const ego = createDefaultEgoState();
  ego.userFacts = [
    fact({ id: "f1", content: "Consciousness and Buddhist philosophy" }),
    fact({ id: "f2", category: "project", content: "OpenClaw Soul proactive AI companion", confidence: 0.9 }),
    fact({ id: "f3", content: "Badminton and physical health", confidence: 0.85 }),
  ];
  ego.userPreferences = [preference({ id: "p1" })];
  return ego;
}

test("self model uses stable IDs, readable labels, and distinct evidence", () => {
  const ego = makeEgo();
  updateSelfAnchorFromMemory(ego);

  assert.ok(ego.selfAnchor.identitySummaryWeighted.length >= 4);
  assert.ok(ego.selfAnchor.identitySummaryWeighted.every((theme) => theme.themeId && theme.label));
  assert.ok(ego.selfAnchor.identitySummaryWeighted.some((theme) => theme.label.includes("Buddhist philosophy")));
  assert.ok(ego.selfAnchor.identitySummaryWeighted.every((theme) => theme.evidenceIds.length === 2));
  assert.ok(ego.selfAnchor.currentConcern);
  assert.ok(selfThemeLabel(ego.selfAnchor, ego.selfAnchor.currentConcern));
});

test("preference labels do not repeat a direction already present in the value", () => {
  const ego = createDefaultEgoState();
  ego.userPreferences = [preference({
    id: "avoid-questions",
    aspect: "question_style",
    preference: "avoid unnecessary questions",
    direction: "avoid",
    timesObserved: 3,
  })];
  updateSelfAnchorFromMemory(ego);
  assert.equal(ego.selfAnchor.identitySummaryWeighted[0]?.label, "Avoid unnecessary questions for question style");
});

test("repeated polling is idempotent and does not count as reflection", () => {
  const ego = makeEgo();
  updateSelfAnchorFromMemory(ego, 1000);
  const firstThemes = structuredClone(ego.selfAnchor.identitySummaryWeighted);
  const firstConcernAt = ego.selfAnchor.concernUpdatedAt;

  for (let pass = 0; pass < 20; pass++) updateSelfAnchorFromMemory(ego, 2000 + pass);

  assert.deepEqual(ego.selfAnchor.identitySummaryWeighted, firstThemes);
  assert.equal(ego.selfAnchor.concernUpdatedAt, firstConcernAt);
  assert.equal(ego.selfAnchor.reflectionCount, 0);
  assert.deepEqual(ego.selfAnchor.concernHistory, []);
});

test("raw noise memories never become self themes", () => {
  const ego = createDefaultEgoState();
  ego.memories = Array.from({ length: 10 }, () => memory("gateway task completed done file"));
  updateSelfAnchorFromMemory(ego);
  assert.deepEqual(ego.selfAnchor.identitySummaryWeighted, []);
  assert.equal(ego.selfAnchor.currentConcern, null);
});

test("experience-born desires have provenance and cannot duplicate", () => {
  const ego = makeEgo();
  ego.desires = [ego.desires[0]];
  updateSelfAnchorFromMemory(ego);

  const first = growDesireFromExperience(ego);
  const second = growDesireFromExperience(ego);

  assert.ok(first.length > 0);
  assert.equal(second.length, 0);
  assert.ok(first.every((desire) => desire.origin === "experience"));
  assert.ok(first.every((desire) => desire.originThemeId && (desire.evidenceIds?.length ?? 0) >= 2));
  assert.equal(new Set(ego.desires.map((desire) => desire.originThemeId).filter(Boolean)).size, first.length);
});

test("a single unconfirmed observation cannot crystallize a concern or desire", () => {
  const ego = createDefaultEgoState();
  ego.userFacts = [fact({ id: "single", timesConfirmed: 1 })];
  ego.desires = [];
  updateSelfAnchorFromMemory(ego);
  assert.equal(ego.selfAnchor.currentConcern, null);
  assert.deepEqual(growDesireFromExperience(ego), []);
  assert.deepEqual(ownThought(ego, "Consciousness and Buddhist philosophy deserve more attention."), {
    concern: null,
    matched: false,
  });
  assert.equal(ego.selfAnchor.reflectionCount, 0);
});

test("desire library remains bounded at sixteen entries", () => {
  const ego = makeEgo();
  for (let index = 0; index < 20; index++) {
    ego.desires.push({
      id: `d${index}`, category: "aspiration", content: `placeholder ${index}`,
      intensity: 10, satisfies: ["growth"], createdAt: Date.now(),
    });
  }
  updateSelfAnchorFromMemory(ego);
  const before = ego.desires.length;
  assert.deepEqual(growDesireFromExperience(ego), []);
  assert.equal(ego.desires.length, before);
});

test("only a meaningfully matching accepted thought is attributed", () => {
  const ego = makeEgo();
  updateSelfAnchorFromMemory(ego);
  const matched = ownThought(ego, "I should examine Buddhist philosophy and consciousness more carefully.");
  assert.equal(matched.matched, true);
  assert.equal(ego.selfAnchor.reflectionCount, 1);
  assert.equal(ego.selfAnchor.concernHistory.length, 1);

  const unmatched = ownThought(ego, "The database retry timeout is five seconds.");
  assert.deepEqual(unmatched, { concern: null, matched: false });
  assert.equal(ego.selfAnchor.reflectionCount, 1);
  assert.equal(ego.selfAnchor.concernHistory.length, 1);
});

test("migration removes only exact legacy generated desires", () => {
  const ego = createDefaultEgoState();
  ego.desires = [
    { id: "old", category: "aspiration", content: "Pursue a deeper understanding of working-with-communication_style", intensity: 80, satisfies: ["growth"], createdAt: Date.now() },
    { id: "old-readable", category: "aspiration", content: "Pursue a deeper understanding of what truly matters to Guolin", intensity: 80, satisfies: ["growth"], createdAt: Date.now() },
    { id: "legit", category: "aspiration", content: "Improve OpenClaw Soul reliability", intensity: 80, satisfies: ["growth"], createdAt: Date.now() },
    { id: "unrelated", category: "aspiration", content: "Pursue a deeper understanding of Buddhist philosophy", intensity: 80, satisfies: ["growth"], createdAt: Date.now() },
  ];
  migrateSelfModelSlugLeaks(ego);
  assert.deepEqual(ego.desires.map((desire) => desire.id), ["legit", "unrelated"]);
});

test("legacy anchor migration is idempotent and does not reintroduce slugs", () => {
  const ego = makeEgo();
  ego.selfAnchor.identitySummaryWeighted = [
    { theme: "working-with-communication_style", weight: 1, lastSeenAt: Date.now() },
    { theme: "what-guolin-cares-about", weight: 1, lastSeenAt: Date.now() },
  ] as any;
  ego.selfAnchor.currentConcern = "working-with-communication_style";
  ego.selfAnchor.concernHistory = [
    { theme: "working-with-communication_style", firstSeenAt: Date.now(), lastSeenAt: Date.now(), count: 57 },
  ] as any;

  migrateSelfModelSlugLeaks(ego);
  migrateSelfModelSlugLeaks(ego);
  assert.ok(ego.selfAnchor.identitySummaryWeighted.every((theme) => theme.themeId && theme.label));
  assert.ok(ego.selfAnchor.concernHistory.every((item) => item.themeId && item.label));

  updateSelfAnchorFromMemory(ego);
  assert.ok(ego.selfAnchor.identitySummaryWeighted.every((theme) => !theme.label.includes("working-with-")));
  const ids = ego.selfAnchor.identitySummaryWeighted.map((theme) => theme.themeId);
  assert.equal(new Set(ids).size, ids.length);
});

test("default ego state always carries a safe empty self model", () => {
  const ego = createDefaultEgoState();
  assert.deepEqual(ego.selfAnchor.identitySummaryWeighted, []);
  assert.deepEqual(ego.selfAnchor.concernHistory, []);
  assert.equal(ego.selfAnchor.currentConcern, null);
  assert.equal(ego.selfAnchor.reflectionCount, 0);
  assert.equal(ego.selfAnchor.desiresBornFromExperience, 0);
});
