import type { DbTable, Step, Value } from './types';

/** Tables: what's in the SQLite databases the program has open, with what the last step changed marked. */
const text = (v: Value) => (v.k === 'null' ? 'NULL' : v.k === 'r' ? '…' : v.v);

export default function TablesView({ step, prev }: { step: Step | undefined; prev: Step | undefined }) {
  if (!step?.dbs?.length) {
    return (
      <div className="growth-help">
        <h3>Watch a database change</h3>
        <p>
          When the program has a SQLite database open (Python's or C++'s <code>sqlite3</code>), its tables appear here, and every step shows the rows it added or changed.
        </p>
        <p className="muted">Try the Database example. Other databases, like MySQL, aren't shown.</p>
      </div>
    );
  }
  return (
    <div className="tables">
      {step.dbs.map((db, d) => (
        <section key={d}>
          <div className="col-title">Database <span className="col-hint">{db.name}</span></div>
          {db.tables.length === 0 && <p className="muted">no tables yet</p>}
          <div className="db-tables">
            {db.tables.map((t) => (
              <TableBox key={t.name} table={t} before={prev?.dbs?.[d]?.tables.find((x) => x.name === t.name)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function TableBox({ table, before }: { table: DbTable; before: DbTable | undefined }) {
  const pk = table.cols.flatMap((c, i) => (c.pk ? [i] : [])); // a key can be several columns
  const keyOf = (row: Value[], i: number) => (pk.length ? JSON.stringify(pk.map((c) => text(row[c]))) : String(i));
  const old = new Map(before?.rows.map((r, i) => [keyOf(r, i), r]));
  return (
    <div className="heap-obj db-table">
      <div className="obj-type">
        {table.name} <span className="obj-meta">{table.count} row{table.count === 1 ? '' : 's'}</span>
      </div>
      <table>
        <thead>
          <tr>
            {table.cols.map((c) => (
              <th key={c.name}>
                {c.name}
                {c.pk && <span className="badge final" title="Primary key: identifies a row">key</span>}
                <small>{c.ref ? '→ ' + c.ref : c.type}</small>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r, i) => {
            const was = old.get(keyOf(r, i));
            return (
              <tr key={keyOf(r, i)} className={before && !was ? 'changed' : undefined}>
                {r.map((v, c) => (
                  <td key={c} className={(v.k === 'null' ? 'muted' : '') + (was && text(was[c] ?? { k: 'null' }) !== text(v) ? ' changed' : '')}>{text(v)}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {table.count > table.rows.length && <div className="muted">the first {table.rows.length} rows</div>}
    </div>
  );
}
