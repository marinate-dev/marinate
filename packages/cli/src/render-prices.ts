/**
 * Terminal rendering for `marinate prices` and `marinate prices --check`.
 *
 * Wording rules (the same ones the check report follows): published list rates only;
 * the input:output mix sits next to every blended number; dollars appear only with
 * measured usage and always carry "at list rate, before caching, batch or
 * discounts"; every rate shows its source and the day its price was verified; any
 * list of alternatives says "list rate only, not a quality comparison".
 */

import { daysBetween, formatMix, formatMultiple, formatRate, formatUsd } from '@marinate-audit/engine';
import type {
  CheaperModel,
  PriceCheck,
  PriceChange,
  PriceReport,
  RateFacts,
  WatchCandidate,
  WorkflowModel,
  WorkflowPrices,
} from '@marinate-audit/engine';

const NOT_QUALITY = 'list rate only, not a quality comparison';
const LIST_RATE_DOLLARS = 'at list rate, before caching, batch or discounts';

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function tokens(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function locationText(m: WorkflowModel, ignoredMentions: number): string {
  if (m.declared) {
    const ignored =
      ignoredMentions > 0
        ? `; ${plural(ignoredMentions, 'scanned mention')} matched this workflow and ${ignoredMentions === 1 ? 'was' : 'were'} not used`
        : '';
    return `declared in config (the value lives outside the code${ignored})`;
  }
  const shown = m.locations.slice(0, 3).map((l) => `${l.file}:${l.line}${l.raw !== m.id ? ` ("${l.raw}")` : ''}`);
  const more = m.locations.length > 3 ? ` and ${m.locations.length - 3} more` : '';
  return `${shown.join(', ')}${more}`;
}

function statusText(m: { status?: string; retiresAt?: string; successor?: string }, today: string): string {
  if (m.status === 'deprecated') {
    const when = m.retiresAt
      ? m.retiresAt < today
        ? `, retirement date ${m.retiresAt} has passed`
        : `, retires ${m.retiresAt}`
      : '';
    return `deprecated${when}${m.successor ? ` · documented successor ${m.successor}` : ''}`;
  }
  if (m.status === 'retired') return `retired${m.successor ? ` · documented successor ${m.successor}` : ''}`;
  return m.status ?? 'unknown';
}

function rateLine(price: RateFacts, mix: WorkflowPrices['mix']): string {
  const until = price.rate.kind === 'time-bound' ? ` until ${price.rate.through}` : '';
  return `${formatRate(price.rate)}${until} · blended ${formatUsd(price.blended)} at ${formatMix(mix)}`;
}

function sourceLine(price: RateFacts, today: string, staleAfterDays: number): string {
  const src = price.source ?? 'no source recorded';
  let verified = `price verified ${price.verifiedAt}`;
  if (price.verificationOld) {
    const age = daysBetween(price.verifiedAt, today);
    verified += ` (${age} days ago, more than ${staleAfterDays}: re-check the page before relying on it)`;
  }
  return `${src} · ${verified}`;
}

function changeLine(price: RateFacts): string | undefined {
  const s = price.scheduled;
  if (!s) return undefined;
  return `from ${s.on} the list rate becomes ${formatRate(s.to)}: ${formatMultiple(s.multiple)} today's blended rate`;
}

function renderModel(lines: string[], m: WorkflowModel, w: WorkflowPrices, report: PriceReport): void {
  const head = m.known
    ? `${m.id} · ${m.publisher} · ${statusText(m, report.asOf)}`
    : `${m.id} · not in the catalog (data ${report.dataVersion}), so no rate is known`;
  lines.push(`   ${head}`);
  if (m.viaFloatingAlias) lines.push(`      alias    "${m.viaFloatingAlias}" is a floating alias that resolves to ${m.id} today`);
  lines.push(`      where    ${locationText(m, w.ignoredMentions)}`);
  if (m.price) {
    lines.push(`      rate     ${rateLine(m.price, w.mix)}`);
    const change = changeLine(m.price);
    if (change) lines.push(`      change   ${change}`);
    lines.push(`      source   ${sourceLine(m.price, report.asOf, report.staleAfterDays)}`);
  } else if (m.known) {
    lines.push('      rate     no published rate in the catalog');
  }
  if (m.note) lines.push(`      note     ${m.note}`);
}

function renderWatch(lines: string[], w: WorkflowPrices, report: PriceReport): void {
  if (w.watch.length === 0) return;
  lines.push(`   watch · ${NOT_QUALITY}`);
  const width = Math.max(...w.watch.map((c) => c.id.length));
  for (const c of w.watch) {
    lines.push(`      ${c.id.padEnd(width)}   ${watchSummary(c, w)}`);
    const pad = ' '.repeat(width + 9);
    if (c.status !== 'active') lines.push(`${pad}${statusText(c, report.asOf)}`);
    if (c.price) {
      const change = changeLine(c.price);
      if (change) lines.push(`${pad}${change}`);
      lines.push(`${pad}${sourceLine(c.price, report.asOf, report.staleAfterDays)}`);
    }
    if (c.note) lines.push(`${pad}note: ${c.note}`);
  }
}

function watchSummary(c: WatchCandidate, w: WorkflowPrices): string {
  if (!c.price) return 'no published rate in the catalog';
  const vs = Object.entries(c.multiples).map(([id, x]) => `${formatMultiple(x)} ${id}`);
  return `${rateLine(c.price, w.mix)}${vs.length ? ` · ${vs.join(' · ')}` : ''}`;
}

function renderCost(lines: string[], w: WorkflowPrices): void {
  const cost = w.cost;
  if (!cost) return;
  const u = cost.usage;
  const from = cost.from === 'usage-file' ? '--usage file' : 'config';
  const meta = [u.source, u.asOf ? `measured ${u.asOf}` : undefined, `from the ${from}`]
    .filter((s): s is string => Boolean(s))
    .join(', ');
  lines.push(`   cost per 30 days at measured usage · ${LIST_RATE_DOLLARS}`);
  lines.push(`      usage    ${tokens(u.inTok)} input / ${tokens(u.outTok)} output tokens over ${plural(u.days, 'day')} (${meta})`);
  const rows: [string, string][] = [];
  const model = w.models.length === 1 ? w.models[0]!.id : undefined;
  if (cost.now !== undefined) rows.push([`now (${model})`, formatUsd(cost.now)]);
  if (cost.afterChange) rows.push([`from ${cost.afterChange.on}`, formatUsd(cost.afterChange.dollars)]);
  for (const c of w.watch) {
    if (c.costPer30Days !== undefined) rows.push([c.id, formatUsd(c.costPer30Days)]);
  }
  const width = Math.max(0, ...rows.map(([k]) => k.length));
  for (const [k, v] of rows) lines.push(`      ${k.padEnd(width)}   ${v}`);
  if (cost.note) lines.push(`      ${cost.note}`);
}

function renderCheaper(lines: string[], w: WorkflowPrices, report: PriceReport): void {
  // One line per candidate, even when it undercuts several of the workflow's models.
  const byId = new Map<string, { c: CheaperModel; vs: string[] }>();
  for (const m of w.models) {
    for (const c of m.cheaperSince) {
      const row = byId.get(c.id) ?? { c, vs: [] };
      row.vs.push(`${formatMultiple(c.multiple)} ${m.id}`);
      byId.set(c.id, row);
    }
  }
  if (byId.size === 0) return;
  const sinceWhy =
    report.sinceFrom === 'lock' ? 'the lock date' : report.sinceFrom === 'flag' ? '--since' : 'the last 90 days';
  lines.push(`   released since ${report.since} (${sinceWhy}) with a lower list rate · ${NOT_QUALITY}`);
  const rows = [...byId.values()].sort((a, b) => a.c.price.blended - b.c.price.blended || a.c.id.localeCompare(b.c.id));
  for (const { c, vs } of rows) {
    lines.push(`      ${c.id} (${c.publisher}, released ${c.released})`);
    lines.push(`         ${rateLine(c.price, w.mix)} · ${vs.join(' · ')}`);
    const change = changeLine(c.price);
    if (change) lines.push(`         ${change}`);
  }
}

function renderWorkflow(lines: string[], w: WorkflowPrices, report: PriceReport): void {
  const origin = w.origin === 'auto' ? 'auto-detected from the variable name on the line' : 'from config';
  lines.push(` ${w.name} · ${origin}`);
  if (w.models.length === 0) {
    lines.push(
      w.ignoredMentions > 0
        ? '   no model declared'
        : "   no model reference matched this workflow's paths or keys",
    );
  }
  for (const m of w.models) renderModel(lines, m, w, report);
  renderWatch(lines, w, report);
  renderCost(lines, w);
  renderCheaper(lines, w, report);
  lines.push('');
}

export function renderPrices(report: PriceReport, cliVersion: string): string {
  const lines: string[] = [];
  lines.push(
    `🥩 marinate prices — ${plural(report.workflows.length, 'workflow')} · ${report.filesScanned} files · rates in effect ${report.asOf}` +
      `        data ${report.dataVersion} · cli ${cliVersion}`,
  );
  lines.push('   Published list rates in USD per million tokens (MTok). Each blended rate states its input:output mix.');
  lines.push('');

  if (report.workflows.length === 0) {
    lines.push(
      report.mode === 'auto'
        ? '   No workflows found. Auto-detection names a workflow after a variable such as CHAT_MODEL or'
        : '   No workflows configured.',
    );
    if (report.mode === 'auto') {
      lines.push('   ranking_model on the same line as the model ID. Name yours under "workflows" in marinate.config.json.');
    }
    lines.push('');
  }
  for (const w of report.workflows) renderWorkflow(lines, w, report);

  if (report.unassigned > 0) {
    lines.push(
      ` ${plural(report.unassigned, 'other model mention')} ${report.unassigned === 1 ? 'is' : 'are'} not assigned to a workflow.` +
        ' Name the jobs you care about under "workflows" in marinate.config.json.',
    );
  }
  if (report.mode === 'auto' && report.workflows.length > 0) {
    lines.push(' Workflows were auto-detected from variable names. Set "workflows" in marinate.config.json to name them yourself.');
  }
  for (const note of report.notes) lines.push(` note: ${note}`);
  return lines.join('\n') + '\n';
}

const RULE_MARK: Record<PriceChange['rule'], string> = {
  'PW-RATE-CHANGED': '▲',
  'PW-RATE-SCHEDULED': '▲',
  'PW-MODEL-CHANGED': '●',
  'PW-WORKFLOW-ADDED': '●',
  'PW-WORKFLOW-REMOVED': '●',
  'PW-CHEAPER-RELEASED': '●',
};

export function renderPriceCheck(check: PriceCheck, lockPath: string): string {
  const lines: string[] = [];
  lines.push(
    `🥩 marinate prices --check — lock ${check.lockDate} (data ${check.lockDataVersion}) vs ${check.asOf} (data ${check.dataVersion}) · horizon ${check.horizonDays} days`,
  );
  lines.push(`   lock: ${lockPath}`);
  lines.push('');
  if (check.changes.length === 0) {
    lines.push(' No changes since the lock.');
    renderUpcoming(lines, check);
    return lines.join('\n') + '\n';
  }
  const width = Math.max(...check.changes.map((c) => c.rule.length));
  for (const c of check.changes) {
    const subject = c.model ? `${c.workflow} · ${c.model}` : c.workflow;
    lines.push(` ${RULE_MARK[c.rule]} ${c.rule.padEnd(width)}   ${subject}`);
    lines.push(`      ${c.message}`);
    if (c.sources.length > 0) {
      lines.push(`      source: ${c.sources[0]}${c.verifiedAt ? ` · price verified ${c.verifiedAt}` : ''}`);
    }
    lines.push('');
  }
  lines.push(
    ` ${plural(check.changes.length, 'change')} since the lock. Run \`marinate prices --update\` to accept ${check.changes.length === 1 ? 'it' : 'them'};` +
      ' `marinate --explain <RULE>` says what each rule means.',
  );
  renderUpcoming(lines, check);
  return lines.join('\n') + '\n';
}

/** Dated changes the lock already records: shown on every run, never a failure. */
function renderUpcoming(lines: string[], check: PriceCheck): void {
  if (check.upcoming.length === 0) return;
  lines.push('');
  lines.push(' Coming up · already recorded in the lock, so it does not fail the check');
  for (const c of check.upcoming) {
    lines.push(`   ${c.model ? `${c.workflow} · ${c.model}` : c.workflow}`);
    lines.push(`      ${c.message}`);
    if (c.sources.length > 0) {
      lines.push(`      source: ${c.sources[0]}${c.verifiedAt ? ` · price verified ${c.verifiedAt}` : ''}`);
    }
  }
}
