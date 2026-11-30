import { useState } from 'react';
import { formatNaira, kobo } from '@project/domain';
import { message } from './api';

export const naira = (amount: string) => formatNaira(kobo(BigInt(amount)));
/** A large money figure: naira at full size, kobo smaller (text stays the exact amount). */
export function Figure({ amount, className = 'figure' }: { amount: string; className?: string }) {
  const full = naira(amount);
  const dot = full.lastIndexOf('.');
  return (
    <strong className={className}>
      {full.slice(0, dot)}
      <span className="kobo">{full.slice(dot)}</span>
    </strong>
  );
}
export const date = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export const ErrorBox = ({ error }: { error: string | null }) => (error ? <div className="error" role="alert">{error}</div> : null);

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="secondary"
      onClick={() =>
        void navigator.clipboard
          ?.writeText(text)
          .then(() => (setCopied(true), setTimeout(() => setCopied(false), 2000)))
          .catch(() => undefined)
      }
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}
