// What the Classes tab works out: the inheritance tree, which class holds which, and where the running
// method comes from.
import type { ClassInfo, HeapObj, Step } from './types';

/** "edu.unl.Main$Node" -> "Node", C++'s "zoo::Cat" -> "Cat": how the source names a class. */
export const simpleClass = (cls: string) => cls.slice(Math.max(cls.lastIndexOf('.'), cls.lastIndexOf('$'), cls.lastIndexOf(':')) + 1);

export interface ClassNode {
  info: ClassInfo;
  parent: string | null; // the first of its parents that is one of the program's classes
  others: string[]; // its other parents: library classes, interfaces...
  children: ClassNode[];
}

/** The program's classes as a forest: each under its first parent that is also in the program. */
export function classTree(classes: ClassInfo[]): ClassNode[] {
  const nodes = new Map<ClassInfo, ClassNode>(classes.map((info) => [info, { info, parent: null, others: [], children: [] }]));
  const parents = new Map<ClassInfo, ClassInfo>();
  const roots: ClassNode[] = [];
  for (const node of nodes.values()) {
    const above = (from: ClassInfo): boolean => {
      for (let p: ClassInfo | undefined = from; p; p = parents.get(p)) if (p === node.info) return true;
      return false;
    };
    for (const base of node.info.bases) {
      const parent = named(base, classes, node.info);
      if (!parent || above(parent)) continue;
      parents.set(node.info, parent);
      node.parent = base;
      nodes.get(parent)!.children.push(node);
      break;
    }
    if (!node.parent) roots.push(node);
    node.others = node.info.bases.filter((b) => b !== node.parent && b !== 'object');
  }
  return roots;
}

/** The class a name means inside another class: Stack and Queue can each have their own Node. */
function named(name: string, classes: ClassInfo[], inside: ClassInfo): ClassInfo | undefined {
  const all = classes.filter((c) => c.cls === name);
  return all.find((c) => c.owner === inside.cls || (c.owner && c.owner === inside.owner && c.file === inside.file)) ?? all[0];
}

/** Do several of the program's classes have this name? */
export const isShared = (cls: string, classes: ClassInfo[]) => classes.filter((c) => c.cls === cls).length > 1;

type Method = ClassInfo['methods'][number];

/**
 * Would `m` replace `inherited`? In Java the parameter types have to match too: speak(int) is another method
 * than speak(). (In C++ a parameter's name can be left out, so only their number is compared.)
 */
export function replaces(m: Method, inherited: Method, lang: 'java' | 'python' | 'cpp'): boolean {
  if (m.name !== inherited.name) return false;
  if (lang === 'python') return true;
  if (lang === 'cpp') return m.params.length === inherited.params.length;
  const type = (p: string) => p.slice(0, p.lastIndexOf(' ')).replace(/<.*>/, '');
  return m.params.length === inherited.params.length
    && m.params.every((p, i) => type(p) === type(inherited.params[i]) || /^[A-Z]\d?$/.test(type(inherited.params[i]))); // T can be any type
}

/** A class and everything above it in the program, nearest first. */
export function ancestry(cls: ClassInfo, classes: ClassInfo[]): ClassInfo[] {
  const out: ClassInfo[] = [];
  const queue: (ClassInfo | undefined)[] = [cls];
  while (queue.length) {
    const c = queue.shift();
    if (!c || out.includes(c)) continue;
    out.push(c);
    queue.push(...c.bases.map((b) => named(b, classes, c)));
  }
  return out;
}

export interface Holds {
  field: string;
  to: string;
  many: boolean; // through a list, a map...
}

/** Which of the program's classes each class's objects hold: from the declared types, and from the run itself. */
export function holdings(classes: ClassInfo[], steps: Step[]): Map<string, Holds[]> {
  const names = new Set(classes.map((c) => c.cls));
  const out = new Map<string, Map<string, Holds>>();
  const add = (from: string, h: Holds) => {
    if (!names.has(from) || !names.has(h.to)) return;
    if (!out.has(from)) out.set(from, new Map());
    out.get(from)!.set(h.field + '>' + h.to, h);
  };
  for (const c of classes) {
    if (c.kind === 'enum') continue; // its constants aren't something it holds
    for (const f of c.fields) {
      for (const word of f.type?.match(/[A-Za-z_]\w*/g) ?? []) {
        if (names.has(word)) add(c.cls, { field: f.name, to: word, many: /[[<]/.test(f.type!) && !/^(Optional|optional|(unique|shared|weak)_ptr)\b/.test(f.type!) });
      }
    }
  }
  const seen = new Map<string, Set<HeapObj>>(); // "Drawing.shapes" -> what it pointed at, already looked into
  for (const step of steps) {
    for (const o of Object.values(step.heap)) {
      if (o.kind !== 'object' || !names.has(o.type)) continue;
      for (const f of o.fields) {
        if (f.v.k !== 'r') continue;
        const target = step.heap[f.v.id];
        const key = o.type + '.' + f.name;
        if (!seen.has(key)) seen.set(key, new Set());
        if (!target || seen.get(key)!.has(target)) continue;
        seen.get(key)!.add(target);
        if (target.kind === 'object') add(o.type, { field: f.name, to: target.type, many: false });
        const inside = target.kind === 'list' || target.kind === 'array' ? target.items : target.kind === 'map' ? target.entries.map((e) => e.v) : [];
        for (const v of inside) {
          const item = v.k === 'r' ? step.heap[v.id] : undefined;
          if (item?.kind === 'object') add(o.type, { field: f.name, to: item.type, many: true });
        }
      }
    }
  }
  return new Map([...out].map(([k, m]) => [k, [...m.values()]]));
}

export interface Running {
  method: string; // as the class lists it
  from: string; // the class it's written in
  info: ClassInfo; // that class
  line: number; // the line of its first statement or later: tells methods with the same name apart
  on: string | null; // the class of the object it runs on
}

/** The method the program is in, the class it's written in, and the object's own class. */
export function runningMethod(step: Step | undefined, classes: ClassInfo[]): Running | null {
  const top = step?.stack[step.stack.length - 1];
  if (!top) return null;
  const from = simpleClass(top.cls);
  const owner = simpleClass(top.cls.slice(0, Math.max(0, top.cls.length - from.length - 1)));
  const all = classes.filter((c) => c.cls === from);
  const info = all.find((c) => c.owner === owner && c.file === top.file) ?? all.find((c) => c.file === top.file) ?? all[0];
  if (!info) return null;
  const self = top.locals.find((l) => l.name === 'this' || l.name === 'self')?.v;
  const object = self?.k === 'r' ? step!.heap[self.id] : undefined;
  const method = top.method.startsWith('new ') ? top.method.slice(4) : top.method.replace(/^.*\./, '');
  return { method, from, info, line: top.line, on: object?.kind === 'object' ? object.type : null };
}

/** Which of its class's methods is running: the last one of that name that starts at or above the line. */
export function runningIndex(r: Running): number {
  let found = -1;
  r.info.methods.forEach((m, i) => {
    if (m.name === r.method && (found < 0 || (m.line <= r.line && m.line >= r.info.methods[found].line))) found = i;
  });
  return found;
}
