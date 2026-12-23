import { useMemo, useState } from 'react';
import type { Lang } from './lang';
import { MAX_ATOMS, allRows, atomsOf, evaluate, findConditions, parseLogic, partsOf, rowAt, type Condition, type Expr, type Row } from './logic';
import type { Project, Step } from './types';

/**
 * Logic: a condition from the program (or a typed-in one) as a truth table. While the program runs,
 * the row it is on is marked, with the parts it never had to check. A second formula can be compared
 * with it, to see whether two ways of writing a condition mean the same.
 */
interface Props {
  code: string;
  project: Project | null;
  lang: Lang;
  steps: Step[];
  index: number;
}

const FOLLOW = 'follow';
const OWN = 'own';
const mark = (v: boolean) => <span className={v ? 'lg-t' : 'lg-f'}>{v ? 'T' : 'F'}</span>;

export default function LogicView({ code, project, lang, steps, index }: Props) {
  const [picked, setPicked] = useState(FOLLOW);
  const [own, setOwn] = useState('p and (q or not r)');
  const [other, setOther] = useState('');

  const byFile = useMemo(() => {
    const files = new Map<string, Condition[]>([['', findConditions(code, lang)]]);
    for (const f of project?.files ?? []) files.set(f.path, findConditions(f.code, lang));
    return files;
  }, [code, project, lang]);
  const main = byFile.get('')!;

  // Following: the condition the program decided most recently.
  const following = useMemo(() => {
    for (let i = Math.min(index, steps.length - 1); i >= 0; i--) {
      const s = steps[i];
      const c = s.kind === 'line' && byFile.get(s.file ?? '')?.find((x) => x.line <= s.line && s.line <= x.endLine);
      if (c) return { condition: c, step: s, now: i === index };
    }
    return null;
  }, [steps, index, byFile]);

  const chosen = picked === FOLLOW || picked === OWN ? null : main[Number(picked)];
  const condition = picked === OWN ? null : chosen ?? following?.condition ?? main[0] ?? null;
  const expr = picked === OWN || !condition ? parseLogic(own) : condition.expr;
  const decided = condition && following?.condition === condition ? following : null;
  // A for loop's step is shown before its i++ runs, so its variables aren't what it will compare.
  const row = decided && expr && condition!.kind !== 'for' ? rowAt(expr, decided.step, lang) : null;
  const second = other.trim() ? parseLogic(other) : null;
  const typing = picked === OWN || !condition;

  return (
    <div className="logic">
      <div className="growth-bar">
        <select value={condition || picked === OWN ? picked : OWN} onChange={(e) => setPicked(e.target.value)} aria-label="Condition">
          {main.length + byFile.size > 1 || following ? <option value={FOLLOW}>The program's current condition</option> : null}
          {main.map((c, i) => (
            <option key={i} value={i}>
              line {c.line}: {c.text.length > 50 ? c.text.slice(0, 49) + '…' : c.text}
            </option>
          ))}
          <option value={OWN}>Type one…</option>
        </select>
        {typing && <input className="lg-input" value={own} onChange={(e) => setOwn(e.target.value)} aria-label="Formula" spellCheck={false} />}
      </div>
      {typing && !main.length && (
        <p className="muted">
          This program has no condition with <code>and</code>, <code>or</code> or <code>not</code>, so here is one to play with. You can use{' '}
          <code>and or not xor -&gt; &lt;-&gt;</code> or <code>&amp;&amp; || !</code>.
        </p>
      )}
      {!expr ? (
        <p className="muted">That formula isn't complete yet.</p>
      ) : (
        <Table expr={expr} row={row} second={second} decided={decided} condition={typing ? null : condition} />
      )}
      {expr && (
        <div className="growth-bar lg-compare">
          <span>Does it mean the same as</span>
          <input className="lg-input" value={other} onChange={(e) => setOther(e.target.value)} placeholder="another way to write it" aria-label="Second formula" spellCheck={false} />
          <span>?</span>
        </div>
      )}
      {expr && second && <Verdict a={expr} b={second} />}
      {expr && other.trim() && !second && <p className="muted">That formula isn't complete yet.</p>}
    </div>
  );
}

function Verdict({ a, b }: { a: Expr; b: Expr }) {
  const atoms = atomsOf(a, b);
  if (atoms.length > MAX_ATOMS) return <p className="muted">Together they have more than {MAX_ATOMS} parts, too many to compare.</p>;
  const differ = allRows(atoms).find((r) => evaluate(a, r) !== evaluate(b, r));
  if (!differ) return <div className="banner catch">Yes: they give the same answer in every row.</div>;
  return (
    <div className="banner warn">
      <span>
        No. For example, when {atoms.map((x) => `${x} is ${differ[x]}`).join(' and ')}, the first is {String(evaluate(a, differ))} and the second is{' '}
        {String(evaluate(b, differ))}.
      </span>
    </div>
  );
}

function Table(props: {
  expr: Expr;
  row: Row | null;
  second: Expr | null;
  decided: { step: Step; now: boolean } | null;
  condition: Condition | null;
}) {
  const { expr, row, second, decided, condition } = props;
  const atoms = atomsOf(expr, ...(second ? [second] : []));
  if (atoms.length > MAX_ATOMS) {
    return <p className="muted">This condition has {atoms.length} parts, so its table would have {2 ** atoms.length} rows. Conditions of up to {MAX_ATOMS} parts are shown.</p>;
  }
  const rows = allRows(atoms);
  const results = rows.map((r) => evaluate(expr, r));
  const parts = partsOf(expr);
  const asked = new Set<string>();
  const answer = row ? evaluate(expr, row, asked) : null;
  const skipped = row ? atomsOf(expr).filter((a) => !asked.has(a)) : [];
  // A part that was never checked can be either: mark every row that fits what is known.
  const current = (r: Row) => !!row && [...asked].every((a) => r[a] === row[a]);

  return (
    <>
      {condition && (
        <div className="lg-now">
          <code>{condition.text}</code>
          {row ? (
            <span>
              {decided!.now ? 'is ' : 'was '}
              {mark(answer!)} at line {condition.line}
              {skipped.length > 0 && <span className="muted"> · never checked: {skipped.join(', ')}</span>}
            </span>
          ) : (
            <span className="muted">
              line {condition.line}
              {!decided ? '' : condition.kind === 'for' ? ' · the loop’s variable changes on this same line, so its row can’t be marked' : ' · depends on a call, so its row can’t be marked'}
            </span>
          )}
        </div>
      )}
      {results.every((x) => x) && <p className="lg-note">Always true, whatever its parts are (a tautology).</p>}
      {results.every((x) => !x) && <p className="lg-note">Never true, whatever its parts are (a contradiction).</p>}
      <div className="lg-scroll">
        <table className="lg-table">
          <thead>
            <tr>
              {atoms.map((a) => <th key={a}>{a}</th>)}
              {parts.map((p) => <th key={'p' + p.text} className="lg-part">{p.text}</th>)}
              <th className="lg-result">{expr.text}</th>
              {second && <th className="lg-result">{second.text}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={[current(r) ? 'current' : '', second && evaluate(second, r) !== results[i] ? 'differs' : ''].join(' ').trim() || undefined}>
                {atoms.map((a) => <td key={a} className={current(r) && !asked.has(a) ? 'skipped' : undefined}>{mark(r[a])}</td>)}
                {parts.map((p) => <td key={'p' + p.text} className="lg-part">{mark(evaluate(p, r))}</td>)}
                <td className="lg-result">{mark(results[i])}</td>
                {second && <td className="lg-result">{mark(evaluate(second, r))}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
