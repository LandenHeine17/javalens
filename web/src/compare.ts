// The Compare tab's logic, without React: calls grouped into sorts, and how to describe them.
import type { CompareCall, CompareObject } from './types';

/** One sort: consecutive calls with the same comparator, from the same place. */
export interface SortRun {
  cls: string;
  caller?: string;
  line?: number;
  file?: string;
  via?: string;
  calls: CompareCall[];
}

const placeKey = (c: CompareCall) => [c.cls, c.caller, c.line, c.file, c.via].join('|');

export function groupSorts(calls: CompareCall[]): SortRun[] {
  const out: SortRun[] = [];
  let lastKey = '';
  for (const c of [...calls].sort((x, y) => x.n - y.n)) {
    const key = placeKey(c);
    if (key !== lastKey || out.length === 0) {
      out.push({ cls: c.cls, caller: c.caller, line: c.line, file: c.file, via: c.via, calls: [] });
      lastKey = key;
    }
    out[out.length - 1].calls.push(c);
  }
  return out;
}

export type Verdict = 'before' | 'tie' | 'after' | 'unknown';

/** What a result means for the order: negative = a goes first, 0 = a tie, positive = b goes first. */
export function verdict(r: number | undefined): Verdict {
  if (r === undefined) return 'unknown';
  return r < 0 ? 'before' : r > 0 ? 'after' : 'tie';
}

export function verdictCounts(calls: CompareCall[]): Record<Verdict, number> {
  const out: Record<Verdict, number> = { before: 0, tie: 0, after: 0, unknown: 0 };
  for (const c of calls) out[verdict(c.r)]++;
  return out;
}

/** "ArrayList.sort in testSort() line 48", or "your own sort, getGamesSortedBy() line 42 (Index.java)". */
export function sortLabel(s: SortRun): { what: string; where: string } {
  const file = s.file ? ` (${s.file.slice(s.file.lastIndexOf('/') + 1)})` : '';
  const where = s.caller ? `${s.caller}()${s.line ? ` line ${s.line}` : ''}${file}` : 'unknown place';
  return { what: s.via ?? 'your own code', where };
}

/** An object in one short line: its first few fields. */
export function summary(o: CompareObject | undefined, max = 3): string {
  if (!o) return 'null';
  if (o.fields.length === 1 && o.fields[0][0] === 'value') return o.fields[0][1]; // a String
  const parts = o.fields.slice(0, max).map(([n, v]) => `${n}=${v}`);
  return `${o.type} ${parts.join(', ')}${o.fields.length > max ? ', …' : ''}`;
}

/** The fields whose values differ between two objects of the same type (what decided the result, likely). */
export function differingFields(a: CompareObject | undefined, b: CompareObject | undefined): Set<string> {
  const out = new Set<string>();
  if (!a || !b || a.type !== b.type) return out;
  const bv = new Map(b.fields);
  for (const [n, v] of a.fields) if (bv.has(n) && bv.get(n) !== v) out.add(n);
  return out;
}
