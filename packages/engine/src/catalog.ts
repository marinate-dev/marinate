/**
 * Catalog-derived findings (PLAN.md §16.1).
 *
 * These are engine-generic: they work for every publisher with zero per-publisher
 * rules, because they only read the catalog. This is the entire value of Increment 1
 * and the founding hook ("your gemini-2.5 is two generations behind").
 *
 * None of these read request parameters, so none of them need an AST.
 */

import type {
  Catalog,
  CatalogEntry,
  EffectiveRate,
  FloatingAlias,
  ModelReference,
  Pricing,
  PriceContext,
  Rate,
  TokenMix,
} from './types.js';

/** Case-insensitive index over catalog IDs and their stable aliases. */
export interface CatalogIndex {
  readonly catalog: Catalog;
  entryFor(idOrAlias: string): CatalogEntry | undefined;
  floatingFor(raw: string): FloatingAlias | undefined;
}

export function indexCatalog(catalog: Catalog): CatalogIndex {
  const byId = new Map<string, CatalogEntry>();
  for (const entry of catalog.models) {
    byId.set(entry.id.toLowerCase(), entry);
    for (const alias of entry.aliases) byId.set(alias.toLowerCase(), entry);
  }

  const floating = new Map<string, FloatingAlias>();
  for (const fa of catalog.floatingAliases) {
    floating.set(fa.alias.toLowerCase(), fa);
  }

  return {
    catalog,
    entryFor(idOrAlias) {
      return byId.get(idOrAlias.toLowerCase());
    },
    floatingFor(raw) {
      // Strip a trailing variant suffix like "[1m]" before matching the alias.
      const base = raw.toLowerCase().replace(/\[[^\]]*\]$/, '');
      const direct = floating.get(base);
      if (direct) return direct;
      // Also try the last path segment for "publisher/alias" forms (LiteLLM-style).
      const slash = base.lastIndexOf('/');
      if (slash >= 0) return floating.get(base.slice(slash + 1));
      return undefined;
    },
  };
}

/** The input:output mix every blended number uses unless the user sets another. */
export const DEFAULT_MIX: TokenMix = { in: 3, out: 1 };

/**
 * Blended rate per MTok at a mix: (mix.in·in + mix.out·out) / (mix.in + mix.out).
 * At the default 3:1 this is exactly (3·in + 1·out)/4. Whoever prints the result
 * must state the mix next to it.
 */
export function blendedRate(rate: Rate, mix: TokenMix = DEFAULT_MIX): number {
  return (mix.in * rate.inPerMTok + mix.out * rate.outPerMTok) / (mix.in + mix.out);
}

/** Blended list-rate ratio, (3·in + 1·out)/4. The 3:1 assumption is always disclosed. */
function blended(p: Pricing): number {
  return blendedRate(p);
}

/**
 * The rate in effect on `date` (YYYY-MM-DD): the time-bound rate on any day up to
 * and including its `through` date, the durable list rate otherwise.
 */
export function effectiveRate(pricing: Pricing, date: string): EffectiveRate {
  const tb = pricing.timeBound;
  if (tb && date.slice(0, 10) <= tb.through) {
    return { inPerMTok: tb.inPerMTok, outPerMTok: tb.outPerMTok, kind: 'time-bound', through: tb.through };
  }
  return { inPerMTok: pricing.inPerMTok, outPerMTok: pricing.outPerMTok, kind: 'standard' };
}

/** The durable list rate alone, without provenance or time-bound fields. */
function durable(p: Pricing): Pricing {
  return { inPerMTok: p.inPerMTok, outPerMTok: p.outPerMTok };
}

/**
 * Build price context comparing an entry to its documented same-family successor.
 * Returns undefined unless both have pricing and the multiple is meaningful (>=1.25).
 * Never a claim about what anyone pays — only published list rates.
 */
export function priceContextFor(
  entry: CatalogEntry,
  index: CatalogIndex,
): PriceContext | undefined {
  if (!entry.successor || !entry.pricing) return undefined;
  const successor = index.entryFor(entry.successor);
  if (!successor?.pricing) return undefined;

  // The comparison is scoped by the DOCUMENTED SUCCESSOR EDGE, not by family-string
  // equality. CP1 finding S7 added a same-family guard to stop us smuggling in a
  // substitutability judgment — but `successor` already *is* the publisher's own
  // substitutability claim, and the guard was redundant with it while doing real
  // damage: `family` is modelled as generation+tier (`gemini-2.5` vs `gemini-3`), so
  // it blocked 14 of 27 priced pairs, including every cross-generation comparison —
  // i.e. exactly the case anyone cares about. S7's actual concern (no unsourced
  // cross-tier claims) is preserved: we only ever compare a model to the replacement
  // its own publisher named.
  const successorBlended = blended(successor.pricing);
  const entryBlended = blended(entry.pricing);
  // Guard divide-by-zero / NaN / Infinity from missing or zero prices (S7).
  if (!(successorBlended > 0) || !Number.isFinite(entryBlended)) return undefined;

  const multiple = entryBlended / successorBlended;
  if (!Number.isFinite(multiple)) return undefined;

  // Two thresholds, both meaningful, with a deliberate dead band around parity so we
  // stay quiet on rounding noise. >=1.25 means upgrading lowers the rate; <=0.8 means
  // the documented successor costs more and a migration needs budgeting first.
  const direction =
    multiple >= 1.25 ? 'successor_cheaper' : multiple <= 0.8 ? 'successor_pricier' : undefined;
  if (!direction) return undefined;

  // The successor comparison stays on the DURABLE list rate: a temporary rate that
  // ends in a few weeks is not a basis for a migration decision, and `marinate prices`
  // is where dated rates are shown. Stripping the provenance fields also keeps the
  // `check --json` shape exactly what it was before pricing carried them.
  return {
    currentPricing: durable(entry.pricing),
    successorPricing: durable(successor.pricing),
    successorId: successor.id,
    blendedMultiple: Math.round(multiple * 100) / 100,
    direction,
  };
}

/** How many documented successors lie between an entry and the newest in its chain. */
export function generationsBehind(entry: CatalogEntry, index: CatalogIndex): number {
  let count = 0;
  let current: CatalogEntry | undefined = entry;
  const seen = new Set<string>();
  while (current?.successor && !seen.has(current.id)) {
    seen.add(current.id);
    const next: CatalogEntry | undefined = index.entryFor(current.successor);
    if (!next) break;
    count += 1;
    current = next;
  }
  return count;
}

/** Resolve what a floating alias currently points at, if the catalog knows. */
export function resolveFloating(
  ref: ModelReference,
  index: CatalogIndex,
): { floating: FloatingAlias; current?: CatalogEntry } | undefined {
  const fa = index.floatingFor(ref.raw);
  if (!fa) return undefined;
  const current = index.entryFor(fa.currently);
  return current ? { floating: fa, current } : { floating: fa };
}
