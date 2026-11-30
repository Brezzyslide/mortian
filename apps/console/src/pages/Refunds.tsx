import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, Notice, Page, useAction, useLoad } from '../components/ui';
import { dateTime, naira } from '../format';

interface Refund {
  reference: string;
  jobReference: string;
  customerName: string | null;
  amountKobo: string;
  status: 'pending' | 'requesting' | 'processing' | 'processed' | 'failed';
  attempts: number;
  providerRefundId: string | null;
  lastError: string | null;
  updatedAt: string;
  processedAt: string | null;
}

const LABEL: Record<Refund['status'], [string, 'good' | 'warn' | 'bad' | 'neutral']> = {
  pending: ['not sent yet', 'warn'],
  requesting: ['outcome unknown', 'bad'],
  processing: ['with the provider', 'neutral'],
  processed: ['refunded', 'good'],
  failed: ['failed', 'bad'],
};

/** Refunds of paid deliveries cancelled before pickup. Sent to the customer's original payment method. */
export function Refunds() {
  const [all, setAll] = useState(false);
  const { data, error, reload } = useLoad(() => api<{ refunds: Refund[] }>(`/admin/dispatch/refunds${all ? '?all=1' : ''}`), [all]);
  return (
    <Page
      title="Delivery refunds"
      actions={
        <label className="row">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Include completed
        </label>
      }
    >
      <Notice>
        A paid delivery cancelled before pickup is refunded to the customer's original payment method automatically. Only the refunds below need a person.
      </Notice>
      <ErrorBox error={error} />
      {data?.refunds.length === 0 && <p className="muted">Nothing waiting.</p>}
      {data && data.refunds.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Refund</th>
              <th>Delivery</th>
              <th className="num">Amount</th>
              <th>Status</th>
              <th>Last update</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.refunds.map((r) => (
              <RefundRow key={r.reference} r={r} onDone={reload} />
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

function RefundRow({ r, onDone }: { r: Refund; onDone: () => void }) {
  const { can } = useAuth();
  const a = useAction();
  const [providerId, setProviderId] = useState('');
  const [note, setNote] = useState('');
  const run = (fn: () => Promise<unknown>) => a.run(fn).then((ok) => ok && onDone());
  const [label, tone] = LABEL[r.status];
  return (
    <tr>
      <td>
        {r.reference}
        {r.attempts > 1 && <div className="muted">{r.attempts} attempts</div>}
      </td>
      <td>
        {r.jobReference}
        <div className="muted">{r.customerName ?? '—'}</div>
      </td>
      <td className="num">{naira(r.amountKobo)}</td>
      <td>
        <span className={`badge ${tone}`}>{label}</span>
        {r.lastError && <div className="muted" style={{ maxWidth: 320 }}>{r.lastError}</div>}
      </td>
      <td>{dateTime(r.processedAt ?? r.updatedAt)}</td>
      <td>
        <div className="row">
          {['pending', 'failed'].includes(r.status) && can('finance', 'manager') && (
            <button disabled={a.busy} onClick={() => void run(() => api(`/admin/dispatch/refunds/${r.reference}/retry`, { method: 'POST' }))}>
              {r.status === 'failed' ? 'Try again' : 'Send now'}
            </button>
          )}
          {r.status === 'requesting' && (
            <div>
              <p className="muted" style={{ margin: '0 0 6px' }}>
                Check the provider dashboard for {r.reference} before doing anything: sending it again could refund twice.
              </p>
              {can('manager') ? (
                <div className="row">
                  <input aria-label={`Provider refund id for ${r.reference}`} value={providerId} onChange={(e) => setProviderId(e.target.value)} placeholder="Provider refund id, if found" />
                  <input aria-label={`Note for ${r.reference}`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What you checked" />
                  <button
                    disabled={a.busy || !providerId.trim() || note.trim().length < 3}
                    onClick={() => void run(() => api(`/admin/dispatch/refunds/${r.reference}/resolve`, { body: { providerRefundId: providerId.trim(), note: note.trim() } }))}
                  >
                    Provider has it
                  </button>
                  <button
                    className="secondary"
                    disabled={a.busy || note.trim().length < 3}
                    onClick={() => void run(() => api(`/admin/dispatch/refunds/${r.reference}/resolve`, { body: { providerRefundId: null, note: note.trim() } }))}
                  >
                    Provider has no record
                  </button>
                </div>
              ) : (
                <p className="muted">A manager resolves this.</p>
              )}
            </div>
          )}
          {r.status === 'processing' && can('finance', 'manager') && (
            <>
              <button className="secondary" disabled={a.busy} title="Local testing only" onClick={() => void run(() => api('/admin/payments/sandbox/refund-result', { body: { reference: r.reference, outcome: 'processed' } }))}>
                Simulate refunded (sandbox)
              </button>
              <button className="secondary" disabled={a.busy} title="Local testing only" onClick={() => void run(() => api('/admin/payments/sandbox/refund-result', { body: { reference: r.reference, outcome: 'failed' } }))}>
                Simulate failed (sandbox)
              </button>
            </>
          )}
        </div>
        <ErrorBox error={a.error} />
      </td>
    </tr>
  );
}
