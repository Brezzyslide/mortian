import { useCallback, useEffect, useState } from 'react';
import { brand } from '@project/domain';
import { api } from './api';
import { ErrorBox, useAction } from './ui';

export interface BvnSummary {
  bvnLast4: string;
  bankName: string;
  accountLast4: string;
  accountName: string | null;
  consentedAt: string;
}

/** The customer's BVN on file (last four digits only), or null; undefined while loading. */
export function useBvn() {
  const [bvn, setBvn] = useState<BvnSummary | null | undefined>(undefined);
  const load = useCallback(() => {
    api<{ bvn: BvnSummary | null }>('/me/kyc/bvn')
      .then((r) => setBvn(r.bvn))
      .catch(() => setBvn(null));
  }, []);
  useEffect(load, [load]);
  return { bvn, setBvn, reload: load };
}

/** BVN, the bank account linked to it, and consent. Sent once; only the last four digits come back. */
export function BvnForm({ onSaved, onCancel }: { onSaved: (s: BvnSummary) => void; onCancel?: () => void }) {
  const [banks, setBanks] = useState<{ code: string; name: string }[] | null>(null);
  const [bvn, setBvn] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [account, setAccount] = useState('');
  const [consent, setConsent] = useState(false);
  const a = useAction();
  useEffect(() => {
    void api<{ banks: { code: string; name: string }[] }>('/me/banks')
      .then((r) => setBanks(r.banks))
      .catch(() => setBanks([]));
  }, []);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          const r = await api<{ bvn: BvnSummary }>('/me/kyc/bvn', { method: 'PUT', body: { bvn, bankCode, accountNumber: account, consent } });
          setBvn('');
          onSaved(r.bvn);
        });
      }}
    >
      <p className="small muted">We use your BVN to confirm who you are and to open the account you repay into. Dial *565*0# to see your BVN.</p>
      <label>
        BVN
        <input inputMode="numeric" autoComplete="off" maxLength={11} value={bvn} onChange={(e) => setBvn(e.target.value.replace(/\D/g, ''))} />
      </label>
      <label>
        Your bank
        <select value={bankCode} onChange={(e) => setBankCode(e.target.value)} required>
          <option value="">Choose your bank</option>
          {banks?.map((b) => (
            <option key={b.code} value={b.code}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Account number (an account in your name, linked to this BVN)
        <input inputMode="numeric" maxLength={10} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, ''))} />
      </label>
      <label className="check">
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span className="small">
          I agree that {brand.name} may use my BVN and this bank account to confirm who I am, to check my credit history, and to open a repayment account for my
          loan with its payment partner, Paystack. {brand.name} keeps my BVN encrypted and shows staff only the last four digits.
        </span>
      </label>
      <button disabled={a.busy || bvn.length !== 11 || !bankCode || account.length !== 10 || !consent}>{a.busy ? 'Checking…' : 'Save BVN'}</button>
      {onCancel && (
        <button type="button" className="link" onClick={onCancel}>
          Keep current details
        </button>
      )}
      <ErrorBox error={a.error} />
    </form>
  );
}

/** Profile panel: what is on file, and a way to change it. */
export function BvnPanel() {
  const { bvn, setBvn } = useBvn();
  const [editing, setEditing] = useState(false);
  if (bvn === undefined) return null;
  return (
    <div className="panel">
      <h2>BVN</h2>
      {bvn && !editing ? (
        <>
          <div className="row">
            <span>BVN ending {bvn.bvnLast4}</span>
            <span className="badge good">On file</span>
          </div>
          <div className="small muted">
            {bvn.bankName} ******{bvn.accountLast4}
            {bvn.accountName ? ` · ${bvn.accountName}` : ''}
          </div>
          <button className="link" onClick={() => setEditing(true)}>
            Change BVN or bank account
          </button>
        </>
      ) : (
        <BvnForm onSaved={(s) => (setBvn(s), setEditing(false))} {...(bvn ? { onCancel: () => setEditing(false) } : {})} />
      )}
    </div>
  );
}
