import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Footprints } from 'lucide-react';
import { differingFields, groupSorts, sortLabel, summary, verdict, verdictCounts, type SortRun } from './compare';
import type { CompareCall, CompareObject, CompareResult } from './types';

/**
 * Compare tab: every call to the program's compare(a, b) / compareTo(o), recorded over the whole run
 * (POST /compare, no line stepping, so a sort of thousands of objects fits), grouped by sort.
 */
type Data = Extract<CompareResult, { ok: true }>;

// Kept while the tab is closed, so switching tabs doesn't re-record a big sort.
let cache: { key: string; data: Data } | null = null;

const PAGE = 200;
const TIMEOUT_S = 8; // Comparisons.TIMEOUT_MS on the server
const fmt = (n: number) => n.toLocaleString();

export default function CompareView({ code, stdin, extra, onStepThrough }: {
  code: string;
  stdin: string;
  extra: Record<string, string>;
  onStepThrough: (n: number) => void;
}) {
  const key = JSON.stringify({ code, stdin, ...extra });
  const [data, setData] = useState<Data | null>(cache?.data ?? null);
  const [ranKey, setRanKey] = useState(cache?.key ?? '');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const record = async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunning(true);
    setError(null);
    try {
      const res = await fetch('/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, stdin, ...extra }),
        signal: ctrl.signal,
      });
      const d: CompareResult = await res.json();
      if (d.ok) {
        cache = { key, data: d };
        setData(d);
        setRanKey(key);
      } else {
        setError(d.error === 'compile' ? 'The program has a compile error.' : d.message);
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError('Cannot reach the Java server.');
    } finally {
      if (abortRef.current === ctrl) setRunning(false);
    }
  };

  // Record when the tab opens, and again when a different test or program is picked; after an
  // edit, offer to record again instead (a big sort takes a few seconds).
  const target = `${extra.runClass ?? ''}#${extra.runMethod ?? ''}`;
  const ranTarget = useMemo(() => {
    try {
      const k = JSON.parse(ranKey) as Record<string, string>;
      return `${k.runClass ?? ''}#${k.runMethod ?? ''}`;
    } catch {
      return null;
    }
  }, [ranKey]);
  useEffect(() => {
    if (code.trim() && (!data || ranTarget !== target)) record();
    return () => abortRef.current?.abort();
    // only on a new target: an edit shows the "record again" note instead
  }, [target]);

  const sorts = useMemo(() => groupSorts(data?.calls ?? []), [data]);
  const stale = !!data && ranKey !== key && !running;

  return (
    <div className="cmp">
      <div className="cmp-bar">
        <span className="muted">
          Every call to your <code>compare(a, b)</code> or <code>compareTo(o)</code>, in order.
        </span>
        <button className="run" onClick={record} disabled={running}>
          {running ? 'Recording…' : data ? 'Record again' : 'Record'}
        </button>
      </div>
      {running && <div className="muted cmp-note">Running the program and recording each comparison. A big sort takes a few seconds.</div>}
      {stale && <div className="muted cmp-note">The code changed since this recording. Record again to update.</div>}
      {error && <div className="banner warn">{error}</div>}
      {data && data.end !== 'finished' && (
        <div className="banner warn">
          {data.end === 'limit'
            ? `Stopped after ${fmt(data.calls.length)} comparisons. Showing those.`
            : `Stopped after ${TIMEOUT_S} seconds with ${fmt(data.started)} comparisons recorded. Showing those; the sort needs more.`}
        </div>
      )}
      {data && data.calls.length === 0 && !running && (
        <div className="cmp-help">
          <h3>No comparisons ran</h3>
          <p>
            This tab lists calls to <code>compare(a, b)</code> in a class that <code>implements Comparator</code>, and to{' '}
            <code>compareTo(o)</code> in a class that <code>implements Comparable</code>, for example while{' '}
            <code>Collections.sort</code>, <code>list.sort</code> or your own sort runs. (Lambda comparators aren't listed.)
          </p>
          <p className="muted">Pick a test next to Run, or a main that sorts objects of your class.</p>
        </div>
      )}
      {data && sorts.map((s, i) => <Sort key={i} sort={s} objects={data.objects} onStepThrough={onStepThrough} />)}
    </div>
  );
}

function Sort({ sort, objects, onStepThrough }: { sort: SortRun; objects: Record<string, CompareObject>; onStepThrough: (n: number) => void }) {
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState<number | null>(null);
  const label = sortLabel(sort);
  const counts = verdictCounts(sort.calls);
  const total = sort.calls.length;
  const obj = (id: number | null) => (id === null ? undefined : objects[String(id)]);

  return (
    <section className="cmp-sort">
      <h4>
        <b>{label.what}</b> <span className="muted">in {label.where}, comparing with</span> <code>{sort.cls}</code>
        <span className="muted"> · {fmt(total)} call{total === 1 ? '' : 's'}</span>
      </h4>
      <div className="cmp-split" title="How the calls came out">
        {(['before', 'tie', 'after'] as const).map((v) =>
          counts[v] ? <span key={v} className={`cmp-split-${v}`} style={{ flexGrow: counts[v] }} /> : null,
        )}
      </div>
      <div className="cmp-legend muted">
        <span><i className="cmp-dot before" /> a first: {fmt(counts.before)}</span>
        <span><i className="cmp-dot tie" /> tie: {fmt(counts.tie)}</span>
        <span><i className="cmp-dot after" /> b first: {fmt(counts.after)}</span>
      </div>
      <table className="cmp-table">
        <thead>
          <tr>
            <th>#</th>
            <th>a</th>
            <th>result</th>
            <th>b</th>
          </tr>
        </thead>
        <tbody>
          {sort.calls.slice(0, shown).map((c) => (
            <Fragment key={c.n}>
              <tr className={open === c.n ? 'open' : undefined} onClick={() => setOpen(open === c.n ? null : c.n)}>
                <td className="muted">{c.n}</td>
                <td className="cmp-obj">{summary(obj(c.a))}</td>
                <td><Result r={c.r} /></td>
                <td className="cmp-obj">{summary(obj(c.b))}</td>
              </tr>
              {open === c.n && (
                <tr className="cmp-detail-row">
                  <td colSpan={4}>
                    <Detail call={c} a={obj(c.a)} b={obj(c.b)} onStepThrough={onStepThrough} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      {shown < total && (
        <button onClick={() => setShown(shown + PAGE * 5)}>
          Show more ({fmt(Math.min(PAGE * 5, total - shown))} of {fmt(total - shown)} left)
        </button>
      )}
    </section>
  );
}

function Result({ r }: { r: number | undefined }) {
  const v = verdict(r);
  const text = v === 'before' ? 'a first' : v === 'after' ? 'b first' : v === 'tie' ? 'tie' : '…';
  return (
    <span className={`cmp-result ${v}`}>
      {text} <span className="cmp-r">{r === undefined ? '' : r < 0 ? `−${-r}` : r}</span>
    </span>
  );
}

function Detail({ call, a, b, onStepThrough }: { call: CompareCall; a?: CompareObject; b?: CompareObject; onStepThrough: (n: number) => void }) {
  const diff = differingFields(a, b);
  const names = [...new Set([...(a?.fields ?? []), ...(b?.fields ?? [])].map(([n]) => n))];
  const av = new Map(a?.fields ?? []);
  const bv = new Map(b?.fields ?? []);
  const v = verdict(call.r);
  const meaning = v === 'before' ? 'negative, so a goes before b' : v === 'after' ? 'positive, so b goes before a' : v === 'tie' ? 'zero, so they count as equal' : 'nothing yet (the run stopped during this call)';
  return (
    <div className="cmp-detail">
      <p>
        Returned <b>{call.r ?? '?'}</b>: {meaning}.
        {diff.size > 0 && <span className="muted"> Highlighted fields differ.</span>}
      </p>
      <table>
        <thead>
          <tr>
            <th />
            <th>a{a ? ` (${a.type})` : ''}</th>
            <th>b{b ? ` (${b.type})` : ''}</th>
          </tr>
        </thead>
        <tbody>
          {names.length === 0 && (
            <tr>
              <td />
              <td>{a ? '' : 'null'}</td>
              <td>{b ? '' : 'null'}</td>
            </tr>
          )}
          {names.map((n) => (
            <tr key={n} className={diff.has(n) ? 'diff' : undefined}>
              <th>{n}</th>
              <td>{av.get(n) ?? ''}</td>
              <td>{bv.get(n) ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => onStepThrough(call.n)} title="Run again and start the step-by-step views at this call">
        <Footprints size={14} /> Step through this call
      </button>
    </div>
  );
}
