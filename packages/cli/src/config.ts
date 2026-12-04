/**
 * marinate.config.json loading (PLAN.md §12).
 *
 * A repo can set defaults (fail threshold, ignore globs) and — importantly —
 * suppressions, so a team can accept one finding without disabling the whole check.
 * It can also name its workflows for `marinate prices`. Command-line flags always
 * override the file.
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isValidDate } from '@marinate-audit/engine';
import type { FailOn, MeasuredUsage, SuppressionRule, WorkflowSpec } from '@marinate-audit/engine';

export interface MarinateConfig {
  readonly failOn?: FailOn;
  readonly ignore?: readonly string[];
  readonly target?: string;
  readonly suppress?: readonly SuppressionRule[];
  readonly workflows?: Readonly<Record<string, WorkflowSpec>>;
}

const FAIL_ON_VALUES: readonly FailOn[] = ['breaks', 'upgrade', 'behavior', 'stale', 'none'];

const WORKFLOW_KEYS = new Set(['paths', 'keys', 'model', 'mix', 'watch', 'usage']);
const USAGE_KEYS = new Set(['inTok', 'outTok', 'days', 'asOf', 'source']);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s !== '');
}

/** Validate measured usage. `at` names it in the error, e.g. `workflows.chat.usage`. */
export function validateUsage(raw: unknown, at: string): MeasuredUsage {
  if (!isObject(raw)) throw new Error(`${at} must be an object with inTok, outTok and days`);
  for (const key of Object.keys(raw)) {
    if (!USAGE_KEYS.has(key)) throw new Error(`${at} has an unknown field "${key}" (allowed: ${[...USAGE_KEYS].join(', ')})`);
  }
  for (const key of ['inTok', 'outTok'] as const) {
    const v = raw[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new Error(`${at}.${key} must be a token count (a number, 0 or more)`);
    }
  }
  const days = raw['days'];
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
    throw new Error(`${at}.days must be the number of days the counts cover (more than 0)`);
  }
  if (raw['asOf'] !== undefined && !isValidDate(raw['asOf'])) {
    throw new Error(`${at}.asOf must be a YYYY-MM-DD date`);
  }
  if (raw['source'] !== undefined && typeof raw['source'] !== 'string') {
    throw new Error(`${at}.source must be a string`);
  }
  return raw as unknown as MeasuredUsage;
}

function validateWorkflow(raw: unknown, at: string): WorkflowSpec {
  if (!isObject(raw)) throw new Error(`${at} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!WORKFLOW_KEYS.has(key)) {
      throw new Error(`${at} has an unknown field "${key}" (allowed: ${[...WORKFLOW_KEYS].join(', ')})`);
    }
  }
  for (const key of ['paths', 'keys', 'watch'] as const) {
    if (raw[key] !== undefined && !isNonEmptyStringArray(raw[key])) {
      throw new Error(`${at}.${key} must be a non-empty array of non-empty strings`);
    }
  }
  const model = raw['model'];
  if (model !== undefined && !(typeof model === 'string' && model !== '') && !isNonEmptyStringArray(model)) {
    throw new Error(`${at}.model must be a model ID or a non-empty array of model IDs`);
  }
  if (raw['paths'] === undefined && raw['keys'] === undefined && model === undefined) {
    throw new Error(`${at} needs "paths", "keys" or "model" to say which model it runs`);
  }
  const mix = raw['mix'];
  if (mix !== undefined) {
    const ok =
      isObject(mix) &&
      Object.keys(mix).every((k) => k === 'in' || k === 'out') &&
      [mix['in'], mix['out']].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0) &&
      (mix['in'] as number) + (mix['out'] as number) > 0;
    if (!ok) throw new Error(`${at}.mix must be { "in": <number>, "out": <number> } with a positive total`);
  }
  if (raw['usage'] !== undefined) validateUsage(raw['usage'], `${at}.usage`);
  return raw as WorkflowSpec;
}

function validateConfig(raw: unknown, path: string): MarinateConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: expected a JSON object`);
  }
  const obj = raw as Record<string, unknown>;

  if (obj['failOn'] !== undefined && !FAIL_ON_VALUES.includes(obj['failOn'] as FailOn)) {
    throw new Error(`${path}: invalid "failOn" ${JSON.stringify(obj['failOn'])}`);
  }
  if (obj['ignore'] !== undefined && !Array.isArray(obj['ignore'])) {
    throw new Error(`${path}: "ignore" must be an array of globs`);
  }
  if (obj['suppress'] !== undefined) {
    if (!Array.isArray(obj['suppress'])) throw new Error(`${path}: "suppress" must be an array`);
    obj['suppress'].forEach((s, i) => {
      if (typeof s !== 'object' || s === null) throw new Error(`${path}: suppress[${i}] must be an object`);
      const sr = s as Record<string, unknown>;
      if (typeof sr['rule'] !== 'string') throw new Error(`${path}: suppress[${i}] needs a "rule"`);
      // A reason is required so suppressions carry accountability (PLAN §12).
      if (typeof sr['reason'] !== 'string' || sr['reason'] === '') {
        throw new Error(`${path}: suppress[${i}] (${String(sr['rule'])}) needs a non-empty "reason"`);
      }
    });
  }
  if (obj['workflows'] !== undefined) {
    const wfs = obj['workflows'];
    if (!isObject(wfs)) throw new Error(`${path}: "workflows" must be an object of name → workflow`);
    for (const [name, spec] of Object.entries(wfs)) {
      if (name.trim() === '') throw new Error(`${path}: a workflow name cannot be empty`);
      try {
        validateWorkflow(spec, `workflows.${JSON.stringify(name)}`);
      } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`);
      }
    }
  }
  return obj as MarinateConfig;
}

/** Parse and validate one config file. Throws (with the file name) on any problem. */
export function loadConfigFile(path: string): MarinateConfig {
  const name = basename(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${name}: not valid JSON (${String(error)})`);
  }
  return validateConfig(parsed, name);
}

/**
 * Load marinate.config.json from a repo root, or return {} if absent. With an
 * explicit `configPath` (`--config`), that file is used instead and must exist.
 */
export function loadConfig(root: string, configPath?: string): MarinateConfig {
  if (configPath !== undefined) {
    if (!existsSync(configPath)) throw new Error(`config file not found: ${configPath}`);
    return loadConfigFile(configPath);
  }
  const path = join(root, 'marinate.config.json');
  if (!existsSync(path)) return {};
  return loadConfigFile(path);
}

/** Read a `--usage` file: measured usage keyed by workflow name. */
export function loadUsageFile(path: string): Record<string, MeasuredUsage> {
  if (!existsSync(path)) throw new Error(`usage file not found: ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${basename(path)}: not valid JSON (${String(error)})`);
  }
  if (!isObject(parsed)) throw new Error(`${basename(path)}: expected an object of workflow name → usage`);
  const out: Record<string, MeasuredUsage> = {};
  for (const [name, usage] of Object.entries(parsed)) {
    out[name] = validateUsage(usage, `${basename(path)}: ${JSON.stringify(name)}`);
  }
  return out;
}

/** Warn about suppressions whose expiry has passed — they no longer hide anything. */
export function expiredSuppressions(config: MarinateConfig, today: string): SuppressionRule[] {
  return (config.suppress ?? []).filter(
    (s) => s.expires !== undefined && s.expires < today,
  );
}
