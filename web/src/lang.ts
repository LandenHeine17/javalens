// The language a program is written in, and the few places where that changes how its source is read.

export type Lang = 'java' | 'python' | 'cpp';

export const LANGS: [Lang, string][] = [['java', 'Java'], ['python', 'Python'], ['cpp', 'C++']];
/** The language something saved or shared names; Java when it names none. */
export const asLang = (name: unknown): Lang => LANGS.find(([l]) => l === name)?.[0] ?? 'java';

export const langOfPath = (path: string | null | undefined): Lang =>
  path?.endsWith('.py') ? 'python' : /\.(cpp|cc|cxx|c\+\+|h|hpp|hh|hxx|h\+\+|inl|ipp|tpp)$/i.test(path ?? '') ? 'cpp' : 'java';

/** Request fields that tell the server the language (Java is the default). */
export const langFields = (lang: Lang): Record<string, string> => (lang === 'java' ? {} : { lang });

const NOISE: Record<Lang, RegExp> = {
  java: /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
  // raw strings too, and the ' in 1'000'000 isn't a quote
  cpp: /\/\*[\s\S]*?\*\/|\/\/[^\n]*|R"(\w*)\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|(?<![0-9a-fA-F])'(?:\\.|[^'\\\n])*'/g,
  python: /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
};

/** Comments and string contents blanked out (same length, same lines), so words inside them don't count. */
export function blankNoise(code: string, lang: Lang): string {
  return code.replace(NOISE[lang], (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * The source as the array and grid analysis reads it. That code knows Java's syntax, where // starts a
 * comment; in Python # does, and // is whole-number division. C++ is close enough, except for v.at(i),
 * and the N of "int nums[N]", which is a size and not a position.
 */
export function forAnalysis(code: string, lang: Lang): string {
  if (lang === 'java') return code;
  if (lang === 'cpp') {
    return code
      .replace(/\s*(?:\.|->)\s*at\s*\(([^()\n]+)\)/g, '[$1]')
      .replace(/(\b(?!(?:return|else|delete|throw|case|and|or|not)\b)[A-Za-z_]\w*\s+[A-Za-z_]\w*\s*)((?:\[[^[\]\n]*\])+)/g, (_, name, sizes) => name + sizes.replace(/\[[^\]]*\]/g, '[]'));
  }
  return code
    .replace(NOISE.python, (m) => (m[0] === '#' || /^("""|''')/.test(m) ? m.replace(/[^\n]/g, ' ') : m[0] + m[0]))
    .replace(/\/\//g, '/');
}

/** The variable that holds the object a method runs on: this in Java and C++, Python's self. */
export const isSelf = (name: string) => name === 'this' || name === 'self';

/** A call as text: "fib()", but "main program", "import shapes" or "test adds two" as they are (they aren't calls). */
export const callText = (method: string) => (isCode(method) ? method : method + '()');
export const isCode = (method: string) => method === 'main program' || /^(import|test) /.test(method);
