/**
 * Rule explanations for `marinate check --explain <rule>` (PLAN.md §12).
 *
 * Increment 1's findings are engine-generic (catalog-derived), so their "rules" don't
 * live in rules.json — they're documented here. Each entry explains what the finding
 * means, why it matters, and how the tool decides severity, so a developer can trust
 * (or challenge) any finding they see.
 */

export interface RuleInfo {
  readonly id: string;
  readonly title: string;
  readonly what: string;
  readonly severity: string;
}

export const RULE_INFO: Readonly<Record<string, RuleInfo>> = {
  'LC-RETIRED': {
    id: 'LC-RETIRED',
    title: 'Model is documented as retired',
    what: 'The pinned model appears in an official provider deprecation/retirement list. Retirement handling varies by publisher and serving platform — some reject the request, others redirect to a successor and bill at its rate.',
    severity:
      'Review notice in Increment 1. It is never a build-failing "breaks now" without a proven live call site on a proven platform — a model named in prose or a bare reference cannot fail CI.',
  },
  'LC-DEPRECATED': {
    id: 'LC-DEPRECATED',
    title: 'Model is documented as deprecated',
    what: 'The model still works but is on a published path to retirement. The finding shows the retirement date when the provider states one.',
    severity: 'Informational (stale). Surfaces the deadline so you can migrate before it is forced.',
  },
  'LC-STALE': {
    id: 'LC-STALE',
    title: 'A newer same-family model exists',
    what: 'The provider documents a same-family successor. The finding counts generations behind and, when both list prices are known and differ, adds published-list-rate context (never a claim about what you actually pay).',
    severity: 'Informational (stale).',
  },
  'LC-FLOATING': {
    id: 'LC-FLOATING',
    title: 'Pin is a floating alias',
    what: 'The value is a tier/latest alias (e.g. "opus", "gpt-4o") that re-points to a different concrete model over time, so the deployed model can change with no code edit. The finding shows what it resolves to today and warns if that target is itself deprecated.',
    severity:
      'Behavior-change when it is a real pin (a quoted literal, or any value in a config / agent-config file). An unquoted mention in prose is downgraded and cannot fail CI.',
  },
  'UNKNOWN-MODEL': {
    id: 'UNKNOWN-MODEL',
    title: 'Model-shaped string not in the catalog',
    what: 'A string that looks like a model ID but is not catalogued — a typo, a brand-new release, or a private deployment name. It is reported but not analyzed. Some families are recognised on purpose without being catalogued (Meta Llama, Amazon Nova and Titan), so a pin to one of them is reported instead of passing silently.',
    severity: 'Unresolved (informational). Never fails CI.',
  },

  // `marinate prices --check` changes. Each compares today's scan and catalog with
  // marinate.prices.lock.json; every one is cleared by `marinate prices --update`.
  'PW-RATE-CHANGED': {
    id: 'PW-RATE-CHANGED',
    title: "A workflow model's rate differs from the lock",
    what: "The published list rate in effect today for a model a workflow uses is not the rate recorded in the lock. The change shows old and new input/output rates per million tokens and the blended multiple at the workflow's stated input:output mix. It is a list rate, never a claim about what you pay after caching, batch or discounts.",
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` records the new rate.',
  },
  'PW-RATE-SCHEDULED': {
    id: 'PW-RATE-SCHEDULED',
    title: 'A dated rate change is coming',
    what: "A workflow model is on a time-bound rate (for example an introductory price) that ends within the horizon (`--horizon`, default 45 days). The change states the end date, the rate that follows, and the multiple. It fails the check once: `--update` records it, and it does not fail again for the same end date. Until the change happens, every `--check` run still lists it under \"Coming up\".",
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` acknowledges it. After that it is listed, not failed.',
  },
  'PW-MODEL-CHANGED': {
    id: 'PW-MODEL-CHANGED',
    title: "A workflow's models changed",
    what: 'The set of models a workflow uses is not the set recorded in the lock: a model was added, removed or swapped in code or in the declared `model` setting.',
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` records the new set.',
  },
  'PW-WORKFLOW-ADDED': {
    id: 'PW-WORKFLOW-ADDED',
    title: 'A workflow appeared',
    what: 'A workflow exists today that the lock does not record: it was added to marinate.config.json, or (when workflows are auto-detected) a new model variable appeared in the code.',
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` records it.',
  },
  'PW-WORKFLOW-REMOVED': {
    id: 'PW-WORKFLOW-REMOVED',
    title: 'A workflow disappeared',
    what: 'The lock records a workflow that no longer exists: it was removed from the config, or its model reference is gone from the code.',
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` records the removal.',
  },
  'PW-CHEAPER-RELEASED': {
    id: 'PW-CHEAPER-RELEASED',
    title: 'A model with a lower list rate was released since the lock',
    what: "An active catalogued model released after the lock date has a lower blended list rate than a model a workflow uses, at that workflow's mix. This is a list rate only, not a quality comparison: it says nothing about whether the model can do the job.",
    severity: 'Fails `marinate prices --check` (exit 1) until `--update` moves the lock date past its release.',
  },
};

/** Render an explanation for a rule id, or undefined if unknown. */
export function explainRule(id: string): string | undefined {
  const info = RULE_INFO[id.toUpperCase()];
  if (!info) return undefined;
  return [
    `${info.id} — ${info.title}`,
    ``,
    `What it means:`,
    `  ${info.what}`,
    ``,
    `Severity:`,
    `  ${info.severity}`,
    ``,
  ].join('\n');
}
