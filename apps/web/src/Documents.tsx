import { useCallback, useEffect, useState } from 'react';
import { api, message, uploadFile } from './api';
import { shrinkImage } from './shrink';
import { ErrorBox, useAction } from './ui';

interface Doc {
  id: string;
  kind: string;
  status: 'submitted' | 'accepted' | 'rejected';
  uploadedAt: string;
  reviewNote: string | null;
}

const DOC_KIND: Record<string, string> = {
  national_id: 'National ID / NIN slip',
  drivers_licence: "Driver's licence",
  voters_card: "Voter's card",
  passport: 'International passport',
  proof_of_address: 'Proof of address (utility bill)',
  other: 'Other',
};
const DOC_STATUS: Record<Doc['status'], { label: string; tone: string }> = {
  submitted: { label: 'Being checked', tone: 'neutral' },
  accepted: { label: 'Accepted', tone: 'good' },
  rejected: { label: 'Not accepted', tone: 'bad' },
};

/** ID and proof of address: what was sent, what was accepted, and why anything was not. */
export function Documents() {
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [kind, setKind] = useState('national_id');
  const [file, setFile] = useState<File | null>(null);
  const [number, setNumber] = useState('');
  const [expires, setExpires] = useState('');
  const [sent, setSent] = useState(false);
  const needsExpiry = kind === 'drivers_licence' || kind === 'passport';
  const needsNumber = kind === 'drivers_licence';
  const a = useAction();
  const load = useCallback(() => {
    api<{ documents: Doc[] }>('/me/documents').then((r) => setDocs(r.documents)).catch(() => setDocs([]));
  }, []);
  useEffect(load, [load]);

  return (
    <div className="panel">
      <h2>Your documents</h2>
      <p className="small muted">We need a photo of your ID before we can approve an application. Make sure all four corners and the text are clear. Uploading the same type again replaces one that is still being checked.</p>
      {/* Rider documents (bike papers and photos) are shown with the rider checklist instead. */}
      {docs?.filter((d) => d.kind in DOC_KIND).map((d) => (
        <div key={d.id} className="doc-row">
          <div className="row">
            <span>{DOC_KIND[d.kind] ?? d.kind}</span>
            <span className={`badge ${DOC_STATUS[d.status].tone}`}>{DOC_STATUS[d.status].label}</span>
          </div>
          {d.status === 'rejected' && d.reviewNote && <div className="small bad-text">{d.reviewNote}. Please upload a new one.</div>}
        </div>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!file) return;
          void a.run(async () => {
            await uploadFile(`/me/documents?kind=${kind}`, await shrinkImage(file), {
              ...(needsExpiry ? { 'x-document-expires': expires } : {}),
              ...(needsNumber ? { 'x-document-number': number } : {}),
            });
            setFile(null);
            setNumber('');
            setExpires('');
            setSent(true);
            (e.target as HTMLFormElement).reset();
            load();
          });
        }}
      >
        <label>
          Document
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {Object.entries(DOC_KIND).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {needsNumber && (
          <label>
            Licence number
            <input value={number} onChange={(e) => setNumber(e.target.value.toUpperCase())} autoComplete="off" required />
          </label>
        )}
        {needsExpiry && (
          <label>
            Expiry date
            <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} required />
          </label>
        )}
        <label>
          Photo or PDF
          <input type="file" accept="image/jpeg,image/png,application/pdf" capture="environment" onChange={(e) => (setFile(e.target.files?.[0] ?? null), setSent(false))} />
        </label>
        <button disabled={a.busy || !file}>{a.busy ? 'Uploading…' : 'Upload'}</button>
      </form>
      {sent && <div className="ok small">Uploaded. We will check it.</div>}
      <ErrorBox error={a.error} />
    </div>
  );
}
