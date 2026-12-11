import { useEffect, useState } from 'react';
import { api, fetchBlob } from '../api';
import { ErrorBox, useAction, useLoad } from '../components/ui';
import { dateTime } from '../format';

const date = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });

interface Item {
  key: string;
  required: boolean;
  state: 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired' | 'refresh_due';
  ok: boolean;
  expiresOn: string | null;
  note: string | null;
}
interface Doc {
  id: string;
  kind: string;
  contentType: string;
  status: 'submitted' | 'accepted' | 'rejected' | 'replaced';
  uploadedAt: string;
  reviewNote: string | null;
  numberLast4: string | null;
  expiresOn: string | null;
  capturedAt: string | null;
  captureLat: number | null;
  captureLng: number | null;
}
interface Onboarding {
  kind: 'own_bike' | 'financed';
  profile: Record<string, string | number | boolean | null> | null;
  vehicle: { plate: string; make: string; model: string; year: number; colour: string; hasBox: boolean } | null;
  items: Item[];
  complete: boolean;
  missing: string[];
  documents: Doc[];
}

export const ITEM_LABEL: Record<string, string> = {
  profile: 'Details',
  drivers_licence: "Driver's licence",
  vehicle: 'Bike details',
  motorcycle_insurance: 'Insurance',
  vehicle_licence: 'Vehicle licence',
  roadworthiness: 'Roadworthiness (optional)',
  bike_front: 'Photo: front',
  bike_left: 'Photo: left',
  bike_right: 'Photo: right',
  bike_tyres: 'Photo: tyres',
  bike_with_rider: 'Photo: rider with bike',
};
const STATE_TONE = { missing: 'neutral', submitted: 'warn', rejected: 'bad', accepted: 'good', expired: 'bad', refresh_due: 'warn' } as const;
/** Reasons the rider sees; a note adds detail. */
const REASONS = [
  'Not readable',
  'Expired',
  'Wrong licence class (must cover motorcycles)',
  'Name does not match the rider',
  'Plate does not match the bike details',
  'Not the right document',
  'Other',
];

/**
 * One rider's onboarding: what they told us, their bike, and each item to approve or reject with
 * a reason they will see. Approving the rider itself stays on the riders list.
 */
export function RiderReview({ personId, riderName, onChanged }: { personId: string; riderName: string | null; onChanged: () => void }) {
  const { data, error, reload } = useLoad(() => api<Onboarding>(`/admin/dispatch/riders/${personId}/onboarding`), [personId]);
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <p className="muted">Loading…</p>;
  const p = data.profile;
  const latest = (kind: string) => data.documents.filter((d) => d.kind === kind && d.status !== 'replaced').sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
  return (
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Onboarding</h3>
        {data.complete ? <span className="badge good">all items approved</span> : <span className="badge warn">{data.missing.length} still to approve</span>}
      </div>

      {p ? (
        <dl className="facts">
          <dt>Address</dt>
          <dd>
            {String(p.addressLine)}, {String(p.area)}, {String(p.lga)}, {String(p.state)}. Landmark: {String(p.landmark)}
          </dd>
          <dt>Experience</dt>
          <dd>
            {String(p.yearsRiding)} years riding{p.dispatchBefore ? `; dispatch before with ${p.dispatchWith ?? 'unnamed'}` : '; no dispatch work before'}
            {p.androidPhone ? '' : '; says their phone may not last a shift'}
          </dd>
          <dt>Guarantor</dt>
          <dd>
            {String(p.guarantorName)} ({String(p.guarantorRelationship)}), {String(p.guarantorPhone)}, {String(p.guarantorAddress)}
          </dd>
          <dt>Emergency contact</dt>
          <dd>
            {String(p.emergencyName)} ({String(p.emergencyRelationship)}), {String(p.emergencyPhone)}
          </dd>
          <dt>Agreements</dt>
          <dd>
            {String(p.termsVersion)} accepted {dateTime(String(p.termsAcceptedAt))}; location while online accepted {dateTime(String(p.locationConsentAt))}
          </dd>
        </dl>
      ) : (
        <p className="muted">The rider has not filled in their details yet.</p>
      )}
      {data.kind === 'own_bike' &&
        (data.vehicle ? (
          <p>
            Bike: <strong>{data.vehicle.plate}</strong> · {data.vehicle.make} {data.vehicle.model} {data.vehicle.year} · {data.vehicle.colour} ·{' '}
            {data.vehicle.hasBox ? 'has a delivery box' : 'no delivery box'}
          </p>
        ) : (
          <p className="muted">No bike details yet.</p>
        ))}
      <p className="muted small">Check that the name on each document is {riderName ?? 'the rider'}{data.vehicle ? `, and that the plate in the photos is ${data.vehicle.plate}` : ''}.</p>

      <table>
        <thead>
          <tr>
            <th>Item</th>
            <th>State</th>
            <th>Details</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data.items
            .filter((i) => i.key !== 'profile' && i.key !== 'vehicle')
            .map((i) => {
              const d = latest(i.key);
              return (
                <tr key={i.key}>
                  <td>{ITEM_LABEL[i.key] ?? i.key}</td>
                  <td>
                    <span className={`badge ${STATE_TONE[i.state]}`}>{i.state.replace('_', ' ')}</span>
                  </td>
                  <td className="small">
                    {d?.numberLast4 && <>No. …{d.numberLast4} · </>}
                    {d?.expiresOn && <>expires {date(d.expiresOn)} · </>}
                    {d?.capturedAt && (
                      <>
                        taken {dateTime(d.capturedAt)} at {d.captureLat?.toFixed(4)}, {d.captureLng?.toFixed(4)} ·{' '}
                      </>
                    )}
                    {i.note && <span className="bad-text">rejected: {i.note}</span>}
                  </td>
                  <td>
                    {d && (
                      <button className="secondary" onClick={() => setOpen(open === d.id ? null : d.id)}>
                        {open === d.id ? 'Close' : d.status === 'submitted' ? 'Review' : 'View'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
      {open && (
        <ItemViewer
          personId={personId}
          doc={data.documents.find((d) => d.id === open)!}
          onReviewed={() => {
            setOpen(null);
            reload();
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function ItemViewer({ personId, doc, onReviewed }: { personId: string; doc: Doc; onReviewed: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const load = useAction();
  const action = useAction();
  useEffect(() => {
    let u: string | null = null;
    void load.run(async () => {
      u = URL.createObjectURL(await fetchBlob(`/admin/dispatch/riders/${personId}/documents/${doc.id}/file`));
      setUrl(u);
    });
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);
  const rejectNote = [reason, note.trim()].filter(Boolean).join('. ');
  const decide = (decision: 'accepted' | 'rejected') =>
    action
      .run(() => api(`/admin/dispatch/riders/${personId}/documents/${doc.id}/review`, { body: { decision, note: decision === 'rejected' ? rejectNote : null } }))
      .then((ok) => ok && onReviewed());
  return (
    <div style={{ marginTop: 12 }}>
      <p className="muted">Opening a document is recorded in the audit log.</p>
      {url && doc.contentType.startsWith('image/') && <img src={url} alt={ITEM_LABEL[doc.kind] ?? doc.kind} style={{ maxWidth: '100%', maxHeight: 520, border: '1px solid var(--line)' }} />}
      {url && doc.contentType === 'application/pdf' && (
        <a href={url} target="_blank" rel="noreferrer">
          Open the PDF
        </a>
      )}
      {doc.status === 'submitted' && (
        <div className="row" style={{ marginTop: 10, alignItems: 'flex-end' }}>
          <label>
            Reason (to reject)
            <select value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">Choose…</option>
              {REASONS.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          <label style={{ flex: 1 }}>
            Note for the rider
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Retake in daylight" />
          </label>
          <button disabled={action.busy} onClick={() => void decide('accepted')}>
            Accept
          </button>
          <button className="danger" disabled={action.busy || !reason || (reason === 'Other' && note.trim().length < 5)} onClick={() => void decide('rejected')}>
            Reject
          </button>
        </div>
      )}
      <ErrorBox error={load.error ?? action.error} />
    </div>
  );
}
