import { test } from 'node:test';
import assert from 'node:assert/strict';
import { differingFields, groupSorts, sortLabel, summary, verdict, verdictCounts } from '../src/compare.ts';
import type { CompareCall, CompareObject } from '../src/types.ts';

const call = (n: number, r: number | undefined, extra: Partial<CompareCall> = {}): CompareCall => ({
  n, cls: 'ByScore', a: 1, b: 2, r, caller: 'testSort', line: 48, via: 'ArrayList.sort', ...extra,
});

test('groupSorts splits calls into sorts by place, in call order', () => {
  const calls = [
    call(3, 1),
    call(1, -1),
    call(2, 0),
    call(4, -2, { caller: 'mySort', line: 12, via: undefined, file: 'db/Index.java' }),
    call(5, 1, { caller: 'mySort', line: 12, via: undefined, file: 'db/Index.java' }),
    call(6, 1), // the library sort again, later: a new sort
  ];
  const sorts = groupSorts(calls);
  assert.deepEqual(sorts.map((s) => s.calls.map((c) => c.n)), [[1, 2, 3], [4, 5], [6]]);
  assert.deepEqual(sortLabel(sorts[0]), { what: 'ArrayList.sort', where: 'testSort() line 48' });
  assert.deepEqual(sortLabel(sorts[1]), { what: 'your own code', where: 'mySort() line 12 (Index.java)' });
});

test('verdict reads the sign of the result', () => {
  assert.equal(verdict(-10), 'before');
  assert.equal(verdict(0), 'tie');
  assert.equal(verdict(3), 'after');
  assert.equal(verdict(undefined), 'unknown');
  assert.deepEqual(verdictCounts([call(1, -1), call(2, -5), call(3, 0), call(4, undefined)]), { before: 2, tie: 1, after: 0, unknown: 1 });
});

test('summary and differingFields describe the objects', () => {
  const a: CompareObject = { type: 'Game', fields: [['week', '1'], ['winnerPoints', '34'], ['loserPoints', '0'], ['day', '"Sun"']] };
  const b: CompareObject = { type: 'Game', fields: [['week', '1'], ['winnerPoints', '24'], ['loserPoints', '0'], ['day', '"Sat"']] };
  assert.equal(summary(a), 'Game week=1, winnerPoints=34, loserPoints=0, …');
  assert.equal(summary({ type: 'String', fields: [['value', '"ccc"']] }), '"ccc"');
  assert.equal(summary(undefined), 'null');
  assert.deepEqual([...differingFields(a, b)], ['winnerPoints', 'day']);
  assert.equal(differingFields(a, { type: 'Team', fields: [] }).size, 0);
});
