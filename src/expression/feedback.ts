import { contentTokens, jaccard } from "../thought-emergence.js";
import type { InteractionSemanticSignal } from "../types.js";
import type { ExpressionProposal } from "./types.js";

export type FeedbackObservation =
  | "explicit-positive"
  | "explicit-negative"
  | "explicit-correction"
  | "reply-related"
  | "reply-unrelated"
  | "no-reply-window";

export type ProactiveFeedback =
  | "engaged" | "useful" | "adopted" | "already-known" | "ignored"
  | "corrected" | "annoying" | "bad-timing" | "not-useful" | "unclear";

export interface FeedbackInference {
  label: ProactiveFeedback;
  confidence: number;
  observations: FeedbackObservation[];
}

export interface ExpressionFeedbackEvent {
  id: string;
  proposalId: string;
  replySourceId?: string;
  replyText?: string;
  observedAt: number;
  observations: FeedbackObservation[];
  inference: FeedbackInference;
}

export interface AdaptiveExpressionPolicyState {
  minimumAgeMultiplier: number;
  valueThresholdDelta: number;
  interruptionCost: number;
  samples: number;
}

export interface ProactiveHelpQualitySummary {
  windowDays: number;
  sent: number;
  taskResults: number;
  confirmedHelpful: number;
  engaged: number;
  negative: number;
  unknown: number;
  /** Confirmed useful/adopted messages divided by explicitly rated messages. */
  confirmedHelpfulRate: number | null;
  /** Sent messages with any related, positive, or negative user signal. */
  feedbackCoverage: number;
}

/**
 * Summarize whether proactive outreach actually helped the user. No reply is
 * deliberately "unknown": silence must not be treated as rejection.
 */
export function summarizeProactiveHelpQuality(
  proposals: ExpressionProposal[],
  events: ExpressionFeedbackEvent[],
  now = Date.now(),
  windowDays = 7,
): ProactiveHelpQualitySummary {
  const cutoff = now - windowDays * 24 * 60 * 60 * 1000;
  const sent = proposals.filter((proposal) =>
    proposal.status === "sent"
    && (proposal.evaluatedAt ?? proposal.createdAt) >= cutoff);
  const bestEvent = new Map<string, ExpressionFeedbackEvent>();
  for (const event of events) {
    if (event.observedAt < cutoff) continue;
    const current = bestEvent.get(event.proposalId);
    if (!current || event.inference.confidence > current.inference.confidence) {
      bestEvent.set(event.proposalId, event);
    }
  }

  const positiveLabels = new Set<ProactiveFeedback>(["useful", "adopted"]);
  const negativeLabels = new Set<ProactiveFeedback>([
    "already-known", "corrected", "annoying", "bad-timing", "not-useful",
  ]);
  let confirmedHelpful = 0;
  let engaged = 0;
  let negative = 0;
  let unknown = 0;
  for (const proposal of sent) {
    const label = bestEvent.get(proposal.id)?.inference.label;
    if (label && positiveLabels.has(label)) confirmedHelpful += 1;
    else if (label && negativeLabels.has(label)) negative += 1;
    else if (label === "engaged") engaged += 1;
    else unknown += 1;
  }
  const rated = confirmedHelpful + negative;
  const covered = confirmedHelpful + negative + engaged;
  return {
    windowDays,
    sent: sent.length,
    taskResults: sent.filter((proposal) => proposal.sourceType === "task-result").length,
    confirmedHelpful,
    engaged,
    negative,
    unknown,
    confirmedHelpfulRate: rated > 0 ? confirmedHelpful / rated : null,
    feedbackCoverage: sent.length > 0 ? covered / sent.length : 0,
  };
}

export function inferExpressionFeedback(
  reply: string,
  proposalContent: string,
  semanticSignals: InteractionSemanticSignal[] = [],
): FeedbackInference {
  const related = jaccard(contentTokens(reply), contentTokens(proposalContent)) >= 0.08;
  const observations: FeedbackObservation[] = [related ? "reply-related" : "reply-unrelated"];
  if (semanticSignals.length > 0) {
    if (semanticSignals.includes("correction") || semanticSignals.includes("already-known")) {
      observations.unshift("explicit-correction");
      return { label: semanticSignals.includes("already-known") ? "already-known" : "corrected",
        confidence: 0.92, observations };
    }
    if (semanticSignals.includes("bad-timing")) {
      observations.unshift("explicit-negative");
      return { label: "bad-timing", confidence: 0.92, observations };
    }
    if (semanticSignals.includes("negative-feedback")) {
      observations.unshift("explicit-negative");
      return { label: "not-useful", confidence: 0.88, observations };
    }
    if (semanticSignals.includes("adopted") || semanticSignals.includes("positive-feedback")) {
      observations.unshift("explicit-positive");
      return { label: semanticSignals.includes("adopted") ? "adopted" : "useful",
        confidence: 0.9, observations };
    }
    // A model classification with no feedback label overrides keyword guesses.
    return { label: related ? "engaged" : "unclear", confidence: related ? 0.65 : 0.35, observations };
  }
  // Legacy/offline fallback for messages that have not received model semantics.
  const negative = /(?:别再|不要再|烦|打扰|时机不对|稍后再说|没用|stop sending|don'?t send|annoying|bad timing|not useful)/i.test(reply);
  const correction = !/(?:时机不对|bad timing)/i.test(reply)
    && /(?:不对|错了|并不是|不是.*而是|纠正|已经知道|早就知道|incorrect|wrong|actually|already knew|already know)/i.test(reply);
  const positive = /(?:谢谢|有用|帮到了|正是|很好|采纳|明白了|thanks|helpful|useful|great|adopted|that helps)/i.test(reply);
  if (correction) observations.unshift("explicit-correction");
  else if (negative) observations.unshift("explicit-negative");
  else if (positive) observations.unshift("explicit-positive");

  let label: ProactiveFeedback = related ? "engaged" : "unclear";
  let confidence = related ? 0.65 : 0.35;
  if (correction) {
    label = /已经知道|早就知道|already knew|already know/i.test(reply) ? "already-known" : "corrected";
    confidence = 0.9;
  } else if (negative) {
    label = /烦|打扰|stop sending|don'?t send|annoying/i.test(reply) ? "annoying"
      : /时机不对|稍后再说|bad timing/i.test(reply) ? "bad-timing" : "unclear";
    confidence = label === "unclear" ? 0.55 : 0.88;
  } else if (positive) {
    label = /采纳|adopted/i.test(reply) ? "adopted" : "useful";
    confidence = 0.88;
  }
  return { label, confidence, observations };
}

export function inferNoReplyFeedback(): FeedbackInference {
  return { label: "unclear", confidence: 0.15, observations: ["no-reply-window"] };
}
