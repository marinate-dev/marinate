/**
 * The pure analysis pipeline for Increment 1 (PLAN.md §0, §16.1).
 *
 * Increment 1 is catalog-derived findings only — staleness, retired, floating-alias,
 * price context. No AST, no parameter rules, no `--target`. Those are Increment 2.
 *
 * Trust rules enforced here (PLAN.md §3):
 *  - An unbound reference (README, comment, config text with no call site) never
 *    produces BREAKS NOW. In Increment 1 we have no call sites yet, so LC-RETIRED is
 *    emitted as a review-notice-severity BEHAVIOR CHANGE unless/until Pass B (M2) can
 *    prove it sits in a real invocation on a proven platform. This is the
 *    conservative default: we would rather under-alarm than fire a false BREAKS NOW.
 *  - agent-config references are configuration, not invocation: lifecycle/floating
 *    only, never a parameter finding, never BREAKS NOW.
 */

import {
  detectAll,
  detectAliasReferences,
  isWordLikeModelToken,
  type AliasTerm,
} from './detect.js';
import {
  generationsBehind,
  indexCatalog,
  priceContextFor,
  resolveFloating,
  type CatalogIndex,
} from './catalog.js';
import { findingKey } from './key.js';
import { pathMatches } from './glob.js';
import type {
  AnalyzeOptions,
  Catalog,
  CatalogEntry,
  Finding,
  InputFile,
  ModelReference,
  Report,
  RuleSet,
  Severity,
  SuppressedFinding,
  SuppressionRule,
} from './types.js';

function isSuppressed(
  finding: Finding,
  rules: readonly SuppressionRule[],
  now: string,
): { reason: string; expires?: string; expired: boolean } | undefined {
  for (const rule of rules) {
    if (rule.rule !== finding.rule) continue;
    if (!pathMatches(rule.path, finding.file)) continue;
    if (rule.model && rule.model !== finding.model) continue;
    const expired = rule.expires !== undefined && rule.expires < now.slice(0, 10);
    // An expired suppression does NOT hide the finding — it resurfaces, with a warning.
    if (expired) continue;
    return { reason: rule.reason, ...(rule.expires !== undefined ? { expires: rule.expires } : {}), expired };
  }
  // Report expired matches separately so the CLI can warn about them.
  for (const rule of rules) {
    if (rule.rule !== finding.rule) continue;
    if (!pathMatches(rule.path, finding.file)) continue;
    if (rule.model && rule.model !== finding.model) continue;
    if (rule.expires !== undefined && rule.expires < now.slice(0, 10)) {
      return undefined; // matched-but-expired: leave the finding active; CLI warns.
    }
  }
  return undefined;
}

function retiredFinding(
  ref: ModelReference,
  entry: CatalogEntry,
): Finding {
  // Configuration and unbound references can never be BREAKS NOW. In Increment 1 we
  // have no proven call sites, so retirement surfaces as a strong review notice.
  const severity: Severity = 'behavior_change';
  return {
    key: findingKey({ rule: 'LC-RETIRED', file: ref.file, model: entry.id }),
    rule: 'LC-RETIRED',
    severity,
    evidence: 'documented',
    file: ref.file,
    line: ref.line,
    model: entry.id,
    servingPlatform: 'unknown',
    platformConfidence: 'unknown',
    surface: ref.context === 'agent-config' ? 'agent-config' : 'unknown',
    downgraded: true,
    downgradeReason:
      'lifecycle finding on a reference not yet proven to be a live call on a known platform',
    // Wording is publisher-generic and does NOT assert access semantics: some
    // publishers return an error on a retired ID, others redirect to the successor
    // (e.g. xAI). Asserting "no longer accessible" was false for those (CP1 finding F2).
    message: `${entry.id} is documented as retired${entry.successor ? `; documented successor is ${entry.successor}` : ''}. Retirement handling varies by publisher and serving platform — some reject the request, others redirect to the successor and bill at its rate. Verify before relying on it.`,
    sources: entry.sources,
    verifiedAt: entry.verifiedAt,
  };
}

/** One decimal, for the inverted ratio in a successor-costs-more price line. */
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function staleFinding(
  ref: ModelReference,
  entry: CatalogEntry,
  index: CatalogIndex,
): Finding {
  const behind = generationsBehind(entry, index);
  const price = priceContextFor(entry, index);
  const genText =
    behind === 1 ? '1 generation behind' : `${behind} generations behind`;
  // Both directions are reported. Wording stays on PUBLISHED LIST RATES and never
  // claims what anyone pays (PLAN §3.5) — usage, caching and discounts are unknown.
  const priceText = !price
    ? ''
    : price.direction === 'successor_cheaper'
      ? ` At a 3:1 input/output assumption, its published list rate is ${price.blendedMultiple}× ${price.successorId}'s — the documented successor is cheaper per token.`
      : ` ⚠ Budget before migrating: at a 3:1 input/output assumption, the documented successor ${price.successorId} costs ${round1(1 / price.blendedMultiple)}× this model's published list rate.`;
  return {
    key: findingKey({ rule: 'LC-STALE', file: ref.file, model: entry.id }),
    rule: 'LC-STALE',
    severity: 'stale',
    evidence: 'documented',
    file: ref.file,
    line: ref.line,
    model: entry.id,
    servingPlatform: 'unknown',
    platformConfidence: 'unknown',
    surface: ref.context === 'agent-config' ? 'agent-config' : 'unknown',
    downgraded: false,
    message: `${entry.id} is ${genText}${entry.successor ? ` (documented successor: ${entry.successor})` : ''}.${priceText}`,
    ...(price ? { priceContext: price } : {}),
    sources: entry.sources,
    verifiedAt: entry.verifiedAt,
  };
}

function deprecatedFinding(
  ref: ModelReference,
  entry: CatalogEntry,
  index: CatalogIndex,
): Finding {
  const deadline = entry.retiresAt ? ` It is scheduled to retire on ${entry.retiresAt}.` : '';
  // Price context matters MORE here than on a plain stale pin: a deprecated model has a
  // deadline, so the migration is happening whether the successor is cheaper or not.
  // Finding out it costs 1.3× after you've committed is the expensive way to learn it.
  const price = priceContextFor(entry, index);
  const priceText = !price
    ? ''
    : price.direction === 'successor_cheaper'
      ? ` At a 3:1 input/output assumption, its published list rate is ${price.blendedMultiple}× ${price.successorId}'s — the documented successor is cheaper per token.`
      : ` ⚠ Budget before migrating: at a 3:1 input/output assumption, the documented successor ${price.successorId} costs ${round1(1 / price.blendedMultiple)}× this model's published list rate.`;
  return {
    key: findingKey({ rule: 'LC-DEPRECATED', file: ref.file, model: entry.id }),
    rule: 'LC-DEPRECATED',
    severity: 'stale',
    evidence: 'documented',
    file: ref.file,
    line: ref.line,
    model: entry.id,
    servingPlatform: 'unknown',
    platformConfidence: 'unknown',
    surface: ref.context === 'agent-config' ? 'agent-config' : 'unknown',
    downgraded: false,
    message: `${entry.id} is documented as deprecated.${deadline}${entry.successor ? ` Documented successor: ${entry.successor}.` : ''}${priceText}`,
    ...(price ? { priceContext: price } : {}),
    sources: entry.sources,
    verifiedAt: entry.verifiedAt,
  };
}

function floatingFinding(
  ref: ModelReference,
  fa: NonNullable<ReturnType<CatalogIndex['floatingFor']>>,
  current: CatalogEntry | undefined,
  fromQuotedOrConfig: boolean,
): Finding {
  const moved = fa.movedAt
    ? ` It last re-pointed on ${fa.movedAt}${fa.previously ? ` (previously ${fa.previously})` : ''}.`
    : '';
  // S6: never swallow the resolved target's own lifecycle — a floating alias can point
  // at a model that is itself deprecated/retiring within days.
  let targetLifecycle = '';
  if (current?.status === 'deprecated') {
    targetLifecycle = ` ⚠ Its current target ${current.id} is documented as deprecated${current.retiresAt ? `, retiring ${current.retiresAt}` : ''}.`;
  } else if (current?.status === 'retired') {
    targetLifecycle = ` ⚠ Its current target ${current.id} is documented as retired.`;
  }
  return {
    key: findingKey({ rule: 'LC-FLOATING', file: ref.file, model: fa.alias }),
    rule: 'LC-FLOATING',
    // S5: a floating alias in prose (unquoted, grammar-detected) must not fail
    // `--fail-on behavior`; only a quoted literal or a config/agent-config pin does.
    severity: fromQuotedOrConfig ? 'behavior_change' : 'unresolved',
    evidence: 'documented',
    file: ref.file,
    line: ref.line,
    model: fa.alias,
    servingPlatform: 'unknown',
    platformConfidence: 'unknown',
    surface: ref.context === 'agent-config' ? 'agent-config' : 'unknown',
    downgraded: !fromQuotedOrConfig,
    // S8: the drift mechanism differs by publisher; state it neutrally rather than
    // asserting "when a new generation ships" (wrong for Anthropic's snapshot aliases).
    message: `"${ref.raw}" is a floating alias that currently resolves to ${fa.currently}.${moved}${targetLifecycle} Pin an explicit version so the deployed model can't change under you without a code edit.`,
    fix: {
      confidence: 'guided',
      note: `Replace "${fa.alias}" with an explicit version such as ${fa.currently}.`,
    },
    sources: fa.sources,
    verifiedAt: fa.verifiedAt,
  };
}

function unknownFinding(ref: ModelReference): Finding {
  return {
    key: findingKey({ rule: 'UNKNOWN-MODEL', file: ref.file, model: ref.raw }),
    rule: 'UNKNOWN-MODEL',
    severity: 'unresolved',
    evidence: 'derived',
    file: ref.file,
    line: ref.line,
    model: ref.raw,
    servingPlatform: 'unknown',
    platformConfidence: 'unknown',
    surface: ref.context === 'agent-config' ? 'agent-config' : 'unknown',
    downgraded: false,
    message: `"${ref.raw}" looks like ${ref.publisher ? `${ref.publisher === 'openai' ? 'an OpenAI' : ref.publisher === 'amazon' ? 'an Amazon' : `a ${ref.publisher}`}-style ID` : 'a model ID'} but is not in the catalog — a typo, a very new release, or a private deployment name. Not analyzed.`,
    sources: [],
    verifiedAt: '',
  };
}

function findingForReference(
  ref: ModelReference,
  index: CatalogIndex,
): Finding | undefined {
  // A quoted string literal, or any value in a config / agent-config file, is a real
  // pin. An unquoted grammar hit in prose is not — it fails no CI (S5).
  const fromQuotedOrConfig =
    ref.viaQuotedLiteral || ref.context === 'config' || ref.context === 'agent-config';

  // Floating alias takes precedence: "opus" is not a catalog ID, it's a pointer.
  const floating = resolveFloating(ref, index);
  if (floating) return floatingFinding(ref, floating.floating, floating.current, fromQuotedOrConfig);

  // A word-like bare token (e.g. `o1`) only binds to a catalog entry when quoted —
  // otherwise a variable named `o1` becomes a false deprecation claim (F1).
  if (isWordLikeModelToken(ref.raw) && !ref.viaQuotedLiteral) return undefined;

  const entry = index.entryFor(ref.raw);
  if (!entry) {
    // Only surface unknowns for grammar-tagged references, and never from prose-like
    // contexts we can't stand behind. Keep it quiet: unresolved/info only.
    return unknownFinding(ref);
  }

  switch (entry.status) {
    case 'retired':
      return retiredFinding(ref, entry);
    case 'deprecated':
      return deprecatedFinding(ref, entry, index);
    case 'active': {
      if (entry.successor && generationsBehind(entry, index) >= 1) {
        return staleFinding(ref, entry, index);
      }
      return undefined; // current model, nothing to say
    }
  }
}

const SEVERITY_BUCKET: Record<Severity, keyof Report['summary']> = {
  breaks_now: 'breaksNow',
  upgrade_blocker: 'upgradeBlocker',
  behavior_change: 'behaviorChange',
  stale: 'stale',
  unresolved: 'unresolved',
};

/**
 * Every model reference in the files: the publisher grammars plus the quoted-only
 * terms. Shared by `analyze` and the prices-by-workflow report so both commands see
 * exactly the same references.
 */
export function collectReferences(
  files: readonly InputFile[],
  catalog: Catalog,
): ModelReference[] {
  // Terms matched only as complete quoted literals: floating tier aliases (bare
  // `opus`) AND word-like catalog aliases (bare `o1`), both too word-like for the
  // free-text grammar. This is what lets `model: "o1"` resolve while `const o1 = …`
  // does not (F1).
  const aliasTerms: AliasTerm[] = [
    ...catalog.floatingAliases.map((fa) => ({ term: fa.alias, publisher: fa.publisher })),
    ...catalog.models.flatMap((m) =>
      m.aliases
        .filter((a) => isWordLikeModelToken(a))
        .map((a) => ({ term: a, publisher: m.publisher })),
    ),
  ];
  return [
    ...detectAll(files),
    ...files.flatMap((file) => detectAliasReferences(file, aliasTerms)),
  ].sort((a, b) => a.file.localeCompare(b.file) || a.range.start - b.range.start);
}

export function analyze(
  files: readonly InputFile[],
  catalog: Catalog,
  _rules: RuleSet,
  options: AnalyzeOptions,
): Report {
  const started = Date.now();
  const index = indexCatalog(catalog);
  const references = collectReferences(files, catalog);

  const active: Finding[] = [];
  const suppressed: SuppressedFinding[] = [];
  const seen = new Set<string>();

  for (const ref of references) {
    const finding = findingForReference(ref, index);
    if (!finding) continue;
    // Dedupe identical findings (same key) — e.g. the same model twice in one file.
    if (seen.has(finding.key)) continue;
    seen.add(finding.key);

    const supp = isSuppressed(finding, options.suppress ?? [], options.now);
    if (supp) {
      suppressed.push({ finding, ...supp });
    } else {
      active.push(finding);
    }
  }

  const counts: Record<keyof Report['summary'], number> = {
    breaksNow: 0,
    upgradeBlocker: 0,
    behaviorChange: 0,
    stale: 0,
    unresolved: 0,
    suppressed: suppressed.length,
  };
  for (const f of active) counts[SEVERITY_BUCKET[f.severity]] += 1;
  const summary: Report['summary'] = counts;

  return {
    scannedAt: options.now,
    durationMs: Date.now() - started,
    filesScanned: files.length,
    callSites: 0,
    references: references.length,
    findings: active,
    suppressed,
    summary,
    dataVersion: catalog.version,
    cliVersion: options.cliVersion,
  };
}
