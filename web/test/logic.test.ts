import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expandTrace } from '../src/trace.ts';
import { allRows, answerAt, atomsOf, evaluate, findConditions, parseLogic, partsOf, rowAt } from '../src/logic.ts';
import type { Step, Value } from '../src/types.ts';
import { frame, int, intArray, local, nul, ref, step, str } from './fixtures.ts';

const parse = (s: string) => parseLogic(s)!;
const same = (a: string, b: string) => {
  const x = parse(a), y = parse(b);
  return allRows(atomsOf(x, y)).every((r) => evaluate(x, r) === evaluate(y, r));
};
const column = (s: string) => allRows(atomsOf(parse(s))).map((r) => (evaluate(parse(s), r) ? 'T' : 'F')).join('');

test('precedence, brackets, and both ways of writing it', () => {
  assert.equal(column('p and q'), 'TFFF');
  assert.equal(column('p or q'), 'TTTF');
  assert.equal(column('p -> q'), 'TFTT');
  assert.equal(column('p <-> q'), 'TFFT');
  assert.equal(column('p xor q'), 'FTTF');
  assert.ok(same('a or b and c', 'a || (b && c)'));
  assert.ok(!same('a or b and c', '(a or b) and c'));
  assert.ok(same('not a and b', '(!a) && b'));
  assert.ok(same('a -> b -> c', 'a -> (b -> c)'));
  assert.ok(same('not (a and b)', 'not a or not b')); // De Morgan
});

test('comparisons: opposites are one question, chains are two', () => {
  assert.deepEqual(atomsOf(parse('x > 3 or x <= 3')), ['x > 3']);
  assert.ok(same('not (x < 3 or y == 2)', 'x >= 3 and y != 2'));
  assert.ok(same('a not in b', 'not a in b'));
  assert.ok(same('n is not None', 'not (n is None)'));
  assert.deepEqual(atomsOf(parse('0 <= i < n')), ['0 > i', 'i < n']);
  assert.deepEqual(atomsOf(parse('s == "a and b" || f(x, y && z)')), ['s == "a and b"', 'f(x, y && z)']);
  assert.deepEqual(partsOf(parse('a and (b or not c)')).map((p) => p.text), ['not c', 'b or not c']);
});

test('unfinished formulas are refused, not guessed', () => {
  for (const s of ['', 'a and', 'or b', '(a', 'a)', 'not', 'a && || b']) assert.equal(parseLogic(s), null, s);
});

test('conditions are found in Python and Java source', () => {
  const python = '# if a and b:\nif x > 0 and (y or\n              z):\n    s = "if p and q:"\nelif not done: pass\nwhile a[i:j] and b:\n  ok = p or q\nassert a and b, "x and y"\nreturn x if a and b else y\nif plain: pass\n';
  assert.deepEqual(findConditions(python, 'python').map((c) => [c.line, c.kind, c.text]), [
    [2, 'if', 'x > 0 and (y or z)'], [5, 'elif', 'not done'], [6, 'while', 'a[i:j] and b'], [7, 'value', 'p or q'], [8, 'assert', 'a and b'],
  ]);
  const java = 'if (a && f(b)) {}\n} else if (!x || y == 2) return a && b;\nboolean ok = p || q;\nwhile (i < n && a[i] != 0) i++;\n// if (a && b)\nint z = a && b ? 1 : 2;';
  assert.deepEqual(findConditions(java, 'java').map((c) => [c.line, c.kind, c.text]), [
    [1, 'if', 'a && f(b)'], [2, 'if', '!x || y == 2'], [2, 'return', 'a && b'], [3, 'value', 'p || q'], [4, 'while', 'i < n && a[i] != 0'],
  ]);
});

test('the current row comes from the variables, and only from what can be known', () => {
  const at = (vars: Record<string, Value>, heap = {}) => step([frame(1, 'f', Object.entries(vars).map(([k, v]) => local(k, v)))], heap);
  const s = at({ i: int(2), n: int(3), a: ref(9), name: str('bo'), none: { k: 'p', v: 'None' }, node: ref(8), jnull: nul, yes: { k: 'p', v: 'True' } }, { 9: intArray(4, 0, -7), 8: { kind: 'object', type: 'Node', fields: [{ name: 'v', v: int(5) }] } });
  const cases: [string, 'java' | 'python', boolean | undefined][] = [
    ['i < n', 'java', true], ['a[i] > 0', 'java', false], ['a[i - 1] == 0', 'java', true], ['a[-1] == -7', 'python', true], ['a[9] > 0', 'python', undefined],
    ['-7 % 3 == 2', 'python', true], ['-7 % 3 == -1', 'java', true], ['7 / 2 == 3', 'java', true], ['7 // 2 == 3', 'python', true], ['7 / 2 == 3.5', 'python', true],
    ['node is None', 'python', false], ['none is None', 'python', true], ['jnull == null', 'java', true], ['node.v > 4', 'python', true],
    ['name == "bo"', 'python', true], ['name == "bo"', 'java', undefined], ['len(a) == 3', 'python', true], ['a.length > 3', 'java', false],
    ['yes', 'python', true], ['none', 'python', false], ['a', 'python', true], ['4 in a', 'python', true], ['5 in a', 'python', false],
    ['f(i)', 'python', undefined], ['missing > 1', 'python', undefined], ['a == a', 'python', undefined],
  ];
  for (const [text, lang, want] of cases) assert.equal(answerAt(text, s, lang), want, `${lang}: ${text}`);

  // short-circuit: an unknowable part that is never reached doesn't matter
  assert.deepEqual(rowAt(parse('i > n and check(i)'), s, 'python'), { 'i > n': false });
  assert.equal(rowAt(parse('i < n and check(i)'), s, 'python'), null);
});

test('on a real run, the marked row agrees with the branch the program took', () => {
  const code = readFileSync(new URL('../../samples/python/Logic.py', import.meta.url), 'utf8');
  const steps: Step[] = expandTrace(JSON.parse(readFileSync(new URL('./traces/python/Logic.json', import.meta.url), 'utf8')).steps);
  const conditions = findConditions(code, 'python');
  let checked = 0;
  steps.forEach((s, i) => {
    const c = s.kind === 'line' && conditions.find((x) => x.line === s.line);
    if (!c) return;
    const row = rowAt(c.expr, s, 'python');
    assert.ok(row, c.text);
    const result = evaluate(c.expr, row);
    const next = steps[i + 1];
    if (c.kind === 'return') assert.deepEqual(next.stack.at(-1)!.ret, { k: 'p', v: result ? 'True' : 'False' });
    else assert.equal(next.line === c.line + 1, result, `${c.text} at step ${i}`);
    checked++;
  });
  assert.equal(checked, 8);
});

test('source code only has its own language\'s operators', () => {
  const texts = (code: string, lang: 'java' | 'python') => findConditions(code, lang).map((c) => c.text);
  const atoms = (code: string, lang: 'java' | 'python') => atomsOf(findConditions(code, lang)[0].expr);
  assert.equal(column('a ^ b && c'), 'FFTFTFFF'); // ^ binds tighter than and
  assert.deepEqual(atoms('while (in.hasNext() && in.nextInt() != 0) {}', 'java'), ['in.hasNext()', 'in.nextInt() == 0']); // a Scanner called in
  assert.deepEqual(atoms('if (o instanceof List<String> && ok) {}', 'java'), ['o instanceof List<String>', 'ok']);
  assert.deepEqual(atoms('if (a ^ b && c) {}', 'java'), ['a', 'b', 'c']);
  assert.deepEqual(atoms('if x ^ 1 and c:', 'python'), ['x ^ 1', 'c']); // arithmetic
  assert.deepEqual(texts('boolean s = a > 0 == b > 0;\nreturn n -> n > 0 && n < 10;', 'java'), []);
});

test('conditions over several lines, in for loops and in plain assignments', () => {
  const found = (code: string, lang: 'java' | 'python') => findConditions(code, lang).map((c) => [c.line, c.endLine, c.kind, c.text]);
  assert.deepEqual(found('if a > 0 and \\\n   b > 0:\n    pass\nif (\n    a\n    and b\n):\n    pass\nok: bool = p or \\\n  q\nseen[i] = p and q\n', 'python'), [
    [1, 2, 'if', 'a > 0 and b > 0'], [4, 7, 'if', '( a and b )'], [9, 10, 'value', 'p or q'], [11, 11, 'value', 'p and q'],
  ]);
  assert.deepEqual(found('for (int i = 0; i < n && !found; i++) {\n  found = a[i] == x || done;\n}\nfor (int x : list) {}\nint k = 3, m = 4;\n', 'java'), [
    [1, 1, 'for', 'i < n && !found'], [2, 2, 'value', 'a[i] == x || done'],
  ]);
});

test('a row is only marked when the answer is certain', () => {
  const p = (v: string): Value => ({ k: 'p', v });
  const typed = (type: string, name: string, v: Value) => ({ ...local(name, v), type });
  const s = step([frame(1, 'f', [
    typed('double', 'd', p('5.0')), typed('int', 'n', int(5)), typed('Integer', 'a', int(1000)), typed('Integer', 'b', int(1000)),
    typed('char', 'c', p("'A'")), typed('bool', 'flag', p('True')), typed('int', 'big', int(2000000000)), typed('Integer', 'none', nul),
  ])], {});
  const cases: [string, 'java' | 'python', boolean | undefined][] = [
    ['d / 2 > 2', 'java', undefined], ['n / 2.0 > 2', 'java', undefined], ['n / 2 > 2', 'java', false], ['d > 4', 'java', true],
    ['a == b', 'java', undefined], ['a == 1000', 'java', true], ['a + 0 == b', 'java', true], ['a < b', 'java', false], ['none == null', 'java', true],
    ['c == 65', 'java', undefined], ["c == 'A'", 'java', true], ['big * 2 > 0', 'java', undefined],
    ['flag == 1', 'python', true], ['n == "5"', 'python', false], ['a is b', 'python', undefined], ['flag is True', 'python', true],
  ];
  for (const [text, lang, want] of cases) assert.equal(answerAt(text, s, lang), want, `${lang}: ${text}`);
});
