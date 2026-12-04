/**
 * Prices by workflow — the pure core of `marinate prices`.
 *
 * A team names the jobs in its app ("chat", "news ranking"); this module finds which
 * model each job runs, what that model's published list rate is today, what dated
 * change is already announced, and — against a lock file — what moved since the team
 * last looked. Everything arrives as arguments (files, catalog, options, lock) and
 * everything leaves as a value; the CLI does the reading, writing and printing.
 *
 * Wording rules, the same ones PriceContext follows (PLAN §3.5):
 *  - published list rates only, never a quality or capability comparison;
 *  - the input:output mix behind every blended number is stated;
 *  - a dollar figure only from MEASURED usage, labelled "at list rate, before
 *    caching, batch or discounts";
 *  - every rate carries its source URL and the day it was verified.
 */

import { collectReferences } from './analyze.js';
import { blendedRate, DEFAULT_MIX, effectiveRate, indexCatalog, type CatalogIndex } from './catalog.js';
import { addDays, daysBetween, isValidDate } from './dates.js';
import { pathMatches } from './glob.js';
import type {
  Catalog,
  CatalogEntry,
  CheaperModel,
  InputFile,
  MeasuredUsage,
  ModelLocation,
  ModelReference,
  PriceChange,
  PriceCheck,
  PriceLock,
  PriceLockModel,
  PriceLockWorkflow,
  PriceOptions,
  PriceReport,
  Rate,
  RateFacts,
  TokenMix,
  UsageCost,
  WatchCandidate,
  WorkflowModel,
  WorkflowPrices,
  WorkflowSpec,
} from './types.js';

export const DEFAULT_HORIZON_DAYS = 45;
export const DEFAULT_STALE_AFTER_DAYS = 60;
/** With no lock and no `--since`, "released since" looks back this many days. */
export const DEFAULT_SINCE_DAYS = 90;
export const PRICE_LOCK_VERSION = 1;
/** At most this many cheaper models are listed per workflow model. */
const CHEAPER_LIMIT = 3;

// ---------------------------------------------------------------------------
// Formatting shared by engine messages and the CLI renderer
// ---------------------------------------------------------------------------

/** "$2.00", "$0.20", "$0.075": cents always shown, a third decimal only when needed. */
export function formatUsd(n: number): string {
  if (n >= 1 || n === 0) return `$${n.toFixed(2)}`;
  const three = n.toFixed(3);
  return `$${three.endsWith('0') ? n.toFixed(2) : three}`;
}

/** "$2.00 in / $10.00 out per MTok". */
export function formatRate(rate: Rate): string {
  return `${formatUsd(rate.inPerMTok)} in / ${formatUsd(rate.outPerMTok)} out per MTok`;
}

/** "3:1 input:output". */
export function formatMix(mix: TokenMix): string {
  return `${mix.in}:${mix.out} input:output`;
}

/** "0.38×", "2.00×". */
export function formatMultiple(n: number): string {
  return `${n.toFixed(2)}×`;
}

function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

// ---------------------------------------------------------------------------
// Grouping references into workflows
// ---------------------------------------------------------------------------

export interface WorkflowGroup {
  readonly name: string;
  readonly origin: 'config' | 'auto';
  readonly spec: WorkflowSpec;
  readonly refs: readonly ModelReference[];
  /** References consumed by a workflow that declares its `model` (not used for models). */
  readonly ignoredMentions: number;
}

export interface WorkflowGrouping {
  readonly mode: 'config' | 'auto';
  readonly groups: readonly WorkflowGroup[];
  /** References that joined no workflow. */
  readonly unassigned: number;
}

/** The full text of the line a reference sits on. */
function lineText(text: string, start: number): string {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const to = text.indexOf('\n', start);
  return text.slice(from, to === -1 ? text.length : to);
}

/**
 * Words that say "this is a model" without saying WHICH job: `model`, `MODEL_ID`,
 * `modelName`. An identifier made only of these names no workflow, otherwise every
 * `model="…"` keyword argument in a codebase would land in one workflow called
 * "model", which is grouping in name only.
 */
const GENERIC_WORDS = new Set(['model', 'models', 'id', 'ids', 'name']);

function namesAJob(identifier: string): boolean {
  const words = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_$-]+/)
    .filter((w) => w !== '');
  return words.some((w) => !GENERIC_WORDS.has(w));
}

/** `CLAUDE_CHAT_MODEL`: an all-caps environment-style token. */
const ENV_TOKEN = /(?<![\w$])[A-Z][A-Z0-9_]*(?![\w$])/g;
/** `chat_model =`, `"rankingModel":`, `fallback_model: str =`, `self.chat_model =`. */
const ASSIGNED_KEY = /(?<![\w$-])(["']?)([A-Za-z_$][\w$-]*)\1\s*(?::(?!:)|=(?![=>]))/g;

/**
 * The workflow name for an auto-detected reference: first an environment-style token
 * containing MODEL anywhere on the line, else an assigned variable or key containing
 * "model". Undefined when the line names no job.
 */
export function workflowNameOnLine(line: string): string | undefined {
  for (const m of line.matchAll(ENV_TOKEN)) {
    const token = m[0];
    if (token.includes('MODEL') && namesAJob(token)) return token;
  }
  for (const m of line.matchAll(ASSIGNED_KEY)) {
    const ident = m[2]!;
    if (/model/i.test(ident) && namesAJob(ident)) return ident;
  }
  return undefined;
}

/** Prose is documentation, not configuration: auto mode never builds a workflow from it. */
function isProse(ref: ModelReference): boolean {
  if (ref.context === 'agent-config') return false;
  return /\.(md|mdx|markdown|txt|rst)$/i.test(ref.file);
}

function hasSelector(spec: WorkflowSpec): boolean {
  return (spec.paths?.length ?? 0) > 0 || (spec.keys?.length ?? 0) > 0;
}

function specMatches(spec: WorkflowSpec, file: string, line: string): boolean {
  if (!hasSelector(spec)) return false; // a declared-only workflow claims no references
  const pathOk = !spec.paths?.length || spec.paths.some((g) => pathMatches(g, file));
  const keyOk = !spec.keys?.length || spec.keys.some((k) => line.includes(k));
  return pathOk && keyOk;
}

/**
 * Assign every model reference to at most one workflow.
 *
 * Configured: a reference joins the FIRST workflow, in declaration order, whose
 * `paths` and/or `keys` match (both must hold when both are given). Auto (no
 * workflows configured): it joins the workflow named after the identifier on its
 * line; a line that names no job leaves the reference unassigned.
 */
export function groupWorkflows(
  files: readonly InputFile[],
  catalog: Catalog,
  workflows?: Readonly<Record<string, WorkflowSpec>>,
): WorkflowGrouping {
  const refs = collectReferences(files, catalog);
  const textOf = new Map(files.map((f) => [f.path, f.text]));
  const line = (ref: ModelReference): string => lineText(textOf.get(ref.file) ?? '', ref.range.start);

  const configured = workflows ? Object.entries(workflows) : [];
  if (configured.length > 0) {
    const buckets = configured.map(([name, spec]) => ({ name, spec, refs: [] as ModelReference[], ignored: 0 }));
    let unassigned = 0;
    for (const ref of refs) {
      const text = line(ref);
      const bucket = buckets.find((b) => specMatches(b.spec, ref.file, text));
      if (!bucket) unassigned += 1;
      else if (bucket.spec.model !== undefined) bucket.ignored += 1;
      else bucket.refs.push(ref);
    }
    return {
      mode: 'config',
      groups: buckets.map((b) => ({
        name: b.name,
        origin: 'config',
        spec: b.spec,
        refs: b.refs,
        ignoredMentions: b.ignored,
      })),
      unassigned,
    };
  }

  const byName = new Map<string, ModelReference[]>();
  let unassigned = 0;
  for (const ref of refs) {
    const name = isProse(ref) ? undefined : workflowNameOnLine(line(ref));
    if (!name) {
      unassigned += 1;
      continue;
    }
    const list = byName.get(name) ?? [];
    list.push(ref);
    byName.set(name, list);
  }
  return {
    mode: 'auto',
    groups: [...byName.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, origin: 'auto', spec: {}, refs: byName.get(name)!, ignoredMentions: 0 })),
    unassigned,
  };
}

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

/** The page a rate was read from: `pricing.source`, else the entry's pricing source. */
function priceSource(entry: CatalogEntry): string | undefined {
  return (
    entry.pricing?.source ??
    entry.sources.find((s) => /pric/i.test(s)) ??
    entry.sources[0]
  );
}

/** Rate facts for a catalog entry on `today` at `mix`; undefined when it has no price. */
export function rateFacts(
  entry: CatalogEntry,
  today: string,
  mix: TokenMix = DEFAULT_MIX,
  staleAfterDays: number = DEFAULT_STALE_AFTER_DAYS,
): RateFacts | undefined {
  const pricing = entry.pricing;
  if (!pricing) return undefined;
  const rate = effectiveRate(pricing, today);
  const now = blendedRate(rate, mix);
  const durable: Rate = { inPerMTok: pricing.inPerMTok, outPerMTok: pricing.outPerMTok };
  const scheduled =
    rate.kind === 'time-bound' && rate.through
      ? {
          on: addDays(rate.through, 1),
          from: { inPerMTok: rate.inPerMTok, outPerMTok: rate.outPerMTok },
          to: durable,
          multiple: now > 0 ? round(blendedRate(durable, mix) / now, 2) : 0,
        }
      : undefined;
  const verifiedAt = pricing.verifiedAt ?? entry.verifiedAt;
  const source = priceSource(entry);
  return {
    rate,
    blended: round(now, 4),
    ...(scheduled ? { scheduled } : {}),
    ...(source ? { source } : {}),
    verifiedAt,
    verificationOld: isValidDate(verifiedAt) && daysBetween(verifiedAt, today) > staleAfterDays,
  };
}

/** A documented serving note (e.g. a per-profile price) for display. */
function servingNote(entry: CatalogEntry): string | undefined {
  const notes = [entry.platformNotes?.bedrock?.note, entry.platformNotes?.vertex?.note, entry.platformNotes?.azure?.note]
    .filter((n): n is string => typeof n === 'string' && n !== '');
  return notes.length > 0 ? notes.join(' ') : undefined;
}

/** Dollars per 30 days for measured usage at a rate. List rate; no caching, batch or discounts. */
export function costPer30Days(usage: MeasuredUsage, rate: Rate): number {
  const perPeriod = (usage.inTok * rate.inPerMTok + usage.outTok * rate.outPerMTok) / 1_000_000;
  return round(perPeriod * (30 / usage.days), 2);
}

/**
 * Up to 3 active catalogued models released on/after `since` (strictly after when
 * `strict`) whose blended rate at `mix` is below `blended`, cheapest first.
 */
export function cheaperModels(
  catalog: Catalog,
  blended: number,
  options: {
    readonly today: string;
    readonly mix: TokenMix;
    readonly since: string;
    readonly strict?: boolean;
    readonly exclude?: ReadonlySet<string>;
    readonly staleAfterDays?: number;
  },
): CheaperModel[] {
  const out: CheaperModel[] = [];
  for (const entry of catalog.models) {
    if (entry.status !== 'active' || !entry.pricing || !entry.released) continue;
    if (options.exclude?.has(entry.id)) continue;
    const isNew = options.strict ? entry.released > options.since : entry.released >= options.since;
    if (!isNew) continue;
    const price = rateFacts(entry, options.today, options.mix, options.staleAfterDays);
    if (!price || !(price.blended < blended) || !(blended > 0)) continue;
    out.push({
      id: entry.id,
      publisher: entry.publisher,
      released: entry.released,
      price,
      multiple: round(price.blended / blended, 2),
    });
  }
  return out
    .sort((a, b) => a.price.blended - b.price.blended || a.id.localeCompare(b.id))
    .slice(0, CHEAPER_LIMIT);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

interface ModelDraft {
  id: string;
  entry?: CatalogEntry;
  declared: boolean;
  floating?: string;
  locations: ModelLocation[];
}

/** Resolve a written model string: floating alias → its target, else ID/alias lookup. */
function resolve(raw: string, index: CatalogIndex): { entry?: CatalogEntry; floating?: string } {
  const fa = index.floatingFor(raw);
  if (fa) {
    const entry = index.entryFor(fa.currently);
    return entry ? { entry, floating: raw } : { floating: raw };
  }
  const entry = index.entryFor(raw);
  return entry ? { entry } : {};
}

function draftModels(group: WorkflowGroup, index: CatalogIndex): ModelDraft[] {
  const drafts = new Map<string, ModelDraft>();
  const add = (raw: string, declared: boolean, location?: ModelLocation): void => {
    const { entry, floating } = resolve(raw, index);
    const id = entry?.id ?? raw;
    const draft: ModelDraft = drafts.get(id) ?? {
      id,
      ...(entry ? { entry } : {}),
      declared,
      locations: [],
    };
    if (floating && !draft.floating) draft.floating = floating;
    if (location && !draft.locations.some((l) => l.file === location.file && l.line === location.line)) {
      draft.locations.push(location);
    }
    drafts.set(id, draft);
  };

  const declared = group.spec.model;
  if (declared !== undefined) {
    for (const raw of typeof declared === 'string' ? [declared] : declared) add(raw, true);
  } else {
    for (const ref of group.refs) add(ref.raw, false, { file: ref.file, line: ref.line, raw: ref.raw });
  }
  return [...drafts.values()];
}

/** Catalog IDs in `watch` lists that the catalog does not know. */
export function unknownWatchIds(
  workflows: Readonly<Record<string, WorkflowSpec>> | undefined,
  catalog: Catalog,
): { workflow: string; id: string }[] {
  const index = indexCatalog(catalog);
  const unknown: { workflow: string; id: string }[] = [];
  for (const [name, spec] of Object.entries(workflows ?? {})) {
    for (const id of spec.watch ?? []) {
      if (!index.entryFor(id)) unknown.push({ workflow: name, id });
    }
  }
  return unknown;
}

/**
 * Build the prices-by-workflow report. Pure: the same files, catalog and options
 * always give the same report.
 */
export function priceReport(
  files: readonly InputFile[],
  catalog: Catalog,
  options: PriceOptions,
): PriceReport {
  const index = indexCatalog(catalog);
  const today = options.today.slice(0, 10);
  const staleAfterDays = options.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const since = options.since ?? options.lock?.date ?? addDays(today, -DEFAULT_SINCE_DAYS);
  const sinceFrom: PriceReport['sinceFrom'] = options.since
    ? 'flag'
    : options.lock
      ? 'lock'
      : 'default';
  const grouping = groupWorkflows(files, catalog, options.workflows);
  const notes: string[] = [];

  for (const name of Object.keys(options.usage ?? {})) {
    if (!grouping.groups.some((g) => g.name === name)) {
      notes.push(`usage for "${name}" was ignored: there is no workflow by that name`);
    }
  }

  const workflows: WorkflowPrices[] = grouping.groups.map((group) => {
    const mix = group.spec.mix ?? DEFAULT_MIX;
    const drafts = draftModels(group, index);
    // The "cheaper since" list leaves out what the workflow already runs or watches:
    // both are shown in full elsewhere in the same workflow.
    const inWorkflow = new Set([
      ...drafts.map((d) => d.id),
      ...(group.spec.watch ?? []).flatMap((id) => index.entryFor(id)?.id ?? []),
    ]);

    const models: WorkflowModel[] = drafts.map((d) => {
      const e = d.entry;
      const price = e ? rateFacts(e, today, mix, staleAfterDays) : undefined;
      const note = e ? servingNote(e) : undefined;
      return {
        id: d.id,
        known: Boolean(e),
        ...(e ? { publisher: e.publisher } : {}),
        declared: d.declared,
        ...(d.floating ? { viaFloatingAlias: d.floating } : {}),
        locations: d.locations,
        ...(e ? { status: e.status } : {}),
        ...(e?.retiresAt ? { retiresAt: e.retiresAt } : {}),
        ...(e?.successor ? { successor: e.successor } : {}),
        ...(price ? { price } : {}),
        ...(note ? { note } : {}),
        cheaperSince: price
          ? cheaperModels(catalog, price.blended, { today, mix, since, exclude: inWorkflow, staleAfterDays })
          : [],
      };
    });

    const usageFromFile = options.usage?.[group.name];
    const usage = usageFromFile ?? group.spec.usage;
    const usageFrom: UsageCost['from'] = usageFromFile ? 'usage-file' : 'config';

    const watch: WatchCandidate[] = [];
    for (const id of group.spec.watch ?? []) {
      const entry = index.entryFor(id);
      if (!entry) {
        notes.push(`workflow "${group.name}": watch ID "${id}" is not in the catalog`);
        continue;
      }
      const price = rateFacts(entry, today, mix, staleAfterDays);
      const multiples: Record<string, number> = {};
      if (price) {
        for (const m of models) {
          if (m.price && m.price.blended > 0) multiples[m.id] = round(price.blended / m.price.blended, 2);
        }
      }
      const note = servingNote(entry);
      watch.push({
        id: entry.id,
        publisher: entry.publisher,
        status: entry.status,
        ...(entry.retiresAt ? { retiresAt: entry.retiresAt } : {}),
        ...(price ? { price } : {}),
        multiples,
        ...(usage && price ? { costPer30Days: costPer30Days(usage, price.rate) } : {}),
        ...(note ? { note } : {}),
      });
    }

    let cost: UsageCost | undefined;
    if (usage) {
      const only = models.length === 1 ? models[0] : undefined;
      if (only?.price) {
        const scheduled = only.price.scheduled;
        cost = {
          usage,
          from: usageFrom,
          now: costPer30Days(usage, only.price.rate),
          ...(scheduled
            ? { afterChange: { on: scheduled.on, dollars: costPer30Days(usage, scheduled.to) } }
            : {}),
        };
      } else {
        const note =
          models.length === 0
            ? 'no model was found for this workflow, so only the watch list is costed'
            : models.length > 1
              ? `this workflow uses ${models.length} models and measured usage cannot be split between them, so only the watch list is costed`
              : `${only!.id} has no catalogued rate, so only the watch list is costed`;
        cost = { usage, from: usageFrom, note };
      }
    }

    return {
      name: group.name,
      origin: group.origin,
      mix,
      models,
      watch,
      ...(cost ? { cost } : {}),
      ignoredMentions: group.ignoredMentions,
    };
  });

  return {
    asOf: today,
    dataVersion: catalog.version,
    cliVersion: options.cliVersion,
    filesScanned: files.length,
    mode: grouping.mode,
    since,
    sinceFrom,
    staleAfterDays,
    workflows,
    unassigned: grouping.unassigned,
    notes,
  };
}

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

/** What `marinate prices --update` writes: each workflow's models and rates today. */
export function buildPriceLock(report: PriceReport): PriceLock {
  const workflows: Record<string, PriceLockWorkflow> = {};
  for (const w of report.workflows) {
    workflows[w.name] = {
      origin: w.origin,
      models: w.models.map((m): PriceLockModel => ({
        id: m.id,
        known: m.known,
        ...(m.price
          ? {
              inPerMTok: m.price.rate.inPerMTok,
              outPerMTok: m.price.rate.outPerMTok,
              rateKind: m.price.rate.kind,
              ...(m.price.rate.through ? { timeBoundThrough: m.price.rate.through } : {}),
            }
          : {}),
      })),
    };
  }
  return { lockVersion: PRICE_LOCK_VERSION, date: report.asOf, dataVersion: report.dataVersion, workflows };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate a parsed lock file. Throws one error listing every problem. */
export function parsePriceLock(raw: unknown, where: string): PriceLock {
  const problems: string[] = [];
  if (!isRecord(raw)) throw new Error(`${where}: expected a JSON object`);
  if (raw['lockVersion'] !== PRICE_LOCK_VERSION) {
    problems.push(`"lockVersion" must be ${PRICE_LOCK_VERSION} (got ${JSON.stringify(raw['lockVersion'])})`);
  }
  if (!isValidDate(raw['date'])) problems.push('"date" must be a YYYY-MM-DD date');
  if (typeof raw['dataVersion'] !== 'string') problems.push('"dataVersion" must be a string');
  const wfs = raw['workflows'];
  if (!isRecord(wfs)) {
    problems.push('"workflows" must be an object');
  } else {
    for (const [name, w] of Object.entries(wfs)) {
      if (!isRecord(w) || !Array.isArray(w['models'])) {
        problems.push(`workflows.${name} must have a "models" array`);
        continue;
      }
      if (w['origin'] !== 'config' && w['origin'] !== 'auto') {
        problems.push(`workflows.${name}.origin must be "config" or "auto"`);
      }
      w['models'].forEach((m, i) => {
        const at = `workflows.${name}.models[${i}]`;
        if (!isRecord(m) || typeof m['id'] !== 'string' || typeof m['known'] !== 'boolean') {
          problems.push(`${at} needs a string "id" and a boolean "known"`);
          return;
        }
        for (const k of ['inPerMTok', 'outPerMTok'] as const) {
          if (m[k] !== undefined && typeof m[k] !== 'number') problems.push(`${at}.${k} must be a number`);
        }
        if (m['timeBoundThrough'] !== undefined && !isValidDate(m['timeBoundThrough'])) {
          problems.push(`${at}.timeBoundThrough must be a YYYY-MM-DD date`);
        }
      });
    }
  }
  if (problems.length > 0) throw new Error(`${where}: invalid lock file:\n  ${problems.join('\n  ')}`);
  return raw as unknown as PriceLock;
}

function lockedRate(m: PriceLockModel | undefined): Rate | undefined {
  return m && typeof m.inPerMTok === 'number' && typeof m.outPerMTok === 'number'
    ? { inPerMTok: m.inPerMTok, outPerMTok: m.outPerMTok }
    : undefined;
}

function sameRate(a: Rate, b: Rate): boolean {
  return Math.abs(a.inPerMTok - b.inPerMTok) < 1e-9 && Math.abs(a.outPerMTok - b.outPerMTok) < 1e-9;
}

function where(m: WorkflowModel): string {
  if (m.declared) return 'declared in config';
  const first = m.locations[0];
  if (!first) return 'no location';
  const more = m.locations.length > 1 ? ` and ${m.locations.length - 1} more` : '';
  return `${first.file}:${first.line}${more}`;
}

function sourcesOf(price: RateFacts | undefined): readonly string[] {
  return price?.source ? [price.source] : [];
}

/**
 * Compare today's report with a lock. Every change carries a rule id (`--explain`).
 *
 * A dated rate change FAILS the check once, before it happens: it is a change when
 * it falls inside the horizon and the lock has not recorded it while it was inside
 * the horizon. `--update` writes the end date with today's lock date, which
 * acknowledges it. Recording only the end date would not be enough: a lock written
 * four months ahead of a change would otherwise swallow the warning the change most
 * needs. An acknowledged change moves to `upcoming`, which is listed on every run
 * and never fails, so accepting the lock does not hide a rate that is about to move.
 */
export function diffPriceLock(
  report: PriceReport,
  lock: PriceLock,
  catalog: Catalog,
  options: { readonly horizonDays?: number } = {},
): PriceCheck {
  const horizonDays = options.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const today = report.asOf;
  const changes: PriceChange[] = [];
  const upcoming: PriceChange[] = [];
  const nowNames = new Set(report.workflows.map((w) => w.name));

  for (const w of report.workflows) {
    const locked = lock.workflows[w.name];
    const mixText = formatMix(w.mix);

    if (!locked) {
      const list = w.models.length
        ? w.models
            .map((m) => `${m.id} (${where(m)}${m.price ? `, ${formatRate(m.price.rate)}` : ''})`)
            .join('; ')
        : 'no model found yet';
      changes.push({
        rule: 'PW-WORKFLOW-ADDED',
        workflow: w.name,
        message: `Workflow "${w.name}" is new since the lock. It uses ${list}.`,
        sources: w.models.flatMap((m) => sourcesOf(m.price)),
      });
      continue;
    }

    const lockedById = new Map(locked.models.map((m) => [m.id, m]));
    const nowIds = new Set(w.models.map((m) => m.id));
    const added = w.models.filter((m) => !lockedById.has(m.id));
    const removed = locked.models.filter((m) => !nowIds.has(m.id));

    if (added.length > 0 || removed.length > 0) {
      const parts: string[] = [];
      if (added.length) parts.push(`added ${added.map((m) => `${m.id} (${where(m)})`).join(', ')}`);
      if (removed.length) parts.push(`removed ${removed.map((m) => m.id).join(', ')}`);
      let swap = '';
      let multiple: number | undefined;
      const oldRate = removed.length === 1 ? lockedRate(removed[0]) : undefined;
      const newModel = added.length === 1 ? added[0] : undefined;
      if (oldRate && newModel?.price) {
        const oldBlended = blendedRate(oldRate, w.mix);
        if (oldBlended > 0) {
          multiple = round(newModel.price.blended / oldBlended, 2);
          swap = ` ${newModel.id} lists at ${formatRate(newModel.price.rate)}: ${formatMultiple(multiple)} the blended rate ${removed[0]!.id} had in the lock, at ${mixText}.`;
        }
      }
      changes.push({
        rule: 'PW-MODEL-CHANGED',
        workflow: w.name,
        message: `Workflow "${w.name}" changed models: ${parts.join('; ')}.${swap}`,
        ...(multiple !== undefined ? { multiple } : {}),
        sources: added.flatMap((m) => sourcesOf(m.price)),
      });
    }

    for (const m of w.models) {
      const lm = lockedById.get(m.id);
      if (!lm) continue;
      const before = lockedRate(lm);
      const after = m.price?.rate;
      if (before && after && !sameRate(before, after)) {
        const oldBlended = blendedRate(before, w.mix);
        const multiple = oldBlended > 0 ? round(m.price!.blended / oldBlended, 2) : undefined;
        const kind = after.kind === 'time-bound' ? ` (a time-bound rate through ${after.through})` : '';
        changes.push({
          rule: 'PW-RATE-CHANGED',
          workflow: w.name,
          model: m.id,
          message:
            `${m.id} moved from ${formatRate(before)} to ${formatRate(after)}${kind}` +
            (multiple !== undefined ? `: ${formatMultiple(multiple)} the locked blended rate at ${mixText}.` : '.'),
          ...(multiple !== undefined ? { multiple } : {}),
          sources: sourcesOf(m.price),
          ...(m.price ? { verifiedAt: m.price.verifiedAt } : {}),
        });
      } else if (!before && after) {
        changes.push({
          rule: 'PW-RATE-CHANGED',
          workflow: w.name,
          model: m.id,
          message: `${m.id} had no catalogued rate in the lock and now lists at ${formatRate(after)}.`,
          sources: sourcesOf(m.price),
          ...(m.price ? { verifiedAt: m.price.verifiedAt } : {}),
        });
      } else if (before && !after) {
        changes.push({
          rule: 'PW-RATE-CHANGED',
          workflow: w.name,
          model: m.id,
          message: `${m.id} was locked at ${formatRate(before)} but has no catalogued rate in data ${report.dataVersion}.`,
          sources: [],
        });
      }
    }

    for (const m of w.models) {
      const s = m.price?.scheduled;
      const through = m.price?.rate.through;
      if (!s || !through) continue;
      const daysAway = daysBetween(today, s.on);
      if (daysAway > horizonDays) continue;
      const lm = lockedById.get(m.id);
      const acknowledged =
        lm?.timeBoundThrough === through && daysBetween(lock.date, s.on) <= horizonDays;
      (acknowledged ? upcoming : changes).push({
        rule: 'PW-RATE-SCHEDULED',
        workflow: w.name,
        model: m.id,
        message:
          `${m.id} is on a time-bound rate of ${formatRate(s.from)} through ${through}. ` +
          `From ${s.on} (in ${daysAway} day${daysAway === 1 ? '' : 's'}) it becomes ${formatRate(s.to)}: ` +
          `${formatMultiple(s.multiple)} today's blended rate at ${mixText}.`,
        multiple: s.multiple,
        sources: sourcesOf(m.price),
        ...(m.price ? { verifiedAt: m.price.verifiedAt } : {}),
      });
    }

    const known = new Set([...nowIds, ...w.watch.map((c) => c.id)]);
    for (const m of w.models) {
      if (!m.price) continue;
      const newer = cheaperModels(catalog, m.price.blended, {
        today,
        mix: w.mix,
        since: lock.date,
        strict: true,
        exclude: known,
        staleAfterDays: report.staleAfterDays,
      });
      for (const c of newer) {
        changes.push({
          rule: 'PW-CHEAPER-RELEASED',
          workflow: w.name,
          model: m.id,
          message:
            `${c.id} (${c.publisher}, released ${c.released}) lists at ${formatRate(c.price.rate)}: ` +
            `${formatMultiple(c.multiple)} ${m.id}'s blended rate at ${mixText}. List rate only, not a quality comparison.`,
          multiple: c.multiple,
          sources: sourcesOf(c.price),
          verifiedAt: c.price.verifiedAt,
        });
      }
    }
  }

  for (const [name, locked] of Object.entries(lock.workflows)) {
    if (nowNames.has(name)) continue;
    const list = locked.models.map((m) => m.id).join(', ') || 'no models';
    changes.push({
      rule: 'PW-WORKFLOW-REMOVED',
      workflow: name,
      message: `Workflow "${name}" is in the lock (${list}) but no longer exists: it left the config, or its model reference is gone from the code.`,
      sources: [],
    });
  }

  return {
    asOf: today,
    lockDate: lock.date,
    lockDataVersion: lock.dataVersion,
    dataVersion: report.dataVersion,
    horizonDays,
    changes,
    upcoming,
  };
}
