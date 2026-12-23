// The language a program is written in, and the few places where that changes how its source is read.

export type Lang = 'java' | 'python';

export const langOfPath = (path: string | null | undefined): Lang => (path?.endsWith('.py') ? 'python' : 'java');

/** Request fields that tell the server the language (Java is the default). */
export const langFields = (lang: Lang): Record<string, string> => (lang === 'python' ? { lang } : {});

const NOISE: Record<Lang, RegExp> = {
  java: /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
  python: /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
};

/** Comments and string contents blanked out (same length, same lines), so words inside them don't count. */
export function blankNoise(code: string, lang: Lang): string {
  return code.replace(NOISE[lang], (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * The source as the array and grid analysis reads it. That code knows Java's syntax, where // starts a
 * comment; in Python # does, and // is whole-number division.
 */
export function forAnalysis(code: string, lang: Lang): string {
  if (lang === 'java') return code;
  return code
    .replace(NOISE.python, (m) => (m[0] === '#' || /^("""|''')/.test(m) ? m.replace(/[^\n]/g, ' ') : m[0] + m[0]))
    .replace(/\/\//g, '/');
}

/** The variable that holds the object a method runs on: Java's this, Python's self. */
export const isSelf = (name: string) => name === 'this' || name === 'self';

/** A call as text: "fib()", but "main program" or "import shapes" as they are (they aren't calls). */
export const callText = (method: string) => (isCode(method) ? method : method + '()');
export const isCode = (method: string) => method === 'main program' || method.startsWith('import ');
