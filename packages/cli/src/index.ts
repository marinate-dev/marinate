#!/usr/bin/env node
/**
 * marinate — CLI entry point.
 *
 * Dependency policy: this is a tool people run against private repositories, so the
 * runtime dependency tree stays intentionally tiny and reviewable. Argument parsing
 * uses Node's built-in `util.parseArgs` rather than a package (PLAN.md §2 privacy,
 * §4 supply chain). The only runtime dependency is our own engine.
 */

import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { analyze, ENGINE_VERSION, explainRule, isValidDate, RULE_INFO } from '@marinate-audit/engine';
import type { FailOn, InputFile, SuppressionRule } from '@marinate-audit/engine';
import { walk } from './walk.js';
import { readStaged } from './staged.js';
import { loadCatalog, loadRules } from './data.js';
import { loadConfig, expiredSuppressions } from './config.js';
import { renderReport, shouldFail } from './render.js';
import { showPrivacyNoticeOnce } from './banner.js';
import { fail, isExitError } from './errors.js';
import { matchesAny } from './ignore.js';
import { runPrices, type PricesMode } from './prices.js';

const CLI_VERSION = '0.2.0';

const FAIL_ON_VALUES: readonly FailOn[] = ['breaks', 'upgrade', 'behavior', 'stale', 'none'];

const HELP = `
  marinate ${CLI_VERSION} — find retired, stale, and upgrade-breaking AI model configs

  USAGE
    marinate check [path]        Scan a directory (default: current directory)
    marinate prices [path]       Show each workflow's model, its published rate, and
                                 what is about to change
    marinate prices --update     Record today's models and rates in the price lock
    marinate prices --check      Compare with the price lock; exit 1 if anything moved

  OPTIONS
    --fail-on <level>            check: breaks | upgrade | behavior | stale | none  (default: breaks)
    --staged                     check: scan the git index (for pre-commit hooks)
    --config <path>              Use this config file instead of <path>/marinate.config.json
    --usage <file.json>          prices: measured token usage per workflow (overrides config)
    --since <YYYY-MM-DD>         prices: list cheaper models released since this date
    --horizon <days>             prices --check: warn about dated rate changes this close (default: 45)
    --json                       Emit the machine-readable result on stdout
    --explain <RULE>             Print what a rule means (e.g. LC-STALE, PW-RATE-CHANGED) and exit
    -h, --help                   Show this help
    -v, --version                Show version

  CONFIG
    marinate.config.json at the repo root may set failOn, ignore globs,
    suppress[] (each suppression needs a reason) and workflows for \`prices\`.
    Command-line flags override it. The price lock sits beside the config:
    marinate.prices.lock.json, or <name>.prices.lock.json for --config <name>.config.json.

  PRICES
    Published list rates only, never a quality comparison. Every blended rate states
    its input:output mix (default 3:1). Dollar figures appear only for measured usage
    and are at list rate, before caching, batch or discounts.

  EXIT CODES
    0  no findings at or above the threshold (prices --check: nothing changed)
    1  findings at or above the threshold (prices --check: something changed)
    2  execution or configuration error (prices --check: no lock yet)

  PRIVACY
    Marinate analyzes source locally. It does not upload source code, prompts,
    file paths, credentials, model configurations, or scan results.
`;

interface CheckOptions {
  readonly failOn: FailOn;
  readonly json: boolean;
  readonly staged: boolean;
  readonly configPath: string;
}

function runCheck(path: string, cli: Partial<CheckOptions>): number {
  const root = resolve(path);
  const config = loadConfig(root, cli.configPath);

  // Precedence: CLI flag > config file > built-in default.
  const failOn: FailOn = cli.failOn ?? config.failOn ?? 'breaks';
  const json = cli.json ?? false;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  // Gather files (working tree or git index).
  let files: InputFile[];
  const warnings: string[] = [];
  if (cli.staged) {
    const staged = readStaged(root);
    files = staged.files;
    warnings.push(...staged.errors);
  } else {
    const walked = walk(root);
    files = walked.files;
    warnings.push(...walked.errors);
    if (walked.skippedLarge > 0) warnings.push(`skipped ${walked.skippedLarge} large/minified file(s)`);
  }

  // Apply config `ignore` globs.
  if (config.ignore && config.ignore.length > 0) {
    files = files.filter((f) => !matchesAny(config.ignore!, f.path));
  }

  const catalog = loadCatalog();
  const rules = loadRules();
  const suppress: SuppressionRule[] = [...(config.suppress ?? [])];

  const report = analyze(files, catalog, rules, { now, cliVersion: CLI_VERSION, suppress });

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    showPrivacyNoticeOnce((s) => process.stderr.write(s));
    process.stdout.write(renderReport(report, CLI_VERSION, ENGINE_VERSION));
    for (const w of warnings) process.stderr.write(`  note: ${w}\n`);
    for (const s of expiredSuppressions(config, today)) {
      process.stderr.write(`  warning: suppression for ${s.rule} expired ${s.expires} — it no longer hides anything\n`);
    }
  }

  return shouldFail(report, failOn) ? 1 : 0;
}

function main(argv: readonly string[]): number {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      'fail-on': { type: 'string' },
      staged: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      explain: { type: 'string' },
      config: { type: 'string' },
      usage: { type: 'string' },
      since: { type: 'string' },
      horizon: { type: 'string' },
      update: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  // --explain is a lookup, not a scan: print and exit.
  if (values.explain !== undefined) {
    const text = explainRule(values.explain);
    if (!text) fail(`unknown rule ${JSON.stringify(values.explain)}. Known rules: ${Object.keys(RULE_INFO).join(', ')}`);
    process.stdout.write(`\n${text}`);
    return 0;
  }

  if (values.help || positionals.length === 0) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  const [command, ...rest] = positionals;

  const failOnRaw = values['fail-on'];
  if (failOnRaw !== undefined && !FAIL_ON_VALUES.includes(failOnRaw as FailOn)) {
    fail(`invalid --fail-on value ${JSON.stringify(failOnRaw)}; expected one of: ${FAIL_ON_VALUES.join(', ')}`);
  }

  switch (command) {
    case 'check': {
      for (const flag of ['usage', 'since', 'horizon'] as const) {
        if (values[flag] !== undefined) fail(`--${flag} applies to \`marinate prices\`, not \`check\``);
      }
      if (values.update || values.check) fail('--update and --check apply to `marinate prices`, not `check`');
      if (values.config !== undefined && !existsSync(values.config)) fail(`config file not found: ${values.config}`);
      return runCheck(rest[0] ?? '.', {
        ...(failOnRaw !== undefined ? { failOn: failOnRaw as FailOn } : {}),
        json: values.json ?? false,
        staged: values.staged ?? false,
        ...(values.config !== undefined ? { configPath: values.config } : {}),
      });
    }
    case 'prices': {
      if (failOnRaw !== undefined || values.staged) {
        fail('--fail-on and --staged apply to `marinate check`; `prices --check` fails on any change');
      }
      if (values.update && values.check) fail('use either --update or --check, not both');
      if (values.since !== undefined && !isValidDate(values.since)) {
        fail(`invalid --since ${JSON.stringify(values.since)}; expected a YYYY-MM-DD date`);
      }
      let horizonDays: number | undefined;
      if (values.horizon !== undefined) {
        if (!/^\d+$/.test(values.horizon)) fail(`invalid --horizon ${JSON.stringify(values.horizon)}; expected a whole number of days`);
        horizonDays = Number(values.horizon);
      }
      if (horizonDays !== undefined && !values.check) fail('--horizon applies to `marinate prices --check`');
      const mode: PricesMode = values.update ? 'update' : values.check ? 'check' : 'show';
      const json = values.json ?? false;
      if (!json) showPrivacyNoticeOnce((s) => process.stderr.write(s));
      return runPrices(
        rest[0] ?? '.',
        {
          mode,
          json,
          ...(values.config !== undefined ? { configPath: values.config } : {}),
          ...(values.usage !== undefined ? { usagePath: values.usage } : {}),
          ...(values.since !== undefined ? { since: values.since } : {}),
          ...(horizonDays !== undefined ? { horizonDays } : {}),
        },
        {
          today: new Date().toISOString().slice(0, 10),
          catalog: loadCatalog(),
          cliVersion: CLI_VERSION,
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
        },
      );
    }
    default:
      fail(`unknown command ${JSON.stringify(command)}. Run \`marinate --help\`.`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (isExitError(error)) {
    process.stderr.write(`marinate: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    process.stderr.write(`marinate: unexpected error: ${String(error)}\n`);
    process.exitCode = 2;
  }
}
