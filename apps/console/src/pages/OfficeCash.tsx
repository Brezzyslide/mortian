import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, Notice, Page, useAction, useLoad } from '../components/ui';
import { dateTime, naira, toKobo } from '../format';

interface Deposit {
  reference: string;
  amountKobo: string;
  depositSlip: string;
  bankName: string;
  bankedOn: string;
  recordedBy: string;
  recordedByName: string | null;
  createdAt: string;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
}
interface Count {
  reference: string;
  countedKobo: string;
  bookKobo: string;
  differenceKobo: string;
  reason: string | null;
  status: 'matched' | 'pending' | 'approved' | 'rejected';
  countedBy: string;
  countedByName: string | null;
  createdAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}
interface Summary {
  heldKobo: string;
  counts: Count[];
  unconfirmed: { count: number; totalKobo: string };
  receipts: { reference: string; receiptNumber: string; amountKobo: string; paidAt: string; riderReference: string; recordedByName: string | null }[];
  deposits: Deposit[];
}

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

/** Cash riders hand in at the office: what is held, banking it, and confirming each deposit. */
export function OfficeCash() {
  const { can, claims } = useAuth();
  const { data, error, reload } = useLoad(() => api<Summary>('/admin/dispatch/office-cash'), []);
  const [form, setForm] = useState({ amount: '', depositSlip: '', bankName: '', bankedOn: lagosToday() });
  const record = useAction();
  const confirm = useAction();
  const [count, setCount] = useState({ amount: '', reason: '' });
  const counting = useAction();
  const deciding = useAction();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const counted = count.amount.trim() ? (() => { try { return BigInt(toKobo(count.amount)); } catch { return null; } })() : null;
  const diff = data && counted !== null ? counted - BigInt(data.heldKobo) : null;
  const open = data?.counts.find((c) => c.status === 'pending');

  return (
    <Page title="Office cash">
      <Notice>
        Cash riders hand in at the office is held here until it is banked. Finance records each bank deposit against its slip; a manager who did
        not record it then confirms it on the bank statement.
      </Notice>
      <ErrorBox error={error} />
      {data && (
        <>
          <div className="row" style={{ gap: 32, marginBottom: 16 }}>
            <div>
              <div className="muted">Cash held at the office</div>
              <strong style={{ fontSize: 24 }}>{naira(data.heldKobo)}</strong>
            </div>
            <div>
              <div className="muted">Banked, not yet confirmed</div>
              <strong style={{ fontSize: 24 }}>
                {naira(data.unconfirmed.totalKobo)} ({data.unconfirmed.count})
              </strong>
            </div>
          </div>

          {can('finance') && BigInt(data.heldKobo) > 0n && (
            <form
              className="panel"
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await record.run(() =>
                  api('/admin/dispatch/office-cash/deposits', {
                    body: { amountKobo: toKobo(form.amount), depositSlip: form.depositSlip, bankName: form.bankName, bankedOn: form.bankedOn },
                  }),
                );
                if (ok) (setForm({ amount: '', depositSlip: '', bankName: form.bankName, bankedOn: lagosToday() }), reload());
              }}
            >
              <h2 style={{ marginTop: 0 }}>Record a bank deposit</h2>
              <div className="row">
                <label>
                  Amount (₦)
                  <input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder={naira(data.heldKobo).replace('₦', '')} required />
                </label>
                <label>
                  Deposit slip number
                  <input value={form.depositSlip} onChange={(e) => setForm({ ...form, depositSlip: e.target.value })} required minLength={3} />
                </label>
                <label>
                  Bank
                  <input value={form.bankName} onChange={(e) => setForm({ ...form, bankName: e.target.value })} required minLength={2} />
                </label>
                <label>
                  Banked on
                  <input type="date" value={form.bankedOn} max={lagosToday()} onChange={(e) => setForm({ ...form, bankedOn: e.target.value })} required />
                </label>
              </div>
              <button disabled={record.busy}>Record deposit</button>
              <ErrorBox error={record.error} />
            </form>
          )}

          <h2>Cash counts</h2>
          {can('finance') && !open && (
            <form
              className="panel"
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await counting.run(() =>
                  api('/admin/dispatch/office-cash/counts', { body: { countedKobo: toKobo(count.amount), reason: count.reason.trim() || null } }),
                );
                if (ok) (setCount({ amount: '', reason: '' }), reload());
              }}
            >
              <h3 style={{ marginTop: 0 }}>Count the cash</h3>
              <p className="muted">Count the notes in the office and enter the total. Do not look at the figure above first.</p>
              <div className="row">
                <label>
                  Counted (₦)
                  <input value={count.amount} onChange={(e) => setCount({ ...count, amount: e.target.value })} required inputMode="decimal" />
                </label>
                {diff !== null && diff !== 0n && (
                  <label style={{ flex: 1 }}>
                    Why it differs ({diff < 0n ? `${naira((-diff).toString())} short` : `${naira(diff.toString())} over`})
                    <input value={count.reason} onChange={(e) => setCount({ ...count, reason: e.target.value })} required minLength={5} maxLength={500} />
                  </label>
                )}
              </div>
              <button disabled={counting.busy}>Record count</button>
              <ErrorBox error={counting.error} />
            </form>
          )}
          {open && <p className="muted">Count {open.reference} has a difference and is waiting for a manager. Record the next count after it is decided.</p>}
          <ErrorBox error={deciding.error} />
          {data.counts.length === 0 && <p className="muted">No counts yet.</p>}
          {data.counts.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Count</th>
                  <th className="num">Counted</th>
                  <th className="num">Books</th>
                  <th className="num">Difference</th>
                  <th>Counted by</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {data.counts.map((c) => {
                  const d = BigInt(c.differenceKobo);
                  return (
                    <tr key={c.reference}>
                      <td>
                        {c.reference}
                        {c.reason && <div className="muted">{c.reason}</div>}
                      </td>
                      <td className="num">{naira(c.countedKobo)}</td>
                      <td className="num">{naira(c.bookKobo)}</td>
                      <td className="num">{d === 0n ? '—' : d < 0n ? `${naira((-d).toString())} short` : `${naira(d.toString())} over`}</td>
                      <td>
                        {c.countedByName ?? '—'} · {dateTime(c.createdAt)}
                      </td>
                      <td>
                        {c.status === 'matched' && 'Matched'}
                        {(c.status === 'approved' || c.status === 'rejected') &&
                          `${c.status === 'approved' ? 'Approved, posted' : 'Rejected, recount'} by ${c.decidedByName ?? '—'}${c.decisionNote ? `: ${c.decisionNote}` : ''}`}
                        {c.status === 'pending' &&
                          (can('manager') && c.countedBy !== claims?.sub ? (
                            <div className="row" style={{ gap: 8 }}>
                              <input
                                aria-label={`Note for ${c.reference}`}
                                placeholder="Note (needed to reject)"
                                value={notes[c.reference] ?? ''}
                                onChange={(e) => setNotes({ ...notes, [c.reference]: e.target.value })}
                              />
                              {(['approved', 'rejected'] as const).map((decision) => (
                                <button
                                  key={decision}
                                  className="link"
                                  disabled={deciding.busy}
                                  onClick={() =>
                                    void deciding
                                      .run(() =>
                                        api(`/admin/dispatch/office-cash/counts/${c.reference}/decision`, {
                                          body: { decision, note: notes[c.reference]?.trim() || null },
                                        }),
                                      )
                                      .then((ok) => ok && reload())
                                  }
                                >
                                  {decision === 'approved' ? 'Approve and post' : 'Reject, recount'}
                                </button>
                              ))}
                            </div>
                          ) : (
                            <span className="muted">Waiting for a manager</span>
                          ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          <h2>Deposits</h2>
          <ErrorBox error={confirm.error} />
          {data.deposits.length === 0 && <p className="muted">None yet.</p>}
          {data.deposits.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Deposit</th>
                  <th>Banked</th>
                  <th>Slip</th>
                  <th className="num">Amount</th>
                  <th>Recorded by</th>
                  <th>On the bank statement</th>
                </tr>
              </thead>
              <tbody>
                {data.deposits.map((d) => (
                  <tr key={d.reference}>
                    <td>{d.reference}</td>
                    <td>
                      {d.bankedOn} · {d.bankName}
                    </td>
                    <td>{d.depositSlip}</td>
                    <td className="num">{naira(d.amountKobo)}</td>
                    <td>{d.recordedByName ?? '—'}</td>
                    <td>
                      {d.confirmedAt ? (
                        `Confirmed by ${d.confirmedByName ?? '—'}, ${dateTime(d.confirmedAt)}`
                      ) : can('manager') && d.recordedBy !== claims?.sub ? (
                        <button
                          className="link"
                          disabled={confirm.busy}
                          onClick={() => void confirm.run(() => api(`/admin/dispatch/office-cash/deposits/${d.reference}/confirm`, { body: {} })).then((ok) => ok && reload())}
                        >
                          Confirm it is on the statement
                        </button>
                      ) : (
                        <span className="muted">Waiting for a manager</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2>Cash received</h2>
          {data.receipts.length === 0 && <p className="muted">None yet.</p>}
          {data.receipts.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Receipt</th>
                  <th>Rider</th>
                  <th className="num">Amount</th>
                  <th>Recorded</th>
                </tr>
              </thead>
              <tbody>
                {data.receipts.map((r) => (
                  <tr key={r.reference}>
                    <td>{r.receiptNumber}</td>
                    <td>{r.riderReference}</td>
                    <td className="num">{naira(r.amountKobo)}</td>
                    <td>
                      {dateTime(r.paidAt)} · {r.recordedByName ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </Page>
  );
}
