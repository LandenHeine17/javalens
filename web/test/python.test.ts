// Python programs: real traces from pytrace.py, and the source reading that differs from Java's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expandTrace, fillLinkTypes } from '../src/trace.ts';
import { buildCallTree, handlerKind, indexVariableNames, parseVary, stepChanges } from '../src/analysis.ts';
import { analyzeRun, candidateArrays, withSameInput } from '../src/algoAnalysis.ts';
import { gridRows } from '../src/grid.ts';
import { forAnalysis } from '../src/lang.ts';
import { ancestry, classTree, holdings, replaces, runningIndex, runningMethod } from '../src/classes.ts';
import { findTests, hasMain, pickTarget, targetFields } from '../src/runTarget.ts';
import type { ClassInfo, HeapObj, Step } from '../src/types.ts';

function recorded(name: string): { steps: Step[]; classes: ClassInfo[] } {
  const data = JSON.parse(readFileSync(new URL(`./traces/python/${name}.json`, import.meta.url), 'utf8'));
  const steps = expandTrace(data.steps);
  fillLinkTypes(steps);
  return { steps, classes: data.classes };
}
const objects = (steps: Step[]) => steps.flatMap((s) => Object.values(s.heap)) as HeapObj[];

test('an empty next, left or right gets the node type, so lists and trees are recognized', () => {
  for (const name of ['LinkedList', 'BinaryTree']) {
    for (const o of objects(recorded(name).steps)) {
      if (o.kind !== 'object') continue;
      for (const f of o.fields) if (f.name !== 'value') assert.equal(f.type, 'Node', `${name}: ${f.name}`);
      for (const f of o.fields) assert.ok(!('owner' in f));
    }
  }
});

test('a list of lists is a grid, unless the same row is in it twice', () => {
  const grids = (name: string) => {
    const last = recorded(name).steps.at(-1)!;
    return Object.fromEntries(last.stack[0].locals.filter((l) => l.v.k === 'r').map((l) => [l.name, gridRows(last.heap, (l.v as { id: number }).id)?.length ?? null]));
  };
  assert.equal(grids('GridPaths').paths, 3);
  const refs = grids('References');
  assert.equal(refs.grid, null); // [[0] * 3] * 2
  assert.equal(refs.fixed, 2);
});

test('generators pause and carry on instead of ending', () => {
  const { steps } = recorded('Generators');
  const said = steps.flatMap((s, i) => stepChanges(steps[i - 1], s));
  assert.ok(said.includes('countdown() yielded 3'));
  assert.ok(said.includes('countdown() carries on after its yield'));
  assert.equal(said.filter((x) => x.startsWith('call countdown')).length, 1);
  const calls = [...buildCallTree(steps).nodes.values()].filter((n) => n.method === 'countdown');
  assert.equal(calls.length, 1);
  assert.equal(steps[calls[0].returnStep!].kind, 'return');
});

test('classes: inheritance, what holds what, and where the running method comes from', () => {
  const { steps, classes } = recorded('Classes');
  const [shape, drawing] = classTree(classes);
  assert.deepEqual([shape.info.cls, shape.info.kind, shape.children[0].info.cls, shape.children[0].children[0].info.cls], ['Shape', 'abstract', 'Rectangle', 'Square']);
  assert.equal(drawing.info.cls, 'Drawing');
  assert.deepEqual(ancestry(classes.find((c) => c.cls === 'Square')!, classes).map((c) => c.cls), ['Square', 'Rectangle', 'Shape']);
  const held = holdings(classes, steps).get('Drawing')!;
  assert.deepEqual(held.map((h) => `${h.field} ${h.to} ${h.many}`).sort(), ['shapes Rectangle true', 'shapes Square true']);
  const running = steps.map((s) => runningMethod(s, classes));
  assert.ok(running.some((r) => r?.method === 'area' && r.from === 'Rectangle' && r.on === 'Square'));
  assert.equal(running[0], null);
});

test('classes that name each other as parents (while typing) still make a tree', () => {
  const info = (cls: string, ...bases: string[]): ClassInfo => ({ cls, kind: 'class', bases, line: 1, fields: [], methods: [] });
  assert.equal(classTree([info('A', 'B'), info('B', 'A')]).length, 1);
  assert.equal(classTree([info('A', 'A')]).length, 1);
});

test('sorting is recognized: Python comments, // and tuple swaps', () => {
  const code = readFileSync(new URL('../../samples/python/BinarySearch.py', import.meta.url), 'utf8');
  assert.match(forAnalysis(code, 'python'), /\(lo \+ hi\) \/ 2/);
  assert.equal(forAnalysis('x = "# no" # yes', 'python').trimEnd(), 'x = ""');
  assert.ok(indexVariableNames('for row in range(3):').has('row'));
  const list = (...xs: number[]): HeapObj => ({ kind: 'list', role: 'list', type: 'list', len: xs.length, items: xs.map((x) => ({ k: 'p', v: String(x) })) });
  const at = (line: number, ...xs: number[]): Step => ({
    kind: 'line', line, out: 0, heap: { 1: list(...xs) },
    stack: [{ id: 1, method: 'main program', cls: '', line, locals: [{ name: 'a', type: 'list', v: { k: 'r', id: 1 } }] }],
  });
  const lines = ['if a[0] > a[1]:', '    a[0], a[1] = a[1], a[0]', 'print(a)'];
  const steps = [at(1, 5, 2), at(2, 5, 2), at(3, 2, 5)];
  const run = analyzeRun(steps, candidateArrays(steps)[0], (s) => lines[s.line - 1]);
  assert.deepEqual([run.comparisons.at(-1), run.swaps.at(-1), run.writes.at(-1)], [1, 1, 2]);
  assert.equal(withSameInput('nums = [3, 1]\n', 'x = 1\nnums = [5, 2, 9]\n'), 'x = 1\nnums = [3, 1]\n');
});

test('@vary, except and finally in Python', () => {
  const vary = parseVary('n = 8  # @vary 1..20')!;
  assert.equal(vary.name, 'n');
  assert.equal(vary.substitute(3), 'n = 3  # @vary 1..20');
  assert.equal(parseVary('n: int = 8  # @vary 1..20')!.name, 'n');
  const code = 'try:\n    f()\nexcept ValueError:\n    pass\nfinally:\n    g()\n';
  assert.equal(handlerKind(code, 3), 'catch');
  assert.equal(handlerKind(code, 6), 'finally');
});

test('unittest and pytest tests are found, and picked when a file has nothing else to run', () => {
  const unit = 'import unittest\nclass StackTest(unittest.TestCase):\n    def setUp(self): ...\n    def test_push(self):\n        pass\n    # def test_no(self):\nif __name__ == "__main__":\n    unittest.main()\n';
  const pytest = '"""def test_doc(): x"""\nimport pytest\ndef test_add():\n    def test_inner(): pass\nclass TestQueue:\n    def test_pop(self): pass\nclass Helper:\n    def test_not(self): pass\n';
  const project = { mainPath: 'test_stack.py', files: [{ path: 'tests/test_q.py', code: pytest }] };
  const tests = findTests(unit, project, 'python');
  assert.deepEqual(tests.map((t) => `${t.path} ${t.cls} ${t.method}`), ['null StackTest test_push', 'tests/test_q.py  test_add', 'tests/test_q.py TestQueue test_pop']);
  assert.equal(hasMain(unit, 'python'), false);
  assert.equal(hasMain(unit + 'print(1)\n', 'python'), true);
  const target = pickTarget(null, unit, tests, 'python');
  assert.deepEqual(targetFields(target), { runClass: 'StackTest', runMethod: 'test_push' });
  assert.deepEqual(targetFields('tests/test_q.py|#test_add'), { runFile: 'tests/test_q.py', runMethod: 'test_add' });
});

test('Java: overloads are different methods, and two classes can both have a Node inside', () => {
  const method = (name: string, line: number, ...params: string[]) => ({ name, params, line });
  const cls = (name: string, line: number, methods: ReturnType<typeof method>[], more = {}): ClassInfo => ({ cls: name, kind: 'class', bases: [], line, fields: [], methods, ...more });
  assert.equal(replaces(method('speak', 1, 'int times'), method('speak', 1), 'java'), false);
  assert.equal(replaces(method('speak', 1, 'int n'), method('speak', 1, 'int times'), 'java'), true);
  assert.equal(replaces(method('add', 1, 'String x'), method('add', 1, 'T x'), 'java'), true);
  assert.equal(replaces(method('speak', 1, 'times'), method('speak', 1), 'python'), true); // Python has no overloads

  const a = cls('Node', 2, [method('get', 3)], { owner: 'Stack' }), b = cls('Node', 2, [method('get', 3), method('get', 6, 'int i')], { owner: 'Queue', file: 'Queue.java' });
  const all = [cls('Stack', 1, []), a, cls('Queue', 1, [], { file: 'Queue.java' }), b, cls('Leaf', 9, [], { owner: 'Queue', file: 'Queue.java', bases: ['Node'] })];
  const roots = classTree(all);
  assert.deepEqual(roots.map((n) => n.info), all.slice(0, 4));
  assert.deepEqual(roots[3].children.map((n) => n.info.cls), ['Leaf']);
  const top = { id: 1, method: 'get', cls: 'Queue$Node', line: 7, file: 'Queue.java', locals: [] };
  const running = runningMethod({ kind: 'line', line: 7, out: 0, stack: [top], heap: {} }, all)!;
  assert.equal(running.info, b);
  assert.equal(runningIndex(running), 1);
});
