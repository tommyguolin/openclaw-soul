import { randomBytes } from "node:crypto";
import { contentTokens, jaccard } from "../thought-emergence.js";
import type { ActivationConfig, ActivationResult, CognitiveWorkspace } from "./types.js";
import { DEFAULT_ACTIVATION_CONFIG } from "./types.js";

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function deviation(values: number[], average: number): number {
  return values.length < 2 ? 0 : Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}

export function buildCognitiveWorkspace(
  results: ActivationResult[],
  now: number,
  stimulusId?: string,
  partialConfig: Partial<ActivationConfig> = {},
): CognitiveWorkspace {
  const config = { ...DEFAULT_ACTIVATION_CONFIG, ...partialConfig };
  const values = results.map((result) => result.state.activation).filter((value) => value > 0);
  const average = mean(values);
  const threshold = Math.max(
    config.baseWorkspaceThreshold,
    average + config.workspaceDeviationFactor * deviation(values, average),
  );
  const ranked = results
    .filter((result) => !result.resolvedSuppressed && result.state.activation >= threshold)
    .sort((a, b) => b.state.activation - a.state.activation || b.trace.timestamp - a.trace.timestamp);
  const dominant = results
    .filter((result) => !result.resolvedSuppressed)
    .sort((a, b) => b.state.activation - a.state.activation)[0];

  const endogenousMechanisms = (result: ActivationResult) => [...new Set(result.contributions
    .filter((item) => item.channel === "persistent-state" || item.channel === "temporal")
    .map((item) => item.mechanism))];
  const endogenousEligible = results
    .filter((result) => !result.resolvedSuppressed)
    .filter((result) => endogenousMechanisms(result).length >= config.minEndogenousMechanisms)
    .sort((a, b) => b.state.activation - a.state.activation || b.trace.timestamp - a.trace.timestamp);

  let selected: ActivationResult[] = [];
  if (dominant && dominant.state.activation >= config.hardDominantThreshold) {
    selected = [dominant, ...ranked.filter((result) => result.trace.id !== dominant.trace.id)]
      .slice(0, config.maxWorkspaceItems);
  } else if (ranked.length >= 2) {
    const seed = ranked[0];
    const seedTokens = contentTokens(seed.trace.content);
    selected = [seed, ...ranked.slice(1).filter((result) =>
      jaccard(seedTokens, contentTokens(result.trace.content)) >= 0.08)]
      .slice(0, config.maxWorkspaceItems);
    if (selected.length < 2) selected = [];
  }

  // External perception is intentionally demanding, but a persistent concern
  // must not depend on how often the host happens to call tick(). Multiple
  // independent endogenous mechanisms (for example unresolved-state plus
  // recurrence) are durable structure, so allow them to form a quieter
  // workspace at a lower threshold. A single weak timer signal is never enough.
  if (selected.length === 0) {
    const endogenousDominant = endogenousEligible[0];
    if (endogenousDominant?.state.activation >= config.endogenousDominantThreshold) {
      selected = [endogenousDominant];
    } else {
      const clustered = endogenousEligible
        .filter((result) => result.state.activation >= config.endogenousClusterThreshold);
      if (clustered.length >= 2) {
        const seed = clustered[0];
        const seedTokens = contentTokens(seed.trace.content);
        selected = [seed, ...clustered.slice(1).filter((result) =>
          jaccard(seedTokens, contentTokens(result.trace.content)) >= 0.08)]
          .slice(0, config.maxWorkspaceItems);
        if (selected.length < 2) selected = [];
      }
    }
  }

  const aggregateActivation = selected.length === 0
    ? 0
    : mean(selected.map((result) => result.state.activation));
  let distribution: CognitiveWorkspace["distribution"] = "diffuse";
  if (selected.length === 1) distribution = "single-dominant";
  if (selected.length > 1) distribution = "clustered";

  return {
    id: randomBytes(8).toString("hex"),
    createdAt: now,
    stimulusId,
    items: selected.map((result) => ({
      trace: result.trace,
      activation: result.state.activation,
      fatigue: result.state.fatigue,
      contributions: result.contributions,
      selectionReason: result.trace.id === dominant?.trace.id
        ? "highest activation"
        : "above dynamic threshold and coherent with dominant trace",
      role: "core",
    })),
    distribution,
    relations: selected.length > 1 ? ["association"] : [],
    aggregateActivation,
    allowEmergence: selected.length > 0,
    ...(selected.length === 0 ? { silenceReason: "insufficient-activation-structure" } : {}),
    ...(selected.length > 0 ? { origin: selected.some((result) => result.contributions.some((item) =>
      item.channel === "external-stimulus")) ? "external" as const : "endogenous" as const } : {}),
    selectionDiagnostics: {
      dynamicThreshold: threshold,
      hardDominantThreshold: config.hardDominantThreshold,
      endogenousDominantThreshold: config.endogenousDominantThreshold,
      endogenousClusterThreshold: config.endogenousClusterThreshold,
      candidates: results
        .filter((result) => result.state.activation > 0 || result.contributions.length > 0)
        .sort((a, b) => b.state.activation - a.state.activation)
        .slice(0, 8)
        .map((result) => {
          const mechanisms = endogenousMechanisms(result);
          const selectedItem = selected.some((item) => item.trace.id === result.trace.id);
          let rejectionReason: "resolved" | "below-threshold" | "insufficient-mechanism-diversity" | "incoherent-cluster" | undefined;
          if (!selectedItem) {
            if (result.resolvedSuppressed) rejectionReason = "resolved";
            else if (result.state.activation < config.endogenousClusterThreshold) rejectionReason = "below-threshold";
            else if (mechanisms.length < config.minEndogenousMechanisms) rejectionReason = "insufficient-mechanism-diversity";
            else rejectionReason = "incoherent-cluster";
          }
          return {
            traceId: result.trace.id,
            sourceId: result.trace.sourceId,
            activation: result.state.activation,
            mechanisms,
            eligible: selectedItem,
            ...(rejectionReason ? { rejectionReason } : {}),
          };
        }),
    },
  };
}

export function consumeWorkspace(
  workspace: CognitiveWorkspace,
  results: ActivationResult[],
  now: number,
  partialConfig: Partial<ActivationConfig> = {},
): void {
  const config = { ...DEFAULT_ACTIVATION_CONFIG, ...partialConfig };
  const selected = new Map(workspace.items.map((item) => [item.trace.id, item.role ?? "core"]));
  const endogenousWorkspace = workspace.origin === "endogenous";
  if (endogenousWorkspace) {
    // Already-activated alternatives must cool down too; otherwise several
    // accumulated traces can form workspaces in consecutive minutes.
    for (const result of results) {
      result.state.refractoryUntil = Math.max(result.state.refractoryUntil ?? 0,
        now + config.endogenousGlobalCooldownMs);
    }
  }
  for (const result of results) {
    const role = selected.get(result.trace.id);
    if (!role) continue;
    result.state.fatigue = Math.min(1, result.state.fatigue
      + config.fatigueIncrement * (role === "associative" ? 0.25 : 1));
    result.state.consumedCount += 1;
    result.state.lastConsumedAt = now;
    // Briefly noticing an analogy should not make that memory unavailable when
    // it later becomes the actual subject of a conversation.
    if (role !== "associative") {
      const endogenous = endogenousWorkspace;
      result.state.refractoryUntil = Math.max(result.state.refractoryUntil ?? 0,
        now + (endogenous ? config.endogenousRefractoryMs : config.refractoryMs));
    }
  }
}
