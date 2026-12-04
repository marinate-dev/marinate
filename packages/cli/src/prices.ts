/**
 * `marinate prices` — the CLI half. It reads the config, usage file and lock, walks
 * the files, hands everything to the pure engine, then prints or writes the result.
 * All comparison logic lives in the engine (`priceReport`, `diffPriceLock`).
 *
 * Where the lock lives: beside the config that defines the workflows. With
 * `--config path/x.marinate.config.json` it is `path/x.marinate.prices.lock.json`;
 * without `--config` it is `marinate.prices.lock.json` at the scan root, next to
 * `marinate.config.json`. Keeping it with the config is what lets a config (and its
 * lock) live outside the repository being scanned.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  buildPriceLock,
  diffPriceLock,
  parsePriceLock,
  priceReport,
  unknownWatchIds,
} from '@marinate-audit/engine';
import type { Catalog, InputFile, MeasuredUsage, PriceLock } from '@marinate-audit/engine';
import { loadConfig, loadUsageFile, type MarinateConfig } from './config.js';
import { fail } from './errors.js';
import { matchesAny } from './ignore.js';
import { renderPriceCheck, renderPrices } from './render-prices.js';
import { walk } from './walk.js';

export type PricesMode = 'show' | 'update' | 'check';

export interface PricesCliOptions {
  readonly mode: PricesMode;
  readonly json: boolean;
  readonly configPath?: string;
  readonly usagePath?: string;
  readonly since?: string;
  readonly horizonDays?: number;
}

export interface PricesDeps {
  /** YYYY-MM-DD. */
  readonly today: string;
  readonly catalog: Catalog;
  readonly cliVersion: string;
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

const LOCK_NAME = 'marinate.prices.lock.json';

/** Where the lock is read from and written to (see the module comment). */
export function lockPathFor(root: string, configPath?: string): string {
  if (configPath === undefined) return join(root, LOCK_NAME);
  const abs = resolve(configPath);
  const base = basename(abs);
  const name = base.endsWith('config.json')
    ? `${base.slice(0, -'config.json'.length)}prices.lock.json`
    : `${base.replace(/\.json$/i, '')}.prices.lock.json`;
  return join(dirname(abs), name);
}

/** Run a loader and turn any plain error into a configuration error (exit 2). */
function asConfigError<T>(load: () => T): T {
  try {
    return load();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function readLock(path: string): PriceLock | undefined {
  if (!existsSync(path)) return undefined;
  return asConfigError(() => {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`${path}: not valid JSON (${String(error)})`);
    }
    return parsePriceLock(raw, path);
  });
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

export function runPrices(path: string, options: PricesCliOptions, deps: PricesDeps): number {
  const root = resolve(path);
  if (!existsSync(root) || !statSync(root).isDirectory()) fail(`not a directory: ${path}`);

  const config: MarinateConfig = asConfigError(() => loadConfig(root, options.configPath));
  const unknown = unknownWatchIds(config.workflows, deps.catalog);
  if (unknown.length > 0) {
    const list = unknown.map((u) => `workflow "${u.workflow}": watch ID "${u.id}"`).join('; ');
    fail(`${list} ${unknown.length === 1 ? 'is' : 'are'} not in the catalog (data ${deps.catalog.version}). "watch" takes catalog model IDs.`);
  }
  const usage: Record<string, MeasuredUsage> | undefined = options.usagePath
    ? asConfigError(() => loadUsageFile(options.usagePath!))
    : undefined;

  const lockPath = lockPathFor(root, options.configPath);
  const lock = readLock(lockPath);
  if (options.mode === 'check' && !lock) {
    fail(`no price lock at ${lockPath}. Run \`marinate prices --update\` first to record today's rates.`);
  }

  const walked = walk(root);
  let files: InputFile[] = walked.files;
  if (config.ignore && config.ignore.length > 0) {
    files = files.filter((f) => !matchesAny(config.ignore!, f.path));
  }
  // The config is the declaration of the workflows, not a pin in the code.
  const configRel = toPosix(relative(root, options.configPath ? resolve(options.configPath) : join(root, 'marinate.config.json')));
  files = files.filter((f) => f.path !== configRel);

  const report = priceReport(files, deps.catalog, {
    today: deps.today,
    cliVersion: deps.cliVersion,
    ...(config.workflows ? { workflows: config.workflows } : {}),
    ...(usage ? { usage } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(lock ? { lock } : {}),
  });

  for (const e of walked.errors) deps.err(`  note: ${e}\n`);
  if (walked.skippedLarge > 0) deps.err(`  note: skipped ${walked.skippedLarge} large/minified file(s)\n`);

  switch (options.mode) {
    case 'show': {
      deps.out(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderPrices(report, deps.cliVersion));
      return 0;
    }
    case 'update': {
      const next = buildPriceLock(report);
      writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
      if (options.json) {
        deps.out(`${JSON.stringify(next, null, 2)}\n`);
      } else {
        deps.out(renderPrices(report, deps.cliVersion));
        const n = Object.keys(next.workflows).length;
        deps.out(
          `\n Lock written: ${lockPath} (${n} workflow${n === 1 ? '' : 's'}, ${next.date}, data ${next.dataVersion}).` +
            ' `marinate prices --check` compares against it.\n',
        );
      }
      return 0;
    }
    case 'check': {
      const check = diffPriceLock(report, lock!, deps.catalog, {
        ...(options.horizonDays !== undefined ? { horizonDays: options.horizonDays } : {}),
      });
      deps.out(options.json ? `${JSON.stringify(check, null, 2)}\n` : renderPriceCheck(check, lockPath));
      return check.changes.length > 0 ? 1 : 0;
    }
  }
}
