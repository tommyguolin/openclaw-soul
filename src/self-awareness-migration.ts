import { createHash } from "node:crypto";
import { createSoulLogger } from "./logger.js";
import type { EgoState, SelfTheme } from "./types.js";

const log = createSoulLogger("self-awareness-migration");

const LEGACY_LABELS: Record<string, string> = {
  "what-guolin-cares-about": "what truly matters to Guolin",
  "the-openclaw-soul-project": "the openclaw-soul project",
  "how-we-work-together": "how Guolin and I work together",
  "what-guolin-wants": "what Guolin wants",
};

const LEGACY_GENERATED_LABELS = new Set([
  "what truly matters to guolin",
  "the openclaw-soul project",
  "how guolin and i work together",
  "what guolin wants",
  "communicating with you clearly and concisely",
  "tuning how much or how little i say",
  "when and how often i reach out to you",
  "how you want feedback and approval handled",
  "when it is worth asking you a question",
  "which topics you actually find useful",
  "keeping the right tone for our conversations",
]);

function isLegacyGeneratedDesire(content: string): boolean {
  const match = /^Pursue a deeper understanding of (.+)$/i.exec(content.trim());
  if (!match) return false;
  const target = match[1].toLocaleLowerCase();
  return LEGACY_GENERATED_LABELS.has(target)
    || /^(?:working-with-|about-)[a-z0-9_-]+$/.test(target)
    || /^(?:what-guolin-cares-about|the-openclaw-soul-project|how-we-work-together|what-guolin-wants|soul|openclaw)$/.test(target);
}

function legacyThemeId(label: string): string {
  return `legacy:${createHash("sha256").update(label.toLocaleLowerCase()).digest("hex").slice(0, 16)}`;
}

function legacyLabel(theme: string): string {
  if (LEGACY_LABELS[theme]) return LEGACY_LABELS[theme];
  const preference = /^working-with-(.+)$/.exec(theme);
  if (preference) return `working with the user on ${preference[1].replace(/_/g, " ")}`;
  return theme;
}

/**
 * Non-destructively normalize the short-lived v0 self-model schema.
 * Only the exact generated legacy desire format is removed; ordinary text that
 * mentions Soul or OpenClaw is preserved.
 */
export function migrateSelfModelSlugLeaks(ego: EgoState): void {
  if (Array.isArray(ego.desires)) {
    const before = ego.desires.length;
    ego.desires = ego.desires.filter((desire) => !isLegacyGeneratedDesire(desire.content));
    if (ego.desires.length !== before) {
      log.info(`Migrated desires: dropped ${before - ego.desires.length} exact legacy generated desire(s)`);
    }
  }

  const anchor = ego.selfAnchor;
  if (!anchor) return;
  const rawThemes = Array.isArray(anchor.identitySummaryWeighted)
    ? anchor.identitySummaryWeighted as unknown as Array<Partial<SelfTheme> & { theme?: string }>
    : [];
  anchor.identitySummaryWeighted = rawThemes.flatMap((raw): SelfTheme[] => {
    if (raw.themeId && raw.label) {
      return [{
        themeId: raw.themeId,
        label: raw.label,
        weight: Number(raw.weight) || 0,
        lastSeenAt: Number(raw.lastSeenAt) || Date.now(),
        evidenceIds: Array.isArray(raw.evidenceIds) ? [...new Set(raw.evidenceIds)] : [],
      }];
    }
    if (!raw.theme) return [];
    const label = legacyLabel(raw.theme);
    return [{
      themeId: legacyThemeId(label),
      label,
      weight: Number(raw.weight) || 0,
      lastSeenAt: Number(raw.lastSeenAt) || Date.now(),
      evidenceIds: [],
    }];
  });

  const byLegacyValue = new Map<string, SelfTheme>();
  for (const theme of anchor.identitySummaryWeighted) {
    byLegacyValue.set(theme.themeId, theme);
    byLegacyValue.set(theme.label, theme);
  }
  if (anchor.currentConcern) {
    const match = byLegacyValue.get(anchor.currentConcern)
      ?? anchor.identitySummaryWeighted.find((theme) => theme.label === legacyLabel(anchor.currentConcern!));
    anchor.currentConcern = match?.themeId ?? null;
    if (!anchor.currentConcern) anchor.concernUpdatedAt = null;
  }

  const rawHistory = Array.isArray(anchor.concernHistory)
    ? anchor.concernHistory as unknown as Array<{ themeId?: string; theme?: string; label?: string; firstSeenAt?: number; lastSeenAt?: number; count?: number }>
    : [];
  anchor.concernHistory = rawHistory.flatMap((item) => {
    const rawValue = item.themeId ?? item.theme;
    if (!rawValue) return [];
    const match = byLegacyValue.get(rawValue);
    const label = item.label ?? match?.label ?? legacyLabel(rawValue);
    return [{
      themeId: match?.themeId ?? legacyThemeId(label),
      label,
      firstSeenAt: Number(item.firstSeenAt) || Date.now(),
      lastSeenAt: Number(item.lastSeenAt) || Date.now(),
      count: Number(item.count) || 0,
    }];
  });
}
