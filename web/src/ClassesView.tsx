import { useMemo } from 'react';
import { ancestry, classTree, holdings, isShared, replaces, runningIndex, runningMethod, type ClassNode, type Holds, type Running } from './classes';
import type { Lang } from './lang';
import type { ClassInfo, Step } from './types';

/**
 * Classes: the program's own classes, each under the class it extends, with its attributes and
 * methods. As the program runs, the method being run is marked in the class it's written in, which
 * shows where an inherited or overridden method really comes from.
 */
interface Props {
  lang: Lang;
  classes: ClassInfo[];
  steps: Step[];
  index: number;
}

interface Ctx {
  lang: Lang;
  classes: ClassInfo[];
  holds: Map<string, Holds[]>;
  alive: Map<string, number>; // class -> objects of exactly that class at this step
  shared: Map<string, string>; // "Dog.count" -> its value now
  running: Running | null;
}

const KIND_LABEL: Record<ClassInfo['kind'], string | null> = { class: null, abstract: 'abstract', interface: 'interface', enum: 'enum', record: 'record' };

export default function ClassesView({ lang, classes, steps, index }: Props) {
  const roots = useMemo(() => classTree(classes), [classes]);
  const holds = useMemo(() => holdings(classes, steps), [classes, steps]);
  const step = steps[index];
  if (!classes.length) {
    return <div className="memory empty">This program has no classes of its own. Try the <b>Classes</b> or <b>LinkedList</b> example.</div>;
  }

  const alive = new Map<string, number>();
  for (const o of Object.values(step?.heap ?? {})) if (o.kind === 'object') alive.set(o.type, (alive.get(o.type) ?? 0) + 1);
  const shared = new Map<string, string>();
  for (const c of step?.statics ?? []) {
    for (const f of c.fields) if (f.v.k === 'p' || f.v.k === 's') shared.set(`${c.cls}.${f.name}`, f.v.k === 's' ? `"${f.v.v}"` : f.v.v);
  }
  const running = runningMethod(step, classes);
  const ctx: Ctx = { lang, classes, holds, alive, shared, running };

  return (
    <div className="classes">
      <p className="cl-running">
        {running ? (
          running.on && running.on !== running.from ? (
            <>Running <b>{running.method}()</b> on a <b>{running.on}</b>. The method comes from <b>{running.from}</b>.</>
          ) : (
            <>Running <b>{running.method}()</b> of <b>{running.from}</b>.</>
          )
        ) : (
          <span className="muted">Not inside a class's method at this step.</span>
        )}
      </p>
      <div className="cl-forest">
        {roots.map((n, i) => <Branch key={i} node={n} ctx={ctx} />)}
      </div>
    </div>
  );
}

function Branch({ node, ctx }: { node: ClassNode; ctx: Ctx }) {
  return (
    <div className="cl-branch">
      <ClassBox node={node} ctx={ctx} />
      {node.children.length > 0 && (
        <div className="cl-children">
          {node.children.map((c, i) => <Branch key={i} node={c} ctx={ctx} />)}
        </div>
      )}
    </div>
  );
}

function ClassBox({ node, ctx }: { node: ClassNode; ctx: Ctx }) {
  const { info } = node;
  const { running } = ctx;
  const above = ancestry(info, ctx.classes).slice(1);
  const shared = isShared(info.cls, ctx.classes); // the trace only says "Node", so its objects can't be counted
  const current = running?.info === info ? runningIndex(running) : -1;
  const isConstructor = (name: string) => name === '__init__' || name === info.cls || name[0] === '~';
  const inherited = above.flatMap((c) =>
    c.methods
      .filter((m) => m.name !== '__init__' && m.name !== c.cls && m.name[0] !== '~' && !m.static && !m.abstract && !info.methods.some((x) => replaces(x, m, ctx.lang)))
      .map((m) => ({ m, from: c.cls })))
    .filter(({ m }, i, all) => all.findIndex((x) => replaces(x.m, m, ctx.lang)) === i);
  const count = shared ? 0 : ctx.alive.get(info.cls) ?? 0;
  const holds = (ctx.holds.get(info.cls) ?? []).filter((h) => !shared || info.fields.some((f) => f.name === h.field));

  return (
    <div className={'cl-box' + (running?.on === info.cls && (!shared || running.info === info) ? ' object' : '')}>
      <div className="cl-head">
        <b>{shared && info.owner ? info.owner + '.' : ''}{info.cls}</b>
        {KIND_LABEL[info.kind] && <span className="badge static">{KIND_LABEL[info.kind]}</span>}
        {count > 0 && <span className="muted">{count} object{count === 1 ? '' : 's'}</span>}
      </div>
      {(node.parent || node.others.length > 0) && <div className="cl-bases muted">extends {[node.parent, ...node.others].filter(Boolean).join(', ')}</div>}
      {info.fields.length > 0 && (
        <ul>
          {info.fields.map((f) => (
            <li key={f.name}>
              {f.name}
              {f.type && <span className="muted">: {f.type}</span>}
              {f.static && info.kind !== 'enum' && (
                <span className="muted" title="One value, shared by the whole class">
                  {' '}(shared{ctx.shared.has(`${info.cls}.${f.name}`) ? `, now ${ctx.shared.get(`${info.cls}.${f.name}`)}` : ''})
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {(info.methods.length > 0 || inherited.length > 0) && (
        <ul>
          {info.methods.map((m, i) => {
            const overrides = !isConstructor(m.name) && above.find((c) => c.methods.some((x) => replaces(m, x, ctx.lang)));
            return (
              <li key={i} className={i === current ? 'running' : undefined}>
                {m.name}({m.params.join(', ')})
                {m.abstract && <span className="muted"> abstract</span>}
                {m.static && <span className="muted"> static</span>}
                {overrides && <span className="muted"> replaces {overrides.cls}'s</span>}
              </li>
            );
          })}
          {inherited.map(({ m, from }, i) => (
            <li key={'i' + i} className="muted">
              {m.name}({ctx.lang !== 'python' ? m.params.join(', ') : ''}) from {from}
            </li>
          ))}
        </ul>
      )}
      {holds.length > 0 && (
        <div className="cl-holds">
          {holds.map((h) => (
            <span key={h.field + h.to}>
              {h.field} → {h.many ? 'many ' : ''}<b>{h.to}</b>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
