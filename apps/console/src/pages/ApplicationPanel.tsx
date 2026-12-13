import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, useAction, useLoad } from '../components/ui';
import { naira, toKobo } from '../format';

type State = 'pending' | 'accepted' | 'rejected';
type Item = 'profile' | 'details' | 'guarantors';
interface Answers {
  address: { line: string; area: string; landmark: string; lga: string; state: string; yearsAtAddress: number };
  work: { type: string; name: string | null; years: number };
  incomeBand: string;
  rentBand: string;
  otherLoans: { lender: string; monthlyPaymentKobo: string }[];
  repaymentSource: string;
  repaymentSourceOther: string | null;
}
interface Application {
  reference: string;
  productCode: string;
  profile: { version: number; answers: Answers };
  newerProfileVersion: number | null;
  details: Record<string, unknown>;
  guarantors: { id: string; name: string; phone: string; relationship: string; address: string | null; enteredBy: 'applicant' | 'staff' }[];
  declarations: Record<string, string>;
  items: Record<Item, { state: State; note: string | null; reviewedAt: string | null }>;
  documents: { kind: string; state: string }[];
  missing: string[];
  complete: boolean;
  frozenAt: string | null;
}
interface Affordability {
  monthlyRepaymentKobo: string;
  monthlyCommitmentsKobo: string;
  incomeLowerEdgeKobo: string;
  ratioBps: number | null;
  warn: boolean;
  thresholdBps: number;
}

export const BAND: Record<string, string> = {
  under_50k: 'Under ₦50k',
  '50k_150k': '₦50k–150k',
  '150k_300k': '₦150k–300k',
  '300k_600k': '₦300k–600k',
  over_600k: 'Over ₦600k',
  none: 'None',
  under_20k: 'Under ₦20k',
  '20k_50k': '₦20k–50k',
  '50k_100k': '₦50k–100k',
  over_100k: 'Over ₦100k',
};
const ITEM_LABEL: Record<Item, string> = { profile: 'Applicant details', details: 'Product details', guarantors: 'Guarantors' };
const TONE: Record<string, string> = { pending: 'warn', submitted: 'warn', accepted: 'good', rejected: 'bad', missing: 'neutral', expired: 'bad' };
const DOC_LABEL: Record<string, string> = { purchase_quote: "Seller's quote", school_invoice: "School's bill", cac_certificate: 'CAC certificate', drivers_licence: "Driver's licence" };
const words = (k: string) => k.replace(/Kobo$/, '').replace(/([A-Z])/g, ' $1').toLowerCase();

function DetailRows({ details }: { details: Record<string, unknown> }) {
  return (
    <>
      {Object.entries(details)
        .filter(([k]) => k !== 'productCode')
        .map(([k, v]) => {
          if (v && typeof v === 'object') {
            const b = v as { bankName: string; accountNumber: string; accountName: string };
            return (
              <tr key={k}>
                <th>{words(k)}</th>
                <td>
                  {b.bankName} {b.accountNumber}, {b.accountName} <span className="badge warn">customer-entered</span>
                  <div className="muted">Not paid until staff confirm this account with the payee directly.</div>
                </td>
              </tr>
            );
          }
          return (
            <tr key={k}>
              <th>{words(k)}</th>
              <td>{k.endsWith('Kobo') && typeof v === 'string' ? naira(v) : v === null ? '—' : String(v)}</td>
            </tr>
          );
        })}
    </>
  );
}

/** The in-app application: what the applicant gave, per-part review, and what is still needed. */
export function ApplicationPanel({ reference, version = 0 }: { reference: string; version?: number }) {
  const { can } = useAuth();
  const app = useLoad(() => api<Application>(`/admin/lending/accounts/${reference}/application`), [reference, version]);
  if (!can('underwriter', 'manager')) return null;
  const a = app.data;
  if (!a?.items) {
    return (
      <div className="panel">
        <h2 style={{ marginTop: 0 }}>Application</h2>
        <p className="muted">No in-app application on this account. Approval needs one; ask the customer to apply in the app.</p>
      </div>
    );
  }
  const p = a.profile.answers;
  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>Application</h2>
      {a.complete ? <p className="ok">Every part and document is accepted.</p> : <p className="muted">Still to accept: {a.missing.map((m) => ITEM_LABEL[m as Item] ?? DOC_LABEL[m] ?? m).join(', ')}.</p>}
      {a.newerProfileVersion && <p className="muted">The customer has since changed their details (version {a.newerProfileVersion}); this application uses version {a.profile.version}.</p>}

      <Part reference={reference} item="profile" a={a} onDone={app.reload}>
        <table>
          <tbody>
            <tr>
              <th>Address</th>
              <td>
                {p.address.line}, {p.address.area} (near {p.address.landmark}), {p.address.lga}, {p.address.state}. {p.address.yearsAtAddress} yr there
              </td>
            </tr>
            <tr>
              <th>Work</th>
              <td>
                {p.work.type.replace('_', '-')}
                {p.work.name ? `, ${p.work.name}` : ''}, {p.work.years} yr
              </td>
            </tr>
            <tr>
              <th>Monthly income</th>
              <td>{BAND[p.incomeBand]}</td>
            </tr>
            <tr>
              <th>Monthly rent</th>
              <td>{BAND[p.rentBand]}</td>
            </tr>
            <tr>
              <th>Other loans</th>
              <td>{p.otherLoans.length ? p.otherLoans.map((l) => `${l.lender} ${naira(l.monthlyPaymentKobo)}/month`).join('; ') : 'None'}</td>
            </tr>
            <tr>
              <th>Will repay from</th>
              <td>{p.repaymentSourceOther ?? p.repaymentSource.replace('_', ' ')}</td>
            </tr>
          </tbody>
        </table>
      </Part>
      <Part reference={reference} item="details" a={a} onDone={app.reload}>
        <table>
          <tbody>
            <DetailRows details={a.details} />
          </tbody>
        </table>
      </Part>
      <Part reference={reference} item="guarantors" a={a} onDone={app.reload}>
        <ul>
          {a.guarantors.map((g) => (
            <li key={g.id}>
              {g.name}, {g.relationship}, {g.phone}
              {g.address ? `, ${g.address}` : ''} <span className="muted">({g.enteredBy === 'applicant' ? 'entered by applicant' : 'added by staff'})</span>
            </li>
          ))}
        </ul>
      </Part>
      <h3>Documents for this product</h3>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        {a.documents.map((d) => (
          <span key={d.kind} className={`badge ${TONE[d.state] ?? 'neutral'}`}>
            {DOC_LABEL[d.kind] ?? d.kind}: {d.state}
          </span>
        ))}
      </div>
      <p className="muted">Review the documents in the documents panel. Declarations ticked {a.declarations['truthful']?.slice(0, 10)} (wording {a.declarations['version']}).</p>
      <ErrorBox error={app.error} />
    </div>
  );
}

function Part({ reference, item, a, onDone, children }: { reference: string; item: Item; a: Application; onDone: () => void; children: React.ReactNode }) {
  const it = a.items[item];
  const [note, setNote] = useState('');
  const action = useAction();
  const decide = (decision: 'accepted' | 'rejected') =>
    action.run(() => api(`/admin/lending/accounts/${reference}/application/review`, { body: { item, decision, note: note || null } })).then((ok) => ok && (setNote(''), onDone()));
  return (
    <div style={{ marginBottom: 12 }}>
      <h3>
        {ITEM_LABEL[item]} <span className={`badge ${TONE[it.state]}`}>{it.state}</span>
      </h3>
      {it.note && <p className="muted">Rejected: {it.note}</p>}
      {children}
      {!a.frozenAt && it.state !== 'accepted' && (
        <div className="row">
          <label>
            Note (needed to reject; the applicant sees it)
            <input value={note} onChange={(e) => setNote(e.target.value)} aria-label={`Note on ${ITEM_LABEL[item]}`} />
          </label>
          <button disabled={action.busy} onClick={() => void decide('accepted')} aria-label={`Accept ${ITEM_LABEL[item]}`}>
            Accept
          </button>
          <button disabled={action.busy || note.trim().length < 5} onClick={() => void decide('rejected')} aria-label={`Reject ${ITEM_LABEL[item]}`}>
            Reject
          </button>
        </div>
      )}
      <ErrorBox error={action.error} />
    </div>
  );
}

/** Beside the approval form: the repayment against income and commitments. Informs; never decides. */
export function AffordabilityLine({ reference, tier, price }: { reference: string; tier: string; price: string }) {
  const [r, setR] = useState<Affordability | null>(null);
  useEffect(() => {
    setR(null);
    let kobo: string;
    try {
      kobo = toKobo(price);
    } catch {
      return;
    }
    if (!tier || !/^\d+$/.test(kobo) || kobo === '0') return;
    const t = setTimeout(() => {
      api<Affordability>(`/admin/lending/accounts/${reference}/affordability?tier=${encodeURIComponent(tier)}&price=${kobo}`).then(setR, () => setR(null));
    }, 300);
    return () => clearTimeout(t);
  }, [reference, tier, price]);
  if (!r) return null;
  const pct = (b: number) => `${(b / 100).toFixed(0)}%`;
  return (
    <p className={r.warn ? 'bad-text' : 'muted'} role="note">
      About {naira(r.monthlyRepaymentKobo)} a month, plus {naira(r.monthlyCommitmentsKobo)} of stated rent and loans,{' '}
      {r.ratioBps === null ? 'against an income band that starts at ₦0: cannot be worked out.' : `is ${pct(r.ratioBps)} of the lowest income in their band (${naira(r.incomeLowerEdgeKobo)}).`}
      {r.warn && ` Above ${pct(r.thresholdBps)}: check they can afford it.`} This informs your decision; it does not make it.
    </p>
  );
}
