import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, useAction, useLoad } from '../components/ui';
import { dateTime } from '../format';

interface School {
  schoolName: string;
  studentName: string;
  termLabel: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  recordedBy: string;
  recordedAt: string;
  paid: { at: string; by: string; transferReference: string } | null;
  confirmed: { at: string; by: string; how: string } | null;
}

type AppDetails = { details?: { schoolBank?: { bankName: string; accountNumber: string; accountName: string } } };

const EMPTY = { schoolName: '', studentName: '', termLabel: '', bankName: '', accountNumber: '', accountName: '' };
const FIELDS: [keyof typeof EMPTY, string][] = [
  ['schoolName', 'School'],
  ['studentName', 'Pupil'],
  ['termLabel', 'Term (e.g. 2026/27 second term)'],
  ['bankName', "School's bank"],
  ['accountNumber', 'Account number'],
  ['accountName', 'Account name'],
];

/**
 * School fee accounts: the school the money goes to. An underwriter records it before the
 * agreement is issued (the agreement names it); finance records the transfer after handover.
 */
export function SchoolPanel({ reference, status }: { reference: string; status: string }) {
  const { can } = useAuth();
  const s = useLoad(() => api<{ school: School | null }>(`/admin/lending/accounts/${reference}/school`), [reference]);
  const [form, setForm] = useState(EMPTY);
  const [editing, setEditing] = useState(false);
  const [transfer, setTransfer] = useState('');
  const [how, setHow] = useState('');
  // What the customer typed in their application: shown beside the recorded details, never paid as is.
  const app = useLoad(
    () =>
      api<AppDetails>(`/admin/lending/accounts/${reference}/application`).catch((): AppDetails => ({})),
    [reference],
  );
  const entered = app.data?.details?.schoolBank;
  const action = useAction();
  const school = s.data?.school ?? null;
  const editable = ['applied', 'approved'].includes(status) && can('underwriter');
  const handedOver = !['applied', 'approved', 'contracted', 'deposit_paid', 'declined', 'withdrawn'].includes(status);

  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>School</h2>
      <ErrorBox error={s.error ?? action.error} />
      {s.data && !school && !editing && <p className="muted">Not recorded yet. The agreement cannot be issued without it.</p>}
      {school && !editing && (
        <table>
          <tbody>
            {FIELDS.map(([k, label]) => (
              <tr key={k}>
                <th>{label}</th>
                <td>{school[k]}</td>
              </tr>
            ))}
            <tr>
              <th>Confirmed with the school</th>
              <td>{school.confirmed ? `${dateTime(school.confirmed.at)}: ${school.confirmed.how}` : 'Not yet. Payment is blocked until someone other than the recorder confirms it.'}</td>
            </tr>
            <tr>
              <th>Paid</th>
              <td>{school.paid ? `${dateTime(school.paid.at)}, transfer ${school.paid.transferReference}` : handedOver ? 'Not yet: record the transfer below' : 'After handover'}</td>
            </tr>
          </tbody>
        </table>
      )}
      {entered && (
        <p className="muted">
          Customer-entered in the application: {entered.bankName} {entered.accountNumber}, {entered.accountName}{' '}
          <span className="badge warn">customer-entered</span>
          {school && school.accountNumber !== entered.accountNumber && <strong> Differs from the recorded account.</strong>}
        </p>
      )}
      {school && !school.confirmed && !school.paid && can('underwriter', 'finance', 'manager') && (
        <form
          className="row"
          style={{ marginTop: 12 }}
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await action.run(() => api(`/admin/lending/accounts/${reference}/school/confirm`, { body: { how } }));
            if (ok) (setHow(''), s.reload());
          }}
        >
          <label>
            How you confirmed the account with the school itself (not the customer)
            <input value={how} onChange={(e) => setHow(e.target.value)} placeholder="Called the bursar on the number on the school website" required minLength={10} />
          </label>
          <button disabled={action.busy}>Confirm school account</button>
        </form>
      )}
      {editable && !editing && (
        <button className="link" onClick={() => (setForm(school ? { ...EMPTY, ...Object.fromEntries(FIELDS.map(([k]) => [k, school[k]])) } : EMPTY), setEditing(true))}>
          {school ? 'Change school details' : 'Record school details'}
        </button>
      )}
      {editing && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await action.run(() => api(`/admin/lending/accounts/${reference}/school`, { body: form }));
            if (ok) (setEditing(false), s.reload());
          }}
        >
          <p className="muted">Check the bank details against the school's own invoice. They are fixed once the agreement is issued.</p>
          <div className="row">
            {FIELDS.map(([k, label]) => (
              <label key={k}>
                {label}
                <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} required inputMode={k === 'accountNumber' ? 'numeric' : undefined} />
              </label>
            ))}
          </div>
          <button disabled={action.busy}>Save</button>{' '}
          <button type="button" className="link" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </form>
      )}
      {school && school.confirmed && !school.paid && handedOver && can('finance') && (
        <form
          className="row"
          style={{ marginTop: 12 }}
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await action.run(() => api(`/admin/lending/accounts/${reference}/school/paid`, { body: { transferReference: transfer } }));
            if (ok) (setTransfer(''), s.reload());
          }}
        >
          <label>
            Bank transfer reference
            <input value={transfer} onChange={(e) => setTransfer(e.target.value)} required minLength={4} />
          </label>
          <button disabled={action.busy}>Record payment to the school</button>
        </form>
      )}
    </div>
  );
}
