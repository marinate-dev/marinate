/**
 * @marinate-audit/engine — pure analysis core.
 *
 * Hard constraint: this package must never import `node:fs`, `node:process`,
 * `node:net`, or perform any IO. Everything it needs arrives as arguments and
 * everything it produces is returned. That is what keeps analysis deterministic
 * and testable, and it is what lets the same code later run in a browser
 * playground or an MCP server with no refactor (PLAN.md §11).
 */

export * from './types.js';
export { analyze, collectReferences } from './analyze.js';
export { detectReferences, detectAll, isWordLikeModelToken } from './detect.js';
export {
  indexCatalog,
  generationsBehind,
  priceContextFor,
  blendedRate,
  effectiveRate,
  DEFAULT_MIX,
  type CatalogIndex,
} from './catalog.js';
export {
  priceReport,
  groupWorkflows,
  workflowNameOnLine,
  rateFacts,
  cheaperModels,
  costPer30Days,
  unknownWatchIds,
  buildPriceLock,
  parsePriceLock,
  diffPriceLock,
  formatUsd,
  formatRate,
  formatMix,
  formatMultiple,
  DEFAULT_HORIZON_DAYS,
  DEFAULT_STALE_AFTER_DAYS,
  DEFAULT_SINCE_DAYS,
  PRICE_LOCK_VERSION,
  type WorkflowGroup,
  type WorkflowGrouping,
} from './prices.js';
export { isValidDate, addDays, daysBetween } from './dates.js';
export { pathMatches } from './glob.js';
export { findingKey } from './key.js';
export {
  assertValidCatalogFile,
  assertValidFloatingFile,
  validateCatalogEntry,
  validateFloatingAlias,
} from './validate.js';
export { RULE_INFO, explainRule } from './explain.js';

/** Engine version, reported for reproducibility. */
export const ENGINE_VERSION = '0.2.0';
