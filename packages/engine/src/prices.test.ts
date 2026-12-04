import { describe, expect, it } from 'vitest';
import { blendedRate, effectiveRate } from './catalog.js';
import {
  buildPriceLock,
  cheaperModels,
  costPer30Days,
  diffPriceLock,
  formatUsd,
  groupWorkflows,
  parsePriceLock,
  priceReport,
  workflowNameOnLine,
} from './prices.js';
import type {
  Catalog,
  CatalogEntry,
  InputFile,
  PriceLock,
  PriceOptions,
  Pricing,
  WorkflowSpec,
} from './types.js';

/**
 * Inline catalog: the behaviour is under test, not the state of the world. IDs are
 * shaped so the real publisher grammars detect them.
 */
function model(
  id: string,
  publisher: CatalogEntry['publisher'],
  released: string,
  pricing: Pricing | undefined,
  extra: Partial<CatalogEntry> = {},
): CatalogEntry {
  return {
    id,
    publisher,
    aliases: [],
    released,
    status: 'active',
    ...(pricing ? { pricing } : {}),
    sources: [`https://example.test/${publisher}/pricing`],
    verifiedAt: '2026-11-30',
    ...extra,
  };
}

const CATALOG: Catalog = {
  version: 'test-prices',
  models: [
    model('claude-sonnet-9', 'anthropic', '2026-01-10', { inPerMTok: 3, outPerMTok: 15, verifiedAt: '2026-12-01', source: 'https://example.test/anthropic/pricing' }),
    model('claude-haiku-9', 'anthropic', '2026-11-01', { inPerMTok: 1, outPerMTok: 5 }),
    model('gpt-9-luna', 'openai', '2026-11-20', { inPerMTok: 0.1, outPerMTok: 0.5 }),
    model('gpt-9-terra', 'openai', '2026-10-01', { inPerMTok: 2, outPerMTok: 8 }),
    model('gpt-9-old', 'openai', '2025-01-01', { inPerMTok: 0.05, outPerMTok: 0.2 }, {
      status: 'deprecated',
      retiresAt: '2027-01-14',
      successor: 'gpt-9-luna',
    }),
    model('gemini-9.0-flash', 'google', '2026-09-02', {
      inPerMTok: 1.5,
      outPerMTok: 7.5,
      timeBound: { inPerMTok: 0.75, outPerMTok: 3.75, through: '2026-12-31' },
    }),
    model('amazon.ergo-9.0', 'amazon', '2026-12-01', { inPerMTok: 1, outPerMTok: 3 }, {
      aliases: ['us.amazon.ergo-9.0'],
      platformNotes: { bedrock: { note: 'US profile lists higher.' } },
    }),
    model('grok-9', 'xai', '2026-11-25', { inPerMTok: 0.5, outPerMTok: 1 }, { verifiedAt: '2026-07-01' }),
  ],
  floatingAliases: [
    {
      alias: 'sonnet', publisher: 'anthropic', currently: 'claude-sonnet-9',
      sources: ['https://example.test/aliases'], verifiedAt: '2026-11-30',
    },
  ],
};

const TODAY = '2026-12-04';

const FILES: InputFile[] = [
  { path: 'api/chat.py', text: 'CHAT_MODEL = os.getenv("CHAT_MODEL", "claude-sonnet-9")\n' },
  { path: 'api/rank.py', text: 'ranking_model = "gpt-9-terra"\nresp = client.create(model="claude-haiku-9")\n' },
  { path: 'README.md', text: 'Set CHAT_MODEL to claude-sonnet-9 for chat.\n' },
  { path: 'api/summary.ts', text: 'const summaryModel: string = "gemini-9.0-flash";\n' },
];

function report(
  workflows?: Record<string, WorkflowSpec>,
  extra: Partial<PriceOptions> = {},
  files: readonly InputFile[] = FILES,
) {
  return priceReport(files, CATALOG, {
    today: TODAY,
    cliVersion: 'test',
    ...(workflows ? { workflows } : {}),
    ...extra,
  });
}

describe('effective and blended rates', () => {
  const pricing: Pricing = {
    inPerMTok: 1.5,
    outPerMTok: 7.5,
    timeBound: { inPerMTok: 0.75, outPerMTok: 3.75, through: '2026-12-31' },
  };

  it('uses the time-bound rate before and ON its through date', () => {
    expect(effectiveRate(pricing, '2026-12-04')).toEqual({ inPerMTok: 0.75, outPerMTok: 3.75, kind: 'time-bound', through: '2026-12-31' });
    expect(effectiveRate(pricing, '2026-12-31').kind).toBe('time-bound');
  });

  it('uses the durable rate the day after', () => {
    expect(effectiveRate(pricing, '2027-01-01')).toEqual({ inPerMTok: 1.5, outPerMTok: 7.5, kind: 'standard' });
  });

  it('accepts a full ISO timestamp as the date', () => {
    expect(effectiveRate(pricing, '2026-12-31T23:59:59.000Z').kind).toBe('time-bound');
  });

  it('blends at 3:1 by default and at any stated mix', () => {
    expect(blendedRate({ inPerMTok: 3, outPerMTok: 15 })).toBe(6);
    expect(blendedRate({ inPerMTok: 3, outPerMTok: 15 }, { in: 1, out: 1 })).toBe(9);
    expect(blendedRate({ inPerMTok: 3, outPerMTok: 15 }, { in: 10, out: 0 })).toBe(3);
  });
});

describe('workflowNameOnLine (auto-detection)', () => {
  it('prefers an environment-style token containing MODEL', () => {
    expect(workflowNameOnLine('chat_model = os.getenv("CLAUDE_CHAT_MODEL", "claude-x")')).toBe('CLAUDE_CHAT_MODEL');
  });

  it('falls back to an assigned variable or key containing "model"', () => {
    expect(workflowNameOnLine('ranking_model = "gpt-x"')).toBe('ranking_model');
    expect(workflowNameOnLine('  "rankingModel": "gpt-x",')).toBe('rankingModel');
    expect(workflowNameOnLine('    fallback_model: str = "gpt-x"')).toBe('fallback_model');
    expect(workflowNameOnLine('self.summary_model = "gpt-x"')).toBe('summary_model');
  });

  it('ignores names that only say "model"', () => {
    expect(workflowNameOnLine('client.create(model="gpt-x")')).toBeUndefined();
    expect(workflowNameOnLine('MODEL = "gpt-x"')).toBeUndefined();
    expect(workflowNameOnLine('{ "modelId": "gpt-x" }')).toBeUndefined();
    expect(workflowNameOnLine('x = "gpt-x"')).toBeUndefined();
  });
});

describe('groupWorkflows', () => {
  it('auto mode names workflows after the variable and skips prose', () => {
    const g = groupWorkflows(FILES, CATALOG);
    expect(g.mode).toBe('auto');
    expect(g.groups.map((x) => x.name)).toEqual(['CHAT_MODEL', 'ranking_model', 'summaryModel']);
    expect(g.groups.every((x) => x.origin === 'auto')).toBe(true);
    // README.md (prose) and `model="claude-haiku-9"` (generic name) join nothing.
    expect(g.unassigned).toBe(2);
  });

  it('config mode: a reference joins the FIRST matching workflow, in declaration order', () => {
    const g = groupWorkflows(FILES, CATALOG, {
      chat: { paths: ['api/chat.py'] },
      everything: { paths: ['api/**'] },
    });
    expect(g.mode).toBe('config');
    expect(g.groups[0]!.refs.map((r) => r.raw)).toEqual(['claude-sonnet-9']);
    expect(g.groups[1]!.refs.map((r) => r.raw)).toEqual(['gpt-9-terra', 'claude-haiku-9', 'gemini-9.0-flash']);
    expect(g.unassigned).toBe(1); // README.md
  });

  it('config mode: with paths AND keys, both must hold', () => {
    const g = groupWorkflows(FILES, CATALOG, {
      ranking: { paths: ['api/**'], keys: ['ranking_model'] },
      rest: { paths: ['api/rank.py'] },
    });
    expect(g.groups[0]!.refs.map((r) => r.raw)).toEqual(['gpt-9-terra']);
    expect(g.groups[1]!.refs.map((r) => r.raw)).toEqual(['claude-haiku-9']);
  });

  it('config mode: keys alone match anywhere; any one key is enough', () => {
    const g = groupWorkflows(FILES, CATALOG, { chat: { keys: ['nope', 'CHAT_MODEL'] } });
    // README.md mentions CHAT_MODEL too: keys alone cannot tell prose from code.
    expect(g.groups[0]!.refs.map((r) => r.file)).toEqual(['api/chat.py', 'README.md']);
  });

  it('a workflow with a declared model consumes its matches without using them', () => {
    const g = groupWorkflows(FILES, CATALOG, { chat: { paths: ['api/chat.py'], model: 'gpt-9-luna' } });
    expect(g.groups[0]!.refs).toEqual([]);
    expect(g.groups[0]!.ignoredMentions).toBe(1);
  });
});

describe('priceReport', () => {
  it('declared model replaces scanning', () => {
    const r = report({ chat: { paths: ['api/chat.py'], model: ['gpt-9-luna'] } });
    const chat = r.workflows[0]!;
    expect(chat.models.map((m) => [m.id, m.declared, m.locations.length])).toEqual([['gpt-9-luna', true, 0]]);
    expect(chat.ignoredMentions).toBe(1);
  });

  it('states rate, blended at the mix, source and price verification date', () => {
    const r = report({ chat: { paths: ['api/chat.py'], mix: { in: 1, out: 1 } } });
    const m = r.workflows[0]!.models[0]!;
    expect(m.id).toBe('claude-sonnet-9');
    expect(m.locations).toEqual([{ file: 'api/chat.py', line: 1, raw: 'claude-sonnet-9' }]);
    expect(r.workflows[0]!.mix).toEqual({ in: 1, out: 1 });
    expect(m.price).toMatchObject({
      rate: { inPerMTok: 3, outPerMTok: 15, kind: 'standard' },
      blended: 9,
      source: 'https://example.test/anthropic/pricing',
      verifiedAt: '2026-12-01',
      verificationOld: false,
    });
  });

  it('defaults to a 3:1 mix', () => {
    const r = report({ chat: { paths: ['api/chat.py'] } });
    expect(r.workflows[0]!.mix).toEqual({ in: 3, out: 1 });
    expect(r.workflows[0]!.models[0]!.price!.blended).toBe(6);
  });

  it('flags a price verified more than 60 days ago, falling back to the entry date', () => {
    const r = report({ x: { model: 'grok-9' } });
    expect(r.workflows[0]!.models[0]!.price).toMatchObject({ verifiedAt: '2026-07-01', verificationOld: true });
  });

  it('shows a time-bound rate and the dated change that follows it', () => {
    const r = report({ summary: { paths: ['api/summary.ts'] } });
    const p = r.workflows[0]!.models[0]!.price!;
    expect(p.rate).toEqual({ inPerMTok: 0.75, outPerMTok: 3.75, kind: 'time-bound', through: '2026-12-31' });
    expect(p.scheduled).toEqual({
      on: '2027-01-01',
      from: { inPerMTok: 0.75, outPerMTok: 3.75 },
      to: { inPerMTok: 1.5, outPerMTok: 7.5 },
      multiple: 2,
    });
  });

  it('resolves a floating alias to its current target', () => {
    const files = [{ path: 'cfg.json', text: '{ "chat_model": "sonnet" }' }];
    const r = report(undefined, {}, files);
    const m = r.workflows[0]!.models[0]!;
    expect([r.workflows[0]!.name, m.id, m.viaFloatingAlias]).toEqual(['chat_model', 'claude-sonnet-9', 'sonnet']);
  });

  it('keeps an uncatalogued model visible with no rate', () => {
    const files = [{ path: 'a.py', text: 'CHAT_MODEL = "claude-sonnet-99"' }];
    const m = report(undefined, {}, files).workflows[0]!.models[0]!;
    expect([m.id, m.known, m.price, m.cheaperSince]).toEqual(['claude-sonnet-99', false, undefined, []]);
  });

  it('compares each watch candidate with the current model, and carries its serving note', () => {
    const r = report({ chat: { paths: ['api/chat.py'], watch: ['amazon.ergo-9.0', 'gpt-9-luna'] } });
    const [ergo, luna] = r.workflows[0]!.watch;
    expect(ergo).toMatchObject({ id: 'amazon.ergo-9.0', multiples: { 'claude-sonnet-9': 0.25 }, note: 'US profile lists higher.' });
    expect(luna!.multiples).toEqual({ 'claude-sonnet-9': 0.03 });
    expect(ergo!.costPer30Days).toBeUndefined(); // no usage, no dollars
  });

  it('lists at most 3 cheaper active models released since the default date, cheapest first', () => {
    const r = report({ chat: { paths: ['api/chat.py'] } });
    expect(r.since).toBe('2026-09-05');
    expect(r.sinceFrom).toBe('default');
    const cheaper = r.workflows[0]!.models[0]!.cheaperSince;
    // gpt-9-old is cheaper but deprecated; gemini-9.0-flash was released before the date.
    expect(cheaper.map((c) => [c.id, c.multiple])).toEqual([
      ['gpt-9-luna', 0.03],
      ['grok-9', 0.1],
      ['amazon.ergo-9.0', 0.25],
    ]);
  });

  it('takes the "since" date from --since, else the lock date', () => {
    expect(report({ c: { model: 'claude-sonnet-9' } }, { since: '2026-11-21' }).workflows[0]!.models[0]!.cheaperSince.map((c) => c.id))
      .toEqual(['grok-9', 'amazon.ergo-9.0']);
    const lock: PriceLock = { lockVersion: 1, date: '2026-11-30', dataVersion: 'x', workflows: {} };
    const r = report({ c: { model: 'claude-sonnet-9' } }, { lock });
    expect([r.since, r.sinceFrom]).toEqual(['2026-11-30', 'lock']);
    expect(r.workflows[0]!.models[0]!.cheaperSince.map((c) => c.id)).toEqual(['amazon.ergo-9.0']);
  });

  it('never lists a model the workflow already uses or watches', () => {
    const r = report({ both: { model: ['claude-sonnet-9', 'gpt-9-luna'], watch: ['grok-9'] } });
    expect(r.workflows[0]!.models[0]!.cheaperSince.map((c) => c.id)).toEqual(['amazon.ergo-9.0', 'claude-haiku-9', 'gpt-9-terra']);
  });

  it('turns measured usage into dollars per 30 days: now, after the dated change, and per watch candidate', () => {
    const usage = { inTok: 10_000_000, outTok: 2_000_000, days: 10 };
    const r = report({
      chat: { paths: ['api/chat.py'], usage, watch: ['amazon.ergo-9.0'] },
      summary: { paths: ['api/summary.ts'], usage },
    });
    expect(r.workflows[0]!.cost).toEqual({ usage, from: 'config', now: 180 });
    expect(r.workflows[0]!.watch[0]!.costPer30Days).toBe(48);
    expect(r.workflows[1]!.cost).toEqual({ usage, from: 'config', now: 45, afterChange: { on: '2027-01-01', dollars: 90 } });
  });

  it('usage from the --usage file wins over the config', () => {
    const fromFile = { inTok: 1_000_000, outTok: 0, days: 30 };
    const r = report(
      { chat: { paths: ['api/chat.py'], usage: { inTok: 9, outTok: 9, days: 1 } } },
      { usage: { chat: fromFile, ghost: fromFile } },
    );
    expect(r.workflows[0]!.cost).toEqual({ usage: fromFile, from: 'usage-file', now: 3 });
    expect(r.notes).toEqual(['usage for "ghost" was ignored: there is no workflow by that name']);
  });

  it('will not split usage across several models', () => {
    const r = report({ both: { model: ['claude-sonnet-9', 'gpt-9-luna'], usage: { inTok: 1, outTok: 1, days: 1 } } });
    expect(r.workflows[0]!.cost!.now).toBeUndefined();
    expect(r.workflows[0]!.cost!.note).toMatch(/2 models/);
  });

  it('costPer30Days scales the measured window to 30 days', () => {
    expect(costPer30Days({ inTok: 3_000_000, outTok: 1_000_000, days: 60 }, { inPerMTok: 2, outPerMTok: 10 })).toBe(8);
  });

  it('a configured workflow that matches nothing still appears, with no models', () => {
    const r = report({ ghost: { paths: ['nowhere/**'] } });
    expect(r.workflows.map((w) => [w.name, w.models.length])).toEqual([['ghost', 0]]);
  });
});

describe('cheaperModels', () => {
  it('strict mode excludes models released on the date itself', () => {
    const base = { today: TODAY, mix: { in: 3, out: 1 } };
    expect(cheaperModels(CATALOG, 6, { ...base, since: '2026-12-01' }).map((c) => c.id)).toEqual(['amazon.ergo-9.0']);
    expect(cheaperModels(CATALOG, 6, { ...base, since: '2026-12-01', strict: true })).toEqual([]);
  });
});

describe('price lock', () => {
  const workflows = {
    chat: { paths: ['api/chat.py'] },
    summary: { paths: ['api/summary.ts'] },
  };

  it('records each workflow model with its effective rate and time-bound end date', () => {
    const lock = buildPriceLock(report(workflows));
    expect(lock).toEqual({
      lockVersion: 1,
      date: TODAY,
      dataVersion: 'test-prices',
      workflows: {
        chat: { origin: 'config', models: [{ id: 'claude-sonnet-9', known: true, inPerMTok: 3, outPerMTok: 15, rateKind: 'standard' }] },
        summary: {
          origin: 'config',
          models: [{ id: 'gemini-9.0-flash', known: true, inPerMTok: 0.75, outPerMTok: 3.75, rateKind: 'time-bound', timeBoundThrough: '2026-12-31' }],
        },
      },
    });
  });

  it('round-trips through JSON and validation', () => {
    const lock = buildPriceLock(report(workflows));
    expect(parsePriceLock(JSON.parse(JSON.stringify(lock)), 'lock.json')).toEqual(lock);
  });

  it('rejects a malformed lock with every problem listed', () => {
    expect(() => parsePriceLock({ lockVersion: 2, date: 'soon', workflows: [] }, 'lock.json')).toThrow(
      /lockVersion[\s\S]*date[\s\S]*dataVersion[\s\S]*workflows/,
    );
  });

  it('a fresh lock shows no changes', () => {
    const r = report(workflows);
    expect(diffPriceLock(r, buildPriceLock(r), CATALOG).changes).toEqual([]);
  });

  it('PW-RATE-CHANGED: old → new with the multiple at the workflow mix', () => {
    const lock: PriceLock = {
      lockVersion: 1, date: TODAY, dataVersion: 'old',
      workflows: { chat: { origin: 'config', models: [{ id: 'claude-sonnet-9', known: true, inPerMTok: 6, outPerMTok: 30, rateKind: 'standard' }] } },
    };
    const changes = diffPriceLock(report({ chat: workflows.chat }), lock, CATALOG).changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ rule: 'PW-RATE-CHANGED', workflow: 'chat', model: 'claude-sonnet-9', multiple: 0.5 });
    expect(changes[0]!.message).toContain('from $6.00 in / $30.00 out per MTok to $3.00 in / $15.00 out per MTok');
    expect(changes[0]!.message).toContain('3:1 input:output');
  });

  it('PW-RATE-CHANGED fires when a time-bound rate has ended', () => {
    const lock = buildPriceLock(report({ summary: workflows.summary }));
    const later = report({ summary: workflows.summary }, { today: '2027-01-02' });
    const changes = diffPriceLock(later, lock, CATALOG).changes;
    expect(changes.map((c) => [c.rule, c.multiple])).toEqual([['PW-RATE-CHANGED', 2]]);
  });

  it('PW-RATE-SCHEDULED alerts once: inside the horizon and not acknowledged while inside it', () => {
    const fresh = report({ summary: workflows.summary });
    // A lock written long before the change records the end date but must still warn
    // when the change comes within the horizon.
    const early: PriceLock = { ...buildPriceLock(fresh), date: '2026-10-01' };
    const first = diffPriceLock(fresh, early, CATALOG).changes.filter((c) => c.rule === 'PW-RATE-SCHEDULED');
    expect(first).toHaveLength(1);
    expect(first[0]!.message).toContain('From 2027-01-01 (in 28 days)');
    expect(first[0]!.multiple).toBe(2);
    // `--update` writes today's lock: acknowledged, no repeat.
    const accepted = diffPriceLock(fresh, buildPriceLock(fresh), CATALOG);
    expect(accepted.changes).toEqual([]);
    // Accepting it must not hide it: it stays listed, without failing, until it lands.
    expect(accepted.upcoming.map((c) => [c.rule, c.multiple])).toEqual([['PW-RATE-SCHEDULED', 2]]);
    expect(accepted.upcoming[0]!.message).toBe(first[0]!.message);
    // A change that still fails the check is not listed twice.
    expect(diffPriceLock(fresh, early, CATALOG).upcoming).toEqual([]);
  });

  it('upcoming is empty outside the horizon and once the dated change has happened', () => {
    const fresh = report({ summary: workflows.summary });
    const lock = buildPriceLock(fresh);
    expect(diffPriceLock(fresh, lock, CATALOG, { horizonDays: 20 }).upcoming).toEqual([]);
    const later = report({ summary: workflows.summary }, { today: '2027-01-02' });
    expect(diffPriceLock(later, lock, CATALOG).upcoming).toEqual([]);
  });

  it('PW-RATE-SCHEDULED alerts again for a NEW end date and stays quiet outside the horizon', () => {
    const fresh = report({ summary: workflows.summary });
    const lock = buildPriceLock(fresh);
    const moved: PriceLock = {
      ...lock,
      workflows: { summary: { origin: 'config', models: [{ ...lock.workflows['summary']!.models[0]!, timeBoundThrough: '2026-11-30' }] } },
    };
    expect(diffPriceLock(fresh, moved, CATALOG).changes.map((c) => c.rule)).toEqual(['PW-RATE-SCHEDULED']);
    expect(diffPriceLock(fresh, moved, CATALOG, { horizonDays: 20 }).changes).toEqual([]);
  });

  it('PW-MODEL-CHANGED: a swap states both sides and the multiple', () => {
    const lock: PriceLock = {
      lockVersion: 1, date: TODAY, dataVersion: 'old',
      workflows: { ranking: { origin: 'config', models: [{ id: 'claude-sonnet-9', known: true, inPerMTok: 3, outPerMTok: 15, rateKind: 'standard' }] } },
    };
    const r = report({ ranking: { paths: ['api/rank.py'], keys: ['ranking_model'] } });
    const changes = diffPriceLock(r, lock, CATALOG).changes;
    expect(changes.map((c) => c.rule)).toEqual(['PW-MODEL-CHANGED']);
    expect(changes[0]!.message).toContain('added gpt-9-terra (api/rank.py:1); removed claude-sonnet-9');
    expect(changes[0]!.multiple).toBe(0.58);
  });

  it('PW-WORKFLOW-ADDED and PW-WORKFLOW-REMOVED', () => {
    const lock: PriceLock = {
      lockVersion: 1, date: TODAY, dataVersion: 'old',
      workflows: { retired_job: { origin: 'auto', models: [{ id: 'gpt-9-terra', known: true }] } },
    };
    const changes = diffPriceLock(report({ chat: workflows.chat }), lock, CATALOG).changes;
    expect(changes.map((c) => [c.rule, c.workflow])).toEqual([
      ['PW-WORKFLOW-ADDED', 'chat'],
      ['PW-WORKFLOW-REMOVED', 'retired_job'],
    ]);
  });

  it('PW-CHEAPER-RELEASED: only models released AFTER the lock date, cheapest first', () => {
    const r = report({ chat: workflows.chat });
    const lock: PriceLock = { ...buildPriceLock(r), date: '2026-11-21' };
    const changes = diffPriceLock(r, lock, CATALOG).changes;
    expect(changes.map((c) => [c.rule, c.message.split(' ')[0]])).toEqual([
      ['PW-CHEAPER-RELEASED', 'grok-9'],
      ['PW-CHEAPER-RELEASED', 'amazon.ergo-9.0'],
    ]);
    expect(changes[0]!.message).toContain('List rate only, not a quality comparison.');
    // A model the workflow already watches is not news.
    const watching = report({ chat: { ...workflows.chat, watch: ['grok-9'] } });
    expect(diffPriceLock(watching, { ...buildPriceLock(watching), date: '2026-11-21' }, CATALOG).changes.map((c) => c.message.split(' ')[0]))
      .toEqual(['amazon.ergo-9.0']);
  });
});

describe('formatUsd', () => {
  it('shows cents, and a third decimal only when it matters', () => {
    expect([formatUsd(2), formatUsd(0.2), formatUsd(0.075), formatUsd(180)]).toEqual(['$2.00', '$0.20', '$0.075', '$180.00']);
  });
});
