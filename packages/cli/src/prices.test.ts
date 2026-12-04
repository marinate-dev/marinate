import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parsePriceLock } from '@marinate-audit/engine';
import type { Catalog } from '@marinate-audit/engine';
import { isExitError } from './errors.js';
import { lockPathFor, runPrices, type PricesCliOptions } from './prices.js';

/** A fixed catalog and date, so these tests never move with the shipped data. */
const CATALOG: Catalog = {
  version: 'cli-test',
  models: [
    {
      id: 'claude-sonnet-9', publisher: 'anthropic', aliases: [], released: '2026-01-10', status: 'active',
      pricing: { inPerMTok: 3, outPerMTok: 15, verifiedAt: '2026-12-01', source: 'https://example.test/pricing' },
      sources: ['https://example.test/models'], verifiedAt: '2026-12-01',
    },
    {
      id: 'gpt-9-luna', publisher: 'openai', aliases: [], released: '2026-11-20', status: 'active',
      pricing: { inPerMTok: 0.1, outPerMTok: 0.5 }, sources: ['https://example.test/openai/pricing'], verifiedAt: '2026-12-01',
    },
    {
      id: 'gemini-9.0-flash', publisher: 'google', aliases: [], released: '2026-01-01', status: 'active',
      pricing: { inPerMTok: 1.5, outPerMTok: 7.5, timeBound: { inPerMTok: 0.75, outPerMTok: 3.75, through: '2026-12-31' } },
      sources: ['https://example.test/google/pricing'], verifiedAt: '2026-12-01',
    },
  ],
  floatingAliases: [],
};

const dirs: string[] = [];
function tempDir(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'marinate-prices-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function run(root: string, options: Partial<PricesCliOptions> = {}, today = '2026-12-04') {
  let out = '';
  let err = '';
  let code: number;
  let message = '';
  try {
    code = runPrices(root, { mode: 'show', json: false, ...options }, {
      today,
      catalog: CATALOG,
      cliVersion: 'test',
      out: (s) => (out += s),
      err: (s) => (err += s),
    });
  } catch (error) {
    if (!isExitError(error)) throw error;
    code = error.exitCode;
    message = error.message;
  }
  return { code, out, err, message };
}

const APP = {
  'api/chat.py': 'CHAT_MODEL = os.getenv("CHAT_MODEL", "claude-sonnet-9")\n',
  'api/summary.py': 'SUMMARY_MODEL = "gemini-9.0-flash"\n',
};

describe('marinate prices (CLI)', () => {
  it('prints auto-detected workflows with rate, mix, source and the dated change', () => {
    const r = run(tempDir(APP));
    expect(r.code).toBe(0);
    expect(r.out).toContain('CHAT_MODEL · auto-detected');
    expect(r.out).toContain('$3.00 in / $15.00 out per MTok · blended $6.00 at 3:1 input:output');
    expect(r.out).toContain('source   https://example.test/pricing · price verified 2026-12-01');
    expect(r.out).toContain('$0.75 in / $3.75 out per MTok until 2026-12-31');
    expect(r.out).toContain('from 2027-01-01 the list rate becomes $1.50 in / $7.50 out per MTok: 2.00× today');
    expect(r.out).toContain('list rate only, not a quality comparison');
    expect(r.out).not.toMatch(/per 30 days/); // no usage, no dollars
  });

  it('--check with no lock exits 2 and says to run --update', () => {
    const r = run(tempDir(APP), { mode: 'check' });
    expect(r.code).toBe(2);
    expect(r.message).toMatch(/no price lock .*--update/);
  });

  it('--update writes a lock that round-trips; --check then exits 0', () => {
    const root = tempDir(APP);
    expect(run(root, { mode: 'update' }).code).toBe(0);
    const lockPath = join(root, 'marinate.prices.lock.json');
    const lock = parsePriceLock(JSON.parse(readFileSync(lockPath, 'utf8')), lockPath);
    expect(lock.date).toBe('2026-12-04');
    expect(lock.dataVersion).toBe('cli-test');
    expect(Object.keys(lock.workflows)).toEqual(['CHAT_MODEL', 'SUMMARY_MODEL']);
    expect(lock.workflows['SUMMARY_MODEL']!.models[0]).toMatchObject({ timeBoundThrough: '2026-12-31', rateKind: 'time-bound' });

    const check = run(root, { mode: 'check' });
    expect(check.code).toBe(0);
    expect(check.out).toContain('No changes since the lock.');
    // The accepted lock still shows the rate that doubles on 2027-01-01.
    expect(check.out).toContain('Coming up · already recorded in the lock, so it does not fail the check');
    expect(check.out).toContain('SUMMARY_MODEL · gemini-9.0-flash');
    expect(check.out).toContain('From 2027-01-01 (in 28 days) it becomes $1.50 in / $7.50 out per MTok');
    const asJson = JSON.parse(run(root, { mode: 'check', json: true }).out);
    expect(asJson.upcoming.map((c: { rule: string; model: string }) => [c.rule, c.model])).toEqual([
      ['PW-RATE-SCHEDULED', 'gemini-9.0-flash'],
    ]);
  });

  it('--check exits 1 when a workflow changes model, with the rule id', () => {
    const root = tempDir(APP);
    run(root, { mode: 'update' });
    writeFileSync(join(root, 'api/chat.py'), 'CHAT_MODEL = os.getenv("CHAT_MODEL", "gpt-9-luna")\n');
    const r = run(root, { mode: 'check' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('PW-MODEL-CHANGED');
    expect(r.out).toContain('added gpt-9-luna (api/chat.py:1); removed claude-sonnet-9');
    // `--update` acknowledges it.
    run(root, { mode: 'update' });
    expect(run(root, { mode: 'check' }).code).toBe(0);
  });

  it('--check exits 1 once the time-bound rate has ended', () => {
    const root = tempDir(APP);
    run(root, { mode: 'update' });
    const r = run(root, { mode: 'check' }, '2027-01-02');
    expect(r.code).toBe(1);
    expect(r.out).toContain('PW-RATE-CHANGED');
  });

  it('--json emits the structured report and the structured check', () => {
    const root = tempDir(APP);
    const shown = JSON.parse(run(root, { json: true }).out);
    expect(shown.workflows.map((w: { name: string }) => w.name)).toEqual(['CHAT_MODEL', 'SUMMARY_MODEL']);
    run(root, { mode: 'update' });
    const check = JSON.parse(run(root, { mode: 'check', json: true }).out);
    expect(check).toMatchObject({ lockDate: '2026-12-04', horizonDays: 45, changes: [] });
  });

  it('never scans its own lock file', () => {
    const root = tempDir(APP);
    const before = JSON.parse(run(root, { json: true }).out).unassigned;
    run(root, { mode: 'update' });
    expect(JSON.parse(run(root, { json: true }).out).unassigned).toBe(before);
  });

  it('--config outside the repo: the lock goes beside the config and nothing is written in the repo', () => {
    const repo = tempDir(APP);
    const outside = tempDir({
      'app.marinate.config.json': JSON.stringify({ workflows: { chat: { keys: ['CHAT_MODEL'], watch: ['gpt-9-luna'] } } }),
    });
    const configPath = join(outside, 'app.marinate.config.json');
    const r = run(repo, { mode: 'update', configPath });
    expect(r.code).toBe(0);
    expect(r.out).toContain('chat · from config');
    expect(existsSync(join(outside, 'app.marinate.prices.lock.json'))).toBe(true);
    expect(readdirSync(repo).sort()).toEqual(['api']);
    expect(run(repo, { mode: 'check', configPath }).code).toBe(0);
  });

  it('an unknown watch ID is a configuration error (exit 2) that names it', () => {
    const root = tempDir({ ...APP, 'marinate.config.json': JSON.stringify({ workflows: { chat: { keys: ['CHAT_MODEL'], watch: ['gpt-77'] } } }) });
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.message).toContain('watch ID "gpt-77"');
  });

  it('a badly shaped config is a configuration error (exit 2)', () => {
    const root = tempDir({ ...APP, 'marinate.config.json': JSON.stringify({ workflows: { chat: { paths: 'api' } } }) });
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.message).toMatch(/paths must be a non-empty array/);
  });

  it('a corrupt lock is a configuration error (exit 2)', () => {
    const root = tempDir({ ...APP, 'marinate.prices.lock.json': '{"lockVersion": 9}' });
    const r = run(root, { mode: 'check' });
    expect(r.code).toBe(2);
    expect(r.message).toMatch(/invalid lock file/);
  });

  it('--usage file: dollars labelled as list rate, and a bad file is exit 2', () => {
    const root = tempDir({
      ...APP,
      'usage.json': JSON.stringify({ CHAT_MODEL: { inTok: 10_000_000, outTok: 2_000_000, days: 10, asOf: '2026-12-01' } }),
      'bad-usage.json': JSON.stringify({ CHAT_MODEL: { inTok: 1 } }),
    });
    const r = run(root, { usagePath: join(root, 'usage.json') });
    expect(r.out).toContain('cost per 30 days at measured usage · at list rate, before caching, batch or discounts');
    expect(r.out).toContain('now (claude-sonnet-9)   $180.00');
    const bad = run(root, { usagePath: join(root, 'bad-usage.json') });
    expect(bad.code).toBe(2);
    expect(bad.message).toMatch(/outTok/);
  });

  it('names the lock after the config it sits beside', () => {
    expect(lockPathFor('/repo')).toBe(join('/repo', 'marinate.prices.lock.json'));
    expect(lockPathFor('/repo', '/cfg/app.marinate.config.json')).toBe(resolve('/cfg', 'app.marinate.prices.lock.json'));
    expect(lockPathFor('/repo', '/cfg/marinate.config.json')).toBe(resolve('/cfg', 'marinate.prices.lock.json'));
    expect(lockPathFor('/repo', '/cfg/team.json')).toBe(resolve('/cfg', 'team.prices.lock.json'));
  });
});
