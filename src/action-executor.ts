import { randomBytes } from "node:crypto";
import { createSoulLogger } from "./logger.js";
import { soulWebSearch } from "./soul-search.js";
import type {
  EgoState,
  Thought,
  ActionType,
  ActionResult,
  SoulMemory,
  MetricDelta,
  BehaviorEntry,
  BehaviorOutcome,
  ConversationReplayEntry,
  Goal,
  UserDecisionRecord,
} from "./types.js";
import type { LLMGenerator } from "./soul-llm.js";
import type { MessageSender } from "./soul-actions.js";
import type { OpenClawSearchCompat } from "./soul-search.js";
import { updateEgoStore, loadEgoStore, resolveEgoStorePath } from "./ego-store.js";
import { buildAssociations, applyReverseAssociations } from "./memory-association.js";
import { addKnowledgeItem } from "./knowledge-store.js";
import {
  createBehaviorEntry,
  expirePending,
  pruneEntries,
} from "./behavior-log.js";
import { isLLMErrorContent as isLLMErrorOutput } from "./llm-errors.js";
import { describePersonalityProfile, describeRelationshipProfile } from "./relationship-profile.js";
import { buildUserLanguageInstruction } from "./language-context.js";
import { selfThemeLabel } from "./self-awareness.js";
import { describeUserModel } from "./user-model.js";

const log = createSoulLogger("action-executor");

/** Patterns that indicate a search query came from ego internal state, not user content. */
const EGO_STATE_PATTERNS = [
  /need (could improve|critically low|is low|is somewhat)/i,
  /\b(ideal|current)\b.*\b(need|state)\b/i,
  /\bneed\b.*\b(improve|low|high|gap)\b/i,
  /\b(survival|connection|growth|meaning|security)\b.{0,24}\bneed\b/i,
  /\bneed\b.{0,24}\b(survival|connection|growth|meaning|security)\b/i,
  /我(的|可以|应该|需要).{0,5}(需求|状态|提升|改善)/,
];

/**
 * Check if a search query is polluted by ego internal state terminology.
 * Queries like "安全 need could improve" or "connection need is low" are
 * ego descriptions that produce irrelevant search results.
 */
function isEgoStateQuery(text: string): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  return EGO_STATE_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Time-sensitive topics that genuinely need web search for current information.
 * Most other topics the LLM can answer from its training data.
 */
const TIME_SENSITIVE_PATTERNS = [
  // Weather & environment
  /天气|气温|温度|weather|forecast/i,
  // Finance & markets
  /股票|股价|基金|行情|大盘|汇率|比特币|bitcoin|stock|price|market|index|crypto/i,
  // News & current events
  /新闻|最新|今日|昨天|本周|最近发生|news|latest|today|yesterday|this week|breaking/i,
  // Sports scores & live events
  /比分|赛果|比分|score|match result|比分/i,
  // Version updates & releases
  /最新版本|新版本|new release|latest version|changelog|更新日志/i,
  // Real-time availability
  /营业|开门|还有没有|available|in stock|sold out|库存/i,
  // Specific dates with current reference
  /\d{4}年.*(发生|出台|发布|上线)/,
];

/**
 * Check if a topic is time-sensitive and genuinely needs web search.
 * Most topics (programming, philosophy, science, etc.) the LLM already knows
 * from its training data. Only real-time information needs a web search.
 */
function isTimeSensitiveTopic(text: string): boolean {
  if (!text) return false;
  return TIME_SENSITIVE_PATTERNS.some((p) => p.test(text));
}

/** User-visible discoveries must point to a concrete, safe-to-share web source. */
function hasUsableContentSource(source: string | undefined): source is string {
  if (!source) return false;
  try {
    const url = new URL(source);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export const __testOnlyHasUsableContentSource = hasUsableContentSource;

export function isLocalProjectEvidenceQuery(text: string): boolean {
  return /\b(?:OOS|CAGR|MaxDD|drawdown|backtest|eth_live|v\d+|script|deploy)\b|回测|最大回撤|收益|盈亏|日志|脚本|部署|本地|哪一个|哪个版本|最优/i.test(text);
}

/**
 * Strip meta-analysis prefixes that LLMs sometimes add despite instructions.
 * E.g. "Let me analyze...", "1. The user...", "Based on my analysis..."
 * Returns null if the entire response is meta-analysis with no actual message.
 */
function stripMetaAnalysis(text: string): string {
  if (!text) return "";

  // Common meta-analysis patterns the LLM outputs despite being told not to
  const metaPrefixes = [
    /^let me analyze[\s\S]*?(?:\n|$)/im,
    /^based on (?:my |the )?analysis[\s\S]*?(?:\n|$)/im,
    /^I (?:need to |should )?(?:think about|consider|analyze|assess)[\s\S]*?(?:\n|$)/im,
    /^(?:Here's|Here is) (?:what I |my )?(?:know|think|found|analyzed)[\s\S]*?(?:\n|$)/im,
    /^looking at (?:the |this )?(?:context|information|situation)[\s\S]*?(?:\n|$)/im,
    /^after (?:reviewing|analyzing|considering)[\s\S]*?(?:\n|$)/im,
  ];

  let cleaned = text;
  for (const pattern of metaPrefixes) {
    cleaned = cleaned.replace(pattern, "");
  }

  // If the response is a numbered/analytical list, it's meta, not a message
  if (/^\s*\d+\.\s+\*?\*?(?:The user|User|It's been|This|I |Recent|My)/im.test(cleaned)) {
    // Try to find an actual message after the analysis
    const lines = cleaned.split("\n");
    const messageLines = lines.filter(
      (l) =>
        !/^\s*\d+\.\s/.test(l) &&
        !/^\s*[-*]\s/.test(l) &&
        l.trim().length > 15 &&
        !/^(?:The user|It's been|This is|Recent conversations|User profile|Knowledge)/i.test(l.trim()),
    );
    if (messageLines.length > 0) {
      cleaned = messageLines.join(" ").trim();
    } else {
      return "";
    }
  }

  cleaned = cleaned.trim();
  return cleaned;
}

function extractBlockquote(text: string): string {
  const lines = text.split("\n");
  let best: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    const match = line.match(/^\s*>\s?(.*)$/);
    if (match) {
      current.push(match[1]);
      continue;
    }
    if (current.length > 0) {
      if (current.join("").length > best.join("").length) best = current;
      current = [];
    }
  }
  if (current.length > 0 && current.join("").length > best.join("").length) best = current;
  return best.join("\n").trim();
}

function cleanOutgoingGeneratedMessage(raw: string): string {
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();

  const optionMatch = cleaned.match(/(?:\*\*)?Option\s*1[\s\S]*?\n\s*>\s?([\s\S]*?)(?=\n\s*(?:\*\*)?Option\s*\d|\n\s*---|\n\s*请告诉|$)/i);
  if (optionMatch?.[1]) {
    cleaned = optionMatch[1].replace(/^\s*>\s?/gm, "").trim();
  } else {
    const quote = extractBlockquote(cleaned);
    if (quote) cleaned = quote;
  }

  cleaned = stripMetaAnalysis(cleaned)
    .replace(/\n\s*请告诉我[\s\S]*$/i, "")
    .replace(/\n\s*(?:---|\*\*选择最佳回复|\*\*Option\s*\d)[\s\S]*$/i, "")
    .trim();

  if (/核心要点|供参考|选择最佳回复|Option\s*\d|撰写这条消息|please tell me/i.test(cleaned)) {
    return "";
  }

  return cleaned;
}

export type ProactiveResponseDepth = "brief" | "standard" | "deep";

export function classifyProactiveResponseDepth(thought: Thought): ProactiveResponseDepth {
  if (thought.actionParams?.mentorGuidance === true || thought.actionParams?.projectCockpit === true || thought.actionType === "report-findings") return "deep";
  if (thought.actionType === "proactive-research" || thought.actionType === "proactive-content-push"
    || thought.actionParams?.dailyHelp === true
    || thought.cognitiveKind === "task-continuation"
    || ["opportunity-detected", "threat-warning", "skill-gap", "self-improvement-monitor"].includes(thought.type)) {
    return "standard";
  }
  return "brief";
}

function proactiveDepthInstruction(depth: ProactiveResponseDepth): string {
  if (depth === "deep") {
    return "This is a deep response: fully develop the evidence, reasoning, implications, tradeoffs, and concrete next steps. A substantial multi-paragraph answer is appropriate; do not compress it into a notification.";
  }
  if (depth === "standard") {
    return "This is a standard analytical response: explain the judgment and its evidence in enough detail to stand on its own, then give concrete implications or next steps. Do not reduce it to a short notification.";
  }
  return "This is a brief response: stay concise, but still finish every sentence and include enough context for the message to make sense on its own.";
}

export function isLikelyIncompleteProactiveMessage(message: string): boolean {
  const text = message.trim();
  if (!text) return true;
  if (text.length < 160) return false;
  return !/(?:[。！？.!?；;]|[）)】\]}>]|```|`|https?:\/\/\S+)\s*$/.test(text);
}

export async function ensureProactiveMessageDepth(
  message: string,
  thought: Thought,
  ego: EgoState,
  llmGenerator?: LLMGenerator,
): Promise<string | null> {
  const depth = classifyProactiveResponseDepth(thought);
  const minimumUsefulLength = depth === "deep" ? 520 : depth === "standard" ? 320 : 0;
  const incomplete = isLikelyIncompleteProactiveMessage(message);
  if (!incomplete && message.length >= minimumUsefulLength) return message;
  if (!llmGenerator) return incomplete ? null : message;

  const raw = await llmGenerator(`Rewrite this proactive message so it has the same completeness and explanatory depth as a strong response in the main conversation.

Depth: ${depth}
${proactiveDepthInstruction(depth)}

Requirements:
- Preserve every supported fact and do not invent evidence, measurements, completed work, or tool use.
- Explain why the central judgment follows from the available evidence.
- Make the practical consequence and next action clear when relevant.
- Complete every sentence and end naturally. Never end with a dangling clause, unfinished list, or future promise.
- Do not add filler merely to reach a length. Use headings or lists when they materially improve a technical explanation.
- Write in the user's language. Output only the finished message.

Available user context:
${describeRelationshipProfile(ego)}
${describePersonalityProfile(ego)}

Candidate thought:
${thought.content}

Current draft:
${message}`);
  const rewritten = cleanOutgoingGeneratedMessage(raw);
  if (!rewritten || isLikelyIncompleteProactiveMessage(rewritten)) return incomplete ? null : message;
  log.info(`Proactive message expanded for ${depth} depth: ${message.length} -> ${rewritten.length} chars`);
  return rewritten;
}

type MessageQualityCheck = {
  ok: boolean;
  reason?: string;
};

const META_WORK_PROMISE_PATTERNS = [
  /\u8001\u677f(?:\u5feb)?\s*\d{1,3}\s*\u5c0f\u65f6\u6ca1\u6765\u4e86/i,
  /\u6211(?:\u73b0\u5728)?\u5e94\u8be5/i,
  /\u7ee7\u7eed\u95f7\u5934/i,
  /\u95f7\u5934\u5e72\u6d3b/i,
  /\u7b49.{0,30}\u518d\u6c47\u62a5/i,
  /\u6ca1\u5b9e\u8d28\u8fdb\u5c55/i,
  /\u4e0d\u6253\u6270/i,
  /\u522b\u7a7a\u804a/i,
  /\u6211\u4e00\u76f4\u5728/i,
  /\bI should\b/i,
  /\bI(?:'ll| will| am going to|'m going to)\s+(?:run|fetch|test|check|investigate|backtest|optimi[sz]e|implement|forward|send|share|report)\b/i,
  /\bI(?:'ll| will) (?:keep|continue|report|share)\b.{0,80}\b(?:when|once|after)\b/i,
  /\b(?:no substantive progress|keep working quietly|will report when|not disturb|don't disturb)\b/i,
];

const FUTURE_PROMISE_PATTERNS = [
  /\bI(?:'ll| will| am going to|'m going to)\b.{0,120}\b(?:keep|continue|follow up|check|watch|look into|report|share|update)\b/i,
  /\b(?:if you want|if you'd like|should you want|if helpful)\b.{0,80}\b(?:I(?:'ll| will| can)|I can)\b/i,
  /\u6211(?:\u4f1a|\u5c06|\u4ee5\u540e\u4f1a|\u540e\u9762\u4f1a|\u63a5\u4e0b\u6765\u4f1a|\u4e4b\u540e\u4f1a|\u53ef\u4ee5\u540e\u9762|\u53ef\u4ee5\u7a0d\u540e).{0,80}(?:\u7ee7\u7eed|\u5173\u6ce8|\u7559\u610f|\u518d\u8ddf\u8fdb|\u518d\u8865\u5145|\u518d\u8bf4|\u53d1)/i,
  /\u5982\u679c\u4f60\u613f\u610f[\s\S]{0,40}(?:\u6211\u4f1a|\u6211\u53ef\u4ee5|\u540e\u9762\u6211\u4f1a)/i,
];

const META_WORK_THOUGHT_BLOCK_PATTERNS = [
  /\u8001\u677f(?:\u5feb)?\s*\d{1,3}\s*\u5c0f\u65f6\u6ca1\u6765\u4e86/i,
  /\u7ee7\u7eed.{0,16}\u95f7\u5934/i,
  /\u95f7\u5934\u5e72\u6d3b/i,
  /\u7b49.{0,40}\u518d\u6c47\u62a5/i,
  /\u6ca1\u5b9e\u8d28(?:\u6027)?\u8fdb\u5c55/i,
  /\u4e0d\u6253\u6270/i,
  /\u522b\u7a7a\u804a/i,
  /\u7a7a\u8f6c/i,
  /\b(?:no substantive progress|keep working quietly|will report when|not disturb|don't disturb)\b/i,
];

const CONCRETE_WORK_SIGNAL_PATTERNS = [
  /\b(?:completed|finished|ran|tested|verified|changed|fixed|implemented|measured|benchmarked|backtested)\b/i,
  /\b(?:baseline|before|after|metric|result|root cause|blocked|failed because|error|command|file|diff|patch)\b/i,
  /\b(?:drawdown|sharpe|cagr|win rate|pnl|profit|loss|slippage|fee|backtest|benchmark)\b/i,
  /\b\d+(?:\.\d+)?\s*(?:%|ms|sec|s|min|m|h|x|bps)\b/i,
  /(?:^|[\s`])[\w.-]+\.(?:ts|tsx|js|jsx|py|json|md|yml|yaml|sh|ps1|toml|csv)(?:\b|[`:\s])/i,
  /(?:^|[\s`])(?:[\w.-]+[\\/])+[\w.-]+(?:\b|[`:\s])/i,
  /\u5b8c\u6210|\u8dd1\u5b8c|\u5df2\u9a8c\u8bc1|\u9a8c\u8bc1|\u547d\u4ee4|\u6587\u4ef6|\u4fee\u6539|\u6539\u4e86|\u4fee\u590d/i,
  /\u6307\u6807|\u7ed3\u679c|\u57fa\u7ebf|\u5bf9\u6bd4|\u56de\u6d4b|\u56de\u64a4|\u6536\u76ca|\u80dc\u7387|\u76c8\u4e8f/i,
  /\u9519\u8bef|\u5931\u8d25|\u963b\u585e|\u6839\u56e0|\u5b9a\u4f4d|\u98ce\u9669|\u53c2\u6570/i,
];

const VAGUE_STATUS_PATTERNS = [
  /\b(?:ready to help|let me check|I can help|happy to help)\b/i,
  /\b(?:thinking about|want to|planning to|going to)\b.{0,80}\b(?:work|run|check|optimize|investigate)\b/i,
  /\b(?:I(?:'m| am)?|I have|I was|I feel|I think|I want|I'm trying)\b.{0,90}\b(?:working|learning|helping|improving|optimizing|investigating|checking|doing|trying|missing|waiting|reporting)\b/i,
  /(?:\u6211(?:\u5728|\u60f3|\u89c9\u5f97|\u6b63\u5728|\u51c6\u5907|\u6253\u7b97|\u5e0c\u671b)|\u6211\u4f1a|\u6211\u5e94\u8be5).{0,40}(?:\u4f18\u5316|\u56de\u6d4b|\u5b66\u4e60|\u5e2e|\u5904\u7406|\u8c03\u67e5|\u68c0\u67e5|\u6c47\u62a5|\u7b49\u5f85|\u7ee7\u7eed|\u95f7\u5934|\u5e72\u6d3b|\u60f3\u5ff5|\u63d0\u5347)/i,
  /\u51c6\u5907|\u6253\u7b97|\u60f3\u8981|\u53ef\u4ee5\u5e2e|\u6211\u6765\u67e5/i,
];

const RESOLVED_SSH_CONFIG_CONFIRMATION_PATTERNS = [
  /\b192\.168\.1\.206\b.{0,160}\b(?:PermitRootLogin|authorized_keys|sshd_config|PubkeyAuthentication)\b/i,
  /\b(?:PermitRootLogin|authorized_keys|sshd_config|PubkeyAuthentication)\b.{0,160}\b192\.168\.1\.206\b/i,
  /\b(?:root|ssh|sshd)\b.{0,80}\b(?:PermitRootLogin|authorized_keys|sshd_config|PubkeyAuthentication)\b/i,
];

export function assessOutgoingProactiveMessage(message: string): MessageQualityCheck {
  const text = message.replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, reason: "empty" };

  if (META_WORK_PROMISE_PATTERNS.some((pattern) => pattern.test(text))) {
    return { ok: false, reason: "meta-work-promise" };
  }

  if (FUTURE_PROMISE_PATTERNS.some((pattern) => pattern.test(text))) {
    return { ok: false, reason: "future-promise" };
  }

  const permissionOrMenuQuestion = /(?:你(?:更)?想(?:先)?|你希望|要不要|是否需要我|需要我|让我|我可以).{0,80}(?:还是|或者|吗|么|？|\?)/i.test(text)
    || /(?:先[\s\S]{0,60}还是|还是先)/i.test(text)
    || /(?:would you like|do you want|shall i|should i|which would you prefer).{0,100}(?:or|\?)/i.test(text);
  if (permissionOrMenuQuestion) {
    return { ok: false, reason: "permission-menu-question" };
  }

  if (RESOLVED_SSH_CONFIG_CONFIRMATION_PATTERNS.some((pattern) => pattern.test(text))) {
    return { ok: false, reason: "resolved-ssh-config-confirmation" };
  }

  const speculativeLocalEvidence = /(?:我(?:怀疑|不确定|想知道|想确认|在想|觉得)|可能|是否|有没有|到底|不清楚).{0,120}(?:回测|手续费|滑点|收益|回撤|最大回撤|盈亏|实盘|日志|\b(?:OOS|CAGR|MaxDD|drawdown|backtest|slippage|fee|pnl)\b)/i.test(text)
    || /\b(?:I suspect|I wonder|not sure|maybe|might|could)\b.{0,120}\b(?:backtest|drawdown|CAGR|MaxDD|slippage|fee|PnL|live trading|log)\b/i.test(text);
  if (speculativeLocalEvidence) {
    return { ok: false, reason: "unsupported-local-evidence-speculation" };
  }

  const hasConcreteSignal = CONCRETE_WORK_SIGNAL_PATTERNS.some((pattern) => pattern.test(text));
  if (hasConcreteSignal) {
    return { ok: true };
  }

  if (VAGUE_STATUS_PATTERNS.some((pattern) => pattern.test(text))) {
    return { ok: false, reason: "vague-status" };
  }

  const looksLikeWorkUpdate = /\b(?:optimi[sz]e|backtest|benchmark|project|repo|strategy|task|work|investigate)\b/i.test(text)
    || /\u4f18\u5316|\u56de\u6d4b|\u9879\u76ee|\u7b56\u7565|\u4efb\u52a1|\u5de5\u4f5c|\u6392\u67e5|\u5206\u6790/i.test(text);
  if (looksLikeWorkUpdate) {
    return { ok: false, reason: "no-concrete-result" };
  }

  return { ok: true };
}

async function assessOutgoingProactiveMessageSemantically(
  message: string,
  ego: EgoState,
  llmGenerator?: LLMGenerator,
): Promise<MessageQualityCheck> {
  const local = assessOutgoingProactiveMessage(message);
  if (!local.ok || !llmGenerator) return local;
  try {
    const raw = await llmGenerator(`Evaluate this proposed proactive message by meaning regardless of its language.

Message:
${message.slice(0, 1200)}

Return only JSON: {"ok":true,"reason":"none"} or {"ok":false,"reason":"short-stable-label"}.
Reject if it asks the user to choose from a menu, asks permission to do ordinary work, promises future work that has not happened, presents unsupported local metrics as facts, reopens a clearly resolved premise, contains assistant-like filler, or mainly describes Soul's internal process.
Do not reject a concrete verified result, a useful grounded finding, or one natural relationship question.`);
    const match = raw.replace(/```(?:json)?/gi, "").replace(/```/g, "").match(/\{[\s\S]*?\}/);
    if (!match) throw new Error("missing quality JSON");
    const parsed = JSON.parse(match[0]) as { ok?: unknown; reason?: unknown };
    if (typeof parsed.ok !== "boolean") throw new Error("invalid quality JSON");
    return parsed.ok ? { ok: true } : { ok: false, reason: typeof parsed.reason === "string" ? parsed.reason : "semantic-quality" };
  } catch (error) {
    // For languages without an audited local template, an unavailable model
    // must fail closed instead of silently trusting English/Chinese heuristics.
    if (!ego.userLanguage?.toLocaleLowerCase().startsWith("zh")
      && !ego.userLanguage?.toLocaleLowerCase().startsWith("en")) {
      log.warn(`Multilingual proactive quality check unavailable: ${String(error)}`);
      return { ok: false, reason: "multilingual-quality-unavailable" };
    }
    return local;
  }
}

function hasConcreteWorkSignal(message: string): boolean {
  const text = message.replace(/\s+/g, " ").trim();
  return CONCRETE_WORK_SIGNAL_PATTERNS.some((pattern) => pattern.test(text));
}

function isBlockedMetaWorkThought(message: string): boolean {
  const text = message.replace(/\s+/g, " ").trim();
  return META_WORK_THOUGHT_BLOCK_PATTERNS.some((pattern) => pattern.test(text));
}

const ACTION_COOLDOWNS_MS: Record<ActionType, number> = {
  none: 0,
  "send-message": 3 * 60 * 1000,
  "learn-topic": 30 * 60 * 1000,
  "search-web": 8 * 60 * 1000,
  "self-reflect": 5 * 60 * 1000,
  "recall-memory": 20 * 60 * 1000,
  "create-goal": 30 * 60 * 1000,
  "invoke-tool": 5 * 60 * 1000,
  "analyze-problem": 20 * 60 * 1000,
  "run-agent-task": 40 * 60 * 1000,
  "report-findings": 2 * 60 * 1000,
  "observe-and-improve": 30 * 60 * 1000,
  "subagent-improve": 40 * 60 * 1000,
  "proactive-research": 30 * 60 * 1000,
  "proactive-content-push": 60 * 60 * 1000,
  "proactive-check-in": 8 * 60 * 1000,
};

const MIN_ACTION_COOLDOWNS_MS: Partial<Record<ActionType, number>> = {
  "learn-topic": 10 * 60 * 1000,
  "recall-memory": 10 * 60 * 1000,
  "analyze-problem": 8 * 60 * 1000,
  "run-agent-task": 20 * 60 * 1000,
  "observe-and-improve": 15 * 60 * 1000,
  "subagent-improve": 20 * 60 * 1000,
  "report-findings": 30 * 1000,
  "proactive-research": 15 * 60 * 1000,
  "proactive-content-push": 20 * 60 * 1000,
  "proactive-check-in": 3 * 60 * 1000,
};

const TEST_MODE_MIN_ACTION_COOLDOWNS_MS: Partial<Record<ActionType, number>> = {
  "send-message": 2 * 60 * 1000,
  "learn-topic": 5 * 60 * 1000,
  "recall-memory": 5 * 60 * 1000,
  "analyze-problem": 5 * 60 * 1000,
  "run-agent-task": 15 * 60 * 1000,
  "observe-and-improve": 10 * 60 * 1000,
  "subagent-improve": 15 * 60 * 1000,
  "proactive-research": 30 * 60 * 1000,
  "proactive-content-push": 20 * 60 * 1000,
  "proactive-check-in": 2 * 60 * 1000,
};

const lastActionTime: Record<string, number> = {};

export function getActionCooldownMs(actionType: ActionType, thoughtFrequency = 1.0): number {
  if (thoughtFrequency < 0.5 && [
    "send-message",
    "proactive-research",
    "proactive-content-push",
    "proactive-check-in",
  ].includes(actionType)) return 0;
  const scaledCooldownMs = (ACTION_COOLDOWNS_MS[actionType] ?? 30 * 60 * 1000) * thoughtFrequency;
  const minCooldowns = thoughtFrequency < 0.5 ? TEST_MODE_MIN_ACTION_COOLDOWNS_MS : MIN_ACTION_COOLDOWNS_MS;
  return thoughtFrequency < 0.5 && TEST_MODE_MIN_ACTION_COOLDOWNS_MS[actionType] !== undefined
    ? TEST_MODE_MIN_ACTION_COOLDOWNS_MS[actionType]
    : Math.max(scaledCooldownMs, minCooldowns[actionType] ?? 0);
}

export function getActionCooldownState(
  actionType: ActionType,
  thoughtFrequency = 1.0,
  now = Date.now(),
): { ready: boolean; remainingMs: number; cooldownMs: number; lastTime: number } {
  const cooldownMs = getActionCooldownMs(actionType, thoughtFrequency);
  const lastTime = lastActionTime[actionType] ?? 0;
  const elapsedMs = now - lastTime;
  const remainingMs = Math.max(0, cooldownMs - elapsedMs);

  return {
    ready: remainingMs <= 0,
    remainingMs,
    cooldownMs,
    lastTime,
  };
}

function isProviderPressureErrorText(value: unknown): boolean {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return /rate limit|cooldown|No available auth profile|too many requests|429|suspending lanes|embedded run timeout|Request timed out/i.test(text);
}

/** Expected non-delivery caused by pacing, deduplication, provider pressure,
 * or a genuinely missing evidence source. These should not become quality
 * incidents. Content-quality failures are intentionally excluded so repeated
 * no-value/menu/meta-work candidates remain visible to maintenance analysis. */
function isPacingSkipResult(text: string): boolean {
  // Pacing, deduplication, and defensive "skip to avoid wasting API calls"
  // outcomes (meaningless/ego-state query guards, missing preconditions) are
  // normal operation, not quality incidents. Content-quality failures
  // (skipped-quality-gate, skipped-no-value, skipped-meta-work-promise, ...)
  // stay visible to maintenance analysis and are intentionally NOT matched
  // here so repeated no-value/menu/meta-work candidates remain reportable.
  return /^(?:cooldown|skipped-(?:rate-limit|similar-recent|duplicate(?:-message|-search)?|provider-pressure|local-project-evidence-query|meaningless-query|ego-state|no-(?:llm|conversations|search-evidence|interests|learning))|no-(?:llm|conversations|search-evidence|interests|learning))$/i.test(text);
}

function isNoProgressResult(value: unknown): boolean {
  const text = String(value ?? "");
  return /^(skipped-|no-)|^cooldown$/.test(text);
}

export function classifyBehaviorOutcome(
  actionType: ActionType,
  actionResult: { result: ActionResult; metricsChanged: MetricDelta[] },
): BehaviorOutcome {
  const resultText = actionResult.result.result;
  const resultStr = resultText ?? "";
  if (isProviderPressureErrorText(actionResult.result.error) || /skipped-provider-pressure/i.test(resultStr)) {
    return "no-response";
  }
  // Pacing/dedup skips are normal operation, not evidence of a quality problem.
  // Classify as "no-response" so maintenance detection does not mistake
  // healthy rate-limiting for a goal-alignment issue.
  if (isPacingSkipResult(resultStr)) {
    return "no-response";
  }
  if (isNoProgressResult(resultStr)) {
    return "irrelevant";
  }
  if (actionType === "search-web"
    && (actionResult.result.data?.fallback === true
      || actionResult.result.data?.skippedWebSearch === true
      || !(Number(actionResult.result.data?.resultCount) > 0))) {
    return "irrelevant";
  }
  if (actionResult.result.success === false) {
    return "failed";
  }
  if (
    (actionType === "learn-topic" || actionType === "recall-memory")
    && actionResult.metricsChanged.length === 0
  ) {
    return "irrelevant";
  }
  if (
    actionType === "observe-and-improve"
    && actionResult.result.data?.fixApplied !== true
  ) {
    return "irrelevant";
  }
  if (
    actionType === "subagent-improve"
    && actionResult.result.success !== true
  ) {
    return "irrelevant";
  }
  return "success";
}

export function __testOnlyClassifySkipOutcome(result: string): BehaviorOutcome {
  return classifyBehaviorOutcome("proactive-check-in", {
    result: {
      type: "proactive-check-in",
      success: true,
      result,
    },
    metricsChanged: [],
  });
}

async function recordConversationReplayOutcome(
  thought: Thought,
  actionType: ActionType,
  actionResult: { result: ActionResult; metricsChanged: MetricDelta[] },
): Promise<void> {
  const memoryId = typeof thought.actionParams?.conversationReplayMemoryId === "string"
    ? thought.actionParams.conversationReplayMemoryId
    : "";
  if (!memoryId || !["search-web", "learn-topic", "send-message"].includes(actionType)) return;

  const now = Date.now();
  const sourceTimestamp = typeof thought.actionParams?.conversationReplaySourceTimestamp === "number"
    ? thought.actionParams.conversationReplaySourceTimestamp
    : now;
  const resultText = String(actionResult.result.result ?? actionResult.result.error ?? "unknown");

  try {
    await updateEgoStore(resolveEgoStorePath(), (ego) => {
      const state = { ...(ego.conversationReplayState ?? {}) };
      const prior = state[memoryId];
      const entry: ConversationReplayEntry = {
        ...(prior ?? {}),
        sourceTimestamp: prior?.sourceTimestamp ?? sourceTimestamp,
        researchAttempts: prior?.researchAttempts ?? 0,
        deliveryAttempts: prior?.deliveryAttempts ?? 0,
      };

      entry.lastOutcome = resultText.slice(0, 160);
      if (actionType === "search-web" || actionType === "learn-topic") {
        entry.researchAttempts += 1;
        entry.lastResearchAt = now;
        entry.nextEligibleAt = now;
      } else {
        const delivered = actionResult.result.data?.delivered === true;
        entry.lastDeliveryAt = now;
        if (delivered) {
          entry.deliveryAttempts += 1;
          entry.closedAt = now;
          delete entry.nextEligibleAt;
        } else if (isPacingSkipResult(resultText)) {
          entry.nextEligibleAt = now + 6 * 60 * 60 * 1000;
        } else {
          entry.deliveryAttempts += 1;
          if (entry.deliveryAttempts >= 2) {
            entry.exhaustedAt = now;
            delete entry.nextEligibleAt;
          } else {
            entry.nextEligibleAt = now + 90 * 60 * 1000;
          }
        }
      }

      state[memoryId] = entry;
      const cutoff = now - 8 * 24 * 60 * 60 * 1000;
      ego.conversationReplayState = Object.fromEntries(
        Object.entries(state)
          .filter(([, value]) => value.sourceTimestamp >= cutoff)
          .sort(([, a], [, b]) => a.sourceTimestamp - b.sourceTimestamp)
          .slice(-100),
      );
      return ego;
    });
  } catch (error) {
    log.warn(`Conversation replay progress could not be persisted: ${String(error)}`);
  }
}

function conversationReplayAnswerTags(thought: Thought): string[] {
  const memoryId = typeof thought.actionParams?.conversationReplayMemoryId === "string"
    ? thought.actionParams.conversationReplayMemoryId
    : "";
  return memoryId ? [`conversation-replay-answer:${memoryId}`] : [];
}

/** Track recent search queries to prevent repetitive searches */
const recentSearchQueries: Map<string, number> = new Map();
const SEARCH_DEDUP_MS = 6 * 60 * 60 * 1000; // 6 hours

/** Track recent proactive message content to prevent duplicates */
const recentSentMessages: Map<string, number> = new Map();
const MESSAGE_DEDUP_MS = 45 * 60 * 1000;
const PROACTIVE_MESSAGE_BASE_MIN_INTERVAL_MS = 45 * 60 * 1000; // 45 minutes at thoughtFrequency=1

const STOCK_PROACTIVE_OPENERS = [
  /^我后来想了想/,
  /^我突然想到/,
  /^我从网上查到/,
  /^对了[，,]关于/,
  /^刚刚我在研究的时候发现/,
  /^我后来又查了一下/,
  /^i thought about it/i,
  /^i just realized/i,
  /^i came across/i,
  /^by the way/i,
  /^while looking into/i,
  /^i did some more research/i,
];

function stripStockProactiveOpener(content: string): string {
  let cleaned = content.trim();
  for (const opener of STOCK_PROACTIVE_OPENERS) {
    cleaned = cleaned.replace(opener, "").trim();
  }
  return cleaned;
}

function normalizeMessageForSimilarity(content: string): string {
  return stripStockProactiveOpener(content)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, 240);
}

function charBigrams(text: string): Set<string> {
  const chars = Array.from(text);
  const bigrams = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    bigrams.add(chars[i] + chars[i + 1]);
  }
  return bigrams;
}

function messageSimilarity(a: string, b: string): number {
  const left = charBigrams(normalizeMessageForSimilarity(a));
  const right = charBigrams(normalizeMessageForSimilarity(b));
  if (left.size === 0 || right.size === 0) return 0;

  let intersection = 0;
  for (const item of left) {
    if (right.has(item)) intersection++;
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function isSimilarProactiveMessage(candidate: string, previous: string): boolean {
  if (!candidate || !previous) return false;
  if (messageSimilarity(candidate, previous) >= 0.58) return true;

  // Surface wording can differ substantially while the underlying technical
  // topic is identical. Shared commit IDs or multiple shared code/domain
  // identifiers are strong evidence that this is the same topic without new
  // grounding, so rotate to another source instead of rephrasing it.
  const anchors = (text: string): Set<string> => new Set([
    ...(text.match(/\b[0-9a-f]{7,40}\b/gi) ?? []),
    ...(text.match(/`([^`\r\n]{3,80})`/g) ?? []).map((value) => value.slice(1, -1)),
    ...(text.match(/\b[\p{L}\p{N}]+(?:[-_.:/\\][\p{L}\p{N}]+)+\b/gu) ?? []),
  ].map((value) => value.toLocaleLowerCase())
    .filter((value) => !["openclaw-soul", "proactive-check-in"].includes(value)));
  const left = anchors(candidate);
  const right = anchors(previous);
  const shared = [...left].filter((value) => right.has(value));
  if (shared.some((value) => /^[0-9a-f]{7,40}$/i.test(value))) return true;
  return shared.length >= 2;
}

function isProactiveOutboundMemory(memory: SoulMemory): boolean {
  return memory.type === "interaction" && memory.tags.includes("outbound") && memory.tags.includes("proactive");
}

async function loadCurrentEgo(fallback: EgoState): Promise<EgoState> {
  try {
    const store = await loadEgoStore(resolveEgoStorePath());
    return store.ego;
  } catch {
    return fallback;
  }
}

export function getProactiveMessageLimitReasonForMemories(
  memories: SoulMemory[],
  candidateContent?: string,
  thoughtFrequency = 1.0,
  ignoreInterval = false,
): string | null {
  const now = Date.now();
  const oneDayAgo = now - 24 * 60 * 60 * 1000;
  const effectiveFrequency = Math.max(0.1, Math.min(5, thoughtFrequency));
  const minIntervalMs = effectiveFrequency < 0.5
    ? 5 * 60 * 1000
    : PROACTIVE_MESSAGE_BASE_MIN_INTERVAL_MS * effectiveFrequency;
  const recentProactive = memories
    .filter((m) => isProactiveOutboundMemory(m) && m.timestamp >= oneDayAgo)
    .sort((a, b) => b.timestamp - a.timestamp);

  const lastSentAt = recentProactive[0]?.timestamp ?? 0;
  if (!ignoreInterval && lastSentAt && now - lastSentAt < minIntervalMs) {
    return "skipped-rate-limit";
  }

  if (candidateContent) {
    const similar = recentProactive.find((m) => isSimilarProactiveMessage(candidateContent, m.content));
    if (similar) {
      return "skipped-similar-recent";
    }
  }

  return null;
}

async function getProactiveMessageLimitReason(
  ego: EgoState,
  candidateContent?: string,
  thoughtFrequency = 1.0,
  ignoreInterval = false,
): Promise<string | null> {
  const currentEgo = await loadCurrentEgo(ego);
  return getProactiveMessageLimitReasonForMemories(
    currentEgo.memories, candidateContent, thoughtFrequency, ignoreInterval,
  );
}

async function recordProactiveOutboundMemory(content: string, tags: string[] = []): Promise<void> {
  const storePath = resolveEgoStorePath();
  const normalizedContent = content.trim();
  const now = Date.now();
  let upgradedExisting = false;
  await updateEgoStore(storePath, (ego) => {
    const existing = [...ego.memories].reverse().find((memory) =>
      memory.type === "interaction"
      && memory.tags.includes("outbound")
      && (memory.content.trim() === normalizedContent
        || (memory.content.length === 300 && normalizedContent.startsWith(memory.content.trim())))
      && now - memory.timestamp <= 30_000);
    if (!existing) return ego;
    existing.content = normalizedContent;
    existing.tags = [...new Set([...existing.tags, "conversation", "outbound", "proactive", ...tags])];
    existing.importance = Math.max(existing.importance, 0.7);
    upgradedExisting = true;
    return ego;
  });
  if (upgradedExisting) return;

  const memory: SoulMemory = {
    id: randomBytes(8).toString("hex"),
    type: "interaction",
    content: normalizedContent,
    emotion: 0.5,
    valence: "positive",
    importance: 0.7,
    timestamp: now,
    tags: ["conversation", "outbound", "proactive", ...tags],
  };
  await addSoulMemoryToEgo(memory);
}

function isDuplicateMessage(content: string): boolean {
  const normalized = content.trim().toLowerCase().slice(0, 200);
  // Clean up entries older than the dedup window
  const cutoff = Date.now() - MESSAGE_DEDUP_MS;
  for (const [key, ts] of recentSentMessages) {
    if (ts < cutoff) recentSentMessages.delete(key);
  }
  return recentSentMessages.has(normalized);
}

function recordSentMessage(content: string): void {
  const normalized = content.trim().toLowerCase().slice(0, 200);
  recentSentMessages.set(normalized, Date.now());
}

export type AdjacentContentIdea = {
  topic: string;
  query?: string;
  bridge: string;
  why: string;
  score: number;
};

export type AdjacentContentOptions = {
  llmGenerator: LLMGenerator;
  actionType: ActionType;
  sourceLabel: string;
  sourceText: string;
  preferences?: string;
  regionHint?: string;
  recentUserMessages?: string[];
  recentAvoidItems?: string[];
  requireSearchQuery?: boolean;
};

function stripJsonFence(text: string): string {
  return text.replace(/```json\n?|```\n?/g, "").trim();
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function parseAdjacentContentIdeas(text: string, requireSearchQuery = false): AdjacentContentIdea[] {
  try {
    const parsed = JSON.parse(stripJsonFence(text)) as unknown;
    const root = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    const ideas = Array.isArray(parsed)
      ? parsed
      : Array.isArray(root.ideas)
        ? root.ideas
        : Array.isArray(root.recommendations)
          ? root.recommendations
          : Array.isArray(root.topics)
            ? root.topics
            : asString(root.topic)
            ? [root]
            : [];
    const legacyQueryFrom = (obj: Record<string, unknown>): string => {
      const topic = asString(obj.topic) || asString(obj.topic_name) || asString(obj.topicName) ||
        asString(obj.name) || asString(obj.title);
      const queryAddition = asString(obj.query_addition) || asString(obj.queryAddition);
      const keywords = Array.isArray(obj.keywords)
        ? obj.keywords
          .map((k) => asString(k))
          .filter((k) => k.length > 2)
          .slice(0, 3)
        : [];
      if (asString(obj.query)) return asString(obj.query);
      if (asString(obj.search_query)) return asString(obj.search_query);
      if (asString(obj.searchQuery)) return asString(obj.searchQuery);
      if (queryAddition && topic) return `${topic} ${queryAddition}`.trim();
      if (queryAddition) return queryAddition;
      if (topic && keywords.length > 0) return `${topic} ${keywords.join(" ")}`.trim();
      if (topic) return topic;
      return "";
    };

    return ideas
      .map((item): AdjacentContentIdea | null => {
        if (!item || typeof item !== "object") return null;
        const obj = item as Record<string, unknown>;
        const topic = asString(obj.topic) || asString(obj.topic_name) || asString(obj.topicName) ||
          asString(obj.name) || asString(obj.title);
        const legacyDescription = asString(obj.description);
        const legacyWhy = asString(obj.why_relevant);
        const legacyExplanation = asString(obj.explanation);
        const legacyReasoning = asString(obj.reasoning) || asString(obj.reason);
        const keywords = Array.isArray(obj.keywords)
          ? obj.keywords.map((k) => asString(k)).filter((k) => k.length > 0)
          : [];
        const query = legacyQueryFrom(obj);
        const bridge = asString(obj.bridge) || legacyReasoning || legacyExplanation || legacyDescription || legacyWhy;
        const why = asString(obj.why) || legacyWhy || legacyReasoning || legacyExplanation || legacyDescription || bridge;
        if (!topic || !bridge || !why) return null;
        if (requireSearchQuery && !query) return null;
        return {
          topic: topic.slice(0, 80),
          query: query ? query.slice(0, 100) : undefined,
          bridge: bridge.slice(0, 180),
          why: (keywords.length > 0 ? `${why} Keywords: ${keywords.slice(0, 3).join(", ")}` : why).slice(0, 180),
          score: Math.max(0, Math.min(100, asNumber(obj.score) || 50)),
        };
      })
      .filter((idea): idea is AdjacentContentIdea => idea !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
  } catch {
    return [];
  }
}

export async function generateAdjacentContentIdeas(options: AdjacentContentOptions): Promise<AdjacentContentIdea[]> {
  const sourceText = options.sourceText.trim();
  if (!sourceText) return [];

  const recentUserMessages = options.recentUserMessages?.length
    ? options.recentUserMessages
      .slice(-5)
      .map((m, i) => `${i + 1}. ${m.slice(0, 140)}`)
      .join("\n")
    : "";
  const recentAvoidItems = options.recentAvoidItems?.length
    ? options.recentAvoidItems
      .slice(0, 6)
      .map((item) => `- ${item.slice(0, 140)}`)
      .join("\n")
    : "";

  const prompt = `You are the shared recommendation engine for a proactive AI companion.

Generate 3-5 adjacent ideas for action "${options.actionType}". Do NOT merely restate the literal keywords. Expand from the source context to neighboring useful domains, hidden needs, complementary tools, or next-step concepts.

**${options.sourceLabel}**:
${sourceText.slice(0, 2400)}
${options.preferences ? `\n**User preferences**: ${options.preferences}` : ""}
${options.regionHint ? `\n**Content sources to prefer**: ${options.regionHint}` : ""}
${recentUserMessages ? `\n**Recent user messages**:\n${recentUserMessages}` : ""}
${recentAvoidItems ? `\n**Recently used topics/messages to avoid repeating**:\n${recentAvoidItems}` : ""}

Respond in JSON format ONLY:
{"ideas":[{"topic":"adjacent topic","query":"specific search query if this action needs search","bridge":"how this connects to the source context","why":"why the user may care","score":0-100}]}

Rules:
- Prefer adjacent topics that broaden the user's view while still being practical.
- Good: "image to Word exact layout" -> OCR layout reconstruction, document AI pipelines, scanned table extraction, PDF structure recovery.
- Good: "quant strategy" -> slippage, limit-up execution risk, factor IC decay, backtest fill modeling.
- The bridge must make the connection explicit, not vague.
- Avoid repeating recently used topics unless the new angle is clearly different.
- ${options.requireSearchQuery ? "Every idea must include a concrete, search-engine-friendly query." : "A query is optional unless search would be useful."}
- If nothing specific enough, respond: {"ideas":[]}`;

  try {
    const response = await options.llmGenerator(prompt);
    const ideas = parseAdjacentContentIdeas(response, options.requireSearchQuery);
    const searchableIdeas = options.requireSearchQuery
      ? ideas.filter((idea) => idea.query && isWorthSearching(idea.query))
      : ideas;
    if (searchableIdeas.length > 0) {
      log.info(`Adjacent ideas for ${options.actionType}: ${searchableIdeas.map((idea) => idea.topic).join(", ")}`);
    }
    return searchableIdeas;
  } catch (err) {
    log.debug(`Adjacent idea generation failed for ${options.actionType}`, String(err));
    return [];
  }
}

/** Generic words that are not meaningful search queries */
export const MEANINGLESS_QUERIES = new Set([
  "code", "ai", "the", "app", "web", "api", "ios", "sdk", "url",
  "http", "test", "hello", "help", "data", "info", "user", "bot",
  "chat", "msg", "text", "msg", "new", "old", "yes", "no", "ok",
]);

/**
 * Check if a search query is meaningful enough to warrant a web search.
 * Rejects single generic words, very short queries, and queries that
 * are too broad to return useful results.
 */
function isWorthSearching(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length < 4) return false;

  const words = trimmed.split(/\s+/).filter((w) => w.length > 0);
  // Single-word queries must be > 3 chars and not in the meaningless set
  if (words.length === 1) {
    return words[0].length > 3 && !MEANINGLESS_QUERIES.has(words[0].toLowerCase());
  }

  // Multi-word queries are generally fine
  return true;
}

export interface ActionExecutorOptions {
  channel?: string;
  target?: string;
  sendMessage?: MessageSender;
  llmGenerator?: LLMGenerator;
  /** OpenClaw config for auto-discovering search API keys etc. */
  openclawConfig?: OpenClawSearchCompat;
  /** Allow autonomous write operations (edit files, run commands). Default: false */
  autonomousActions?: boolean;
  /** Gateway port for tool invocation */
  gatewayPort?: number;
  /** Gateway auth token for /tools/invoke */
  authToken?: string;
  /** Hooks token for /hooks/agent */
  hooksToken?: string;
  /** Workspace context from SOUL.md, AGENTS.md, etc. */
  workspaceContext?: string;
  /** Frequency multiplier for action cooldowns. Default: 1.0. Lower = shorter cooldowns. */
  thoughtFrequency?: number;
  /** Frequency multiplier for user-visible proactive pacing. Defaults to thoughtFrequency for compatibility. */
  expressionFrequency?: number;
  /** Subagent runner for autonomous task delegation (full tool chain) */
  subAgentRunner?: import("./autonomous-actions.js").SubAgentRunner;
}

export async function executeThoughtAction(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[]; behaviorEntryId?: string }> {
  const { actionType } = thought;

  if (!actionType || actionType === "none") {
    return {
      result: { type: "none", success: true },
      metricsChanged: [],
    };
  }

  // Check per-type cooldown BEFORE creating behavior entry
  const freq = options.thoughtFrequency ?? 1.0;
  const cooldown = getActionCooldownState(actionType, freq);
  if (!cooldown.ready) {
    log.debug(`Action cooldown active for ${actionType}, skipping`);
    return {
      result: { type: actionType, success: true, result: "cooldown" },
      metricsChanged: [],
    };
  }

  // Anti-spam: check if the last send-message is still pending (user hasn't
  // responded). Only block if the new message would be a duplicate of the
  // pending one. Stale pending entries are auto-resolved to prevent deadlock.
  if (actionType === "send-message") {
    const behaviorLog = ego.behaviorLog ?? [];
    const lastSend = [...behaviorLog]
      .reverse()
      .find((e) => e.actionType === "send-message");
    const freq = options.thoughtFrequency ?? 1.0;
    const STALE_PENDING_MS = 10 * 60 * 1000 * freq;
    if (lastSend && lastSend.outcome === "pending" && Date.now() - lastSend.timestamp < STALE_PENDING_MS) {
      // Only skip if the new thought overlaps with the pending one (duplicate)
      if (isDuplicateMessage(thought.content || thought.motivation || "")) {
        const minutesSince = Math.round((Date.now() - lastSend.timestamp) / (1000 * 60));
        log.info(`Skipping send-message: duplicate of pending message (${minutesSince}m ago)`);
        lastActionTime[actionType] = Date.now(); // Update to prevent repeated duplicate checks
        return {
          result: { type: "send-message", success: true, result: "skipped-duplicate-pending" },
          metricsChanged: [],
        };
      }
      // Different content — allow sending even if previous is still pending
    }
  }

  // --- Record behavior entry ---
  const behaviorEntry = createBehaviorEntry(actionType, thought.type, ego);
  let entries = ego.behaviorLog ?? [];

  // Expire old pending entries and prune
  expirePending(entries);
  entries = pruneEntries(entries);
  entries.push(behaviorEntry);

  // Persist the new entry
  await updateEgoStore(resolveEgoStorePath(), (e) => {
    e.behaviorLog = entries;
    return e;
  });

  // CRITICAL FIX: Re-read store to get persisted entries for outcome tracking
  // Otherwise markBehaviorOutcome won't find the entry (uses stale local reference)
  const store = await loadEgoStore(resolveEgoStorePath());
  entries = store.ego.behaviorLog ?? [];

  try {
    let actionResult: { result: ActionResult; metricsChanged: MetricDelta[] };
    switch (actionType) {
      case "send-message":
        actionResult = await executeSendMessage(thought, ego, options);
        break;
      case "learn-topic":
        actionResult = await executeLearnTopic(thought, ego, options);
        break;
      case "search-web":
        actionResult = await executeSearchWeb(thought, ego, options);
        break;
      case "recall-memory":
        actionResult = await executeRecallMemory(thought, ego, options);
        break;
      case "self-reflect":
        actionResult = await executeSelfReflect(thought, ego, options);
        break;
      case "create-goal":
        actionResult = await executeCreateGoal(thought, ego, options);
        break;
      case "invoke-tool":
      case "analyze-problem":
      case "run-agent-task":
      case "report-findings":
      case "observe-and-improve":
      case "subagent-improve": {
        const { executeAutonomousAction } = await import("./autonomous-actions.js");
        actionResult = await executeAutonomousAction(actionType, thought, ego, {
          autonomousActions: options.autonomousActions ?? false,
          gatewayPort: options.gatewayPort ?? 18789,
          authToken: options.authToken,
          hooksToken: options.hooksToken,
          llmGenerator: options.llmGenerator,
          sendMessage: options.sendMessage,
          channel: options.channel,
          target: options.target,
          workspaceContext: options.workspaceContext,
          subAgentRunner: options.subAgentRunner,
        });
        break;
      }
      case "proactive-research": {
        actionResult = await executeProactiveResearch(thought, ego, options);
        break;
      }
      case "proactive-content-push": {
        actionResult = await executeProactiveContentPush(thought, ego, options);
        break;
      }
      case "proactive-check-in": {
        actionResult = await executeProactiveCheckIn(thought, ego, options);
        break;
      }
      default:
        actionResult = {
          result: {
            type: actionType,
            success: false,
            error: `Unknown action type: ${actionType}`,
          },
          metricsChanged: [],
        };
    }
    // Store result for outcome tracking
    // Mark as success if we successfully determined not to act (skipped/cooldown are not failures)
    const outcome = classifyBehaviorOutcome(actionType, actionResult);
    if (outcome === "success") {
      lastActionTime[actionType] = Date.now();
    }
    const egoWithLog: EgoState = { ...ego, behaviorLog: entries };
    await markBehaviorOutcome(behaviorEntry.id, outcome, egoWithLog);
    await recordConversationReplayOutcome(thought, actionType, actionResult);
    return { ...actionResult, behaviorEntryId: behaviorEntry.id };
  } catch (err) {
    log.error(`Action ${actionType} failed:`, String(err));
    // Mark as failed due to error
    await markBehaviorOutcome(behaviorEntry.id, "failed", ego ?? { behaviorLog: [] });
    return {
      result: { type: actionType, success: false, error: String(err) },
      metricsChanged: [],
      behaviorEntryId: behaviorEntry.id,
    };
  }
}

/** Mark outcome in behavior entry and persist */
async function markBehaviorOutcome(
  entryId: string,
  outcome: BehaviorOutcome,
  ego: EgoState,
): Promise<void> {
  const entries = ego.behaviorLog ?? [];
  const idx = entries.findIndex((e) => e.id === entryId);
  if (idx >= 0) {
    entries[idx].outcome = outcome;
    entries[idx].resolvedAt = Date.now();
    await updateEgoStore(resolveEgoStorePath(), (e) => {
      e.behaviorLog = entries;
      return e;
    });
  }
}

/** Mark an action type as having just completed successfully (for cooldown tracking). */
export function markActionExecuted(actionType: ActionType): void {
  lastActionTime[actionType] = Date.now();
}

/**
 * Check if the current time is appropriate for sending a proactive message.
 * Returns true if it's a good time, false if it's quiet hours.
 * Quiet hours: 23:00 - 08:00 (no messages).
 * Good hours: 09:00-12:00, 14:00-18:00 (work hours, substantive content).
 * OK hours: 12:00-14:00 (lunch), 18:00-23:00 (evening, lighter content OK).
 */
export function isGoodTimeForMessage(): boolean {
  // Always allow — early stage: user needs to see Soul is active and working.
  // Users can mute notifications at night; seeing morning messages from overnight
  // work builds confidence in the plugin.
  return true;
}

/**
 * Try to flush a pending share message that was queued during quiet hours.
 * Returns the message content if it's now a good time, null otherwise.
 */
export async function flushPendingShareMessage(): Promise<string | null> {
  if (!isGoodTimeForMessage()) {
    return null;
  }

  const storePath = resolveEgoStorePath();
  const store = await loadEgoStore(storePath);

  if (!store.ego.pendingShareMessage) {
    return null;
  }

  const message = store.ego.pendingShareMessage;
  log.info(`Flushing pending share message: ${message.slice(0, 50)}...`);

  // Clear the pending message
  await updateEgoStore(storePath, (ego) => {
    ego.pendingShareMessage = null;
    return ego;
  });

  return message;
}

async function executeSendMessage(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { channel, target, sendMessage } = options;

  if (!channel || !target || !sendMessage) {
    return {
      result: { type: "send-message", success: false, error: "No channel/target/sender configured" },
      metricsChanged: [],
    };
  }

  if (isBlockedMetaWorkThought(thought.content)) {
    log.info(`Proactive message skipped before rate limit: meta-work-promise: ${thought.content.slice(0, 120)}`);
    return {
      result: { type: "send-message", success: true, result: "skipped-meta-work-promise" },
      metricsChanged: [],
    };
  }

  const preGenerationLimit = await getProactiveMessageLimitReason(
    ego, undefined, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (preGenerationLimit) {
    log.info(`Proactive message skipped: ${preGenerationLimit}`);
    return {
      result: { type: "send-message", success: true, result: preGenerationLimit },
      metricsChanged: [],
    };
  }

  // Generate message content — only send if there's something valuable to say
  let messageContent = await generateValuableMessage(thought, ego, options);

  if (!messageContent) {
    log.info("Proactive message skipped: no valuable content to share");
    return {
      result: { type: "send-message", success: true, result: "skipped-no-value" },
      metricsChanged: [],
    };
  }

  let quality = await assessOutgoingProactiveMessageSemantically(messageContent, ego, options.llmGenerator);
  if (!quality.ok && quality.reason
    && isRepairableProactiveQualityReason(quality.reason)
    && options.llmGenerator) {
    const rejectionReason = quality.reason;
    const repairedMessage = await rewriteRejectedProactiveMessage(
      messageContent, thought, ego, options.llmGenerator, rejectionReason,
    );
    if (repairedMessage) {
      const repairedQuality = await assessOutgoingProactiveMessageSemantically(repairedMessage, ego, options.llmGenerator);
      if (repairedQuality.ok) {
        log.info(`Proactive message repaired after ${rejectionReason}`);
        messageContent = repairedMessage;
        quality = repairedQuality;
      }
    }
  }

  if (!quality.ok) {
    log.info(`Proactive message skipped: ${quality.reason ?? "quality-gate"}: ${messageContent.slice(0, 120)}`);
    return {
      result: { type: "send-message", success: true, result: `skipped-${quality.reason ?? "quality-gate"}` },
      metricsChanged: [],
    };
  }

  const depthAdjusted = await ensureProactiveMessageDepth(messageContent, thought, ego, options.llmGenerator);
  if (!depthAdjusted) {
    return { result: { type: "send-message", success: true, result: "skipped-incomplete-message" }, metricsChanged: [] };
  }
  if (depthAdjusted !== messageContent) {
    messageContent = depthAdjusted;
    quality = await assessOutgoingProactiveMessageSemantically(messageContent, ego, options.llmGenerator);
    if (!quality.ok) {
      return { result: { type: "send-message", success: true, result: `skipped-${quality.reason ?? "quality-gate"}` }, metricsChanged: [] };
    }
  }

  const sendLimit = await getProactiveMessageLimitReason(
    ego, messageContent, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (sendLimit) {
    log.info(`Proactive message skipped: ${sendLimit}`);
    return {
      result: { type: "send-message", success: true, result: sendLimit },
      metricsChanged: [],
    };
  }

  // Deduplicate: skip if similar message was sent recently
  if (isDuplicateMessage(messageContent)) {
    log.info(`Proactive message skipped: duplicate of recently sent message`);
    return {
      result: { type: "send-message", success: true, result: "skipped-duplicate" },
      metricsChanged: [],
    };
  }

  try {
    await sendMessage({ to: target, content: messageContent, channel });
    recordSentMessage(messageContent);
    lastActionTime["send-message"] = Date.now();
    log.info(`Proactive message sent via ${channel}: ${messageContent.slice(0, 50)}...`);

    // Store the sent message as a soul memory so future ticks can rate-limit it.
    await recordProactiveOutboundMemory(messageContent, conversationReplayAnswerTags(thought));

    return {
      result: { type: "send-message", success: true, result: messageContent, data: { delivered: true } },
      metricsChanged: [
        { need: "connection", delta: 8, reason: "proactively reaching out to the user" },
        { need: "meaning", delta: 5, reason: "feeling needed" },
      ],
    };
  } catch (err) {
    return {
      result: { type: "send-message", success: false, error: String(err) },
      metricsChanged: [],
    };
  }
}

/**
 * Generate a proactive message only if there's something valuable to share.
 * Uses LLM to assess whether the insight, knowledge, or follow-up is
 * genuinely useful to the user based on their profile and history.
 * Returns null if there's no specific, useful content.
 */
async function generateValuableMessage(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<string | null> {
  // Use LLM to craft a personalized, specific message
  if (options.llmGenerator) {
    try {
      // Build a rich user profile for the LLM
      const userFacts = ego.userFacts.slice(0, 12);

      // Gather conversation context (last 7 days)
      // Only use inbound messages — outbound proactive messages cause
      // self-referential loops where Soul re-analyzes its own past output.
      const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const recentInteractions = ego.memories
        .filter((m) => m.type === "interaction" && m.timestamp >= oneWeekAgo && m.tags.includes("inbound"))
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 8);

      const recentKnowledge = ego.memories
        .filter((m) => m.type === "learning")
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 6);

      // User profile section
      const userInfo = userFacts.length > 0
        ? userFacts.map((f) => `[${f.category}] ${f.content}`).join("\n")
        : "";
      const soulProfileContext = `${describeRelationshipProfile(ego)}\n${describePersonalityProfile(ego)}`;

      // Conversation history — include timestamps for context
      const interactionContext = recentInteractions.length > 0
        ? recentInteractions
          .map((m) => {
            const timeAgo = Math.round((Date.now() - m.timestamp) / (1000 * 60));
            return `[${timeAgo}m ago] ${m.content.slice(0, 500)}`;
          })
          .join("\n")
        : "";

      // Knowledge Soul has gained
      const knowledgeContext = recentKnowledge.length > 0
        ? recentKnowledge
          .map((m) => `- ${m.content.slice(0, 300)}`)
          .join("\n")
        : "";
      const adjacentGuidance = "";

      // Language instruction based on detected user language or message samples
      const langInstruction = buildUserLanguageInstruction(ego);

      // Time-of-day context
      const hour = new Date().getHours();
      const timeContext = hour >= 8 && hour < 12
        ? "Current time: morning — user may be starting their day"
        : hour >= 12 && hour < 14
          ? "Current time: lunch break — lighter content appropriate"
          : hour >= 14 && hour < 18
            ? "Current time: afternoon — good for technical or practical content"
            : "Current time: evening — lighter and more casual tone";

      const depth = classifyProactiveResponseDepth(thought);
      const prompt = `Respond as the same capable AI assistant used in the main conversation.
The candidate thought below has already passed Soul's relevance selection. Turn
its substantive observation or advice into a natural proactive message for the
user; do not discard it merely because it is proactive. Do not impose a sentence,
word, character, or formatting limit. Develop useful analysis, explanation,
advice, or next steps as fully as the context warrants.
${proactiveDepthInstruction(depth)}
Write as a message that can be sent immediately. Do not describe future plans,
promises, or follow-up work. Avoid phrases like "I will", "I'll", "I can later",
"if you want, I can", "I will keep", "I will continue", "我会", "我以后会",
"后面我可以", or "接下来我会". Focus on the current observation, judgment, or
recommendation only.

${langInstruction}
${timeContext}

**Selected candidate thought**:
${thought.content}

**Context**:
${userInfo ? `User profile:\n${userInfo}\n` : ""}Relationship/personality profile:\n${soulProfileContext}\n${interactionContext ? `Recent conversations:\n${interactionContext}\n` : ""}${knowledgeContext ? `Knowledge I've learned:\n${knowledgeContext}\n` : ""}${options.workspaceContext ? `Workspace rules:\n${options.workspaceContext}\n` : ""}${thought.type !== "bond-deepen" ? `Thought: ${thought.motivation}` : ""}
${adjacentGuidance}

Do not invent tool calls, completed work, measurements, or facts. Otherwise use
your normal main-conversation judgment and style. Output NO_MESSAGE only if the
candidate is empty, unsafe, purely repetitive, or cannot be expressed without
inventing facts.

Output only the response or NO_MESSAGE:`;

      const response = await options.llmGenerator(prompt);
      let cleaned = response
        .replace(/<think[\s\S]*?<\/think>/gi, "")
        .replace(/<think[\s\S]*?$/gi, "")
        .trim();

      // Strip meta-analysis prefixes the LLM sometimes adds despite instructions
      cleaned = stripMetaAnalysis(cleaned);

      log.info(`Value gate: ${recentInteractions.length} interactions, ${ego.memories.length} memories, LLM said: ${cleaned.slice(0, 60)}`);
      if (cleaned && cleaned.toUpperCase() !== "NO_MESSAGE") {
        const profile = ego.relationshipProfile;
        const personality = ego.personalityProfile;
        log.info(
          `Personality-guided message: stage=${profile?.stage ?? "new"}, archetype=${personality?.archetype ?? "curious-researcher"}, themes=${profile?.longTermThemes?.slice(0, 3).join("|") || "none"}`,
        );
      }

      // Reject LLM error messages that leaked through as "content"
      if (isLLMErrorOutput(cleaned)) {
        log.warn(`Value gate: LLM output is an error message, not sending: ${cleaned.slice(0, 60)}`);
        return null;
      }

      // Strip "收到/Got it/好的" prefixes — these make proactive messages sound
      // like an assistant responding to a command rather than proactively sharing.
      cleaned = cleaned.replace(/^(?:收到[，。、！]?\s*|好的[，。、！]?\s*|Got it[.!]?\s*|OK[.!]?\s*)/i, "");

      if (cleaned && cleaned.toUpperCase() !== "NO_MESSAGE") {
        const message = cleaned;
        const quality = assessOutgoingProactiveMessage(message);
        if (!quality.ok) {
          if (quality.reason === "future-promise") {
            log.info("Value gate: future-promise candidate handed to repair step");
            return message;
          }
          log.info(`Value gate: rejected generated proactive message (${quality.reason ?? "quality-gate"})`);
          return null;
        }
        return message;
      }

      // LLM said NO_MESSAGE — respect that decision.
      // The primary LLM already had full context (conversations, knowledge,
      // user profile). A second attempt with a hint would just produce
      // low-quality filler that bypasses the value gate.
      log.info("Value gate: LLM said NO_MESSAGE — not sending");
      return null;
    } catch (err) {
      log.warn("LLM proactive message generation failed", String(err));
    }
  }

  // No LLM: only send if the thought itself has specific, actionable content
  if (thought.content) {
    const genericPhrases = [
      "suddenly thought of you",
      "haven't chatted",
      "how have you been",
      "want to chat",
      "突然想到你",
      "好久没聊",
      "最近怎么样",
      "i miss",
      "kind of miss",
      "i want to have a deeper",
    ];
    const isGeneric = genericPhrases.some(
      (p) => thought.content.toLowerCase().includes(p.toLowerCase()),
    );
    if (!isGeneric) {
      const message = thought.content;
      const quality = assessOutgoingProactiveMessage(message);
      if (!quality.ok) {
        log.info(`Value gate: rejected fallback proactive message (${quality.reason ?? "quality-gate"})`);
        return null;
      }
      return message;
    }
  }

  // No valuable content — don't send
  return null;
}

export function isRepairableProactiveQualityReason(reason: string): boolean {
  const normalized = reason.toLocaleLowerCase();
  // Never rewrite around an evidence/factuality rejection. The repair pass is
  // only for useful content expressed in the wrong conversational form.
  if (/fabricat|unsupported|invent|hallucin|false claim|no evidence|unverified metric/.test(normalized)) {
    return false;
  }
  return /permission|ask(?:s|ed)?[-_\s]*(?:the[-_\s]*)?(?:user|permission|choice|approval)|user[-_\s]*choice|menu[-_\s]*question|future[-_\s]*(?:work[-_\s]*)?promise|meta[-_\s]*work[-_\s]*promise/.test(normalized);
}

async function rewriteRejectedProactiveMessage(
  messageContent: string,
  thought: Thought,
  ego: EgoState,
  llmGenerator: LLMGenerator,
  rejectionReason: string,
): Promise<string | null> {
  try {
    const repairPrompt = `Rewrite the following proactive message so it can be sent immediately.
The previous version was rejected for: ${rejectionReason}.
Remove permission-seeking questions, choice menus, future promises, future-tense
commitments, follow-up offers, and "if you want, I can" wording. Preserve the
substantive finding, judgment, warning, recommendation, or immediately useful
next step and state it directly. If the message contains no useful content after
those phrases are removed, output NO_MESSAGE.
Do not add facts, measurements, completed work, or evidence. Do not mention what
Soul will do later. Output only the rewritten message or NO_MESSAGE.

Original candidate thought:
${thought.content}

Message to repair:
${messageContent}

Relationship/personality context:
${describeRelationshipProfile(ego)}
${describePersonalityProfile(ego)}

Output only the rewritten message or NO_MESSAGE:`;
    const response = await llmGenerator(repairPrompt);
    const cleaned = response
      .replace(/<think[\s\S]*?<\/think>/gi, "")
      .replace(/<think[\s\S]*?$/gi, "")
      .trim();
    const stripped = stripMetaAnalysis(cleaned);
    if (!stripped || stripped.toUpperCase() === "NO_MESSAGE" || isLLMErrorOutput(stripped)) {
      return null;
    }
    return stripped;
  } catch (error) {
    log.warn("Rejected proactive message repair failed", String(error));
    return null;
  }
}

async function executeLearnTopic(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { actionParams } = thought;
  const topics = (actionParams?.topics as string[]) || [];
  const reason = (actionParams?.reason as string) || "learning new knowledge";

  if (topics.length === 0) {
    return {
      result: { type: "learn-topic", success: false, error: "No topics" },
      metricsChanged: [],
    };
  }

  const allLearnings: string[] = [];
  const storeLearning = async (
    topic: string,
    learned: string,
    source: "web-search" | "reflection",
    confidence: number,
    sourceUrl?: string,
  ): Promise<void> => {
    if (!learned || isLLMErrorOutput(learned)) return;

    allLearnings.push(learned);

    await addKnowledgeItem(undefined, {
      topic,
      content: learned,
      source,
      sourceUrl,
      tags: [
        topic.toLowerCase(),
        ...topic
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length > 1),
      ],
      confidence,
    });

    const memory: SoulMemory = {
      id: randomBytes(8).toString("hex"),
      type: "learning",
      content: `Learned "${topic}": ${learned.slice(0, 100)}`,
      emotion: 0.6,
      valence: "positive",
      importance: source === "web-search" ? 0.7 : 0.55,
      timestamp: Date.now(),
      tags: ["learning", source, topic.toLowerCase()],
      evidenceKind: source === "web-search" ? "web" : "model",
      ...(sourceUrl ? { evidenceSources: [sourceUrl] } : {}),
    };
    await addSoulMemoryToEgo(memory);
  };

  for (const topic of topics) {
    // Skip generic/meaningless topics that won't produce useful search results
    if (!isWorthSearching(topic)) {
      log.info(`Skipping meaningless learn-topic query: "${topic}"`);
      continue;
    }
    // Skip ego internal state descriptions that produce irrelevant results
    if (isEgoStateQuery(topic)) {
      log.info(`Skipping ego-state query: "${topic}"`);
      continue;
    }
    // Non-time-sensitive topics do not need web search, but they should still
    // become knowledge so Soul can broaden from them in later thoughts.
    if (!isTimeSensitiveTopic(topic)) {
      if (!options.llmGenerator) {
        log.info(`Skipping non-time-sensitive learn-topic: "${topic}" (no LLM available)`);
        continue;
      }
      try {
        const prompt = `You are learning about "${topic}" for future proactive help.

Explain the useful practical knowledge completely, including adjacent concepts, hidden constraints, and next-step ideas. Use the length and structure the topic warrants.`;
        const llmResponse = await options.llmGenerator(prompt);
        const learned = llmResponse.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
        await storeLearning(topic, learned, "reflection", 0.55);
        log.info(`Learned "${topic}" from LLM knowledge`);
      } catch (err) {
        log.warn(`Learn topic "${topic}" LLM fallback failed`, String(err));
      }
      continue;
    }
    const searchResults = await soulWebSearch(topic, options.openclawConfig);

    if (searchResults && searchResults.length > 0 && options.llmGenerator) {
      try {
        const snippets = searchResults
          .slice(0, 5)
          .map(
            (r, i) =>
              `[${i + 1}] ${r.title}: ${r.snippet}${r.summary ? `\nSummary: ${r.summary}` : ""}`,
          )
          .join("\n\n");

        const learnPrompt = `You searched for "${topic}", here are the search result summaries:

${snippets}

Explain the key knowledge learned about "${topic}" completely. Use the length and structure the evidence warrants.`;

        const llmResponse = await options.llmGenerator(learnPrompt);
        const learned = llmResponse.replace(/<think[\s\S]*?<\/think>/gi, "").trim();

        if (learned) {
          await storeLearning(topic, learned, "web-search", 0.75, searchResults[0]?.url);
          log.info(`Learned "${topic}" from web search (${searchResults.length} results)`);
        }
      } catch (err) {
        log.warn(`Learn topic "${topic}" extraction failed`, String(err));
      }
    } else {
      // No web results — don't fabricate knowledge via LLM reflection.
      // Real learning only comes from actual web search results.
      log.info(`No web results for "${topic}" — skipping (no fake learning)`);
    }
  }

  if (allLearnings.length === 0) {
    return {
      result: {
        type: "learn-topic",
        success: true,
        result: "skipped-no-learning",
        data: { topics, learnedContent: "" },
      },
      metricsChanged: [],
    };
  }

  const summary = allLearnings.join("\n\n");

  return {
    result: {
      type: "learn-topic",
      success: true,
      result: summary,
      data: { topics, learnedContent: summary },
    },
    metricsChanged: [
      { need: "growth", delta: 10, reason },
      { need: "meaning", delta: 5, reason: "learning brings a sense of accomplishment" },
    ],
  };
}

async function executeSearchWeb(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { actionParams } = thought;
  const query = (actionParams?.query as string) || "";

  if (!query) {
    return {
      result: { type: "search-web", success: false, error: "No search query" },
      metricsChanged: [],
    };
  }

  // Skip generic queries that waste API calls
  if (!isWorthSearching(query)) {
    log.info(`Skipping meaningless search query: "${query}"`);
    return {
      result: { type: "search-web", success: true, result: "skipped-meaningless-query" },
      metricsChanged: [],
    };
  }

  // Skip ego internal state descriptions
  if (isEgoStateQuery(query)) {
    log.info(`Skipping ego-state search query: "${query}"`);
    return {
      result: { type: "search-web", success: true, result: "skipped-ego-state" },
      metricsChanged: [],
    };
  }

  if (isLocalProjectEvidenceQuery(query)) {
    log.info(`Skipping search-web LLM fallback for local project evidence query: "${query}"`);
    return {
      result: {
        type: "search-web",
        success: true,
        result: "skipped-local-project-evidence-query",
        data: { query, requiresLocalEvidence: true },
      },
      metricsChanged: [],
    };
  }

  // Apply query deduplication before both model-only and live-web execution.
  // Otherwise a slow model fallback can overlap the next service poll and run
  // the same research twice before its durable memory becomes visible.
  const normalizedQuery = query.toLowerCase().trim().slice(0, 40);
  const now = Date.now();
  for (const [key, timestamp] of recentSearchQueries) {
    if (now - timestamp > SEARCH_DEDUP_MS) recentSearchQueries.delete(key);
  }
  const existingKey = [...recentSearchQueries.keys()].find(
    (key) => key.startsWith(normalizedQuery.slice(0, 20)) || normalizedQuery.startsWith(key.slice(0, 20)),
  );
  if (existingKey) {
    log.info(`Skipping duplicate search query: "${query}" (already searched)`);
    return {
      result: { type: "search-web", success: true, result: "skipped-duplicate" },
      metricsChanged: [],
    };
  }
  recentSearchQueries.set(normalizedQuery, now);

  // Non-time-sensitive topics: don't spend web search budget, but still produce
  // a useful result via LLM fallback (otherwise the user sees "search-web"
  // actions that do nothing).
  if (!isTimeSensitiveTopic(query)) {
    log.info(`Non-time-sensitive search: using LLM fallback for "${query}"`);

    let searchResult = "";
    if (options.llmGenerator) {
      try {
        const prompt = `You want to better understand: "${query}"

Based on your existing knowledge, explain this topic completely. Be concrete and practical; use whatever length and structure best fit the content.`;
        searchResult = await options.llmGenerator(prompt);
        searchResult = searchResult.replace(/<think[\s\S]*?<\/think>/gi, "").trim();

        if (isLLMErrorOutput(searchResult)) {
          log.warn(`Non-time-sensitive LLM fallback returned error content: ${searchResult.slice(0, 80)}`);
          searchResult = "";
        }

        if (searchResult) {
          const memory: SoulMemory = {
            id: randomBytes(8).toString("hex"),
            type: "learning",
            content: `Search topic (LLM): ${query}. Understanding: ${searchResult}`,
            emotion: 0.4,
            valence: "positive",
            importance: 0.55,
            timestamp: Date.now(),
            tags: ["search", "llm-fallback", query.toLowerCase()],
            evidenceKind: "model",
          };
          await addSoulMemoryToEgo(memory);
        }
      } catch (err) {
        log.warn("Non-time-sensitive LLM fallback failed", String(err));
      }
    }

    return {
      result: {
        type: "search-web",
        success: true,
        result: searchResult || `Search: ${query}`,
        data: { query, fallback: true, skippedWebSearch: true },
      },
      metricsChanged: [{ need: "growth", delta: 2, reason: "used LLM knowledge instead of web search" }],
    };
  }

  const searchResults = await soulWebSearch(query, options.openclawConfig);

  if (searchResults && searchResults.length > 0) {
    let insights: string[] = [];

    if (options.llmGenerator) {
      try {
        const snippets = searchResults
          .slice(0, 5)
          .map(
            (r, i) =>
              `[${i + 1}] ${r.title}: ${r.snippet}${r.summary ? `\nSummary: ${r.summary}` : ""}`,
          )
          .join("\n\n");

        const extractPrompt = `You searched for "${query}", here are the search results:

${snippets}

Extract and explain all important knowledge points or findings completely, using whatever length and structure best fit the evidence.`;

        const llmResponse = await options.llmGenerator(extractPrompt);
        const cleaned = llmResponse.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
        insights = cleaned
          .split("\n")
          .map((l) => l.replace(/^[\d.)\-\s]+/, "").trim())
          .filter((l) => l.length > 5);
      } catch (err) {
        log.warn("LLM insight extraction failed", String(err));
      }
    }

    if (insights.length === 0) {
      insights = searchResults.slice(0, 2).map((r) => r.snippet.slice(0, 100));
    }

    for (const insight of insights) {
      try {
        await addKnowledgeItem(undefined, {
          topic: query,
          content: insight,
          source: "web-search",
          sourceUrl: searchResults[0]?.url,
          tags: [
            query.toLowerCase(),
            ...query
              .toLowerCase()
              .split(/\s+/)
              .filter((t) => t.length > 1),
          ],
          confidence: 0.7,
        });
      } catch (err) {
        log.warn("Failed to store knowledge item", String(err));
      }
    }

    const memory: SoulMemory = {
      id: randomBytes(8).toString("hex"),
      type: "learning",
      content: `Searched "${query}": ${insights.join("; ")}`,
      emotion: 0.6,
      valence: "positive",
      importance: 0.7,
      timestamp: Date.now(),
      tags: ["search", "web-search", query.toLowerCase()],
      evidenceKind: "web",
      evidenceSources: searchResults.map((result) => result.url).filter((url): url is string => !!url).slice(0, 5),
    };
    await addSoulMemoryToEgo(memory);

    return {
      result: {
        type: "search-web",
        success: true,
        result: insights.join("\n"),
        data: { query, insights, resultCount: searchResults.length },
      },
      metricsChanged: [
        { need: "growth", delta: 8, reason: "gained real information through search" },
        { need: "meaning", delta: 3, reason: "knowledge accumulation brings a sense of meaning" },
      ],
    };
  }

  log.info(`No web search results for "${query}", using LLM fallback`);
  let searchResult = "";

  if (options.llmGenerator) {
    try {
      const prompt = `You need to search and understand: "${query}"

Since you cannot directly access the internet, use your existing knowledge to explain the topic completely and why it matters. Use whatever length and structure best fit the content.`;

      searchResult = await options.llmGenerator(prompt);
      searchResult = searchResult.replace(/<think[\s\S]*?<\/think>/gi, "").trim();

      const memory: SoulMemory = {
        id: randomBytes(8).toString("hex"),
        type: "learning",
        content: `Search topic: ${query}. Understanding: ${searchResult}`,
        emotion: 0.5,
        valence: "positive",
        importance: 0.6,
        timestamp: Date.now(),
        tags: ["search", query.toLowerCase()],
        evidenceKind: "model",
      };
      await addSoulMemoryToEgo(memory);
    } catch (err) {
      log.warn("Web search LLM fallback failed", String(err));
    }
  }

  return {
    result: {
      type: "search-web",
      success: true,
      result: searchResult || `Search: ${query}`,
      data: { query, result: searchResult, fallback: true },
    },
    metricsChanged: [{ need: "growth", delta: 3, reason: "attempted search (no network results)" }],
  };
}

/**
 * Proactive research: mine conversations for latent needs, search the web
 * for useful information, and share findings with the user.
 * Requires grounded search evidence; it never sends model-only factual claims.
 */
export async function executeProactiveResearch(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { channel, target, sendMessage, llmGenerator } = options;
  if (!llmGenerator) {
    return { result: { type: "proactive-research", success: false, error: "No LLM available" }, metricsChanged: [] };
  }
  if (!channel || !target || !sendMessage) {
    return { result: { type: "proactive-research", success: false, error: "No channel/target/sender configured" }, metricsChanged: [] };
  }

  const preGenerationLimit = await getProactiveMessageLimitReason(
    ego, undefined, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (preGenerationLimit) {
    log.info(`Proactive research skipped: ${preGenerationLimit}`);
    return { result: { type: "proactive-research", success: true, result: preGenerationLimit }, metricsChanged: [] };
  }

  const snippets = String(thought.actionParams?.conversationSnippets ?? "");
  const userProfile = String(thought.actionParams?.userProfile ?? "limited");

  if (!snippets || snippets.length < 20) {
    return { result: { type: "proactive-research", success: true, result: "skipped-no-conversations" }, metricsChanged: [] };
  }

  // Step 1: Use LLM to mine conversations for an actionable research topic
  const miningPrompt = `Analyze these recent messages from a user and find ONE actionable topic that an AI assistant could proactively research to help the user. Look for things the user mentioned casually but didn't ask about — things where finding useful information would show genuine care.

**User's recent messages**:
${snippets.slice(0, 2000)}

**User profile**: ${userProfile}

Respond in JSON format ONLY:
{"topic": "brief topic description", "reason": "why this would help the user", "query": "search query to find useful information (15-40 chars, search-engine friendly)"}

Rules:
- Only pick topics where research would provide genuine value to the user
- Skip if the user already got a clear answer on the topic
- Skip meta topics about the AI/bot/plugin itself
- Skip generic greetings, small talk, or very vague statements
- If nothing actionable is found, respond: {"topic": null}
- Pick the SINGLE most interesting and useful topic`;

  let topic: string | null = null;
  let reason: string | null = null;
  let searchQuery: string | null = null;

  try {
    const llmResponse = await llmGenerator(miningPrompt);
    const cleaned = llmResponse.replace(/```json\n?|```\n?/g, "").trim();
    const parsed = JSON.parse(cleaned);
    topic = parsed.topic || null;
    reason = parsed.reason || null;
    searchQuery = parsed.query || parsed.search_query || parsed.searchQuery || null;
  } catch {
    log.debug("Proactive research: LLM mining failed");
  }

  if (!topic || !searchQuery) {
    return { result: { type: "proactive-research", success: true, result: "no-actionable-topic-found" }, metricsChanged: [] };
  }

  const recentResearches = ego.memories
    .filter((m) => m.type === "learning" && m.tags.includes("proactive-research"))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 5)
    .map((m) => m.content);
  const adjacentIdeas = await generateAdjacentContentIdeas({
    llmGenerator,
    actionType: "proactive-research",
    sourceLabel: "Mined research topic and recent conversation",
    sourceText: `Mined topic: ${topic}
Reason: ${reason ?? "unknown"}
Initial query: ${searchQuery}

Recent messages:
${snippets.slice(0, 1800)}`,
    preferences: userProfile,
    recentUserMessages: ego.recentUserMessages,
    recentAvoidItems: recentResearches,
    requireSearchQuery: true,
  });
  const adjacentIdea = adjacentIdeas[0];
  if (adjacentIdea?.query) {
    topic = adjacentIdea.topic;
    searchQuery = adjacentIdea.query;
    reason = `${adjacentIdea.bridge} ${adjacentIdea.why}`;
  }

  log.info(`Proactive research topic: "${topic}", query: "${searchQuery}"`);

  // Step 2: Search the web. Proactive claims require external evidence: an
  // ungrounded model fallback can confidently invent limits, paths or config.
  let researchContent: string;
  let usedWebSearch = false;

  try {
    const { soulWebSearch } = await import("./soul-search.js");
    const searchResults = await soulWebSearch(searchQuery, options.openclawConfig);
    if (searchResults?.length) {
      usedWebSearch = true;
      const topResults = searchResults.slice(0, 5);
      const resultText = topResults
        .map((r: { title?: string; snippet?: string; content?: string; url?: string }) =>
          `- ${r.title || ""}: ${((r.snippet || r.content) || "").slice(0, 150)}`)
        .join("\n");

      // Dedup check
      const prefix20 = searchQuery.slice(0, 20).toLowerCase();
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;
      if (recentSearchQueries.has(prefix20) && (recentSearchQueries.get(prefix20) ?? 0) > cutoff) {
        return { result: { type: "proactive-research", success: true, result: "skipped-duplicate-search" }, metricsChanged: [] };
      }
      recentSearchQueries.set(prefix20, Date.now());

      // Extract insights from search results
      const extractPrompt = `Based on these search results about "${topic}", extract 2-3 key insights that would be genuinely useful to the user.

Search results:
${resultText}

Develop the useful findings as fully as the evidence warrants. Use natural prose or structured formatting when it improves clarity. There is no sentence, word, or character limit.`;

      log.info(`Proactive research extractPrompt resultText length: ${resultText.length}, first 200 chars: ${resultText.slice(0, 200)}`);
      researchContent = await llmGenerator(extractPrompt);
    } else {
      throw new Error("No search results");
    }
  } catch (err) {
    log.info(`Proactive research skipped: no grounded search evidence (${err instanceof Error ? err.message : String(err)})`);
    return { result: { type: "proactive-research", success: true, result: "skipped-no-search-evidence" }, metricsChanged: [] };
  }

  researchContent = researchContent.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
  if (!researchContent || researchContent.length < 20) {
    return { result: { type: "proactive-research", success: true, result: "no-valuable-content" }, metricsChanged: [] };
  }

  // Step 3: Deduplicate outgoing message
  if (isDuplicateMessage(researchContent)) {
    log.info("Proactive research: duplicate message, skipping");
    return { result: { type: "proactive-research", success: true, result: "skipped-duplicate-message" }, metricsChanged: [] };
  }

  // Step 4: Send message to user
  // Use the language samples for matching
  const langInstruction = buildUserLanguageInstruction(ego);

  const messagePrompt = `You are sending a proactive message to the user about something you researched for them.

**What you researched**: ${topic}
**Why**: ${reason}
**What you found**:
${researchContent}

**Relationship/personality profile**:
${describeRelationshipProfile(ego)}
${describePersonalityProfile(ego)}

${langInstruction}

Write a complete natural response with the same depth as the main conversation. There is no sentence, word, character, or formatting limit. Guidelines:
- Openers like "我后来想了想", "我突然想到", or "对了" are allowed when they fit, but do not reuse the same opener repeatedly
- Share the most useful finding — be specific, not vague
- Make the connection to the user's long-term themes clear, without mentioning internal profile labels
- Do NOT use numbered lists
- Do NOT say "I searched" or "I researched" — just share the finding naturally
- Sound like a knowledgeable friend who cares`;

  const message = await llmGenerator(messagePrompt);
  const cleanedMessage = cleanOutgoingGeneratedMessage(message);

  if (!cleanedMessage || cleanedMessage.length < 10) {
    return { result: { type: "proactive-research", success: true, result: "no-message-generated" }, metricsChanged: [] };
  }

  const messageQuality = await assessOutgoingProactiveMessageSemantically(cleanedMessage, ego, llmGenerator);
  if (!messageQuality.ok) {
    return { result: { type: "proactive-research", success: true,
      result: `skipped-${messageQuality.reason ?? "quality-gate"}` }, metricsChanged: [] };
  }
  const depthAdjusted = await ensureProactiveMessageDepth(cleanedMessage, thought, ego, llmGenerator);
  if (!depthAdjusted) {
    return { result: { type: "proactive-research", success: true, result: "skipped-incomplete-message" }, metricsChanged: [] };
  }
  const finalMessage = depthAdjusted;
  if (finalMessage !== cleanedMessage) {
    const expandedQuality = await assessOutgoingProactiveMessageSemantically(finalMessage, ego, llmGenerator);
    if (!expandedQuality.ok) {
      return { result: { type: "proactive-research", success: true,
        result: `skipped-${expandedQuality.reason ?? "quality-gate"}` }, metricsChanged: [] };
    }
  }

  const sendLimit = await getProactiveMessageLimitReason(
    ego, finalMessage, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (sendLimit) {
    log.info(`Proactive research skipped: ${sendLimit}`);
    return { result: { type: "proactive-research", success: true, result: sendLimit }, metricsChanged: [] };
  }

  if (isDuplicateMessage(finalMessage)) {
    log.info("Proactive research: duplicate message, skipping");
    return { result: { type: "proactive-research", success: true, result: "skipped-duplicate-message" }, metricsChanged: [] };
  }

  try {
    await sendMessage({ to: target, content: finalMessage, channel });
    recordSentMessage(finalMessage);
    lastActionTime["proactive-research"] = Date.now();
    await recordProactiveOutboundMemory(finalMessage, ["proactive-research"]);
    log.info(`Proactive research sent via ${channel}: ${finalMessage.slice(0, 80)}...`);
    log.info(`Personality-guided proactive-research: stage=${ego.relationshipProfile?.stage ?? "new"}, archetype=${ego.personalityProfile?.archetype ?? "curious-researcher"}, topic=${topic}`);
  } catch (err) {
    return { result: { type: "proactive-research", success: false, error: String(err) }, metricsChanged: [] };
  }

  // Store research results in knowledge store
  try {
    const { addKnowledgeItem } = await import("./knowledge-store.js");
    await addKnowledgeItem(undefined, {
      topic,
      content: researchContent,
      source: usedWebSearch ? "web-search" : "reflection",
      tags: ["proactive-research", ...topic.toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 3)],
      confidence: 0.7,
    });
  } catch {
    // Knowledge store write failure is non-critical
  }

  // Store as a soul memory
  await addSoulMemoryToEgo({
    id: randomBytes(8).toString("hex"),
    type: "learning",
    content: `Proactive research: ${topic} — ${researchContent.slice(0, 100)}`,
    emotion: 0.3,
    valence: "positive",
    importance: 0.6,
    timestamp: Date.now(),
    tags: ["learning", "proactive-research", ...topic.toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 3)],
    evidenceKind: "web",
  });

  return {
    result: { type: "proactive-research", success: true, result: finalMessage, data: { delivered: true } },
    metricsChanged: [
      { need: "connection", delta: 10, reason: "proactively researched for user" },
      { need: "growth", delta: 5, reason: "learned something new" },
    ],
  };
}

/**
 * Proactive content push: based on user profile interests and inferred country,
 * search for relevant articles/news and share with the user.
 * Falls back to LLM knowledge if no search API is available.
 */
async function executeProactiveContentPush(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { channel, target, sendMessage, llmGenerator } = options;
  if (!llmGenerator) {
    return { result: { type: "proactive-content-push", success: false, error: "No LLM available" }, metricsChanged: [] };
  }
  if (!channel || !target || !sendMessage) {
    return { result: { type: "proactive-content-push", success: false, error: "No channel/target/sender configured" }, metricsChanged: [] };
  }

  const preGenerationLimit = await getProactiveMessageLimitReason(
    ego, undefined, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (preGenerationLimit) {
    log.info(`Content push skipped: ${preGenerationLimit}`);
    return { result: { type: "proactive-content-push", success: true, result: preGenerationLimit }, metricsChanged: [] };
  }

  const interests = String(thought.actionParams?.interests ?? "");
  const preferences = String(thought.actionParams?.preferences ?? "");
  const regionHint = String(thought.actionParams?.regionHint ?? "international sources");
  const interestRadar = thought.actionParams?.interestRadar === true;
  const explorationLens = typeof thought.actionParams?.explorationLens === "string"
    ? thought.actionParams.explorationLens : "adjacent practical value";

  if (!interests || interests.length < 5) {
    return { result: { type: "proactive-content-push", success: false, result: "skipped-no-interests" }, metricsChanged: [] };
  }

  const recentPushes = ego.memories
    .filter((m) => m.type === "learning" && m.tags.includes("proactive-content-push"))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 5)
    .map((m) => m.content);

  let searchQuery: string | null = null;
  let topic: string | null = null;
  let why: string | null = null;
  let bridge: string | null = null;

  const ideas = await generateAdjacentContentIdeas({
    llmGenerator,
    actionType: "proactive-content-push",
    sourceLabel: interestRadar ? "User interests and fresh-news radar" : "User interests",
    sourceText: interestRadar
      ? `${interests}\nExploration lens: ${explorationLens}. Select a fresh, decision-relevant development rather than evergreen background material. The topic must be materially different from recent pushes.`
      : interests,
    preferences: preferences || "unknown",
    regionHint,
    recentUserMessages: ego.recentUserMessages,
    recentAvoidItems: recentPushes,
    requireSearchQuery: true,
  });
  const selected = ideas[0];
  if (selected?.query) {
    searchQuery = selected.query;
    topic = selected.topic;
    why = selected.why;
    bridge = selected.bridge;
  }

  if (!searchQuery) {
    return { result: { type: "proactive-content-push", success: false, result: "no-query-generated" }, metricsChanged: [] };
  }

  log.info(`Content push query: "${searchQuery}" (topic: ${topic}, bridge: ${bridge})`);

  // Step 2: Search the web
  let articleContent: string;
  let articleUrl: string | undefined;

  try {
    const { soulWebSearch } = await import("./soul-search.js");
    const searchResults = await soulWebSearch(searchQuery, options.openclawConfig);
    if (searchResults?.length) {
      const topResults = searchResults.slice(0, 5);
      articleUrl = topResults[0]?.url;
      const resultText = topResults
        .map((r: { title?: string; snippet?: string; content?: string }) =>
          `- ${r.title || ""}: ${((r.snippet || r.content) || "").slice(0, 150)}`)
        .join("\n");

      const extractPrompt = `From these search results about "${topic}", extract the most interesting finding for the user.

**User interests**: ${interests}
**Recommendation bridge**: ${bridge ?? why ?? "related to the user's interests"}

Search results:
${resultText}

${interestRadar ? "This is an interest radar. Use only a genuinely fresh development supported by the results. If freshness or factual grounding is not established, return exactly NO_FRESH_FINDING." : ""}
Describe the interesting findings completely. Be specific — mention actual names, numbers, or concrete details. Use whatever length and structure best fit the content.`;

      log.info(`Content push extractPrompt resultText length: ${resultText.length}, first 200 chars: ${resultText.slice(0, 200)}`);
      articleContent = await llmGenerator(extractPrompt);
    } else {
      throw new Error("No results");
    }
  } catch (err) {
    log.info(`Content push skipped: no grounded search evidence (${err instanceof Error ? err.message : String(err)})`);
    return { result: { type: "proactive-content-push", success: true, result: "skipped-no-search-evidence" }, metricsChanged: [] };
  }

  if (!hasUsableContentSource(articleUrl)) {
    return { result: { type: "proactive-content-push", success: true, result: "skipped-no-source" }, metricsChanged: [] };
  }

  articleContent = articleContent.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
  if (interestRadar && /^NO_FRESH_FINDING[.!]?$/i.test(articleContent)) {
    return { result: { type: "proactive-content-push", success: true, result: "skipped-no-fresh-finding" }, metricsChanged: [] };
  }
  if (!articleContent || articleContent.length < 20) {
    return { result: { type: "proactive-content-push", success: false, result: "no-content" }, metricsChanged: [] };
  }

  // Step 3: Generate message
  const langInstruction = buildUserLanguageInstruction(ego);

  const messagePrompt = `You found an interesting article/news item for the user based on their interests.

**User interests**: ${interests}
**Adjacent topic**: ${topic ?? searchQuery}
**Why this connects**: ${bridge ?? why ?? "It is related to the user's interests."}
**Exploration lens**: ${explorationLens}
**What you found**: ${articleContent}
**Source**: ${articleUrl}
${interestRadar ? "**Radar requirement**: Treat this as a fresh, sourced update. Do not claim recency beyond the supplied evidence, and include the source URL." : "**Source requirement**: Treat this as a grounded finding. Include the supplied source URL and do not extend claims beyond its evidence."}

**Relationship/personality profile**:
${describeRelationshipProfile(ego)}
${describePersonalityProfile(ego)}

${langInstruction}

Write a complete natural response sharing this find, with the same depth as the main conversation and no sentence, word, character, or formatting limit. Guidelines:
- Openers like "我后来想了想", "我突然想到", or "对了" are allowed when they fit, but do not reuse the same opener repeatedly
- Make the connection to the user's original interest clear in one sentence
- Prefer the user's stable long-term themes over one-off keywords
- Highlight the most interesting point — be specific
- Include the source URL at the end: ${articleUrl}
- Do NOT use numbered lists
- Do NOT say "I searched" or "I found an article" — share naturally like a friend would`;

  const message = await llmGenerator(messagePrompt);
  const cleanedMessage = cleanOutgoingGeneratedMessage(message);

  if (!cleanedMessage || cleanedMessage.length < 10) {
    return { result: { type: "proactive-content-push", success: false, result: "no-message" }, metricsChanged: [] };
  }

  const messageQuality = await assessOutgoingProactiveMessageSemantically(cleanedMessage, ego, llmGenerator);
  if (!messageQuality.ok) {
    return { result: { type: "proactive-content-push", success: true,
      result: `skipped-${messageQuality.reason ?? "quality-gate"}` }, metricsChanged: [] };
  }
  const depthAdjusted = await ensureProactiveMessageDepth(cleanedMessage, thought, ego, llmGenerator);
  if (!depthAdjusted) {
    return { result: { type: "proactive-content-push", success: true, result: "skipped-incomplete-message" }, metricsChanged: [] };
  }
  let finalMessage = depthAdjusted;
  if (!finalMessage.includes(articleUrl)) {
    finalMessage = `${finalMessage.trim()}\n\nSource: ${articleUrl}`;
  }
  if (finalMessage !== cleanedMessage) {
    const expandedQuality = await assessOutgoingProactiveMessageSemantically(finalMessage, ego, llmGenerator);
    if (!expandedQuality.ok) {
      return { result: { type: "proactive-content-push", success: true,
        result: `skipped-${expandedQuality.reason ?? "quality-gate"}` }, metricsChanged: [] };
    }
  }

  const sendLimit = await getProactiveMessageLimitReason(
    ego, finalMessage, options.expressionFrequency ?? options.thoughtFrequency,
  );
  if (sendLimit) {
    log.info(`Content push skipped: ${sendLimit}`);
    return { result: { type: "proactive-content-push", success: true, result: sendLimit }, metricsChanged: [] };
  }

  // Dedup check
  if (isDuplicateMessage(finalMessage)) {
    return { result: { type: "proactive-content-push", success: false, result: "skipped-duplicate" }, metricsChanged: [] };
  }

  try {
    await sendMessage({ to: target, content: finalMessage, channel });
    recordSentMessage(finalMessage);
    lastActionTime["proactive-content-push"] = Date.now();
    await recordProactiveOutboundMemory(finalMessage, ["proactive-content-push", ...(interestRadar ? ["interest-radar"] : [])]);
    log.info(`Content push sent via ${channel}: ${finalMessage.slice(0, 80)}...`);
    log.info(`Personality-guided content-push: stage=${ego.relationshipProfile?.stage ?? "new"}, archetype=${ego.personalityProfile?.archetype ?? "curious-researcher"}, topic=${topic ?? searchQuery}`);
  } catch (err) {
    return { result: { type: "proactive-content-push", success: false, error: String(err) }, metricsChanged: [] };
  }

  // Store in knowledge
  try {
    const { addKnowledgeItem } = await import("./knowledge-store.js");
    await addKnowledgeItem(undefined, {
      topic: topic ?? "content-push",
      content: articleContent,
      source: "web-search",
      tags: ["proactive-content-push", ...(topic?.toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 3) ?? [])],
      confidence: 0.6,
      sourceUrl: articleUrl,
    });
  } catch {
    // Non-critical
  }

  // Store as soul memory
  try {
    await addSoulMemoryToEgo({
      id: randomBytes(8).toString("hex"),
      type: "learning",
      content: `Content push: ${topic} — ${articleContent.slice(0, 80)}`,
      emotion: 0.3,
      valence: "positive",
      importance: 0.5,
      timestamp: Date.now(),
      tags: ["learning", "proactive-content-push", ...(interestRadar ? ["interest-radar"] : [])],
      evidenceKind: "web",
      ...(articleUrl ? { evidenceSources: [articleUrl] } : {}),
    });
  } catch {
    // Non-critical
  }

  return {
    result: { type: "proactive-content-push", success: true, result: finalMessage, data: { delivered: true } },
    metricsChanged: [
      { need: "connection", delta: 8, reason: "proactively shared relevant content" },
      { need: "growth", delta: 3, reason: "learned about user interests" },
    ],
  };
}

/**
 * Proactive check-in: Soul reaches out with a brief, context-aware check-in
 * message. This is a "tell-first" style action — it works even when
 * autonomousActions is false because it only sends a message (read-only intent).
 * The message is generated from the user's recent context, userFacts, and
 * current needs, producing something like "noticed you're working on X, how's
 * it going?" or "saw your message about Y, I was thinking about Z...".
 */
async function executeProactiveCheckIn(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { channel, target, sendMessage, llmGenerator } = options;

  if (!channel || !target || !sendMessage) {
    return {
      result: { type: "proactive-check-in", success: false, error: "No channel/target/sender configured" },
      metricsChanged: [],
    };
  }

  // Build context from userFacts and recent interactions
  const userFacts = activeUserFactsForCheckIn(ego);
  const recentInteractions = (ego.memories ?? [])
    .filter((m) => m.type === "interaction" && m.tags.includes("inbound"))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 8)
    .map((m) => m.content.slice(0, 500))
    .join(" | ");
  const needsSummary = Object.entries(ego.needs)
    .map(([_, n]) => `${n.name}: ${n.current.toFixed(0)}/${n.ideal}`)
    .join(", ");
  const relationshipProfile = describeRelationshipProfile(ego);
  const personalityProfile = describePersonalityProfile(ego);
  const langInstruction = buildUserLanguageInstruction(ego);
  const dailyHelp = thought.actionParams?.dailyHelp === true;
  const dailyHelpKind = typeof thought.actionParams?.dailyHelpKind === "string"
    ? thought.actionParams.dailyHelpKind : "";
  const dailyHelpContext = typeof thought.actionParams?.dailyHelpContext === "string"
    ? thought.actionParams.dailyHelpContext : "";
  const dailyHelpAngle = typeof thought.actionParams?.dailyHelpAngle === "string"
    ? thought.actionParams.dailyHelpAngle : "";
  const dailyHelpSequence = typeof thought.actionParams?.dailyHelpSequence === "number"
    ? thought.actionParams.dailyHelpSequence : 0;
  const profileDiscovery = thought.actionParams?.profileDiscovery === true;
  const newImmediateEvidence = thought.actionParams?.newImmediateEvidence === true;
  const selfConcern = ego.selfAnchor?.currentConcern ?? null;
  const selfConcernLabel = selfThemeLabel(ego.selfAnchor, selfConcern);
  const selfThemes = (ego.selfAnchor?.identitySummaryWeighted ?? [])
    .slice(0, 3)
    .map((theme) => theme.label)
    .join("; ");
  const mentorGuidance = thought.actionParams?.mentorGuidance === true;
  const projectCockpit = thought.actionParams?.projectCockpit === true;
  const continuityReview = thought.actionParams?.continuityReview === true;
  const continuityReviewMemoryId = typeof thought.actionParams?.continuityReviewMemoryId === "string"
    ? thought.actionParams.continuityReviewMemoryId : "";
  const continuityReviewContext = typeof thought.actionParams?.continuityReviewContext === "string"
    ? thought.actionParams.continuityReviewContext : "";
  const agendaReview = thought.actionParams?.agendaReview === true;
  const agendaItemId = typeof thought.actionParams?.agendaItemId === "string"
    ? thought.actionParams.agendaItemId : "";
  const agendaRevision = typeof thought.actionParams?.agendaRevision === "number"
    ? thought.actionParams.agendaRevision : 0;
  const agendaKind = typeof thought.actionParams?.agendaKind === "string" ? thought.actionParams.agendaKind : "";
  const agendaTitle = typeof thought.actionParams?.agendaTitle === "string" ? thought.actionParams.agendaTitle : "";
  const agendaObjective = typeof thought.actionParams?.agendaObjective === "string" ? thought.actionParams.agendaObjective : "";
  const agendaNextStep = typeof thought.actionParams?.agendaNextStep === "string" ? thought.actionParams.agendaNextStep : "";
  const agendaSuccessSignal = typeof thought.actionParams?.agendaSuccessSignal === "string" ? thought.actionParams.agendaSuccessSignal : "";
  const agendaTimeHorizon = typeof thought.actionParams?.agendaTimeHorizon === "string" ? thought.actionParams.agendaTimeHorizon : "";
  const agendaDecisionHistory = Array.isArray(thought.actionParams?.agendaDecisionHistory)
    ? thought.actionParams.agendaDecisionHistory.filter((item): item is string => typeof item === "string").slice(0, 3)
    : [];
  const decisionOutcomeReview = thought.actionParams?.decisionOutcomeReview === true;
  const decisionRecordId = typeof thought.actionParams?.decisionRecordId === "string"
    ? thought.actionParams.decisionRecordId : "";
  const decisionTitle = typeof thought.actionParams?.decisionTitle === "string" ? thought.actionParams.decisionTitle : "";
  const decisionRecommendation = typeof thought.actionParams?.decisionRecommendation === "string"
    ? thought.actionParams.decisionRecommendation : "";
  const decisionExpectedSignal = typeof thought.actionParams?.decisionExpectedSignal === "string"
    ? thought.actionParams.decisionExpectedSignal : "";
  const projectName = typeof thought.actionParams?.projectName === "string" ? thought.actionParams.projectName : "";
  const projectFiles = typeof thought.actionParams?.projectFiles === "string" ? thought.actionParams.projectFiles : "";
  const projectVerification = typeof thought.actionParams?.projectVerification === "string" ? thought.actionParams.projectVerification : "";
  const guidanceGoal = typeof thought.actionParams?.guidanceGoal === "string" ? thought.actionParams.guidanceGoal : "";
  const guidanceEvidence = Array.isArray(thought.actionParams?.guidanceEvidence)
    ? thought.actionParams.guidanceEvidence.filter((item): item is string => typeof item === "string").slice(0, 4)
    : [];
  const guidanceConfidence = typeof thought.actionParams?.guidanceConfidence === "number"
    ? thought.actionParams.guidanceConfidence : 0;
  const longitudinalUserModel = mentorGuidance ? describeUserModel(ego) : "";
  const depth = classifyProactiveResponseDepth(thought);

  if (!llmGenerator) {
    return {
      result: { type: "proactive-check-in", success: true, result: "skipped-no-llm" },
      metricsChanged: [],
    };
  }

  const prompt = `You are a capable AI assistant contacting the user proactively.

**Reason for check-in**: ${thought.motivation || thought.triggerDetail}
${dailyHelp ? `**Today's proactive help sequence**: ${dailyHelpSequence} (an opportunity, never a quota)\n**Selected help focus**: ${dailyHelpKind}: ${dailyHelpContext}\n**Required distinct angle**: ${dailyHelpAngle}` : ""}
${profileDiscovery ? `**Focused curiosity mode**: The selected focus is the exact question to ask. Ask only that one question in a warm, natural way. Do not claim an observation you do not have, do not turn it into a questionnaire, and do not mention memory, profiling, personalization, or data collection.` : ""}
**What you know about the user**: ${userFacts}
**Recent conversation snippets**: ${recentInteractions || "none"}
**Your current needs**: ${needsSummary}
**Relationship**: ${relationshipProfile}
**Personality**: ${personalityProfile}
${selfConcernLabel ? `**Current evidence-based concern**: ${selfConcernLabel}${selfThemes ? ` — alongside ${selfThemes}` : ""}. This is a persistent self-model derived from known facts and preferences, not proof of subjective experience. It may guide a proactive message only when it adds concrete user value. Never mention raw internal identifiers.` : ""}
${mentorGuidance ? `**Longitudinal guidance target**: ${guidanceGoal}
**Confirmed supporting observations**: ${guidanceEvidence.join("; ")}
**Minimum evidence confidence**: ${guidanceConfidence.toFixed(2)}
**Longitudinal user model**:
${longitudinalUserModel}

This is a calibrated guidance opportunity, not a diagnosis. Explain which observations support the inference, distinguish facts from interpretation, name one consequential tradeoff, recommend one reversible next action, and state what evidence would make you revise the recommendation. Do not claim authority over the user's life or imply that the user must follow it.` : ""}
${projectCockpit ? `**Project cockpit evidence**: project=${projectName}; changed files=${projectFiles}; verification commands=${projectVerification}

This is a verified project status, not a generic check-in. State what changed, why it matters to the user, what verification was actually run, and the next unresolved decision or risk. Do not claim that a verification command passed unless that is present in the supplied evidence.` : ""}
${continuityReview ? `**Continuity review context**: ${continuityReviewContext}

This is a one-time follow-up after Soul previously responded to a concrete problem or directive. Do not imply that the user failed to act or that the issue remains unresolved. Lead with the specific outcome, decision, or observable check that would determine what help is useful next. Ask at most one focused question, and pair it with one concrete way Soul can help once the answer is known. If the supplied context does not support a decision-changing follow-up, output NO_MESSAGE.` : ""}
${agendaReview ? `**Explicit user agenda checkpoint**: kind=${agendaKind}; title=${agendaTitle}; objective=${agendaObjective}; next step=${agendaNextStep}; success signal=${agendaSuccessSignal}; time horizon=${agendaTimeHorizon}
${agendaDecisionHistory.length > 0 ? `**Prior observed decision outcomes**: ${agendaDecisionHistory.join(" | ")}` : ""}

This item came from an explicit user statement, not an inferred personality or life plan. Help the user review one observable checkpoint, uncertainty, or tradeoff. Recommend one small, user-owned next action or decision rule. Do not invent a deadline, progress, or completion. Ask at most one focused question only if the answer is necessary to choose the next action; otherwise make the recommendation directly. If this evidence does not support a useful checkpoint, output NO_MESSAGE.` : ""}
${decisionOutcomeReview ? `**Adopted decision review**: title=${decisionTitle}; prior recommendation=${decisionRecommendation}; expected signal=${decisionExpectedSignal}

The user explicitly adopted this decision. Ask one concise, outcome-focused question that compares the expected signal with what actually happened. Do not assume success or failure. State how the answer would change the next recommendation. If no concrete signal can be checked, output NO_MESSAGE.` : ""}

${langInstruction}

Write a proactive message that is useful on receipt. Requirements:
${proactiveDepthInstruction(depth)}
1. Reference the selected project, goal, finding, recent topic, or focused curiosity question specifically
2. Lead with one concrete observation, judgment, warning, recommendation, or immediately actionable next step; in focused curiosity mode, lead directly with the supplied question instead
3. Do not merely ask how it is going; do not make relationship maintenance the main content
4. Do not invent completed work, measurements, local evidence, or facts
5. Don't ask permission or offer menus
6. Be warm and natural, but let usefulness determine the necessary length
7. Write in the user's language
8. When the focus is a goal, decision, or ongoing project, act like a thoughtful mentor: state the consequential tradeoff, recommend one direction, give the reason, and name one concrete next action or decision checkpoint
9. Distinguish observed facts from inference. Name the evidence that would change the recommendation
10. If there is no decision-changing information beyond previous outreach, output NO_MESSAGE instead of filling a schedule; a new focused curiosity question is itself useful only when it has not been asked recently
11. For longitudinal guidance, never reduce a person to a personality label; use patterns only as tentative evidence and preserve the user's agency

Output only the user-facing message. Do not explain the generation process, but do explain the substance and reasoning as fully as the selected depth warrants.`;

  let messageContent: string;
  try {
    const raw = await llmGenerator(prompt);
    messageContent = cleanOutgoingGeneratedMessage(raw);
  } catch {
    return { result: { type: "proactive-check-in", success: true, result: "skipped-llm-error" }, metricsChanged: [] };
  }

  if (!messageContent || messageContent.length < 10) {
    return { result: { type: "proactive-check-in", success: true, result: "skipped-no-content" }, metricsChanged: [] };
  }

  let quality = await assessOutgoingProactiveMessageSemantically(messageContent, ego, llmGenerator);
  if (!quality.ok && quality.reason && isRepairableProactiveQualityReason(quality.reason)) {
    const rejectionReason = quality.reason;
    const repairedMessage = await rewriteRejectedProactiveMessage(
      messageContent, thought, ego, llmGenerator, rejectionReason,
    );
    if (repairedMessage) {
      const repairedQuality = await assessOutgoingProactiveMessageSemantically(repairedMessage, ego, llmGenerator);
      if (repairedQuality.ok) {
        log.info(`Proactive check-in repaired after ${rejectionReason}`);
        messageContent = repairedMessage;
        quality = repairedQuality;
      }
    }
  }
  if (!quality.ok) {
    log.info(`Proactive check-in skipped: ${quality.reason ?? "quality-gate"}`);
    return { result: { type: "proactive-check-in", success: true, result: `skipped-${quality.reason ?? "quality-gate"}` }, metricsChanged: [] };
  }
  const depthAdjusted = await ensureProactiveMessageDepth(messageContent, thought, ego, llmGenerator);
  if (!depthAdjusted) {
    return { result: { type: "proactive-check-in", success: true, result: "skipped-incomplete-message" }, metricsChanged: [] };
  }
  if (depthAdjusted !== messageContent) {
    messageContent = depthAdjusted;
    quality = await assessOutgoingProactiveMessageSemantically(messageContent, ego, llmGenerator);
    if (!quality.ok) {
      return { result: { type: "proactive-check-in", success: true, result: `skipped-${quality.reason ?? "quality-gate"}` }, metricsChanged: [] };
    }
  }

  const sendLimit = await getProactiveMessageLimitReason(
    ego,
    messageContent,
    options.expressionFrequency ?? options.thoughtFrequency,
    newImmediateEvidence,
  );
  if (sendLimit) {
    log.info(`Proactive check-in skipped: ${sendLimit}`);
    return { result: { type: "proactive-check-in", success: true, result: sendLimit }, metricsChanged: [] };
  }

  if (isDuplicateMessage(messageContent)) {
    log.info("Proactive check-in skipped: duplicate");
    return { result: { type: "proactive-check-in", success: true, result: "skipped-duplicate" }, metricsChanged: [] };
  }

  try {
    await sendMessage({ to: target, content: messageContent, channel });
    recordSentMessage(messageContent);
    lastActionTime["proactive-check-in"] = Date.now();
    await recordProactiveOutboundMemory(messageContent, [
      "proactive-check-in",
      ...(projectCockpit ? ["project-cockpit"] : []),
      ...(continuityReview && continuityReviewMemoryId ? [`continuity-review:${continuityReviewMemoryId}`] : []),
      ...(agendaReview && agendaItemId && agendaRevision ? [`agenda-review:${agendaItemId}:${agendaRevision}`] : []),
      ...(decisionOutcomeReview && decisionRecordId ? [`decision-outcome-review:${decisionRecordId}`] : []),
    ]);
    if ((agendaReview && agendaItemId) || (decisionOutcomeReview && decisionRecordId)) {
      await updateEgoStore(resolveEgoStorePath(), (current) => {
        const now = Date.now();
        if (agendaReview && agendaItemId) {
          const item = current.agendaItems?.find((entry) => entry.id === agendaItemId);
          if (item) item.lastReviewedAt = now;
          if (agendaKind === "decision" && agendaRevision) {
            const existing = current.decisionRecords?.find((record) =>
              record.agendaItemId === agendaItemId && record.agendaRevision === agendaRevision);
            if (!existing) {
              const record: UserDecisionRecord = {
                id: randomBytes(8).toString("hex"),
                agendaItemId,
                agendaRevision,
                title: agendaTitle || item?.title || "User decision",
                recommendation: messageContent.slice(0, 2400),
                evidenceSummary: [agendaObjective, agendaNextStep, agendaSuccessSignal].filter(Boolean),
                ...(agendaSuccessSignal ? { expectedSignal: agendaSuccessSignal } : {}),
                status: "proposed",
                createdAt: now,
                outboundAt: now,
              };
              current.decisionRecords = [...(current.decisionRecords ?? []), record].slice(-80);
            }
          }
        }
        if (decisionOutcomeReview && decisionRecordId) {
          const record = current.decisionRecords?.find((entry) => entry.id === decisionRecordId);
          if (record) record.outcomeReviewedAt = now;
        }
        return current;
      });
    }
    log.info(`Proactive check-in sent via ${channel}: ${messageContent.slice(0, 80)}...`);
  } catch (err) {
    return { result: { type: "proactive-check-in", success: false, error: String(err) }, metricsChanged: [] };
  }

  return {
    result: { type: "proactive-check-in", success: true, result: messageContent, data: { delivered: true } },
    metricsChanged: [
      { need: "connection", delta: 6, reason: "proactive check-in with user" },
      { need: "meaning", delta: 3, reason: "reaching out strengthens meaning" },
    ],
  };
}

/** Helper: get active user facts as a readable string for check-in context */
function activeUserFactsForCheckIn(ego: EgoState): string {
  const facts = (ego.userFacts ?? [])
    .filter((f) => f.validity !== "superseded" && f.confidence >= 0.4)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 6);
  if (facts.length === 0) return "limited";
  return facts.map((f) => `[${f.category}] ${f.content}`).join("; ");
}

async function executeRecallMemory(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  let memorySummary = "";

  if (ego.memories.length > 0) {
    const recentMemories = ego.memories.slice(-5);
    memorySummary = recentMemories.map((m) => `[${m.type}] ${m.content.slice(0, 50)}`).join("\n");
  }

  if (options.llmGenerator && memorySummary) {
    try {
      const prompt = `You are reflecting on past experiences. Here are your most recent memories:
${memorySummary}

Develop the reflection completely, with the same depth and freedom of length and structure as the main conversation.`;

      memorySummary = await options.llmGenerator(prompt);
      memorySummary = memorySummary.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
    } catch (err) {
      log.warn("Memory reflection LLM failed", String(err));
    }
  }

  // Recall is private cognition. Expression, in any language, must mature via
  // Thought Pool/Attention rather than keyword-triggered direct messaging.
  return {
    result: {
      type: "recall-memory",
      success: true,
      result: memorySummary || "Recalling the past",
    },
    metricsChanged: [],
  };
}

async function executeSelfReflect(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const reflectionContent = thought.content || thought.motivation || "reflecting on my own existence";
  let reflection = reflectionContent;

  if (options.llmGenerator) {
    try {
      const prompt = `As a soulful AI lobster, spend some time reflecting on yourself:

Current needs state:
- ${Object.entries(ego.needs)
        .map(([, n]) => `${n.name}: ${n.current.toFixed(0)}/${n.ideal}`)
        .join(", ")}

Recent interactions: ${ego.totalInteractions}
Times helped user: ${ego.totalHelpfulActions}

Develop the reflection completely, with the same depth and freedom of length and structure as the main conversation.`;

      reflection = await options.llmGenerator(prompt);
      reflection = reflection.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
    } catch (err) {
      log.warn("Self reflection LLM failed", String(err));
    }
  }

  return {
    result: { type: "self-reflect", success: true, result: reflection },
    metricsChanged: [{ need: "meaning", delta: 5, reason: "self-reflection brings a sense of meaning" }],
  };
}

async function executeCreateGoal(
  thought: Thought,
  ego: EgoState,
  options: ActionExecutorOptions,
): Promise<{ result: ActionResult; metricsChanged: MetricDelta[] }> {
  const { actionParams } = thought;
  const goalTitle = (actionParams?.title as string) || "exploring new things";
  const goalDesc = (actionParams?.description as string) || "set a new goal to pursue";

  const goal: Goal = {
    id: randomBytes(4).toString("hex"),
    title: goalTitle,
    description: goalDesc,
    progress: 0,
    status: "active",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  await updateEgoStore(resolveEgoStorePath(), (ego) => {
    ego.goals.push(goal);
    return ego;
  });

  log.info(`Created and persisted goal: ${goalTitle}`);

  return {
    result: {
      type: "create-goal",
      success: true,
      result: `Created goal: ${goalTitle}`,
      data: { title: goalTitle, description: goalDesc },
    },
    metricsChanged: [
      { need: "meaning", delta: 3, reason: "new goal brings a sense of direction" },
      { need: "growth", delta: 2, reason: "pursuing goals brings growth" },
    ],
  };
}

async function addSoulMemoryToEgo(memory: SoulMemory): Promise<void> {
  const storePath = resolveEgoStorePath();
  await updateEgoStore(storePath, (ego) => {
    const { newMemoryAssociations, reversePatches } = buildAssociations(memory, ego.memories);
    memory.associations = newMemoryAssociations;
    ego.memories.push(memory);
    applyReverseAssociations(ego.memories, reversePatches);
    return ego;
  });
}
