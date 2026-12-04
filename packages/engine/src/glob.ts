/**
 * Minimal path glob shared by suppressions and workflow `paths`: `**` matches across
 * separators, `*` within one segment, everything else is literal.
 */
export function pathMatches(glob: string | undefined, file: string): boolean {
  if (!glob) return true;
  // Single pass with an ordered alternation so `**` is consumed before `*`. The
  // previous version chained four .replace() calls and used a literal NUL byte as
  // the `**` placeholder to stop the two star rules colliding. That worked, but it
  // put a 0x00 in the source — which makes `file` report this module as binary data
  // and makes BSD grep silently return NO MATCH instead of an error. A core file
  // that cannot be searched is a real hazard: it cost two wrong conclusions about
  // whether the price-context code was wired up at all. No sentinel, no problem.
  const re = new RegExp(
    '^' +
      glob.replace(/\*\*|\*|[.+^${}()|[\]\\]/g, (m) =>
        m === '**' ? '.*' : m === '*' ? '[^/]*' : `\\${m}`,
      ) +
      '$',
  );
  return re.test(file);
}
