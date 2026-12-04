/** Minimal glob match for config `ignore` (same semantics as engine suppression paths). */
export function matchesAny(globs: readonly string[], file: string): boolean {
  for (const glob of globs) {
    const re = new RegExp(
      '^' +
        glob
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, ' ')
          .replace(/\*/g, '[^/]*')
          .replace(/ /g, '.*') +
        '$',
    );
    if (re.test(file)) return true;
  }
  return false;
}
