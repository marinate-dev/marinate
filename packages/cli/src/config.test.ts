import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, expiredSuppressions } from './config.js';

const dirs: string[] = [];
function repoWith(config: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'marinate-cfg-'));
  dirs.push(root);
  if (config !== null) writeFileSync(join(root, 'marinate.config.json'), config);
  return root;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('returns {} when no config file exists', () => {
    expect(loadConfig(repoWith(null))).toEqual({});
  });

  it('loads failOn, ignore, and suppress', () => {
    const cfg = loadConfig(
      repoWith('{"failOn":"stale","ignore":["dist/**"],"suppress":[{"rule":"LC-STALE","reason":"ok"}]}'),
    );
    expect(cfg.failOn).toBe('stale');
    expect(cfg.ignore).toEqual(['dist/**']);
    expect(cfg.suppress).toHaveLength(1);
  });

  it('rejects a suppression with no reason (accountability)', () => {
    expect(() => loadConfig(repoWith('{"suppress":[{"rule":"LC-STALE"}]}'))).toThrow(/reason/);
  });

  it('rejects an invalid failOn', () => {
    expect(() => loadConfig(repoWith('{"failOn":"whenever"}'))).toThrow(/failOn/);
  });

  it('rejects non-JSON', () => {
    expect(() => loadConfig(repoWith('{ not json'))).toThrow(/not valid JSON/);
  });

  it('loads workflows', () => {
    const cfg = loadConfig(
      repoWith(
        JSON.stringify({
          workflows: {
            chat: { paths: ['api/chat/**'], keys: ['CHAT_MODEL'], mix: { in: 4, out: 1 }, watch: ['gpt-6-luna'] },
            ranking: { model: 'claude-haiku-5-5', usage: { inTok: 1000, outTok: 10, days: 7, asOf: '2026-12-01', source: 'dashboard' } },
          },
        }),
      ),
    );
    expect(Object.keys(cfg.workflows!)).toEqual(['chat', 'ranking']);
    expect(cfg.workflows!['ranking']!.model).toBe('claude-haiku-5-5');
  });

  it('rejects badly shaped workflows, naming the field', () => {
    const bad: [unknown, RegExp][] = [
      [[], /"workflows" must be an object/],
      [{ chat: 'claude-x' }, /workflows\."chat" must be an object/],
      [{ chat: {} }, /needs "paths", "keys" or "model"/],
      [{ chat: { path: ['a'] } }, /unknown field "path"/],
      [{ chat: { paths: 'api/**' } }, /paths must be a non-empty array/],
      [{ chat: { keys: [] } }, /keys must be a non-empty array/],
      [{ chat: { model: 7 } }, /model must be a model ID/],
      [{ chat: { model: 'x', mix: { in: 3 } } }, /mix must be/],
      [{ chat: { model: 'x', mix: { in: 0, out: 0 } } }, /positive total/],
      [{ chat: { model: 'x', watch: [1] } }, /watch must be/],
      [{ chat: { model: 'x', usage: { inTok: 1, outTok: 1 } } }, /usage\.days/],
      [{ chat: { model: 'x', usage: { inTok: -1, outTok: 1, days: 1 } } }, /usage\.inTok/],
      [{ chat: { model: 'x', usage: { inTok: 1, outTok: 1, days: 1, asOf: 'today' } } }, /usage\.asOf/],
    ];
    for (const [workflows, message] of bad) {
      expect(() => loadConfig(repoWith(JSON.stringify({ workflows })))).toThrow(message);
    }
  });

  it('loads an explicit --config path, and refuses a missing one', () => {
    const elsewhere = repoWith('{"failOn":"stale"}');
    const scanned = repoWith(null);
    expect(loadConfig(scanned, join(elsewhere, 'marinate.config.json')).failOn).toBe('stale');
    expect(() => loadConfig(scanned, join(elsewhere, 'nope.json'))).toThrow(/config file not found/);
  });
});

describe('expiredSuppressions', () => {
  it('flags suppressions whose expiry has passed', () => {
    const cfg = {
      suppress: [
        { rule: 'A', reason: 'x', expires: '2026-01-01' },
        { rule: 'B', reason: 'y', expires: '2027-01-01' },
        { rule: 'C', reason: 'z' },
      ],
    };
    const expired = expiredSuppressions(cfg, '2026-07-24');
    expect(expired.map((s) => s.rule)).toEqual(['A']);
  });
});
