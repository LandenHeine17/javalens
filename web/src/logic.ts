// The conditions in a program (if, while, return a && b...) as logic: their parts, their truth table,
// and which row of it the program is on. Works on Java, C++ and Python source, and on typed-in formulas.
import type { Frame, Step, Value } from './types';

type Lang = 'java' | 'python' | 'cpp';

export type Expr =
  | { op: 'atom'; key: string; text: string; neg: boolean } // x <= 3 is stored as "x > 3", negated
  | { op: 'const'; value: boolean; text: string }
  | { op: 'not'; a: Expr; text: string }
  | { op: BinaryOp; a: Expr; b: Expr; text: string };
export type BinaryOp = 'and' | 'or' | 'xor' | 'implies' | 'iff';

export interface Condition {
  line: number;
  endLine: number; // a condition can go on over several lines
  kind: string; // if, while, return...
  text: string;
  expr: Expr;
}

export const MAX_ATOMS = 6; // 64 rows

// ------------------------------------------------------------ parsing

/** String contents replaced by a filler (same length), so operators inside strings don't count. */
const maskStrings = (s: string) => s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => '"' + '_'.repeat(m.length - 2) + '"');

// Loosest first: a formula is split at the first of these found outside parentheses.
// Source code only has its own language's operators ("in" can be a Scanner in Java, and ^ works on
// whole numbers in Python); a typed-in formula can use all of them.
const OPERATORS: Record<Lang | 'typed', [BinaryOp, RegExp][]> = {
  java: [['or', /\|\|/y], ['and', /&&/y], ['xor', /\^/y]],
  cpp: [['or', /\|\||\bor\b/y], ['and', /&&|\band\b/y], ['xor', /\^/y]],
  python: [['or', /\bor\b/y], ['and', /\band\b/y]],
  typed: [
    ['iff', /<->|↔|\biff\b/y],
    ['implies', /->|→|\bimplies\b/y],
    ['or', /\|\||∨|\bor\b/y],
    ['xor', /⊕|\bxor\b/y],
    ['and', /&&|∧|\band\b/y],
    ['xor', /\^/y], // binds tighter than "and" in both languages
  ],
};
const NOT = { java: /^!(?!=)/, cpp: /^(?:!(?!=)|not\b)/, python: /^not\b/, typed: /^(?:not\b|!(?!=)|¬|~)/ };

/** Where an operator appears outside brackets: [start, end], the last one (the first for "implies"). */
function findTop(masked: string, re: RegExp, first: boolean): [number, number] | null {
  let depth = 0;
  let found: [number, number] | null = null;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(masked);
      if (m) {
        found = [i, i + m[0].length];
        if (first) return found;
        i += m[0].length - 1;
      }
    }
  }
  return found;
}

/** Is the whole text inside one pair of parentheses? */
function wrapped(masked: string): boolean {
  if (masked[0] !== '(' || masked[masked.length - 1] !== ')') return false;
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') depth++;
    if (masked[i] === ')' && --depth === 0) return i === masked.length - 1;
  }
  return false;
}

const COMPARE_JAVA = /<=|>=|==|!=|(?<![<>-])[<>](?![<>])/y;
const COMPARE_CPP = /<=(?!>)|>=|==|!=|(?<![<>=-])[<>](?![<>]|=>)/y; // not <=>
const COMPARE = /\bis\s+not\b|\bnot\s+in\b|\bis\b|\bin\b|<=|>=|==|!=|(?<![<>-])[<>](?![<>])/y;
const OPPOSITE: Record<string, string> = { '!=': '==', '<=': '>', '>=': '<', 'is not': 'is', 'not in': 'in' };

/** Where the comparisons in a formula's smallest part are (outside brackets). */
export function comparisons(text: string, lang?: Lang): { at: number; end: number; op: string }[] {
  const masked = maskStrings(text);
  const re = lang === 'java' ? COMPARE_JAVA : lang === 'cpp' ? COMPARE_CPP : COMPARE;
  const out: { at: number; end: number; op: string }[] = [];
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    if ('([{'.includes(masked[i])) depth++;
    else if (')]}'.includes(masked[i])) depth--;
    else if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(masked);
      if (m) {
        out.push({ at: i, end: i + m[0].length, op: m[0].replace(/\s+/g, ' ') });
        i += m[0].length - 1;
      }
    }
  }
  // Java and C++: "a > 0 == b > 0" isn't a chain, and neither "x instanceof List<String>" nor "get<int>(x)" is
  // a comparison: one question each.
  return (lang === 'java' || lang === 'cpp') && (out.length > 1 || /\binstanceof\b/.test(masked)) ? [] : out;
}

/** Parses a formula (typed in, or from source in a language); null when a part is missing ("a and") or its brackets don't match. */
export function parseLogic(source: string, lang?: Lang): Expr | null {
  const text = source.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const masked = maskStrings(text);
  let depth = 0;
  for (const c of masked) {
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c) && --depth < 0) return null;
  }
  if (depth) return null;

  if (wrapped(masked)) return parseLogic(text.slice(1, -1), lang);
  for (const [op, re] of OPERATORS[lang ?? 'typed']) {
    const at = findTop(masked, re, op === 'implies'); // a -> b -> c means a -> (b -> c)
    if (!at) continue;
    const a = parseLogic(text.slice(0, at[0]), lang), b = parseLogic(text.slice(at[1]), lang);
    return a && b && { op, a, b, text };
  }
  const not = NOT[lang ?? 'typed'].exec(masked);
  if (not) {
    const a = parseLogic(text.slice(not[0].length), lang);
    return a && { op: 'not', a, text };
  }
  if (/^(true|false)$/i.test(text)) return { op: 'const', value: text.toLowerCase() === 'true', text };

  const cmp = comparisons(text, lang);
  if (cmp.length > 1) { // Python's 0 <= x < 10 means 0 <= x and x < 10
    const cuts = [0, ...cmp.map((c) => c.end), text.length + 1];
    const operand = (i: number) => text.slice(cuts[i], i < cmp.length ? cmp[i].at : undefined).trim();
    const parts = cmp.map((c, i) => atom(`${operand(i)} ${c.op} ${operand(i + 1)}`, lang));
    return parts.reduce((a, b) => ({ op: 'and', a, b, text }));
  }
  return atom(text, lang);
}

function atom(text: string, lang?: Lang): Expr {
  const [c] = comparisons(text, lang);
  if (!c) return { op: 'atom', key: text, text, neg: false };
  const base = OPPOSITE[c.op] ?? c.op;
  return { op: 'atom', key: `${text.slice(0, c.at).trim()} ${base} ${text.slice(c.end).trim()}`, text, neg: base !== c.op };
}

/** The independent yes/no questions in a formula, in reading order. */
export function atomsOf(...exprs: Expr[]): string[] {
  const out = new Set<string>();
  const walk = (e: Expr) => {
    if (e.op === 'atom') out.add(e.key);
    else if (e.op === 'not') walk(e.a);
    else if (e.op !== 'const') (walk(e.a), walk(e.b));
  };
  exprs.forEach(walk);
  return [...out];
}

/** The formula's bigger parts, inside out, without the formula itself: the table's middle columns. */
export function partsOf(e: Expr): Expr[] {
  const out = new Map<string, Expr>();
  const walk = (x: Expr) => {
    if (x.op === 'atom') {
      if (x.neg) out.set(x.text, x);
      return;
    }
    if (x.op === 'const') return;
    walk(x.a);
    if (x.op !== 'not') walk(x.b);
    out.set(x.text, x);
  };
  walk(e);
  out.delete(e.text);
  return [...out.values()];
}

// ------------------------------------------------------------ evaluating

export type Row = Record<string, boolean>;

/**
 * The formula's value for one row. `seen` collects the questions that really get asked: "and" stops
 * at the first false, "or" at the first true, like the running program does.
 */
export function evaluate(e: Expr, row: Row, seen?: Set<string>): boolean {
  switch (e.op) {
    case 'const': return e.value;
    case 'atom': seen?.add(e.key); return row[e.key] !== e.neg;
    case 'not': return !evaluate(e.a, row, seen);
    case 'and': return evaluate(e.a, row, seen) && evaluate(e.b, row, seen);
    case 'or': return evaluate(e.a, row, seen) || evaluate(e.b, row, seen);
    case 'implies': return !evaluate(e.a, row, seen) || evaluate(e.b, row, seen);
    case 'xor': return evaluate(e.a, row, seen) !== evaluate(e.b, row, seen);
    case 'iff': return evaluate(e.a, row, seen) === evaluate(e.b, row, seen);
  }
}

/** Every combination, true first (the usual textbook order). */
export function allRows(atoms: string[]): Row[] {
  return Array.from({ length: 2 ** atoms.length }, (_, n) =>
    Object.fromEntries(atoms.map((a, i) => [a, !((n >> (atoms.length - 1 - i)) & 1)])));
}

// ------------------------------------------------------------ finding conditions in the source

/** Comments removed and strings kept (same length). */
function withoutComments(code: string, lang: Lang): string {
  if (lang === 'cpp') { // # lines go too: they aren't part of any function
    return code.replace(/(\/\*[\s\S]*?\*\/|\/\/[^\n]*|^[ \t]*#(?:[^\n]*\\\n)*[^\n]*)|R"(\w*)\([\s\S]*?\)\2"|"(?:\\.|[^"\\\n])*"|(?<![0-9a-fA-F])'(?:\\.|[^'\\\n])*'/gm, (m, comment) => (comment ? m.replace(/[^\n]/g, ' ') : m));
  }
  const re = lang === 'python'
    ? /("""[\s\S]*?"""|'''[\s\S]*?'''|#[^\n]*)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g
    : /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  const out = code.replace(re, (m, comment) => (comment ? m.replace(/[^\n]/g, ' ') : m));
  return lang === 'python' ? out.replace(/\\\r?\n/g, (m) => ' '.repeat(m.length)) : out; // \ at the end: the line goes on
}

const STARTS: Record<Lang, RegExp> = {
  python: /^[ \t]*(?:(if|elif|while|assert|return)\b|[\w.]+(?:\[[^\]\n]*\])?[ \t]*(?::[^=\n]+)?(=)(?!=))/gm,
  cpp: /\b(if|while|for|assert)\s*(?:constexpr\s*)?(?=\()|\b(return)\b|\b\w+(?:\[[^\]\n]*\])?\s*(=)(?!=)/g,
  java: /\b(if|while|for)\s*(?=\()|\b(return)\b|\b\w+(?:\[[^\]\n]*\])?\s*(=)(?!=)/g,
};

/** Where the condition of a "for (a; b; c)" is, or null for "for (x : list)". `at` is its "(". */
function forParts(masked: string, at: number): [number, number] | null {
  const semis: number[] = [];
  let depth = 0;
  for (let i = at; i < masked.length; i++) {
    if ('([{'.includes(masked[i])) depth++;
    else if (')]}'.includes(masked[i]) && --depth === 0) break;
    else if (masked[i] === ';' && depth === 1) semis.push(i);
  }
  return semis.length === 2 ? [semis[0] + 1, semis[1]] : null;
}

/** Every condition that combines at least two questions, or negates one. */
export function findConditions(code: string, lang: Lang): Condition[] {
  let clean = withoutComments(code, lang);
  const masked = maskStrings(clean);
  const out: Condition[] = [];
  const braces = lang !== 'python'; // Java and C++: conditions in parentheses, statements that end with ;
  for (const m of masked.matchAll(STARTS[lang])) {
    const word = m[1] ?? m[2] ?? m[3];
    let start = m.index! + m[0].length;
    if (word === 'for') { // the middle part of for (int i = 0; i < n && !found; i++)
      const parts = forParts(masked, start);
      if (!parts) continue; // for (int x : list)
      start = parts[0];
    }
    if (word === '=' && lang === 'cpp' && /\btemplate\s*<[^;{}()]*$/.test(masked.slice(0, m.index!))) continue; // template <class T, class = ...>
    const block = word === 'if' || word === 'elif' || word === 'while' || (word === 'assert' && lang === 'cpp');
    let depth = 0, end = start;
    for (; end < masked.length; end++) {
      const c = masked[end];
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) {
        if (--depth === 0 && braces && block) { end++; break; } // the closing ) of if (...)
      } else if (depth === 0 && (braces ? c === ';' || (c === ',' && word === '=') : c === '\n' || (c === ':' && block) || (c === ',' && word === 'assert'))) break;
    }
    if (lang === 'java' && findTop(masked.slice(start, end), /->/y, true)) continue; // a lambda
    const first = lang === 'cpp' && block ? findTop(masked.slice(start + 1, end - 1), /;/y, false) : null;
    if (first) { // if (auto it = m.find(x); it != m.end() && ...)
      clean = clean.slice(0, start) + ' '.repeat(first[1]) + '(' + clean.slice(start + first[1] + 1);
      start += first[1];
    }
    const expr = parseLogic(clean.slice(start, end), lang);
    if (!expr || expr.op === 'atom' || expr.op === 'const') continue;
    const text = clean.slice(start, end).replace(/\s+/g, ' ').trim();
    if (/\blambda\b|\?|\bif\b.*\belse\b/.test(maskStrings(text))) continue; // a value picked or computed, not a condition
    const lineAt = (i: number) => code.slice(0, i).split('\n').length;
    const endLine = lineAt(start + clean.slice(start, end).trimEnd().length);
    out.push({ line: lineAt(m.index! + m[0].length), endLine, kind: word === '=' ? 'value' : word, text: braces && block ? text.slice(1, -1).trim() : text, expr });
  }
  return out;
}

// ------------------------------------------------------------ the values the program has right now

type Known = number | string | boolean | null | { ref: number };

function known(v: Value | undefined): Known | undefined {
  if (!v) return undefined;
  if (v.k === 'null') return null;
  if (v.k === 'r') return { ref: v.id };
  if (v.k === 's') return v.v.endsWith('…') ? undefined : v.v;
  if (/^(None|True|False|true|false)$/.test(v.v)) return v.v === 'None' ? null : v.v.toLowerCase() === 'true';
  if (/^'.'$/.test(v.v)) return v.v[1]; // a char
  if (v.v === 'nullptr') return null;
  if (/^&|^dangling/.test(v.v)) return { ref: -1 }; // a C++ pointer to something: not null, and that's all it says
  const n = Number(v.v);
  return Number.isFinite(n) && (Number.isSafeInteger(n) || !Number.isInteger(n)) ? n : undefined;
}

/**
 * The value of a simple expression (variables, fields, a[i], len(a), arithmetic) at a step, or
 * undefined when it can't be known without running code, such as a method call.
 */
export function valueAt(source: string, step: Step, frame: Frame, lang: Lang): Known | undefined {
  return look(source, step, frame, lang)?.v;
}

const WRAPPERS = /^(Integer|Long|Short|Byte|Character|Double|Float|Boolean)$/;

interface Looked {
  v: Known;
  boxed: boolean; // a Java wrapper object (Integer...), which == compares by identity
  pointer: boolean; // C++: == compares where it points, not what's there
  unsigned: boolean; // C++: compared with an unsigned number, -1 is a huge one
}

/** The type of what's inside: int for int[], Node* for vector<Node*>. */
const itemType = (type: string) => (/<(.*)>$/.exec(type)?.[1] ?? type.replace(/\[.*/, ''));

function look(source: string, step: Step, frame: Frame, lang: Lang): Looked | undefined {
  let boxed = false;
  let pointer = false;
  let unsigned = false;
  const dots = lang === 'cpp' ? ['.', '->'] : ['.'];
  let decimals = false; // a double was involved: 5.0 reads as 5 here, but 5.0 / 2 isn't 2
  const read = (v: Value | undefined, type?: string): Known => {
    boxed = lang === 'java' && WRAPPERS.test(type ?? '');
    pointer = lang === 'cpp' && /\*$|^(unique|shared)_ptr</.test(type ?? '');
    if (lang === 'cpp' && /^unsigned/.test(type ?? '')) unsigned = true;
    if (v?.k === 'p' && /^-?[\d.]*[.E]/.test(v.v)) decimals = true;
    return orFail(known(v));
  };
  const tokens = source.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d+(?:\.\d+)?|[A-Za-z_]\w*|\/\/|\*\*|->|::|\S/g) ?? [];
  let pos = 0;
  class Unknown extends Error {}
  const fail = (): never => { throw new Unknown(); };
  const num = (v: Known): number => (typeof v === 'number' ? v : fail());
  const objectAt = (v: Known) => (v !== null && typeof v === 'object' ? step.heap[v.ref] ?? fail() : fail());
  const orFail = (v: Known | undefined): Known => (v === undefined ? fail() : v);
  const length = (v: Known) => {
    if (lang === 'cpp') unsigned = true;
    if (typeof v === 'string') return lang === 'cpp' && /[^\x00-\x7f]/.test(v) ? fail() : v.length; // C++ counts bytes
    const o = objectAt(v);
    return 'len' in o ? o.len : fail();
  };

  const atom = (): Known => {
    const t = tokens[pos++] ?? fail();
    pointer = lang === 'cpp' && t[0] === '"';
    if (/^["']/.test(t)) return /\\/.test(t) ? fail() : t.slice(1, -1);
    boxed = false;
    if (/^\d/.test(t)) {
      if (t.includes('.')) decimals = true;
      return Number(t);
    }
    if (t === '-') {
      const v = -num(postfix());
      boxed = false;
      return v;
    }
    if (t === '(') {
      const v = sum();
      return tokens[pos++] === ')' ? v : fail();
    }
    if (/^(None|null|nullptr)$/.test(t)) return null;
    if (/^(True|true)$/.test(t)) return true;
    if (/^(False|false)$/.test(t)) return false;
    if (t === 'len' && tokens[pos] === '(') {
      pos++;
      const v = sum();
      return tokens[pos++] === ')' ? length(v) : fail();
    }
    if (!/^[A-Za-z_]/.test(t)) return fail();
    const local = frame.locals.find((l) => l.name === t);
    if (local) return read(local.v, local.type);
    // a Java field used without "this.", or a Python global
    const self = lang !== 'python' ? frame.locals.find((l) => l.name === 'this')?.v : undefined;
    const field = self?.k === 'r' ? step.heap[self.id] : undefined;
    if (field?.kind === 'object') {
      const f = field.fields.find((x) => x.name === t);
      if (f || lang === 'java') return read(f?.v, f?.type);
    }
    const shared = lang === 'cpp' ? step.statics?.find((c) => c.cls === 'global variables')?.fields.find((x) => x.name === t) : undefined;
    if (shared) return read(shared.v, shared.type);
    const global = lang === 'python' && !frame.file ? step.stack[0]?.locals.find((l) => l.name === t) : undefined;
    return orFail(known(global?.v));
  };
  const postfix = (): Known => {
    let v = atom();
    for (;;) {
      const at = lang === 'cpp' && dots.includes(tokens[pos]) && tokens[pos + 1] === 'at' && tokens[pos + 2] === '('; // v.at(i)
      if (tokens[pos] === '[' || at) {
        pos += at ? 3 : 1;
        const i = sum();
        if (tokens[pos++] !== (at ? ')' : ']')) fail();
        pointer = false;
        if (typeof v === 'string') {
          v = orFail(v[num(i) < 0 && lang === 'python' ? v.length + num(i) : num(i)]);
          continue;
        }
        const o = objectAt(v);
        if (o.kind === 'map') v = read(o.entries.find((e) => known(e.k) === i)?.v);
        else if (o.kind === 'array' || o.kind === 'list') v = read(o.items[num(i) < 0 && lang === 'python' ? o.len + num(i) : num(i)], itemType(o.type));
        else fail();
      } else if (dots.includes(tokens[pos])) {
        const name = tokens[pos + 1];
        pos += 2;
        if (lang === 'java' && (name === 'length' || name === 'size')) {
          if (tokens[pos] === '(' && tokens[pos + 1] === ')') pos += 2;
          v = length(v);
          boxed = false;
          continue;
        }
        if (lang === 'cpp' && /^(size|length|empty)$/.test(name) && tokens[pos] === '(' && tokens[pos + 1] === ')') {
          pos += 2;
          const n = length(v);
          v = name === 'empty' ? n === 0 : n;
          pointer = false;
          continue;
        }
        const o = objectAt(v);
        const f = o.kind === 'object' && tokens[pos] !== '(' ? o.fields.find((x) => x.name === name) : undefined;
        v = read(f?.v, f?.type);
      } else if (tokens[pos] === '(') return fail(); // a call: only the program can answer
      else return v;
    }
  };
  const product = (): Known => {
    let v = postfix();
    while (['*', '/', '//', '%'].includes(tokens[pos])) {
      const op = tokens[pos++];
      if (op === '/' && lang !== 'python' && decimals) fail();
      const a = num(v), b = num(postfix());
      if (op !== '*' && (b === 0 || (unsigned && (a < 0 || b < 0)))) fail();
      if (op === '/' && lang !== 'python' && decimals) fail();
      boxed = false;
      if (op === '*') v = a * b;
      else if (op === '//') v = Math.floor(a / b);
      else if (op === '%') v = lang === 'python' ? a - b * Math.floor(a / b) : a % b;
      else v = lang !== 'python' && Number.isInteger(a) && Number.isInteger(b) ? Math.trunc(a / b) : a / b;
    }
    return v;
  };
  const sum = (): Known => {
    let v = product();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const minus = tokens[pos++] === '-';
      const b = num(product());
      v = num(v) + (minus ? -b : b);
      boxed = false;
    }
    return v;
  };
  try {
    const v = sum();
    if (unsigned && typeof v === 'number' && v < 0) return undefined; // it wrapped around to a huge number
    if (lang !== 'python' && Number.isInteger(v) && Math.abs(v as number) > 2 ** 31 - 1) return undefined; // an int would have overflowed
    return pos === tokens.length ? { v, boxed, pointer, unsigned } : undefined;
  } catch (e) {
    if (e instanceof Unknown) return undefined;
    throw e;
  }
}

/** Is this side of a Java == a char, and not a String? */
function isChar(text: string, step: Step): boolean {
  const name = text.trim();
  return /^'.*'$/.test(name) || step.stack[step.stack.length - 1].locals.some((l) => l.name === name && l.type === 'char');
}

/** Is this question true at this step? undefined when it can't be told from the variables. */
export function answerAt(key: string, step: Step, lang: Lang): boolean | undefined {
  const frame = step.stack[step.stack.length - 1];
  if (!frame) return undefined;
  const [c] = comparisons(key, lang);
  if (!c) {
    const found = look(key, step, frame, lang);
    const v = found?.v;
    if (v === undefined || typeof v === 'boolean') return v;
    if (lang === 'java') return undefined;
    if (v === null) return false; // Python: None, 0, "" and empty collections count as false; C++: nullptr and 0
    if (lang === 'cpp' && found!.pointer) return true; // and a pointer that isn't null as true
    if (typeof v !== 'object') return !!v;
    if (lang === 'cpp') return undefined;
    const o = step.heap[v.ref];
    return o && 'len' in o ? o.len > 0 : undefined;
  }
  const left = look(key.slice(0, c.at), step, frame, lang), right = look(key.slice(c.end), step, frame, lang);
  if (!left || !right) return undefined;
  const a = left.v, b = right.v;
  const object = (v: Known) => v !== null && typeof v === 'object';
  if (c.op === 'in') {
    if (typeof b === 'string') return typeof a === 'string' ? b.includes(a) : undefined;
    const o = object(b) ? step.heap[(b as { ref: number }).ref] : undefined;
    const items = o?.kind === 'map' ? o.entries.map((e) => e.k) : o?.kind === 'list' || o?.kind === 'array' ? o.items : null;
    if (!items || object(a) || !o || !('len' in o) || items.length < o.len || items.some((x) => x.k === 'r')) return undefined;
    return items.some((x) => known(x) === a);
  }
  if (left.unsigned !== right.unsigned && [a, b].some((x) => typeof x === 'number' && x < 0)) return undefined; // -1 < v.size() is false in C++
  if (object(a) || object(b)) {
    if (object(a) !== object(b)) return c.op === '==' || c.op === 'is' ? false : undefined; // an object is never None
    if (!step.heap[(a as { ref: number }).ref] || !step.heap[(b as { ref: number }).ref]) return undefined;
    if (lang === 'cpp' && !(left.pointer && right.pointer)) return undefined;
    const sameObject = (a as { ref: number }).ref === (b as { ref: number }).ref;
    return c.op === 'is' || (c.op === '==' && lang !== 'python') ? sameObject : undefined; // == on objects runs __eq__
  }
  if (c.op === '==' || c.op === 'is') {
    if (a === null || b === null) return a === b;
    if (c.op === 'is') return typeof a === 'boolean' && typeof b === 'boolean' ? a === b : undefined;
    if (lang === 'java') {
      if (typeof a !== typeof b || (left.boxed && right.boxed)) return undefined; // 'A' == 65, or two Integer objects
      if (typeof a === 'string' && !(isChar(key.slice(0, c.at), step) || isChar(key.slice(c.end), step))) return undefined; // same text isn't always the same String
      return a === b;
    }
    if (lang === 'cpp' && (typeof a === 'string' || typeof b === 'string')) {
      if (typeof a !== typeof b || (left.pointer && right.pointer)) return undefined; // 'A' == 65, or two char* (== compares where they point)
    }
    return typeof a === 'string' || typeof b === 'string' ? a === b : Number(a) === Number(b); // True == 1
  }
  if (typeof a !== typeof b || a === null || b === null || (left.pointer && right.pointer)) return undefined;
  return c.op === '<' ? a < b : a > b;
}

/** The truth table row the program is on at this step, or null when a part can't be told. */
export function rowAt(expr: Expr, step: Step, lang: Lang): Row | null {
  const row: Row = {};
  const missing: string[] = [];
  for (const key of atomsOf(expr)) {
    const v = answerAt(key, step, lang);
    if (v === undefined) missing.push(key);
    else row[key] = v;
  }
  if (!missing.length) return row;
  // Parts the program never gets to don't matter: "node is not None and node.value > 3".
  const seen = new Set<string>();
  evaluate(expr, row, seen);
  return missing.some((k) => seen.has(k)) ? null : row;
}
