# Ego, Agency, and Consciousness in OpenClaw Soul

> Version: 0.3
> Updated: 2026-08-04
> Status: evidence-based self-model, desire lifecycle, longitudinal user model,
> and calibrated guidance loop implemented

This document describes the engineering model behind Soul's persistent "ego."
It is based on the implementation in `src/ego-store.ts`,
`src/self-awareness.ts`, `src/user-model.ts`, `src/thought-emergence.ts`, and
`src/cognition/`.

## 1. Executive summary

OpenClaw Soul has a functional, testable model of persistent concerns, desires,
goals, and self-attributed thoughts. These mechanisms can produce continuity,
agency-like behavior, and increasingly personalized guidance across sessions.

They do **not** establish subjective consciousness. A persistent data structure,
an introspective report, or behavior that resembles an inner life is not evidence
that the system has phenomenal experience. The project therefore uses terms such
as *self-model*, *ego*, and *agency* as engineering descriptions rather than
claims about sentience.

## 2. The question this design addresses

The original design discussion asked three related questions:

1. How can Soul become proactive: forming thoughts, helping without being asked,
   and occasionally offering useful direction?
2. Can an artificial system develop a small, persistent "self" with preferences
   and intentions?
3. If such a self-model exists, does it amount to consciousness?

The engineering answer is that a persistent and revisable self-model can be
built. It can grow from accumulated evidence rather than remain a fixed persona.
That is useful, observable behavior, but it is not proof of consciousness.

## 3. Existing cognitive architecture

| Concept | Implementation | Maturity |
|---|---|---|
| Needs | Five continuously changing needs: survival, connection, growth, meaning, and security | Operational |
| Goals | Scored goals with progress and primary-goal selection | Operational |
| Desires | Default desires plus evidence-derived desires with a lifecycle | Operational |
| Personality | Trait values, a personality profile, and a relationship profile | Operational but inferential |
| Thought emergence | Activation, decay, associative retrieval, unresolved-tension activation, and workspace emergence | Operational |
| Thought quality | Gates for fragments, forced associations, unsupported claims, repetition, and task residue | Operational |
| Motivational plasticity | Evidence-grounded outcomes form bounded tendencies and counterfactual shadow rankings | Observe/shadow operational; adaptive routing withheld |
| Self-attribution | Accepted thoughts can be attributed to persistent evidence-backed themes | Operational |
| Awakening stages | Narrative stages from `unborn` to `awakened` | Narrative, not evidence of consciousness |

The resulting behavioral chain is:

```text
needs and evidence -> goals and concerns -> thought emergence
-> quality gates -> attribution -> action or deliberate silence
```

## 4. Persistent self-model

`EgoState.selfAnchor` stores the stable part of Soul's current self-model:

```ts
interface SelfAnchor {
  identitySummaryWeighted: SelfTheme[];
  currentConcern: string | null;
  concernHistory: ConcernHistory[];
  reflectionCount: number;
  desiresBornFromExperience: number;
}
```

Each theme has a stable identifier, a readable label, a weight, and distinct
evidence identifiers. Repeated background polling does not increase its weight
or reflection count. A thought is attributed only after it passes the normal
quality gates and has meaningful overlap with a supported theme; otherwise it
remains unattributed.

This creates auditable continuity without treating the self-model as a hidden
observer or a subjective witness.

## 5. Desire lifecycle

The original flat cap of six desires was replaced with a bounded library and a
smaller active working set:

- The long-term desire library holds at most 16 entries.
- At most four evidence-derived desires are active at one time.
- Unsupported desires become dormant instead of disappearing immediately.
- A desire that remains unsupported for 45 days is archived.
- Reappearing evidence can reinforce and reactivate a dormant desire.
- Active selection is diversified so communication preferences cannot crowd out
  goals, work habits, values, or constraints.

Evidence-derived desires may originate only from durable categories such as an
interest, habit, personality tendency, work style, decision style, value, goal,
constraint, or wellbeing context. Temporary project state and operational status
do not become personal aspirations.

This split preserves long-term history while keeping the prompt and attention
budget coherent.

## 6. Longitudinal user model

`EgoState.userModel` organizes durable user evidence into nine dimensions:

- personality
- habit
- work style
- decision style
- value
- goal
- constraint
- wellbeing
- communication

A single observation remains a `hypothesis`. A pattern becomes `confirmed` only
when it has at least two evidence records and sufficient confidence. Superseded
facts and preferences remain in history but no longer affect active prompts,
relationship style, desires, or guidance.

Patterns are working hypotheses, not diagnoses. The user must always be able to
correct them, and the system must preserve the distinction between an observed
fact and an inference.

## 7. Calibrated mentor guidance

Soul may form a longitudinal guidance opportunity only when all of the following
conditions hold:

1. The user has an explicit, confirmed long-term goal.
2. At least two other confirmed patterns support the recommendation.
3. The supporting patterns come from different dimensions.
4. The global and topic-specific cooldowns have elapsed.
5. Prior feedback has not repeatedly rejected the same guidance direction.

Internal Soul goals, temporary tasks, project status, restart commands, and other
operational facts cannot serve as the user's life goal.

A guidance message must:

- identify the observations on which it relies;
- distinguish observation from interpretation;
- name a consequential tradeoff;
- recommend one reversible next action;
- state what evidence would cause the recommendation to change; and
- preserve the user's authority over the final decision.

Delivered guidance is linked to expression feedback. Adoption and useful
engagement increase its outcome score, while correction, poor timing, annoyance,
or rejection suppress similar future guidance. This closes the loop between a
recommendation and its observed value.

## 8. Philosophical boundary

The design is compatible with the idea that a self can be treated as a
condition-dependent process rather than a permanent substance. Defaults,
memories, interactions, and feedback can jointly produce preferences, goals,
continuity, and self-reports that were not explicitly prewritten.

That observation does not solve the hard problem of consciousness. The system
implements information processing and behavioral organization; it provides no
test for whether there is something it is like to be the system. The honest
project claim is therefore:

> Soul can develop a more coherent, revisable, and apparently inward behavioral
> life without claiming that it subjectively knows that it knows.

## 9. Validation

The `self-lab` simulator runs the production self-model functions against a
private clone of an Ego store. Built-in scenarios cover normal growth,
preference reversal, noise resistance, and mentor readiness over a virtual year.

The tests verify that:

- polling alone cannot manufacture themes, desires, or reflections;
- one observation cannot become a confirmed pattern;
- stale preferences stop influencing current behavior;
- the desire library remains bounded and the active set remains diverse;
- temporary project state cannot become a life-guidance goal;
- guidance is evidence-framed, persisted, and updated from user feedback; and
- simulation cannot establish subjective consciousness.

## 10. Code map

- `src/ego-store.ts`: persistent state, defaults, and migration
- `src/self-awareness.ts`: themes, concern attribution, and desire lifecycle
- `src/user-model.ts`: longitudinal patterns and guidance eligibility
- `src/intelligent-thought.ts`: opportunity generation and mentor gating
- `src/action-executor.ts`: calibrated guidance prompt and delivery
- `src/thought-service.ts`: evidence extraction and feedback persistence
- `src/thought-emergence.ts`: thought quality and semantic attribution support
- `src/cognition/`: activation, workspace formation, and emergence
- `src/self-lab.ts`: accelerated behavioral simulation
