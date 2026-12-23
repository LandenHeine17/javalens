// What a run starts with: the program's main, or one test method of the project.
import type { Project } from './types';

export interface TestMethod {
  cls: string; // full class name, e.g. edu.unl.raikes.SongTest
  method: string;
  path: string | null; // the file it's in (relative to its source root), null for the main file
  file?: string; // a Python or C++ test: its file ('' for the main file)
}

type Lang = 'java' | 'python' | 'cpp';

/** 'main', or a test as "cls#method" (Python and C++: "file.py|Class#method", with no class for a test function). */
export type RunTarget = string;
export const MAIN: RunTarget = 'main';
export const testKey = (t: TestMethod): RunTarget => `${t.file !== undefined ? t.file + '|' : ''}${t.cls}#${t.method}`;

/** Comments and string/char literals blanked out, so "class" or "@Test" inside them don't count. */
function stripNoise(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function hasMain(code: string, lang: Lang = 'java'): boolean {
  if (lang === 'python') return hasPythonMain(code);
  if (lang === 'cpp') return /(?<!::\s*)\bmain\s*\([^;{]*\)\s*(?:\{|->|try\b)/.test(blankCpp(code));
  return /\bvoid\s+main\s*\(/.test(stripNoise(code));
}

const ANNOTATIONS = String.raw`(?:@[\w.]+(?:\s*\([^)]*\))?\s*)*`;
const MODIFIERS = String.raw`(?:(?:public|protected|private|static|final|synchronized)\s+)*`;
const TEST_METHOD = new RegExp(String.raw`@(?:org\.junit\.(?:jupiter\.api\.)?)?Test\b(?:\s*\([^)]*\))?\s*${ANNOTATIONS}${MODIFIERS}void\s+(\w+)\s*\(\s*\)`, 'g');

/** The @Test methods (JUnit 4 or 5) of one file, with the class they're in. */
export function testsIn(code: string, path: string | null): TestMethod[] {
  const clean = stripNoise(code);
  if (!/@(?:org\.junit\.(?:jupiter\.api\.)?)?Test\b/.test(clean)) return [];
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(clean)?.[1];
  const cls = /\bclass\s+(\w+)/.exec(clean)?.[1];
  if (!cls) return [];
  const full = pkg ? `${pkg}.${cls}` : cls;
  const out: TestMethod[] = [];
  for (const m of clean.matchAll(TEST_METHOD)) out.push({ cls: full, method: m[1], path });
  return out;
}

const blankPython = (code: string) =>
  code.replace(/#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m.replace(/[^\n]/g, ' '));

/** Does this Python file do something when it's run, besides defining things or starting its tests? */
function hasPythonMain(code: string): boolean {
  const clean = blankPython(code).replace(/^if\s+__name__\b[^\n]*\n\s+(?:unittest|pytest)\.main\([^\n]*/m, '');
  return /^(?!def\b|class\b|async\s+def\b|import\b|from\b|@|[)\]}])\S/m.test(clean);
}

/** unittest methods, and pytest's test functions and Test classes. */
function pythonTestsIn(code: string, path: string | null): TestMethod[] {
  const out: TestMethod[] = [];
  let cls = '';
  let inTests = true;
  for (const line of blankPython(code).split('\n')) {
    const c = /^class\s+(\w+)\s*(?:\(([^)]*)\))?/.exec(line);
    if (c) {
      cls = c[1];
      inTests = /^Test|Tests?$/.test(cls) || /Test/.test(c[2] ?? '');
      continue;
    }
    if (/^\S/.test(line)) (cls = ''), (inTests = true);
    const m = /^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(/.exec(line);
    if (m && inTests && (cls ? m[1].length > 0 && m[1].length <= 4 : m[1] === '')) out.push({ cls, method: m[2], path, file: path ?? '' });
  }
  return out;
}

const blankCpp = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|R"(\w*)\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|(?<![0-9a-fA-F])'(?:\\.|[^'\\\n])*'|^[ \t]*#(?:[^\n]*\\\n)*[^\n]*/gm, (m) => m.replace(/[^\n]/g, ' '));

/** GoogleTest's TEST(Suite, Name) and TEST_F, and Catch2's and doctest's TEST_CASE("name"). */
function cppTestsIn(code: string, path: string | null): TestMethod[] {
  const out: TestMethod[] = [];
  const clean = blankCpp(code);
  for (const m of clean.matchAll(/^[ \t]*(?:(?:TEST|TEST_F)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)|(?:TEST_CASE|SCENARIO|TEST_CASE_METHOD|TEST_CASE_FIXTURE)\s*\()/gm)) {
    if (m[1]) {
      out.push({ cls: m[1], method: m[2], path, file: path ?? '' });
      continue;
    }
    const name = /^(?:\s*\w+\s*,)?\s*"((?:\\.|[^"\\\n])*)"/.exec(code.slice(m.index! + m[0].length)); // the name was blanked out
    const scenario = /SCENARIO/.test(m[0]) ? 'Scenario: ' : '';
    if (name) out.push({ cls: '', method: scenario + name[1].replace(/\\(.)/g, '$1'), path, file: path ?? '' });
  }
  return out;
}

/** Every test of the program: the main file's first, then the other files' (by path). */
export function findTests(code: string, project: Project | null, lang: Lang = 'java'): TestMethod[] {
  const find = lang === 'python' ? pythonTestsIn : lang === 'cpp' ? cppTestsIn : testsIn;
  const out = find(code, null);
  const others = [...(project?.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of others) out.push(...find(f.code, f.path));
  return out;
}

/** The target to use: the saved one if it still exists, else main if there is one, else the first test. */
export function pickTarget(saved: RunTarget | null, code: string, tests: TestMethod[], lang: Lang = 'java'): RunTarget {
  const main = hasMain(code, lang);
  if (saved === MAIN && main) return MAIN;
  if (saved && tests.some((t) => testKey(t) === saved)) return saved;
  if (main || tests.length === 0) return MAIN;
  return testKey(tests.find((t) => t.path === null) ?? tests[0]);
}

/** Request fields for the target (none for main). */
export function targetFields(target: RunTarget): Record<string, string> {
  const bar = target.indexOf('|');
  const hash = target.indexOf('#', bar + 1);
  if (target === MAIN || hash < 0) return {};
  if (bar >= 0 && bar < hash) {
    const file = target.slice(0, bar), cls = target.slice(bar + 1, hash);
    return { ...(file && { runFile: file }), ...(cls && { runClass: cls }), runMethod: target.slice(hash + 1) };
  }
  return { runClass: target.slice(0, hash), runMethod: target.slice(hash + 1) };
}
