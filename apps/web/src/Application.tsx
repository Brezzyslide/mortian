import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, uploadFile } from './api';
import { shrinkImage } from './shrink';
import { ErrorBox, naira, useAction } from './ui';

/**
 * The in-app loan application: the applicant's details (asked once, "still correct?" after that),
 * the product's own details, a guarantor and three declarations. After sending, the applicant sees
 * each part's review state and fixes only what was rejected.
 */

type Answers = {
  address: { line: string; area: string; landmark: string; lga: string; state: string; yearsAtAddress: number };
  work: { type: string; name: string | null; years: number };
  incomeBand: string;
  rentBand: string;
  otherLoans: { lender: string; monthlyPaymentKobo: string }[];
  repaymentSource: string;
  repaymentSourceOther: string | null;
};
type Guarantor = { name: string; phone: string; relationship: string; address: string };
type Details = Record<string, unknown>;
type State = 'pending' | 'accepted' | 'rejected';
interface AppView {
  reference: string;
  productCode: string;
  status: string;
  profile: { version: number; answers: Answers };
  newerProfileVersion: number | null;
  details: Details;
  guarantors: (Guarantor & { enteredBy: string })[];
  items: Record<'profile' | 'details' | 'guarantors', { state: State; note: string | null }>;
  documents: { kind: string; state: string; note: string | null }[];
  complete: boolean;
}

export const INCOME: Record<string, string> = {
  under_50k: 'Under ₦50,000',
  '50k_150k': '₦50,000 – ₦150,000',
  '150k_300k': '₦150,000 – ₦300,000',
  '300k_600k': '₦300,000 – ₦600,000',
  over_600k: 'Over ₦600,000',
};
const RENT: Record<string, string> = { none: 'No rent', under_20k: 'Under ₦20,000', '20k_50k': '₦20,000 – ₦50,000', '50k_100k': '₦50,000 – ₦100,000', over_100k: 'Over ₦100,000' };
const WORK: Record<string, string> = { employed: 'Employed', self_employed: 'Self-employed', trader: 'Trader', rider: 'Rider', student: 'Student', other: 'Other' };
const REPAY: Record<string, string> = { salary: 'Salary', business_takings: 'Business takings', dispatch_earnings: 'Dispatch earnings', family_support: 'Family support', other: 'Other' };
const DOC: Record<string, { label: string; hint: string }> = {
  purchase_quote: { label: "Seller's quote or invoice", hint: 'A photo of the quote or invoice showing the item, the price and the seller.' },
  school_invoice: { label: "School's fee bill", hint: "The school's bill or invoice for this term." },
  cac_certificate: { label: 'CAC certificate', hint: 'Your business registration certificate.' },
  drivers_licence: { label: "Driver's licence", hint: 'Add it under Profile → Your ID check, or in your rider checks.' },
};
const STATE: Record<string, { label: string; tone: string }> = {
  pending: { label: 'Being checked', tone: 'neutral' },
  submitted: { label: 'Being checked', tone: 'neutral' },
  accepted: { label: 'Accepted', tone: 'good' },
  rejected: { label: 'Needs fixing', tone: 'bad' },
  missing: { label: 'Needed', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'bad' },
};

/** "45,000" or "45000.50" naira → kobo as text. Null when it is not an amount. */
export function toKobo(naira: string): string | null {
  const s = naira.replace(/[,\s₦]/g, '');
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const k = BigInt(whole!) * 100n + BigInt((frac + '00').slice(0, 2));
  return k > 0n ? k.toString() : null;
}
const fromKobo = (k: unknown) => (typeof k === 'string' && /^\d+$/.test(k) ? (Number(BigInt(k) / 100n)).toString() : '');

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label>
    {label}
    {children}
  </label>
);
function Select({ label, value, options, onChange }: { label: string; value: string; options: Record<string, string>; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange(e.target.value)} required>
        <option value="">Choose…</option>
        {Object.entries(options).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
    </Field>
  );
}

// ---------- your details ----------

const EMPTY: Answers = {
  address: { line: '', area: '', landmark: '', lga: '', state: '', yearsAtAddress: 0 },
  work: { type: '', name: '', years: 0 },
  incomeBand: '',
  rentBand: '',
  otherLoans: [],
  repaymentSource: '',
  repaymentSourceOther: null,
};

export function ProfileForm({ initial, onSaved }: { initial: Answers | null; onSaved: (version: number) => void }) {
  const [v, setV] = useState<Answers>(initial ?? EMPTY);
  const [loans, setLoans] = useState(initial?.otherLoans.map((l) => ({ lender: l.lender, naira: fromKobo(l.monthlyPaymentKobo) })) ?? []);
  const a = useAction();
  const addr = (k: keyof Answers['address'], val: string | number) => setV({ ...v, address: { ...v.address, [k]: val } });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          const otherLoans = loans.map((l) => ({ lender: l.lender, monthlyPaymentKobo: toKobo(l.naira) ?? l.naira }));
          const r = await api<{ profile: { version: number } }>('/me/profile/applicant', { method: 'PUT', body: { ...v, otherLoans } });
          onSaved(r.profile.version);
        });
      }}
    >
      <h3>Where you live</h3>
      <Field label="Street address">
        <input value={v.address.line} onChange={(e) => addr('line', e.target.value)} required />
      </Field>
      <Field label="Area">
        <input value={v.address.area} onChange={(e) => addr('area', e.target.value)} required />
      </Field>
      <Field label="Nearest landmark">
        <input value={v.address.landmark} onChange={(e) => addr('landmark', e.target.value)} required />
      </Field>
      <Field label="LGA">
        <input value={v.address.lga} onChange={(e) => addr('lga', e.target.value)} required />
      </Field>
      <Field label="State">
        <input value={v.address.state} onChange={(e) => addr('state', e.target.value)} required />
      </Field>
      <Field label="Years at this address">
        <input type="number" min={0} max={80} value={v.address.yearsAtAddress} onChange={(e) => addr('yearsAtAddress', Number(e.target.value))} required />
      </Field>
      <h3>Your work</h3>
      <Select label="Type of work" value={v.work.type} options={WORK} onChange={(t) => setV({ ...v, work: { ...v.work, type: t } })} />
      <Field label="Employer or business name">
        <input value={v.work.name ?? ''} onChange={(e) => setV({ ...v, work: { ...v.work, name: e.target.value } })} required={!['student', 'other'].includes(v.work.type)} />
      </Field>
      <Field label="Years doing this">
        <input type="number" min={0} max={60} value={v.work.years} onChange={(e) => setV({ ...v, work: { ...v.work, years: Number(e.target.value) } })} required />
      </Field>
      <h3>Money each month</h3>
      <Select label="Monthly income" value={v.incomeBand} options={INCOME} onChange={(x) => setV({ ...v, incomeBand: x })} />
      <Select label="Monthly rent" value={v.rentBand} options={RENT} onChange={(x) => setV({ ...v, rentBand: x })} />
      {loans.map((l, i) => (
        <div key={i} className="row">
          <input aria-label={`Lender ${i + 1}`} placeholder="Lender" value={l.lender} onChange={(e) => setLoans(loans.map((x, j) => (j === i ? { ...x, lender: e.target.value } : x)))} required />
          <input aria-label={`Monthly payment ${i + 1} (₦)`} placeholder="Monthly payment ₦" inputMode="decimal" value={l.naira} onChange={(e) => setLoans(loans.map((x, j) => (j === i ? { ...x, naira: e.target.value } : x)))} required />
          <button type="button" className="link" onClick={() => setLoans(loans.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      {loans.length < 5 && (
        <button type="button" className="link" onClick={() => setLoans([...loans, { lender: '', naira: '' }])}>
          + I pay another loan
        </button>
      )}
      <Select label="How you will repay" value={v.repaymentSource} options={REPAY} onChange={(x) => setV({ ...v, repaymentSource: x })} />
      {v.repaymentSource === 'other' && (
        <Field label="Tell us how">
          <input value={v.repaymentSourceOther ?? ''} onChange={(e) => setV({ ...v, repaymentSourceOther: e.target.value })} required />
        </Field>
      )}
      <button disabled={a.busy}>{a.busy ? 'Saving…' : 'Save and continue'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

function ProfileSummary({ answers }: { answers: Answers }) {
  return (
    <div className="small">
      <div>
        {answers.address.line}, {answers.address.area}, {answers.address.lga}, {answers.address.state}
      </div>
      <div>
        {WORK[answers.work.type]}
        {answers.work.name ? `, ${answers.work.name}` : ''} · {answers.work.years} yr
      </div>
      <div>
        Income {INCOME[answers.incomeBand]} · Rent {RENT[answers.rentBand]}
        {answers.otherLoans.length ? ` · ${answers.otherLoans.length} other loan(s)` : ''}
      </div>
    </div>
  );
}

// ---------- the product ----------

type FieldSpec = { key: string; label: string; kind?: 'naira' | 'number' | 'phone'; optional?: boolean; options?: Record<string, string> };
const PRODUCT_FIELDS: Record<string, FieldSpec[]> = {
  motorcycle_ride_to_own: [
    { key: 'yearsRiding', label: 'Years riding a motorcycle', kind: 'number' },
    { key: 'use', label: 'What the motorcycle is for', options: { dispatch: 'Dispatch work', own_business: 'My own business', personal: 'Personal use' } },
  ],
  phone_financing: [
    { key: 'make', label: 'Phone make (e.g. Tecno)' },
    { key: 'model', label: 'Model' },
    { key: 'storage', label: 'Storage (e.g. 128GB)' },
    { key: 'priceKobo', label: 'Price (₦)', kind: 'naira' },
    { key: 'sellerName', label: 'Seller or shop' },
    { key: 'sellerPhone', label: "Seller's phone", kind: 'phone' },
  ],
  purchase_and_deliver: [
    { key: 'item', label: 'What you want us to buy' },
    { key: 'priceKobo', label: 'Price (₦)', kind: 'naira' },
    { key: 'sellerName', label: 'Seller or shop' },
    { key: 'sellerPhone', label: "Seller's phone", kind: 'phone' },
  ],
  school_fee_financing: [
    { key: 'schoolName', label: 'School name' },
    { key: 'schoolAddress', label: 'School address' },
    { key: 'studentName', label: "Pupil's name" },
    { key: 'className', label: 'Class (e.g. JSS 2)' },
    { key: 'termLabel', label: 'Term (e.g. 2026/27 second term)' },
    { key: 'feeKobo', label: 'Fee amount (₦)', kind: 'naira' },
    { key: 'schoolBank.bankName', label: "School's bank" },
    { key: 'schoolBank.accountNumber', label: "School's account number" },
    { key: 'schoolBank.accountName', label: "School's account name" },
  ],
  business_equipment_finance: [
    { key: 'item', label: 'Equipment' },
    { key: 'supplierName', label: 'Supplier' },
    { key: 'supplierPhone', label: "Supplier's phone", kind: 'phone' },
    { key: 'priceKobo', label: 'Quoted price (₦)', kind: 'naira' },
    { key: 'businessName', label: 'Business name' },
    { key: 'businessActivity', label: 'What the business does' },
    { key: 'cacNumber', label: 'CAC number, if registered', optional: true },
  ],
};

function getPath(o: Details, path: string): unknown {
  return path.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Details)[k] : undefined), o);
}

export function DetailsForm({ productCode, initial, onSubmit, busy }: { productCode: string; initial?: Details | undefined; onSubmit: (d: Details) => void; busy?: boolean }) {
  const fields = PRODUCT_FIELDS[productCode] ?? [];
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, f.kind === 'naira' ? fromKobo(getPath(initial ?? {}, f.key)) : String(getPath(initial ?? {}, f.key) ?? '')])),
  );
  const [bad, setBad] = useState<string | null>(null);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const out: Details = {};
        for (const f of fields) {
          let v: unknown = vals[f.key]?.trim() ?? '';
          if (f.kind === 'naira') {
            v = toKobo(String(v));
            if (!v) return setBad(`${f.label}: enter an amount in naira`);
          }
          if (f.kind === 'number') v = Number(v);
          if (f.optional && v === '') v = null;
          const [a, b] = f.key.split('.');
          if (b) out[a!] = { ...((out[a!] as Details) ?? {}), [b]: v };
          else out[a!] = v;
        }
        setBad(null);
        onSubmit(out);
      }}
    >
      {fields.map((f) =>
        f.options ? (
          <Select key={f.key} label={f.label} value={vals[f.key] ?? ''} options={f.options} onChange={(x) => setVals({ ...vals, [f.key]: x })} />
        ) : (
          <Field key={f.key} label={f.label}>
            <input
              value={vals[f.key] ?? ''}
              inputMode={f.kind === 'naira' ? 'decimal' : f.kind === 'number' || f.kind === 'phone' ? 'numeric' : undefined}
              type={f.kind === 'number' ? 'number' : 'text'}
              onChange={(e) => setVals({ ...vals, [f.key]: e.target.value })}
              required={!f.optional}
            />
          </Field>
        ),
      )}
      {productCode === 'school_fee_financing' && <p className="small muted">We only ever pay the school, after we have checked its bank account with the school.</p>}
      <button disabled={busy}>Continue</button>
      <ErrorBox error={bad} />
    </form>
  );
}

function GuarantorForm({ initial, onSubmit, busy }: { initial?: Guarantor | undefined; onSubmit: (g: Guarantor) => void; busy?: boolean }) {
  const [g, setG] = useState<Guarantor>(initial ?? { name: '', phone: '', relationship: '', address: '' });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(g);
      }}
    >
      <p className="small muted">Someone who knows you and agrees to back this loan. They get their own link to sign.</p>
      <Field label="Guarantor's full name">
        <input value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} required />
      </Field>
      <Field label="Guarantor's phone">
        <input inputMode="numeric" value={g.phone} onChange={(e) => setG({ ...g, phone: e.target.value })} required />
      </Field>
      <Field label="How you know them">
        <input value={g.relationship} onChange={(e) => setG({ ...g, relationship: e.target.value })} required />
      </Field>
      <Field label="Guarantor's address">
        <input value={g.address} onChange={(e) => setG({ ...g, address: e.target.value })} required />
      </Field>
      <button disabled={busy}>Continue</button>
    </form>
  );
}

// ---------- apply ----------

const DECLARE = {
  truthful: 'The information I have given is true and complete.',
  creditCheck: 'I agree to a credit check and to my BVN being validated.',
  termsRead: 'I have read how the loan works, including what happens if I miss payments.',
} as const;

export function ApplicationForm({ productCode, onDone }: { productCode: string; onDone: (r: { reference: string }) => void }) {
  const [profile, setProfile] = useState<{ version: number; answers: Answers } | null | undefined>(undefined);
  const [step, setStep] = useState<'profile' | 'confirm' | 'details' | 'guarantor' | 'declare'>('confirm');
  const [version, setVersion] = useState<number | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [guarantor, setGuarantor] = useState<Guarantor | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const a = useAction();
  const loadProfile = useCallback(
    () =>
      api<{ profile: { version: number; answers: Answers } | null }>('/me/profile/applicant').then((r) => {
        setProfile(r.profile);
        if (!r.profile) setStep('profile');
      }),
    [],
  );
  useEffect(() => void loadProfile().catch(() => setProfile(null)), [loadProfile]);
  if (profile === undefined) return <p className="muted">Loading…</p>;

  return (
    <div>
      {step === 'profile' && (
        <ProfileForm
          initial={profile?.answers ?? null}
          onSaved={(v) => {
            setVersion(v);
            void loadProfile();
            setStep('details');
          }}
        />
      )}
      {step === 'confirm' && profile && (
        <div className="stack">
          <h3>Are your details still correct?</h3>
          <ProfileSummary answers={profile.answers} />
          <button onClick={() => (setVersion(profile.version), setStep('details'))}>Yes, still correct</button>
          <button className="link" onClick={() => setStep('profile')}>
            Change them
          </button>
        </div>
      )}
      {step === 'details' && <DetailsForm productCode={productCode} initial={details ?? undefined} onSubmit={(d) => (setDetails(d), setStep('guarantor'))} />}
      {step === 'guarantor' && <GuarantorForm initial={guarantor ?? undefined} onSubmit={(g) => (setGuarantor(g), setStep('declare'))} />}
      {step === 'declare' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () =>
              onDone(await api<{ reference: string }>('/me/applications', { body: { productCode, profileVersion: version, details, guarantors: [guarantor], declarations: ticks } })),
            );
          }}
        >
          <h3>Before you send</h3>
          {Object.entries(DECLARE).map(([k, text]) => (
            <label key={k} className="check">
              <input type="checkbox" checked={!!ticks[k]} onChange={(e) => setTicks({ ...ticks, [k]: e.target.checked })} required /> {text}
            </label>
          ))}
          <button disabled={a.busy}>{a.busy ? 'Sending…' : 'Send application'}</button>
          <button type="button" className="link" onClick={() => setStep('details')}>
            Back
          </button>
        </form>
      )}
      <ErrorBox error={a.error} />
    </div>
  );
}

// ---------- after sending ----------

/** Each part's review state, with a way to fix what was rejected and to send the product documents. */
export function ApplicationStatus({ reference }: { reference: string }) {
  const [v, setV] = useState<AppView | null>(null);
  const [fixing, setFixing] = useState<'profile' | 'details' | 'guarantors' | null>(null);
  const a = useAction();
  const load = useCallback(() => void api<AppView>(`/me/applications/${reference}`).then(setV).catch(() => setV(null)), [reference]);
  useEffect(load, [load]);
  if (!v) return null;
  const save = (body: unknown) => a.run(async () => (setV(await api<AppView>(`/me/applications/${reference}`, { method: 'PUT', body })), setFixing(null)));
  const label = { profile: 'Your details', details: 'What you are buying', guarantors: 'Your guarantor' } as const;
  return (
    <div className="panel">
      <h2>Your application</h2>
      {v.complete && <div className="ok small">Everything is accepted. Our team will set your terms.</div>}
      {(Object.keys(label) as (keyof typeof label)[]).map((k) => (
        <div key={k} className="doc-row">
          <div className="row">
            <span>{label[k]}</span>
            <span className={`badge ${STATE[v.items[k].state]!.tone}`}>{STATE[v.items[k].state]!.label}</span>
          </div>
          {v.items[k].note && <div className="small bad-text">{v.items[k].note}</div>}
          {v.items[k].state === 'rejected' && fixing !== k && (
            <button className="link" onClick={() => setFixing(k)}>
              Fix this
            </button>
          )}
          {fixing === 'profile' && k === 'profile' && <ProfileForm initial={v.profile.answers} onSaved={(version) => void save({ profileVersion: version })} />}
          {fixing === 'details' && k === 'details' && <DetailsForm productCode={v.productCode} initial={v.details} busy={a.busy} onSubmit={(d) => void save({ details: d })} />}
          {fixing === 'guarantors' && k === 'guarantors' && (
            <GuarantorForm initial={v.guarantors.find((g) => g.enteredBy === 'applicant')} busy={a.busy} onSubmit={(g) => void save({ guarantors: [g] })} />
          )}
        </div>
      ))}
      {v.documents.map((d) => (
        <DocRow key={d.kind} reference={reference} doc={d} onSent={load} />
      ))}
      {'priceKobo' in v.details && typeof v.details['priceKobo'] === 'string' && <p className="small muted">Price you gave: {naira(v.details['priceKobo'])}</p>}
      <ErrorBox error={a.error} />
    </div>
  );
}

function DocRow({ reference, doc, onSent }: { reference: string; doc: AppView['documents'][number]; onSent: () => void }) {
  const a = useAction();
  const info = DOC[doc.kind] ?? { label: doc.kind, hint: '' };
  const canSend = doc.kind !== 'drivers_licence' && (doc.state === 'missing' || doc.state === 'rejected');
  return (
    <div className="doc-row">
      <div className="row">
        <span>{info.label}</span>
        <span className={`badge ${STATE[doc.state]?.tone ?? 'neutral'}`}>{STATE[doc.state]?.label ?? doc.state}</span>
      </div>
      {doc.note && <div className="small bad-text">{doc.note}</div>}
      {(canSend || doc.kind === 'drivers_licence') && doc.state !== 'accepted' && <div className="small muted">{info.hint}</div>}
      {canSend && (
        <label className="button">
          {a.busy ? 'Sending…' : 'Add photo or PDF'}
          <input
            type="file"
            accept="image/jpeg,image/png,application/pdf"
            hidden
            aria-label={info.label}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void a.run(async () => {
                await uploadFile(`/me/documents?kind=${doc.kind}&application=${reference}`, await shrinkImage(file));
                onSent();
              });
            }}
          />
        </label>
      )}
      <ErrorBox error={a.error} />
    </div>
  );
}
