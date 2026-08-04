import { createHash, randomBytes } from "node:crypto";
import { createSoulLogger } from "./logger.js";
import { updateEgoStore, resolveEgoStorePath } from "./ego-store.js";
import { contentTokens, jaccard } from "./thought-emergence.js";
import { refreshUserModel } from "./user-model.js";
import type { EgoState, SelfAnchor, SelfTheme, Desire, UserFact, UserPreference } from "./types.js";

const log = createSoulLogger("self-awareness");

const MAX_CONCERN_HISTORY = 12;
const MAX_SELF_THEMES = 24;
const MIN_DISTINCT_EVIDENCE = 2;
const MAX_DESIRE_LIBRARY = 16;
const MAX_ACTIVE_EXPERIENCE_DESIRES = 4;
const ORPHAN_ARCHIVE_MS = 45 * 24 * 60 * 60 * 1000;
const DESIRE_CRYSTALLIZE_WEIGHT = 0.62;
const THOUGHT_ATTRIBUTION_THRESHOLD = 0.08;

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function stableThemeId(kind: "fact" | "preference", discriminator: string): string {
  return `${kind}:${createHash("sha256").update(normalize(discriminator)).digest("hex").slice(0, 16)}`;
}

function observationEvidenceIds(prefix: string, count: number): string[] {
  const total = Math.max(1, Math.min(8, Math.floor(count || 1)));
  return Array.from({ length: total }, (_, index) => index === 0 ? prefix : `${prefix}:confirmation:${index + 1}`);
}

function deterministicWeight(confidence: number, evidenceCount: number): number {
  const evidenceStrength = Math.min(1, 0.45 + Math.max(1, evidenceCount) * 0.18);
  return Math.max(0, Math.min(1, confidence * evidenceStrength));
}

function factTheme(fact: UserFact): SelfTheme | null {
  const label = fact.content?.trim();
  if (!label || fact.validity === "superseded" || fact.confidence < 0.6) return null;
  const category = normalize(fact.category || "fact");
  const evidenceIds = observationEvidenceIds(`fact:${fact.id}`, fact.timesConfirmed);
  return {
    themeId: stableThemeId("fact", `${category}:${label}`),
    label,
    weight: deterministicWeight(fact.confidence, evidenceIds.length),
    lastSeenAt: fact.updatedAt || fact.firstMentionedAt,
    evidenceIds,
    sourceKind: "fact",
    sourceCategory: category,
  };
}

function preferenceTheme(preference: UserPreference): SelfTheme | null {
  const aspect = preference.aspect?.trim();
  const value = preference.preference?.trim();
  if (!aspect || !value || preference.validity === "superseded" || preference.confidence < 0.6) return null;
  const direction = preference.direction === "avoid" ? "Avoid" : "Prefer";
  const alreadyDirectional = normalize(value).startsWith(`${direction.toLocaleLowerCase()} `);
  const directedValue = alreadyDirectional
    ? `${direction}${value.slice(direction.length)}`
    : `${direction} ${value}`;
  const label = `${directedValue} for ${aspect.replace(/_/g, " ")}`;
  const evidenceIds = observationEvidenceIds(`preference:${preference.id}`, preference.timesObserved);
  return {
    themeId: stableThemeId("preference", `${aspect}:${preference.direction ?? "prefer"}:${value}`),
    label,
    weight: deterministicWeight(preference.confidence, evidenceIds.length),
    lastSeenAt: preference.updatedAt || preference.firstMentionedAt,
    evidenceIds,
    sourceKind: "preference",
    sourceCategory: normalize(preference.aspect),
  };
}

function mergeTheme(target: Map<string, SelfTheme>, incoming: SelfTheme): void {
  const existing = target.get(incoming.themeId);
  if (!existing) {
    target.set(incoming.themeId, incoming);
    return;
  }
  const evidenceIds = [...new Set([...existing.evidenceIds, ...incoming.evidenceIds])];
  const additionalIndependentEvidence = Math.max(
    0,
    evidenceIds.length - Math.max(existing.evidenceIds.length, incoming.evidenceIds.length),
  );
  target.set(incoming.themeId, {
    ...incoming,
    weight: Math.min(1, Math.max(existing.weight, incoming.weight) + additionalIndependentEvidence * 0.04),
    lastSeenAt: Math.max(existing.lastSeenAt, incoming.lastSeenAt),
    evidenceIds,
  });
}

/** Recompute the self model from durable evidence. Repeated polling is idempotent. */
export function updateSelfAnchorFromMemory(ego: EgoState, now = Date.now()): void {
  const anchor = ego.selfAnchor;
  if (!anchor) return;

  const themes = new Map<string, SelfTheme>();
  for (const fact of ego.userFacts ?? []) {
    const theme = factTheme(fact);
    if (theme) mergeTheme(themes, theme);
  }
  for (const preference of ego.userPreferences ?? []) {
    const theme = preferenceTheme(preference);
    if (theme) mergeTheme(themes, theme);
  }

  anchor.identitySummaryWeighted = [...themes.values()]
    .sort((left, right) => right.weight - left.weight || right.lastSeenAt - left.lastSeenAt)
    .slice(0, MAX_SELF_THEMES);

  const top = anchor.identitySummaryWeighted[0];
  const nextConcern = top && top.evidenceIds.length >= MIN_DISTINCT_EVIDENCE ? top.themeId : null;
  if (anchor.currentConcern !== nextConcern) {
    anchor.currentConcern = nextConcern;
    anchor.concernUpdatedAt = nextConcern ? now : null;
  }
  refreshDesireLifecycle(ego, now);
  refreshUserModel(ego, now);
}

export function selfThemeLabel(anchor: SelfAnchor | undefined, themeId: string | null | undefined): string | null {
  if (!anchor || !themeId) return null;
  return anchor.identitySummaryWeighted.find((theme) => theme.themeId === themeId)?.label
    ?? anchor.concernHistory.find((item) => item.themeId === themeId)?.label
    ?? null;
}

export function activeDesires(desires: Desire[]): Desire[] {
  return desires.filter((desire) => !desire.fulfilledAt
    && (desire.status === undefined || desire.status === "active"));
}

/** Refresh the active working set without discarding long-term desire history. */
export function refreshDesireLifecycle(ego: EgoState, now = Date.now()): void {
  const themes = new Map((ego.selfAnchor?.identitySummaryWeighted ?? []).map((theme) => [theme.themeId, theme]));
  for (const desire of ego.desires ?? []) {
    desire.confidence ??= desire.origin === "experience" ? 0.5 : 1;
    desire.priority ??= desire.intensity;
    desire.lastReinforcedAt ??= desire.createdAt;
    desire.outcomeScore ??= 0;
    desire.contradictedBy ??= [];
    if (desire.fulfilledAt) {
      desire.status = "fulfilled";
      continue;
    }
    if (desire.origin !== "experience" || !desire.originThemeId) {
      desire.status ??= "active";
      continue;
    }
    const theme = themes.get(desire.originThemeId);
    if (!theme) {
      desire.contradictedBy = [...new Set([...desire.contradictedBy, "supporting-theme-no-longer-active"])];
      desire.status = now - (desire.lastReinforcedAt ?? desire.createdAt) >= ORPHAN_ARCHIVE_MS
        ? "archived" : "dormant";
      continue;
    }
    const priorEvidence = desire.evidenceIds?.length ?? 0;
    if (theme.evidenceIds.length > priorEvidence) desire.lastReinforcedAt = theme.lastSeenAt;
    desire.evidenceIds = [...theme.evidenceIds];
    desire.confidence = theme.weight;
    desire.priority = Math.round(theme.weight * 100 + (desire.outcomeScore ?? 0) * 10);
    desire.contradictedBy = desire.contradictedBy.filter((item) => item !== "supporting-theme-no-longer-active");
    desire.status = "dormant";
  }

  const rankedExperience = ego.desires
    .filter((desire) => desire.origin === "experience" && desire.originThemeId && themes.has(desire.originThemeId))
    .sort((left, right) => (right.priority ?? right.intensity) - (left.priority ?? left.intensity)
      || (right.lastReinforcedAt ?? right.createdAt) - (left.lastReinforcedAt ?? left.createdAt));
  const activeExperience: Desire[] = [];
  const domainCounts = new Map<string, number>();
  const domainOf = (desire: Desire): string => {
    const theme = desire.originThemeId ? themes.get(desire.originThemeId) : undefined;
    const category = theme?.sourceCategory ?? "other";
    if (theme?.sourceKind === "preference"
      && ["response_length", "communication_style", "question_style", "feedback_preference", "tone", "language"].includes(category)) {
      return "communication";
    }
    return category;
  };
  const goalDesire = rankedExperience.find((desire) => domainOf(desire) === "goal");
  if (goalDesire) {
    activeExperience.push(goalDesire);
    domainCounts.set("goal", 1);
  }
  for (const desire of rankedExperience) {
    if (activeExperience.includes(desire)) continue;
    const domain = domainOf(desire);
    const cap = domain === "communication" ? 2 : 1;
    if ((domainCounts.get(domain) ?? 0) >= cap) continue;
    activeExperience.push(desire);
    domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
    if (activeExperience.length >= MAX_ACTIVE_EXPERIENCE_DESIRES) break;
  }
  if (activeExperience.length < MAX_ACTIVE_EXPERIENCE_DESIRES) {
    for (const desire of rankedExperience) {
      if (activeExperience.includes(desire)) continue;
      activeExperience.push(desire);
      if (activeExperience.length >= MAX_ACTIVE_EXPERIENCE_DESIRES) break;
    }
  }
  for (const desire of activeExperience) desire.status = "active";
}

/** Create at most one desire per stable theme, with explicit provenance. */
export function growDesireFromExperience(ego: EgoState, now = Date.now()): Desire[] {
  const anchor = ego.selfAnchor;
  const generated: Desire[] = [];
  if (!anchor) return generated;

  const existingOrigins = new Set(ego.desires.map((desire) => desire.originThemeId).filter(Boolean));
  for (const theme of anchor.identitySummaryWeighted) {
    const durableFactCategories = new Set([
      "interest", "habit", "personality", "work_style", "decision_style",
      "value", "goal", "constraint", "wellbeing", "health",
    ]);
    if (theme.sourceKind === "fact" && !durableFactCategories.has(theme.sourceCategory ?? "")) continue;
    if (theme.weight < DESIRE_CRYSTALLIZE_WEIGHT || theme.evidenceIds.length < MIN_DISTINCT_EVIDENCE) continue;
    if (existingOrigins.has(theme.themeId)) continue;
    if (ego.desires.length >= MAX_DESIRE_LIBRARY) {
      const archived = ego.desires
        .filter((desire) => desire.origin !== "default" && desire.status === "archived")
        .sort((left, right) => (left.lastReinforcedAt ?? left.createdAt) - (right.lastReinforcedAt ?? right.createdAt))[0];
      const privilegedCategory = ["goal", "value", "constraint", "wellbeing", "health"].includes(theme.sourceCategory ?? "");
      const alreadyHasPrivilegedCategory = ego.desires.some((desire) => {
        const origin = desire.originThemeId
          ? anchor.identitySummaryWeighted.find((item) => item.themeId === desire.originThemeId) : undefined;
        return origin?.sourceCategory === theme.sourceCategory;
      });
      const replaceable = privilegedCategory && !alreadyHasPrivilegedCategory
        ? ego.desires
          .filter((desire) => desire.origin === "experience" && desire.status === "dormant")
          .sort((left, right) => (left.priority ?? left.intensity) - (right.priority ?? right.intensity))[0]
        : undefined;
      const evicted = archived ?? replaceable;
      if (!evicted) continue;
      ego.desires = ego.desires.filter((desire) => desire.id !== evicted.id);
    }
    const desire: Desire = {
      id: randomBytes(4).toString("hex"),
      category: "aspiration",
      content: `Develop a deeper, evidence-based understanding of ${theme.label}`,
      intensity: Math.round(40 + theme.weight * 40),
      satisfies: ["growth", "meaning"],
      createdAt: now,
      origin: "experience",
      originThemeId: theme.themeId,
      evidenceIds: [...theme.evidenceIds],
      status: "dormant",
      confidence: theme.weight,
      priority: Math.round(theme.weight * 100),
      lastReinforcedAt: theme.lastSeenAt,
      outcomeScore: 0,
      contradictedBy: [],
    };
    ego.desires.push(desire);
    existingOrigins.add(theme.themeId);
    generated.push(desire);
    anchor.desiresBornFromExperience = (anchor.desiresBornFromExperience ?? 0) + 1;
    log.info(`Desire crystallized from distinct evidence: ${desire.content} (evidence=${theme.evidenceIds.length})`);
  }
  refreshDesireLifecycle(ego, now);
  return generated;
}

/** Attribute an accepted thought only when its content actually overlaps a grounded concern. */
export function ownThought(
  ego: EgoState,
  thoughtContent: string,
  now = Date.now(),
): { concern: string | null; matched: boolean } {
  const anchor = ego.selfAnchor;
  const thoughtTokens = contentTokens(thoughtContent);
  if (!anchor || thoughtTokens.length === 0) return { concern: null, matched: false };

  let best: SelfTheme | undefined;
  let bestSimilarity = 0;
  for (const theme of anchor.identitySummaryWeighted) {
    // Provisional one-off observations may be visible for inspection, but they
    // are not grounded enough to become something the persistent self owns.
    if (theme.evidenceIds.length < MIN_DISTINCT_EVIDENCE) continue;
    const similarity = jaccard(thoughtTokens, contentTokens(theme.label));
    if (similarity > bestSimilarity) {
      bestSimilarity = similarity;
      best = theme;
    }
  }
  if (!best || bestSimilarity < THOUGHT_ATTRIBUTION_THRESHOLD) {
    return { concern: null, matched: false };
  }

  recordConcernHistory(anchor, best, now);
  anchor.reflectionCount = (anchor.reflectionCount ?? 0) + 1;
  anchor.lastReflectionAt = now;
  return { concern: best.themeId, matched: true };
}

/** Persist a self-model refresh and optional desire growth in one atomic write. */
export async function persistSelfReflection(_ego?: EgoState): Promise<{ desiresBorn: Desire[] }> {
  const storePath = resolveEgoStorePath();
  let desiresBorn: Desire[] = [];
  await updateEgoStore(storePath, (current) => {
    updateSelfAnchorFromMemory(current);
    desiresBorn = growDesireFromExperience(current);
    return current;
  });
  return { desiresBorn };
}

function recordConcernHistory(anchor: SelfAnchor, theme: SelfTheme, now: number): void {
  const existing = anchor.concernHistory.find((item) => item.themeId === theme.themeId);
  if (existing) {
    existing.label = theme.label;
    existing.lastSeenAt = now;
    existing.count += 1;
  } else {
    anchor.concernHistory.push({
      themeId: theme.themeId,
      label: theme.label,
      firstSeenAt: now,
      lastSeenAt: now,
      count: 1,
    });
  }
  anchor.concernHistory.sort((left, right) => right.lastSeenAt - left.lastSeenAt);
  anchor.concernHistory = anchor.concernHistory.slice(0, MAX_CONCERN_HISTORY);
}
