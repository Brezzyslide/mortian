import { useEffect, useState } from 'react';
import { api, fetchBlob } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, useAction, useLoad } from '../components/ui';
import { dateTime } from '../format';

interface Doc {
  id: string;
  kind: string;
  contentType: string;
  sizeBytes: number;
  status: 'submitted' | 'accepted' | 'rejected' | 'replaced';
  uploadedAt: string;
  reviewedAt: string | null;
  reviewNote: string | null;
  numberLast4?: string | null;
  expiresOn?: string | null;
  nameOnDocument?: string | null;
  nameOverrideReason?: string | null;
  capturedAt?: string | null;
}

type NameMatch = 'match' | 'partial' | 'mismatch';
interface Identity {
  items: Record<'id' | 'id_back' | 'id_selfie' | 'proof_of_address', { state: 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired' }>;
  missing: string[];
  complete: boolean;
  expired: boolean;
  idKind: string | null;
  idExpiresOn: string | null;
  names: { profile: string | null; onId: string | null; bank: string | null; idMatch: NameMatch | null; bankMatch: NameMatch | null; overrideReason: string | null };
  bvnCheck: 'passed' | 'failed' | 'pending' | 'not_run';
}

const KIND: Record<string, string> = {
  national_id: 'National ID / NIN slip',
  drivers_licence: "Driver's licence",
  voters_card: "Voter's card",
  passport: 'Passport',
  proof_of_address: 'Proof of address',
  id_back: 'Back of the ID',
  id_selfie: 'Customer holding the ID (camera)',
  other: 'Other',
};
const ID_KINDS = ['national_id', 'drivers_licence', 'voters_card', 'passport'];
const MATCH: Record<NameMatch, { label: string; tone: string }> = {
  match: { label: 'same name', tone: 'good' },
  partial: { label: 'close: check', tone: 'warn' },
  mismatch: { label: 'different name', tone: 'bad' },
};
const ITEM: Record<keyof Identity['items'], string> = { id: 'ID', id_back: 'Back of ID', id_selfie: 'Holding the ID', proof_of_address: 'Proof of address' };
const ITEM_TONE = { missing: 'neutral', submitted: 'warn', rejected: 'bad', accepted: 'good', expired: 'bad' } as const;
const BVN = { passed: ['BVN check passed', 'good'], failed: ['BVN check failed', 'bad'], pending: ['BVN check waiting', 'warn'], not_run: ['BVN not checked yet', 'neutral'] } as const;

/** The names side by side, how close they are, and what is still needed. Underwriting only. */
function IdentitySummary({ reference, version }: { reference: string; version: number }) {
  const id = useLoad(() => api<Identity>(`/admin/lending/accounts/${reference}/identity`), [reference, version]);
  const s = id.data;
  if (!s?.items || !s.names) return <ErrorBox error={id.error} />;
  const nameRow = (label: string, value: string | null, match: NameMatch | null) => (
    <tr>
      <td>{label}</td>
      <td>{value ?? <span className="muted">not given</span>}</td>
      <td>{match && <span className={`badge ${MATCH[match].tone}`}>{MATCH[match].label}</span>}</td>
    </tr>
  );
  return (
    <div style={{ marginBottom: 12 }}>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        {(Object.keys(ITEM) as (keyof Identity['items'])[]).map((k) => (
          <span key={k} className={`badge ${ITEM_TONE[s.items[k].state]}`}>
            {ITEM[k]}: {s.items[k].state}
          </span>
        ))}
        <span className={`badge ${BVN[s.bvnCheck][1]}`}>{BVN[s.bvnCheck][0]}</span>
      </div>
      {s.expired && <p className="bad-text">The ID expired on {s.idExpiresOn}. No new loan until a renewed ID is accepted.</p>}
      <table>
        <tbody>
          {nameRow('Name on profile', s.names.profile, null)}
          {nameRow(`Name on ID${s.idKind ? ` (${KIND[s.idKind]})` : ''}`, s.names.onId, s.names.idMatch)}
          {nameRow('Name at the bank', s.names.bank, s.names.bankMatch)}
        </tbody>
      </table>
      {s.names.overrideReason && <p className="muted">Different name accepted by a manager: {s.names.overrideReason}</p>}
      {s.names.idMatch === 'mismatch' && !s.names.overrideReason && <p className="bad-text">The ID is in a different name. Only a manager can accept it, with a reason.</p>}
      <p className="muted">The BVN check is a pass or fail from Paystack; it does not return a name. Compare the photo of the customer holding the ID with the ID photo yourself.</p>
    </div>
  );
}
const TONE = { submitted: 'warn', accepted: 'good', rejected: 'bad', replaced: 'neutral' } as const;
const STATUS = { submitted: 'to review', accepted: 'accepted', rejected: 'rejected', replaced: 'replaced by a newer upload' } as const;

/**
 * A customer's ID documents: view (audited), accept, or reject with a reason they will see.
 * Opened from an application (by reference) or from the customer page (by person id).
 */
export function DocumentsPanel(props: { reference: string } | { personId: string }) {
  const { can } = useAuth();
  const key = 'reference' in props ? props.reference : props.personId;
  const list = useLoad(
    () =>
      'reference' in props
        ? api<{ documents: Doc[] }>(`/admin/lending/accounts/${props.reference}/documents`)
        : api<{ documents: Doc[] | null }>(`/admin/customers/${props.personId}`).then((r) => ({ documents: r.documents ?? [] })),
    [key],
  );
  const [open, setOpen] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  if (!can('underwriter', 'manager')) return null;
  // Newest first, replaced uploads last: they are kept for the record only.
  const docs = list.data ? [...(list.data.documents ?? [])].sort((a, b) => Number(a.status === 'replaced') - Number(b.status === 'replaced')) : null;
  const accepted = docs?.some((d) => d.status === 'accepted' && d.kind !== 'proof_of_address');

  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>Documents</h2>
      {'reference' in props && <IdentitySummary reference={props.reference} version={version} />}
      {docs && !accepted && 'reference' in props && <p className="muted">No accepted ID yet. Check one before approving.</p>}
      {docs?.length === 0 && <p className="muted">The customer has not uploaded anything. They can do it in the app.</p>}
      {docs && docs.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Document</th>
              <th>Uploaded</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {docs.map((d) => (
              <tr key={d.id} className={d.status === 'replaced' ? 'muted' : undefined}>
                <td>
                  {KIND[d.kind] ?? d.kind} <span className="muted">({Math.ceil(d.sizeBytes / 1024)} KB)</span>
                  {d.numberLast4 && <div className="muted">Number ending {d.numberLast4}</div>}
                  {d.nameOnDocument && <div className="muted">Name on it: {d.nameOnDocument}</div>}
                  {d.expiresOn && <div className="muted">Expires {d.expiresOn}</div>}
                </td>
                <td>{dateTime(d.uploadedAt)}</td>
                <td>
                  <span className={`badge ${TONE[d.status]}`}>{STATUS[d.status]}</span>
                  {d.reviewNote && <div className="muted">{d.reviewNote}</div>}
                </td>
                <td>
                  <button className="link" onClick={() => setOpen(open === d.id ? null : d.id)}>
                    {open === d.id ? 'Close' : 'View'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && docs && <Viewer doc={docs.find((d) => d.id === open)!} onReviewed={() => (setOpen(null), list.reload(), setVersion((v) => v + 1))} />}
      <ErrorBox error={list.error} />
    </div>
  );
}

function Viewer({ doc, onReviewed }: { doc: Doc; onReviewed: () => void }) {
  const { can } = useAuth();
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [override, setOverride] = useState('');
  const [needsOverride, setNeedsOverride] = useState(false);
  const load = useAction();
  const action = useAction();
  useEffect(() => {
    let u: string | null = null;
    void load.run(async () => {
      u = URL.createObjectURL(await fetchBlob(`/admin/documents/${doc.id}/file`));
      setUrl(u);
    });
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);
  const decide = (decision: 'accepted' | 'rejected') =>
    action
      .run(() =>
        api(`/admin/documents/${doc.id}/review`, {
          body: { decision, note: note || null, ...(decision === 'accepted' && override.trim() ? { nameOverrideReason: override.trim() } : {}) },
        }),
      )
      .then((ok) => {
        if (ok) onReviewed();
        // The API refused: the name on this ID is someone else's.
        else if (decision === 'accepted' && ID_KINDS.includes(doc.kind)) setNeedsOverride(true);
      });

  return (
    <div style={{ marginTop: 12 }}>
      <p className="muted">Opening a document is recorded in the audit log.</p>
      {url && doc.contentType.startsWith('image/') && <img src={url} alt={`${doc.kind} document`} style={{ maxWidth: '100%', maxHeight: 520, border: '1px solid var(--line)' }} />}
      {url && doc.contentType === 'application/pdf' && (
        <a href={url} target="_blank" rel="noreferrer">
          Open the PDF
        </a>
      )}
      {doc.status === 'submitted' && (
        <div className="row" style={{ marginTop: 10 }}>
          <label style={{ flex: 1 }}>
            Note (needed to reject; the customer sees it)
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Photo is blurred, retake in daylight" />
          </label>
          <button disabled={action.busy || (needsOverride && (!can('manager') || override.trim().length < 10))} onClick={() => void decide('accepted')}>
            Accept
          </button>
          <button className="danger" disabled={action.busy || note.trim().length < 5} onClick={() => void decide('rejected')}>
            Reject
          </button>
        </div>
      )}
      {doc.status === 'submitted' && needsOverride && can('manager') && (
        <label style={{ display: 'block', marginTop: 8 }}>
          Why accept an ID in a different name? (kept in the audit log, 10 characters or more)
          <input value={override} onChange={(e) => setOverride(e.target.value)} placeholder="e.g. Married name; certificate seen in person" />
        </label>
      )}
      <ErrorBox error={load.error ?? action.error} />
    </div>
  );
}
