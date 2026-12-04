// What a run starts with: the program's main, or one test method of the project.
import type { Project } from './types';

export interface TestMethod {
  cls: string; // full class name, e.g. edu.unl.raikes.SongTest
  method: string;
  path: string | null; // the file it's in (relative to its source root), null for the main file
}

/** 'main', or a test as "cls#method". */
export type RunTarget = string;
export const MAIN: RunTarget = 'main';
export const testKey = (t: TestMethod): RunTarget => `${t.cls}#${t.method}`;

/** Comments and string/char literals blanked out, so "class" or "@Test" inside them don't count. */
function stripNoise(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function hasMain(code: string): boolean {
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

/** Every test of the program: the main file's first, then the other files' (by path). */
export function findTests(code: string, project: Project | null): TestMethod[] {
  const out = testsIn(code, null);
  const others = [...(project?.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of others) out.push(...testsIn(f.code, f.path));
  return out;
}

/** The target to use: the saved one if it still exists, else main if there is one, else the first test. */
export function pickTarget(saved: RunTarget | null, code: string, tests: TestMethod[]): RunTarget {
  const main = hasMain(code);
  if (saved === MAIN && main) return MAIN;
  if (saved && tests.some((t) => testKey(t) === saved)) return saved;
  if (main || tests.length === 0) return MAIN;
  return testKey(tests.find((t) => t.path === null) ?? tests[0]);
}

/** Request fields for the target (none for main). */
export function targetFields(target: RunTarget): Record<string, string> {
  const hash = target.indexOf('#');
  if (target === MAIN || hash < 0) return {};
  return { runClass: target.slice(0, hash), runMethod: target.slice(hash + 1) };
}
