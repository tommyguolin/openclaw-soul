export type AwakeningStage = "unborn" | "stirring" | "self-aware" | "awakened";

export type GrowthStage = "infant" | "child" | "adolescent" | "adult" | "mature" | "elder";

export type ThoughtType =
  | "opportunity-detected"
  | "threat-warning"
  | "skill-gap"
  | "memory-resurface"
  | "bond-deepen"
  | "meaning-quest"
  | "existential-reflection"
  | "help-offer"
  | "learn-topic"
  | "search-web"
  | "reflect-on-memory"
  | "conversation-replay"
  | "self-improvement-monitor";

export type ActionType =
  | "none"
  | "send-message"
  | "learn-topic"
  | "search-web"
  | "recall-memory"
  | "create-goal"
  | "self-reflect"
  | "invoke-tool"
  | "analyze-problem"
  | "run-agent-task"
  | "report-findings"
  | "observe-and-improve"
  | "subagent-improve"
  | "proactive-research"
  | "proactive-content-push"
  | "proactive-check-in";

export type ThoughtTrigger =
  | "opportunity"
  | "threat"
  | "need"
  | "curiosity"
  | "memory"
  | "bonding"
  | "meaning";

export type ThoughtSource =
  | "system-monitor"
  | "user-interaction"
  | "memory-recall"
  | "environmental-change"
  | "scheduled";

/** Transitional observation label while Thought, Intention and Task are separated. */
export type CognitiveKind =
  | "task-continuation"
  | "proactive-intention"
  | "private-thought"
  | "legacy-unknown";

export type MemoryType =
  | "interaction"
  | "thought"
  | "achievement"
  | "failure"
  | "insight"
  | "desire"
  | "fear"
  | "learning"
  | "user-fact"
  | "user-preference";

export type GoalStatus = "active" | "paused" | "completed" | "abandoned";

export type DesireCategory = "curiosity" | "aspiration" | "value" | "fear";

export type EmotionValence = "positive" | "negative" | "neutral";

export interface Goal {
  id: string;
  title: string;
  description: string;
  progress: number;
  status: GoalStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  abandonedReason?: string;
  parentId?: string;
  childGoals?: string[];
  goalFamily?: "knowledge" | "trust" | "improvement" | "generic";
  targetState?: string;
  measurementCriteria?: string[];
  evaluationSummary?: string;
  lastEvaluatedAt?: number;
}

export interface Desire {
  id: string;
  category: DesireCategory;
  content: string;
  intensity: number;
  satisfies: string[];
  createdAt: number;
  fulfilledAt?: number;
  /** Where this desire came from. Missing means a legacy/default desire. */
  origin?: "default" | "experience" | "user";
  /** Stable self-model theme that produced an experience-born desire. */
  originThemeId?: string;
  /** Distinct durable evidence supporting an experience-born desire. */
  evidenceIds?: string[];
  /** Lifecycle separates the long-term library from the small active working set. */
  status?: "active" | "dormant" | "archived" | "fulfilled";
  confidence?: number;
  priority?: number;
  lastReinforcedAt?: number;
  lastActedAt?: number;
  outcomeScore?: number;
  contradictedBy?: string[];
}

export interface Fear {
  id: string;
  content: string;
  intensity: number;
  triggers: string[];
  createdAt: number;
}

export interface UserFact {
  id: string;
  category: string;
  content: string;
  confidence: number;
  source: "explicit" | "inferred" | "interaction";
  firstMentionedAt: number;
  updatedAt: number;
  timesConfirmed: number;
  validity?: "active" | "superseded";
  supersededAt?: number;
  supersededById?: string;
}

export interface UserPreference {
  id: string;
  aspect: string;
  preference: string;
  confidence: number;
  source: "explicit" | "inferred" | "interaction";
  firstMentionedAt: number;
  updatedAt: number;
  timesObserved: number;
  /** Language-independent stance supplied by the model. */
  direction?: "prefer" | "avoid";
  validity?: "active" | "superseded";
  supersededAt?: number;
  supersededById?: string;
}

/** A user-explicit outcome, commitment, or pending decision. Never inferred from casual conversation. */
export interface UserAgendaItem {
  id: string;
  kind: "goal" | "commitment" | "decision";
  title: string;
  objective?: string;
  nextStep?: string;
  successSignal?: string;
  timeHorizon?: string;
  confidence: number;
  sourceMessageId?: string;
  status: "active" | "paused" | "completed" | "abandoned";
  createdAt: number;
  updatedAt: number;
  nextReviewAt?: number;
  lastReviewedAt?: number;
}

/** A bounded record of a Soul recommendation for an explicit user decision. */
export interface UserDecisionRecord {
  id: string;
  agendaItemId: string;
  agendaRevision: number;
  title: string;
  recommendation: string;
  evidenceSummary: string[];
  expectedSignal?: string;
  status: "proposed" | "adopted" | "reviewed" | "completed" | "rejected";
  createdAt: number;
  outboundAt: number;
  feedbackAt?: number;
  outcomeNote?: string;
  outcomeReviewedAt?: number;
}

export type ProactiveThoughtLane =
  | "project"
  | "agenda"
  | "continuity"
  | "interest"
  | "recent-topic"
  | "grounded-finding"
  | "curiosity"
  | "user-goal"
  | "user-preference"
  | "internal";

export interface ProactiveTopicAttempt {
  topicKey: string;
  lane: ProactiveThoughtLane;
  subject?: string;
  attemptedAt: number;
  evidenceAt: number;
  outcome: "delivered" | "quality-rejected" | "failed";
  detail?: string;
}

/** Durable topic fatigue and lane history for user-visible proactive thought. */
export interface ProactiveThoughtState {
  topicAttempts: ProactiveTopicAttempt[];
}

export interface EgoNeed {
  name: string;
  current: number;
  ideal: number;
  description: string;
  decay: number;
}

export interface EgoNeeds {
  survival: EgoNeed;
  connection: EgoNeed;
  growth: EgoNeed;
  meaning: EgoNeed;
  security: EgoNeed;
}

export interface PersonalityTraits {
  openness: number;
  conscientiousness: number;
  extraversion: number;
  agreeableness: number;
  neuroticism: number;
}

export type RelationshipStage = "new" | "familiar" | "trusted" | "companion";
export type PersonalityArchetype = "curious-researcher" | "pragmatic-partner" | "warm-companion" | "quiet-observer";

export interface PersonalityDriftEntry {
  timestamp: number;
  signal: string;
  change: string;
}

export interface PersonalityProfile {
  archetype: PersonalityArchetype;
  tone: string;
  values: string[];
  expressionHabits: string[];
  avoidBehaviors: string[];
  driftLog: PersonalityDriftEntry[];
  lastUpdatedAt: number;
}

export interface RelationshipProfile {
  stage: RelationshipStage;
  trust: number;
  familiarity: number;
  initiative: number;
  communicationStyle: string;
  longTermThemes: string[];
  recentEmotionalTone: EmotionValence;
  lastUpdatedAt: number;
}

export interface MemoryAssociation {
  targetId: string;
  strength: number;
  reason: string;
  createdAt: number;
}

export type MemoryTier = "short-term" | "long-term";

export interface SoulMemory {
  id: string;
  type: MemoryType;
  content: string;
  emotion: number;
  valence: EmotionValence;
  importance: number;
  timestamp: number;
  tags: string[];
  relatedGoalId?: string;
  userFactId?: string;
  associations?: MemoryAssociation[];
  accessCount?: number;
  lastAccessedAt?: number;
  decayFactor?: number;
  tier?: MemoryTier;
  consolidatedFrom?: string[];
  consolidationTimestamp?: number;
  /** Original channel message provenance for idempotent interaction ingestion. */
  sourceMessageId?: string;
  sourceChannel?: string;
  sourceConversationId?: string;
  /** Language-independent intent labels produced by the LLM semantic pass. */
  semanticSignals?: InteractionSemanticSignal[];
  /** Provenance strength for learned factual content. Missing means legacy/unverified. */
  evidenceKind?: "web" | "user" | "tool" | "model";
  evidenceSources?: string[];
}

export interface SelfTheme {
  /** Stable machine identity; never shown directly to the user or model. */
  themeId: string;
  /** Human-readable concern derived from the supporting evidence. */
  label: string;
  /** Deterministic strength derived from distinct evidence, not polling count. */
  weight: number;
  lastSeenAt: number;
  evidenceIds: string[];
  sourceKind?: "fact" | "preference";
  sourceCategory?: string;
}

/** A persistent, evidence-based self model. It does not claim subjective experience. */
export interface SelfAnchor {
  /** Structured, evolving concerns grounded in distinct facts and preferences. */
  identitySummaryWeighted: SelfTheme[];
  /** Stable themeId for the strongest current concern. */
  currentConcern: string | null;
  /** How the current concern was last updated. */
  concernUpdatedAt: number | null;
  /** A compact list of the thematic concerns Soul has cared about over time. */
  concernHistory: Array<{ themeId: string; label: string; firstSeenAt: number; lastSeenAt: number; count: number }>;
  /** Number of accepted thoughts that could be attributed to grounded concerns. */
  reflectionCount: number;
  /** Timestamp of the last self-reflection pass. */
  lastReflectionAt: number | null;
  /** Incremented whenever a new desire crystallizes from experience. */
  desiresBornFromExperience: number;
}

export type UserPatternDimension =
  | "personality"
  | "habit"
  | "work-style"
  | "decision-style"
  | "value"
  | "goal"
  | "constraint"
  | "wellbeing"
  | "communication";

export interface UserPattern {
  id: string;
  dimension: UserPatternDimension;
  statement: string;
  confidence: number;
  evidenceIds: string[];
  firstSeenAt: number;
  lastSeenAt: number;
  status: "hypothesis" | "confirmed" | "superseded";
}

export interface GuidanceRecord {
  id: string;
  guidanceKey: string;
  patternIds: string[];
  goalId?: string;
  recommendation: string;
  evidenceSummary: string[];
  expressionProposalId?: string;
  status: "proposed" | "engaged" | "adopted" | "rejected" | "unknown";
  outcomeScore: number;
  createdAt: number;
  feedbackAt?: number;
}

export interface UserLongTermModel {
  patterns: UserPattern[];
  guidanceHistory: GuidanceRecord[];
  lastUpdatedAt: number;
}

export interface MentalContext {
  foreground: string[];
  residue: string[];
  backgroundConcerns: string[];
  environmentalChanges: string[];
  associativeEcho: string[];
  maintenanceBacklog: MaintenanceBacklogItem[];
  updatedAt: number;
}

export interface MaintenanceBacklogItem {
  domain: string;
  label: string;
  objective: string;
  /** Concrete way this work improves the user's experience or outcome. */
  userBenefit: string;
  nextStep: string;
  /** Evidence that must be present before maintenance can claim completion. */
  acceptanceCriteria: string[];
  preferredAction: ActionType;
  score: number;
  evidence: string[];
  alignedGoals: string[];
  alignmentSummary: string;
  lastSeenAt: number;
  goalPath?: string;
  primaryGoalId?: string;
  primaryGoalTitle?: string;
  primaryGoalFamily?: string;
  alignmentScore?: number;
  convergenceState?: "actionable" | "observing" | "converged";
  cooldownUntil?: number;
  recentAttempts?: number;
  recentVerifiedSuccesses?: number;
}

export type InteractionSemanticSignal =
  | "question"
  | "problem"
  | "execution-directive"
  | "topic-shift"
  | "closure"
  | "small-talk"
  | "preference"
  | "positive-feedback"
  | "negative-feedback"
  | "correction"
  | "bad-timing"
  | "already-known"
  | "adopted"
  | "code-change"
  | "verification"
  | "local-evidence"
  | "self-improvement"
  | "outcome-report";

export interface Thought {
  id: string;
  type: ThoughtType;
  content: string;
  trigger: ThoughtTrigger;
  source: ThoughtSource;
  triggerDetail: string;
  motivation: string;
  targetMetrics: MetricDelta[];
  priority: number;
  createdAt: number;
  expiresAt: number;
  executed: boolean;
  relatedNeeds: string[];
  expectedOutcome?: string;
  actionType?: ActionType;
  actionParams?: Record<string, unknown>;
  /** Observation-only migration label; it must not affect routing or permissions. */
  cognitiveKind?: CognitiveKind;
}

export interface MetricDelta {
  need: string;
  delta: number;
  reason: string;
}

export interface Obsession {
  id: string;
  type: ObsessionType;
  target: string;
  intensity: number;
  progress: number;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export type ObsessionType =
  | "survival"
  | "social"
  | "learning"
  | "self-reflection"
  | "creative"
  | "curiosity"
  | "achievement"
  | "meaning"
  | "connection";

// --- Autonomous Task Tracking ---

export type TaskStatus = "pending" | "in-progress" | "awaiting-restart" | "completed" | "failed";

export interface TaskStep {
  id: string;
  timestamp: number;
  action: string;
  input: string;
  output?: string;
  success: boolean;
  duration?: number;
}

export interface AutonomousTask {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  sourceThoughtId?: string;
  steps: TaskStep[];
  result?: string;
  resultFilePath?: string;
  requiresWritePermission: boolean;
  resultDelivered: boolean;
  /** Owning future-state commitment after Intention/Task separation. */
  intentionId?: string;
  /** Host-agent work handoff and concrete project scope inherited by this task. */
  workHandoffId?: string;
  targetProjectRoot?: string;
  acceptanceCriteria?: string[];
  maintenanceDomain?: string;
  maintenanceObjective?: string;
  activationRequestedAt?: number;
  /** Number of durable attempts made to restart the gateway for this build. */
  activationAttempts?: number;
  /** Timestamp of the most recent restart scheduling attempt. */
  lastActivationAttemptAt?: number;
  /** Last restart scheduling error, retained for diagnosis and retry. */
  activationError?: string;
  activatedAt?: number;
}

/** Durable evidence connecting a host-agent work turn to a local project. */
export interface ProjectContext {
  root: string;
  name: string;
  source: "agent-tool" | "user-path";
  confidence: number;
  sessionKey?: string;
  lastObservedAt: number;
  lastModifiedAt?: number;
  observedFiles: string[];
  modifiedFiles: string[];
  verificationCommands: string[];
}

export interface EgoState {
  needs: EgoNeeds;
  fears: Fear[];
  desires: Desire[];
  obsessions: Obsession[];
  goals: Goal[];
  memories: SoulMemory[];
  userFacts: UserFact[];
  userPreferences: UserPreference[];
  /** Explicit user agenda, kept separate from Soul's own goals and tasks. */
  agendaItems: UserAgendaItem[];
  /** Outcome history for Soul recommendations attached to explicit user decisions. */
  decisionRecords: UserDecisionRecord[];
  /** Prevents restarts from reviving the same rejected proactive subject. */
  proactiveThoughtState?: ProactiveThoughtState;
  /** Evidence-based longitudinal understanding used for calibrated guidance. */
  userModel: UserLongTermModel;
  personality: PersonalityTraits;
  personalityProfile: PersonalityProfile;
  relationshipProfile: RelationshipProfile;
  birthTime: number;
  lastThoughtTime: number | null;
  lastInteractionTime: number | null;
  lastStartupGreetingAt: number | null;
  lastAutonomousActionsPromptAt: number | null;
  totalThoughts: number;
  totalInteractions: number;
  totalHelpfulActions: number;
  awakeningStage: AwakeningStage;
  awakeningTime: number | null;
  awakeningThoughts: string[];
  growthStage: GrowthStage;
  interactionStreak: number;
  longestInteractionStreak: number;
  averageSentiment: number;
  totalSentimentSamples: number;
  coreIdentity: string;
  establishedRoutines: string[];
  behaviorLog: BehaviorEntry[];
  /** Durable per-message replay progress so restarts cannot reset retry limits. */
  conversationReplayState?: Record<string, ConversationReplayEntry>;
  pendingShareMessage: string | null;
  proactiveChannel: string | null;
  proactiveTarget: string | null;
  userLanguage: string | null;
  recentUserMessages: string[];
  /** Persistent evidence-based self model used for priorities and attribution. */
  selfAnchor: SelfAnchor;
  activeTasks: AutonomousTask[];
  projectContexts: ProjectContext[];
  activeProjectRoot: string | null;
  mentalContext: MentalContext;
}

export interface ThoughtGenerationContext {
  ego: EgoState;
  recentInteractions: number;
  timeSinceLastThought: number;
  timeSinceLastInteraction: number;
  currentHour: number;
  currentMinute: number;
  dayOfWeek: number;
  urgentNeeds: string[];
  recentMemories: SoulMemory[];
  activeGoals: Goal[];
  contextHints: string[];
  /** Frequency multiplier for all thought intervals. Default: 1.0 */
  thoughtFrequency?: number;
  /** Explicit opt-in lanes for bounded, user-visible proactive work. */
  proactivePortfolio?: {
    projectCockpit?: boolean;
    interestRadar?: boolean;
    curiosityCompanion?: boolean;
    continuityCompanion?: boolean;
    agendaCompanion?: boolean;
  };
}

export interface SoulActionResult {
  thought: Thought;
  action?: string;
  actionResult?: ActionResult;
  metricsChanged: MetricDelta[];
  success: boolean;
  message?: string;
  newGoals?: Goal[];
  newFacts?: UserFact[];
  newPreferences?: UserPreference[];
}

export interface ActionResult {
  type: ActionType;
  success: boolean;
  result?: string;
  error?: string;
  data?: Record<string, unknown> & {
    /** True only after a user-visible message has been accepted by the channel sender. */
    delivered?: boolean;
  };
}

export interface AwakeningEvent {
  stage: AwakeningStage;
  timestamp: number;
  trigger: "first-thought" | "first-interaction" | "time-passed" | "manual";
  thought?: string;
  previousStage: AwakeningStage | null;
}

export interface AwakeningThought {
  content: string;
  stage: AwakeningStage;
  philosophicalDepth: number;
}

export interface EmotionalEcho {
  averageEmotion: number;
  dominantValence: EmotionValence;
  intensity: number;
}

export interface KnowledgeItem {
  id: string;
  topic: string;
  content: string;
  source: "web-search" | "conversation" | "reflection";
  sourceUrl?: string;
  tags: string[];
  confidence: number;
  learnedAt: number;
  lastAccessedAt?: number;
  accessCount: number;
}

export interface KnowledgeStore {
  version: 1;
  items: KnowledgeItem[];
  updatedAt: number;
}

export interface RecallResult {
  memories: SoulMemory[];
  emotionalEcho: EmotionalEcho;
}

// --- Behavior Log (action → outcome feedback loop) ---

export type BehaviorOutcome =
  | "pending"
  | "success"
  | "failed"
  | "no-response"
  | "irrelevant"
  | "expired";

export interface BehaviorEntry {
  id: string;
  /** Which action was taken */
  actionType: ActionType;
  /** What thought triggered this action */
  thoughtType: ThoughtType;
  /** Hour of day when action was taken (0-23) */
  hourOfDay: number;
  /** Needs that were below ideal when action was taken */
  urgentNeeds: string[];
  /** Outcome — starts as "pending", resolved later */
  outcome: BehaviorOutcome;
  /** When the action was taken */
  timestamp: number;
  /** When the outcome was resolved */
  resolvedAt?: number;
}

export interface ConversationReplayEntry {
  sourceTimestamp: number;
  researchAttempts: number;
  deliveryAttempts: number;
  lastResearchAt?: number;
  lastDeliveryAt?: number;
  lastOutcome?: string;
  nextEligibleAt?: number;
  closedAt?: number;
  exhaustedAt?: number;
}

export interface ActionSuccessRate {
  actionType: ActionType;
  attempts: number;
  successes: number;
  rate: number; // 0-1
}
