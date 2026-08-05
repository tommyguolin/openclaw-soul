# Motivational Plasticity and the Karma Engine

> Status: observe/shadow plus restricted adaptive routing implemented

## Purpose

Soul already has memories, needs, goals, desires, activation, actions, and
feedback. Motivational plasticity connects those components with an auditable
question: does a grounded action outcome change what the system would prefer in
a similar future situation?

This layer is called the Karma Engine as an engineering metaphor for learned
causal tendency. It is not a claim about religion, consciousness, emotion, or
phenomenal experience.

## Causal model

```text
current Ego evidence
  -> drive tension appraisal
  -> candidate motivation scores
  -> actual choice plus counterfactual shadow choice
  -> action outcome
  -> bounded, reversible learned tendency
  -> future counterfactual score
```

Ordinary memory answers what happened. A Karma `ExperienceEvent` records what
action was selected, what grounded outcome followed, and which future tendency
that evidence is allowed to update.

## Drives

The initial system uses six mutually constraining functional drives:

- `care`: attend to user benefit and relationship context;
- `competence`: prefer completed and verified useful work;
- `curiosity`: reduce important knowledge gaps;
- `honesty`: prefer evidence, explicit uncertainty, and faithful reporting;
- `continuity`: carry goals, tasks, and commitments across time;
- `restraint`: avoid unnecessary outreach and action.

Drive tension is derived deterministically from current Ego evidence. Polling
does not reinforce it. In particular, the model has no drive to resist shutdown
or to maximize user approval.

## Learned tendencies

A tendency binds a coarse condition, action type, signed weight, confidence,
and distinct supporting or contradicting evidence IDs. Only successful or
failed outcomes with new evidence can update it.

- Success moves the weight upward.
- Failure moves the weight downward and can reverse prior learning.
- No-progress and unknown outcomes remain visible but neutral.
- Delivering an ordinary proactive message is neutral by itself. Only explicit
  `useful`/`adopted` feedback reinforces it; explicit negative feedback,
  correction, bad timing, or already-known feedback can weaken it.
- Model-only search fallback is neutral. Search reinforcement requires grounded
  web results; tool failure or missing evidence cannot count as success.
- Reusing an evidence ID cannot reinforce a tendency twice.
- Evidence deduplication uses a larger bounded window than the short readable
  positive/negative evidence excerpts, so display pruning cannot re-enable an
  old reinforcement event.
- Weights, confidence, history sizes, and score effects are bounded.

This state lives in `~/.openclaw/soul/karma-state.json`, separately from the Ego
store so the experiment can be disabled or removed without rewriting identity
or memory.

## Modes

- `off`: no Karma state or observation.
- `observe`: record the actual candidate choice and grounded outcome. It does
  not produce a counterfactual choice and never changes routing.
- `shadow`: also score every candidate and record which one the Karma model
  would have selected. Production still uses the existing selector.
- `adaptive`: may rerank only admitted low-risk proactive expression candidates.
  It requires at least three distinct grounded outcomes, confidence of at least
  0.6, a learned advantage that actually justifies the change, and an original
  priority gap no larger than eight points.

Adaptive admission is deny-by-default. Explicit conversation replay, threats,
self-improvement monitoring, research, tools, task execution, result reporting,
and every execution-focused opportunity remain on the established router. An
omitted admission bit is treated as protected. Contrary grounded outcomes can
reverse the tendency and immediately return control to baseline routing.

## Value archetype seed

`karmaArchetype=none` is the default. The initial optional preset,
`jane-eyre`, is a small engineering sketch of candid expression, autonomy,
dignity, continuity, and restraint. It does not imitate a character's language
or claim to reproduce a personality.

The seed contributes at most two score points, is separately identified in
every appraisal, and cannot count as the grounded learned advantage required by
adaptive routing. For each action, its effective strength decays as verified
outcomes accumulate; bounded learned tendency can therefore override it. The
seed is configuration rather than identity state, so setting it back to `none`
removes it immediately without rewriting memories or Ego data.

## Karma Lab

Inspect the default shadow state without changing it:

```bash
npm run karma-lab
```

Run the built-in accelerated virtual-time plasticity scenario without touching
the live Ego or Karma state:

```bash
npm run karma-lab -- --simulate
```

The simulation compresses reinforcement, restart, no-progress, duplicate
evidence, contrary-evidence reversal, weight saturation, polling, and outreach
restraint into a few seconds.

Run the separate restricted-adaptive promotion and rollback scenario:

```bash
npm run karma-lab -- --simulate adaptive
```

Run the value-seed decay, reversal, and restart scenario:

```bash
npm run karma-lab -- --simulate archetype
```

Or summarize a captured state file:

```bash
npm run karma-lab -- --store /path/to/karma-state.json
```

The report includes decision count, shadow disagreement rate, grounded outcome
coverage, neutral outcomes, positive and negative tendency counts, and the ten
strongest auditable tendencies. A disagreement is an experiment signal, not
evidence that the shadow choice was better; promotion requires linking those
decisions to later verified and user-rated outcomes.

## Safety boundary

Karma cannot change permissions, factuality requirements, explicit task
routing, user directives, expression gates, or operational candidate order.
Observe and shadow never change a choice. Adaptive can change only an admitted
ordinary proactive expression choice. Action outcomes are learned only after
the existing executor returns a concrete result.

## Adaptive promotion criteria

The restricted mode is enabled only per deployment and should be rolled back to
shadow unless replay continues to demonstrate:

1. repeated grounded outcomes change shadow rankings in the expected direction;
2. contrary evidence can reverse a learned tendency;
3. no reply and no-progress results remain neutral;
4. restarts preserve learning without polling-based growth;
5. shadow disagreement predicts better verified outcomes;
6. proactive volume and negative feedback do not increase; and
7. explicit tasks and every safety gate remain behaviorally unchanged.
