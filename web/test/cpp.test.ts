// C++ programs: recorded traces from cpptrace.py, and the parts of the page that read C++ source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildCallTree, handlerKind, indexVariableNames, parseVary, stepChanges, unwoundFrames } from '../src/analysis.ts';
import { analyzeRun, candidateArrays, withSameInput } from '../src/algoAnalysis.ts';
import { holdings, replaces, runningMethod } from '../src/classes.ts';
import { gridIndexVars, gridPointers, gridRows } from '../src/grid.ts';
import { forAnalysis, isCode, langOfPath } from '../src/lang.ts';
import { atomsOf, findConditions, rowAt, valueAt } from '../src/logic.ts';
import { MAIN, findTests, hasMain, pickTarget, targetFields, testKey } from '../src/runTarget.ts';
import { expandTrace } from '../src/trace.ts';
import type { ClassInfo, HeapObj, Step, Value } from '../src/types.ts';

const source = (name: string) => readFileSync(new URL(`../../samples/cpp/${name}.cpp`, import.meta.url), 'utf8');
function recorded(name: string): { steps: Step[]; classes: ClassInfo[] } {
  const data = JSON.parse(readFileSync(new URL(`./traces/cpp/${name}.json`, import.meta.url), 'utf8'));
  return { steps: expandTrace(data.steps), classes: data.classes };
}
const lineOf = (name: string) => {
  const lines = source(name).split('\n');
  return (s: Step) => lines[s.line - 1] ?? '';
};
const locals = (s: Step) => Object.fromEntries(s.stack[s.stack.length - 1].locals.map((l) => [l.name, l.v]));

test('dynamic memory: dangling pointers, leaks and where each object lives', () => {
  const { steps } = recorded('DynamicMemory');
  const deleted = steps.find((s) => s.stack.length === 1 && JSON.stringify(locals(s).mine) === '{"k":"p","v":"nullptr"}')!;
  assert.deepEqual(locals(deleted).same, { k: 'p', v: 'dangling (deleted)' });
  const boxes = Object.values(steps[steps.length - 1].heap).filter((o) => o.type === 'Box');
  assert.deepEqual(boxes.map((o) => o.place), ['leaked', undefined]);
  const { steps: pointers } = recorded('Pointers');
  assert.ok(Object.values(pointers[pointers.length - 1].heap).every((o) => o.place === 'stack'));
  assert.deepEqual(locals(pointers[pointers.length - 1]).p, { k: 'p', v: '&nums[1]' });
  assert.ok(pointers.some((s, i) => stepChanges(pointers[i - 1], s).includes('n: 100 → 200')));
});

test('the sort view follows a C++ sort', () => {
  for (const name of ['QuickSort', 'MergeSort']) {
    const { steps } = recorded(name);
    const focus = candidateArrays(steps)[0];
    assert.equal(focus, 'nums');
    const a = analyzeRun(steps, focus, lineOf(name));
    assert.ok(a.sorting && a.comparisons[steps.length - 1] > 5, name);
    assert.deepEqual(a.cells[steps.length - 1], [3, 9, 10, 19, 27, 38, 43, 82]);
  }
  const raced = withSameInput(source('BubbleSort'), source('MergeSort'))!;
  assert.match(raced, /std::vector<int> nums = \{5, 2, 9, 1, 6\};/);
  assert.match(withSameInput(source('MergeSort'), source('BubbleSort'))!, /int nums\[\] = \{38, 27, 43, 3, 9, 82, 10, 19\};/);
  assert.match(withSameInput('int a[] = {1, 2};', 'int b[3] = {1, 2, 3};')!, /int b\[\] = \{1, 2\};/);
});

test('a 2D array is a grid, with its row and column variables', () => {
  const { steps } = recorded('GridPaths');
  const last = steps[steps.length - 1];
  const paths = locals(last).paths as { id: number };
  assert.equal(gridRows(last.heap, paths.id)!.length, 3);
  const vars = gridIndexVars(forAnalysis(source('GridPaths'), 'cpp'));
  const inside = steps.find((s) => 'j' in locals(s) && (locals(s).j as { v: string }).v === '2')!;
  assert.deepEqual([...gridPointers(inside, paths.id, vars).cols], [[2, ['j']]]);
  const row = (v: string): HeapObj => ({ kind: 'list', type: 'vector<int>', len: 1, items: [{ k: 'p', v }] });
  const heap = { 1: { kind: 'list', type: 'vector<vector<int>>', len: 2, items: [{ k: 'r', id: 2 }, { k: 'r', id: 3 }] }, 2: row('1'), 3: row('2') } as Step['heap'];
  assert.deepEqual(gridRows(heap, 1), [2, 3]);
});

test('exceptions and the call tree', () => {
  const { steps } = recorded('Exceptions');
  const thrown = steps.filter((s) => s.kind === 'exception');
  assert.deepEqual(thrown.map((s) => s.caught ?? false), [true, true, false]);
  assert.match(thrown[1].exception!, /^invalid_argument: age can't be negative/);
  assert.equal(handlerKind(source('Exceptions'), thrown[0].catchLine!), 'catch');
  assert.equal(unwoundFrames(thrown[0]).size, 1);
  const { nodes, root } = buildCallTree(recorded('BinaryTree').steps);
  assert.equal(nodes.get(root!)!.method, 'main');
  assert.ok([...nodes.values()].some((n) => n.method === 'insert' && n.args === 'node=nullptr, value=50'));
});

test('classes: where a method comes from and what is held', () => {
  const { steps, classes } = recorded('Classes');
  const inArea = steps.map((s) => runningMethod(s, classes)).find((r) => r?.method === 'area' && r.on === 'Square')!;
  assert.equal(inArea.from, 'Rectangle');
  assert.ok(holdings(classes, steps).get('Drawing')!.some((h) => h.field === 'shapes' && h.to === 'Square' && h.many));
  assert.ok(classes.find((c) => c.cls === 'Shape')!.kind === 'abstract');
  const m = (params: string[]) => ({ name: 'speak', params, line: 1 });
  assert.equal(replaces(m(['int']), m(['int times']), 'cpp'), true);
  assert.equal(replaces(m([]), m(['int']), 'cpp'), false);
});

test('conditions in C++ source', () => {
  const texts = (code: string) => findConditions(code, 'cpp').map((c) => [c.line, c.kind, c.text]);
  assert.deepEqual(texts('#if (A && B)\n#endif\n// if (a && b)\nif (p != nullptr && p->next) {}\nwhile (not done or x > 3) {}\nfor (int i = 0; i < n && !found; i++) {}\nfor (auto &[k, v] : m) {}\nassert(a && b);\nif (auto it = m.find(k); it != m.end() && ok) {}\nauto f = [&](int a) { return 1; };\nbool ok = !a;\nint big = 1\'000 + 2; ok = a || b;\n'), [
    [4, 'if', 'p != nullptr && p->next'], [5, 'while', 'not done or x > 3'], [6, 'for', 'i < n && !found'], [8, 'assert', 'a && b'],
    [9, 'if', 'it != m.end() && ok'], [11, 'value', '!a'], [12, 'value', 'a || b'],
  ]);
  assert.deepEqual(atomsOf(findConditions('if (get<int>(x) && a <= b) {}', 'cpp')[0].expr), ['get<int>(x)', 'a > b']);
});

test('the row a C++ condition is on', () => {
  const { steps } = recorded('Logic');
  const conditions = findConditions(source('Logic'), 'cpp');
  let told = 0;
  steps.forEach((s, i) => {
    const c = s.kind === 'line' && conditions.find((x) => x.line === s.line);
    if (!c) return;
    const row = rowAt(c.expr, s, 'cpp');
    assert.ok(row, `line ${s.line} at step ${i}`);
    told++;
  });
  assert.ok(told >= 7);
});

test('the values of C++ expressions', () => {
  const p = (v: string): Value => ({ k: 'p', v });
  const step = {
    kind: 'line', line: 1, out: 0,
    statics: [{ cls: 'global variables', fields: [{ name: 'LIMIT', type: 'int', v: p('9') }] }],
    heap: {
      1: { kind: 'object', type: 'Node', fields: [{ name: 'value', type: 'int', v: p('5') }, { name: 'next', type: 'Node*', v: p('nullptr') }] },
      2: { kind: 'list', type: 'vector<int>', len: 2, items: [p('7'), p('8')] },
    },
    stack: [{ id: 1, method: 'f', cls: '', line: 1, locals: [
      { name: 'node', type: 'Node*', v: { k: 'r', id: 1 } }, { name: 'obj', type: 'Node', v: { k: 'r', id: 1 } }, { name: 'v', type: 'vector<int>', v: { k: 'r', id: 2 } },
      { name: 'i', type: 'int', v: p('-1') }, { name: 'q', type: 'int*', v: p('&i') }, { name: 'zero', type: 'int', v: p('0') },
      { name: 's', type: 'string', v: { k: 's', v: 'hi' } }, { name: 'raw', type: 'char*', v: { k: 's', v: 'hi' } }, { name: 'c', type: 'char', v: p("'b'") },
    ] }],
  } as Step;
  const ask = (text: string) => {
    const [c] = findConditions(`if (!(${text})) {}`, 'cpp');
    const row = rowAt(c.expr, step, 'cpp');
    return row === null ? undefined : Object.values(row)[0] !== ((c.expr as { a: { neg?: boolean } }).a.neg ?? false);
  };
  const cases: [string, boolean | undefined][] = [
    ['node', true], ['node != nullptr', true], ['node->next == nullptr', true], ['node->next', false], ['node->value > 4', true], ['zero', false], ['q', true],
    ['q == nullptr', false], ['node == node', true], ['obj == obj', undefined], ['v.size() == 2', true], ['v.empty()', false], ['v[1] == 8', true], ['v.at(0) == 8', false],
    ['i < v.size()', undefined], ['zero < v.size()', true], ['v.size() - 3 > 0', undefined], ['LIMIT == 9', true], ['s == "hi"', true], ['raw == "hi"', undefined],
    ['s == raw', true], ['c >= \'a\'', true], ['c == 98', undefined], ['7 / 2 == 3', true], ['f(i) > 2', undefined], ['*q == 1', undefined],
  ];
  for (const [text, expected] of cases) assert.equal(ask(text), expected, text);
  assert.equal(valueAt('node->value', step, step.stack[0], 'cpp'), 5);
});

test('C++ tests and main', () => {
  const unit = '#include <gtest/gtest.h>\n// TEST(No, No) {}\nTEST(Stack, Pops) {\n}\nTEST_F(StackTest, IsEmpty) {}\nTEST_CASE("adds # two", "[math]") {}\n';
  const project = { mainPath: 'a_test.cpp', files: [{ path: 'tests/b.cpp', code: 'TEST_CASE("says \\"hi\\"") {}\nSCENARIO("x") {}\n' }] };
  const tests = findTests(unit, project, 'cpp');
  assert.deepEqual(tests.map((t) => [t.cls, t.method, t.file]), [
    ['Stack', 'Pops', ''], ['StackTest', 'IsEmpty', ''], ['', 'adds # two', ''], ['', 'says "hi"', 'tests/b.cpp'], ['', 'Scenario: x', 'tests/b.cpp']]);
  assert.equal(pickTarget(null, unit, tests, 'cpp'), testKey(tests[0]));
  assert.deepEqual(targetFields(testKey(tests[0])), { runClass: 'Stack', runMethod: 'Pops' });
  assert.deepEqual(targetFields(testKey(tests[2])), { runMethod: 'adds # two' });
  assert.deepEqual(targetFields(testKey(tests[3])), { runFile: 'tests/b.cpp', runMethod: 'says "hi"' });
  assert.equal(hasMain(unit, 'cpp'), false);
  assert.equal(hasMain('int main(int argc, char *argv[])\n{\n}', 'cpp'), true);
  assert.equal(hasMain('auto main() -> int { return 0; }', 'cpp'), true);
  assert.equal(hasMain('int main();\n// int main() {}\n', 'cpp'), false);
  assert.equal(pickTarget(null, source('Testing'), findTests(source('Testing'), null, 'cpp'), 'cpp'), MAIN);
  assert.ok(isCode('test Stack.Pops'));
});

test('small readings of C++ source', () => {
  assert.equal(langOfPath('src/list.cpp'), 'cpp');
  assert.equal(langOfPath('include/list.h'), 'cpp');
  assert.equal(langOfPath('Main.java'), 'java');
  assert.equal(parseVary(source('BigO'))!.substitute(3).includes('int n = 3; // @vary'), true);
  assert.equal(parseVary('#define N 8 // @vary 1..20')!.substitute(5), '#define N 5 // @vary 1..20');
  assert.equal(parseVary('const int N{8}; // @vary 1..20')!.substitute(5), 'const int N{5}; // @vary 1..20');
  assert.deepEqual(findConditions('template <class T, class = std::enable_if_t<A && B>>\nvoid f() { if constexpr (a && b) {} }', 'cpp').map((c) => c.text), ['a && b']);
  assert.equal(parseVary('int n = 8; // @vary 1..20\r\nx')!.substitute(5), 'int n = 5; // @vary 1..20\r\nx'); // Windows line endings
  assert.ok(indexVariableNames('for (std::size_t at = 0; at < n; at++) {}').has('at'));
  assert.equal(forAnalysis('if (v.at(i) > this->w.at(j + 1))', 'cpp'), 'if (v[i] > this->w[j + 1])');
  assert.equal(forAnalysis('int nums[N]; return nums[i];', 'cpp'), 'int nums[]; return nums[i];');
});
