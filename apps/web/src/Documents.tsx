import { useCallback, useEffect, useState } from 'react';
import { api, uploadFile } from './api';
import { position } from './Rider';
import { shrinkImage } from './shrink';
import { ErrorBox, useAction } from './ui';

interface Doc {
  id: string;
  kind: string;
  status: 'submitted' | 'accepted' | 'rejected';
  uploadedAt: string;
  reviewNote: string | null;
  numberLast4: string | null;
  expiresOn: string | null;
}

type ItemState = 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired';
type Item = 'id' | 'id_back' | 'id_selfie' | 'proof_of_address';
interface Identity {
  items: Record<Item, { state: ItemState; documentId: string | null; note: string | null }>;
  complete: boolean;
  expired: boolean;
  idKind: string | null;
  idExpiresOn: string | null;
}

/** The IDs we accept, with what each one needs. */
export const ID_TYPES: Record<string, { label: string; numberLabel: string; numberHint?: string; expires: boolean; back: boolean }> = {
  national_id: { label: 'NIN slip or National ID card', numberLabel: 'NIN (11 digits)', numberHint: '11 digits', expires: false, back: false },
  drivers_licence: { label: "Driver's licence", numberLabel: 'Licence number', expires: true, back: true },
  voters_card: { label: "Voter's card (PVC)", numberLabel: 'VIN (19 letters and numbers)', expires: false, back: true },
  passport: { label: 'International passport', numberLabel: 'Passport number (e.g. A12345678)', expires: true, back: false },
};
const DOC_KIND: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ID_TYPES).map(([k, v]) => [k, v.label])),
  id_back: 'Back of your ID',
  id_selfie: 'You holding your ID',
  proof_of_address: 'Proof of address',
  other: 'Other',
};
const STATE: Record<ItemState, { label: string; tone: string }> = {
  missing: { label: 'Needed', tone: 'neutral' },
  submitted: { label: 'Being checked', tone: 'neutral' },
  accepted: { label: 'Accepted', tone: 'good' },
  rejected: { label: 'Not accepted', tone: 'bad' },
  expired: { label: 'Expired', tone: 'bad' },
};
const ITEM_LABEL: Record<Item, string> = {
  id: 'Your ID',
  id_back: 'Back of your ID',
  id_selfie: 'A photo of you holding your ID',
  proof_of_address: 'Proof of address',
};

/**
 * The ID check before a loan: an ID, its back where it has one, a photo of the customer holding
 * it (taken now, with the camera) and proof of address. Each item shows whether it is accepted and,
 * if not, why.
 */
export function Documents() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [open, setOpen] = useState<Item | null>(null);
  const load = useCallback(() => {
    api<Identity>('/me/identity').then(setIdentity).catch(() => setIdentity(null));
    api<{ documents: Doc[] }>('/me/documents').then((r) => setDocs(r.documents)).catch(() => setDocs([]));
  }, []);
  useEffect(load, [load]);
  const done = () => (setOpen(null), load());
  const idType = identity?.idKind ? ID_TYPES[identity.idKind] : undefined;

  return (
    <div className="panel">
      <h2>Your ID check</h2>
      <p className="small muted">We check these before we approve a loan. Make sure all four corners and the text are clear.</p>
      {identity?.expired && (
        <div className="small bad-text">Your ID expired on {identity.idExpiresOn}. Your loan payments carry on as normal, but you cannot apply again or change your bank account until you upload your renewed ID.</div>
      )}
      {identity?.complete && <div className="ok small">Your ID check is complete.</div>}
      {identity &&
        (Object.keys(ITEM_LABEL) as Item[])
          .filter((k) => k !== 'id_back' || idType?.back)
          .map((k) => {
            const it = identity.items[k];
            return (
              <div key={k} className="doc-row">
                <div className="row">
                  <span>{k === 'id' && idType ? idType.label : ITEM_LABEL[k]}</span>
                  <span className={`badge ${STATE[it.state].tone}`}>{STATE[it.state].label}</span>
                </div>
                {it.state === 'rejected' && it.note && <div className="small bad-text">{it.note}. Please send a new one.</div>}
                {it.state !== 'accepted' && it.state !== 'submitted' && open !== k && (
                  <button type="button" className="link" onClick={() => setOpen(k)}>
                    {it.state === 'missing' ? 'Add' : 'Send again'}
                  </button>
                )}
                {it.state === 'accepted' && k === 'id' && open !== k && (
                  <button type="button" className="link" onClick={() => setOpen(k)}>
                    Upload a renewed or different ID
                  </button>
                )}
                {open === k && k === 'id' && <IdStep onDone={done} />}
                {open === k && k === 'id_back' && <FileStep kind="id_back" hint="The back of the same ID, all four corners in view." onDone={done} />}
                {open === k && k === 'id_selfie' && <SelfieStep onDone={done} />}
                {open === k && k === 'proof_of_address' && (
                  <FileStep kind="proof_of_address" hint="A utility bill or tenancy letter with your name and address, dated in the last 3 months." onDone={done} />
                )}
              </div>
            );
          })}
      {docs && docs.length > 0 && (
        <details>
          <summary className="small">Everything you have sent</summary>
          {docs
            .filter((d) => d.kind in DOC_KIND)
            .map((d) => (
              <div key={d.id} className="small row">
                <span>
                  {DOC_KIND[d.kind]}
                  {d.numberLast4 ? ` ending ${d.numberLast4}` : ''}
                  {d.expiresOn ? `, expires ${d.expiresOn}` : ''}
                </span>
                <span>{STATE[d.status].label}</span>
              </div>
            ))}
        </details>
      )}
    </div>
  );
}

function IdStep({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState('national_id');
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [expires, setExpires] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const t = ID_TYPES[kind]!;
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!file) return;
        void a.run(async () => {
          await uploadFile(`/me/documents?kind=${kind}`, await shrinkImage(file), {
            'x-document-number': number,
            // Names can carry accents (Ìbùkún); headers are plain ASCII.
            'x-document-name': encodeURIComponent(name.trim()),
            ...(t.expires ? { 'x-document-expires': expires } : {}),
          });
          onDone();
        });
      }}
    >
      <label>
        Type of ID
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(ID_TYPES).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.numberLabel}
        <input value={number} onChange={(e) => setNumber(e.target.value.toUpperCase())} autoComplete="off" required />
      </label>
      <label>
        Your name exactly as printed on it
        <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" required />
      </label>
      {t.expires && (
        <label>
          Expiry date
          <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} required />
        </label>
      )}
      <label>
        Photo of the front
        <input type="file" accept="image/jpeg,image/png,application/pdf" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      <button disabled={a.busy || !file}>{a.busy ? 'Sending…' : 'Send'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

function FileStep({ kind, hint, onDone }: { kind: string; hint: string; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!file) return;
        void a.run(async () => {
          await uploadFile(`/me/documents?kind=${kind}`, await shrinkImage(file));
          onDone();
        });
      }}
    >
      <p className="small muted">{hint}</p>
      <input type="file" accept="image/jpeg,image/png,application/pdf" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      <button disabled={a.busy || !file}>{a.busy ? 'Sending…' : 'Send'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

/** Taken now, with the camera, holding the ID beside the face. A photo from the gallery is refused. */
function SelfieStep({ onDone }: { onDone: () => void }) {
  const a = useAction();
  return (
    <div>
      <p className="small">Hold your ID next to your face, in good light, so both are clear.</p>
      <label className="button">
        {a.busy ? 'Sending…' : 'Take photo'}
        <input
          type="file"
          accept="image/*"
          capture="user"
          hidden
          disabled={a.busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            void a.run(async () => {
              const at = await position();
              await uploadFile('/me/documents?kind=id_selfie', await shrinkImage(file), {
                'x-capture-at': new Date(file.lastModified || Date.now()).toISOString(),
                'x-capture-lat': String(at.lat),
                'x-capture-lng': String(at.lng),
              });
              onDone();
            });
          }}
        />
      </label>
      <ErrorBox error={a.error} />
    </div>
  );
}
