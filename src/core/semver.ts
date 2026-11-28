// Minimal semver range check for `engines.node` and `.nvmrc`. Supports: exact, x/*, >=,>,<=,<,=, ^, ~,
// hyphen ranges (a - b), spaces (AND) and || (OR). Pre-release tags are ignored.

type V = [number, number, number];

export function parseVersion(v: string): V | null {
  const m = /^\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(v);
  if (!m) return null;
  const n = (s?: string) => (s === undefined || s === 'x' || s === '*' ? 0 : Number(s));
  return [Number(m[1]), n(m[2]), n(m[3])];
}

function cmp(a: V, b: V): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** How many components were given ("22" -> 1, "22.1" -> 2). x/* count as missing. */
function precision(v: string): number {
  const parts = v.replace(/^\s*v/, '').split('.').filter((p) => p !== 'x' && p !== '*' && p !== '');
  return Math.min(3, parts.length);
}

function bump(v: V, prec: number): V {
  if (prec <= 1) return [v[0] + 1, 0, 0];
  if (prec === 2) return [v[0], v[1] + 1, 0];
  return [v[0], v[1], v[2] + 1];
}

function satisfiesComparator(ver: V, comp: string): boolean {
  comp = comp.trim();
  if (!comp || comp === '*' || comp === 'x') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comp);
  if (!m) return false;
  const op = m[1] ?? '';
  const target = parseVersion(m[2]);
  if (!target) return false;
  const prec = precision(m[2]);
  switch (op) {
    case '>=':
      return cmp(ver, target) >= 0;
    case '>':
      return prec < 3 ? cmp(ver, bump(target, prec)) >= 0 : cmp(ver, target) > 0;
    case '<=':
      return prec < 3 ? cmp(ver, bump(target, prec)) < 0 : cmp(ver, target) <= 0;
    case '<':
      return cmp(ver, target) < 0;
    case '^': {
      const upper: V = target[0] > 0 || prec === 1 ? [target[0] + 1, 0, 0] : target[1] > 0 || prec === 2 ? [0, target[1] + 1, 0] : [0, 0, target[2] + 1];
      return cmp(ver, target) >= 0 && cmp(ver, upper) < 0;
    }
    case '~': {
      const upper: V = prec <= 1 ? [target[0] + 1, 0, 0] : [target[0], target[1] + 1, 0];
      return cmp(ver, target) >= 0 && cmp(ver, upper) < 0;
    }
    default:
      // exact or partial ("22" means 22.x.x)
      return prec === 3 ? cmp(ver, target) === 0 : cmp(ver, target) >= 0 && cmp(ver, bump(target, prec)) < 0;
  }
}

export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  return range.split('||').some((alt) => {
    const hy = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(alt);
    if (hy) return satisfiesComparator(v, `>=${hy[1]}`) && satisfiesComparator(v, `<=${hy[2]}`);
    const parts = alt.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
    return parts.every((p) => satisfiesComparator(v, p));
  });
}

/** Interpret an .nvmrc body as a range, or null when it's an alias we can't check (lts/*, node, stable…). */
export function nvmrcToRange(body: string): string | null {
  const t = body.trim().split(/\s+/)[0] ?? '';
  if (!/^v?\d/.test(t)) return null;
  return t.replace(/^v/, '');
}
