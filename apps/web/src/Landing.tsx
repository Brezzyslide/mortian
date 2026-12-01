import { useEffect, useState } from 'react';
import { brand } from '@project/domain';
import { api } from './api';

export interface OpenNow {
  products: { productCode: string; name: string; summary: string }[];
  deliveries: boolean;
}

/**
 * What is open right now. Public: the landing page reads it before anyone signs in.
 * `failed` is kept apart from "nothing open", so a broken call never reads as "nothing to offer".
 */
export function useOpenNow(): { open: OpenNow | null; failed: boolean } {
  const [open, setOpen] = useState<OpenNow | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api<OpenNow>('/products')
      .then(setOpen)
      .catch(() => setFailed(true));
  }, []);
  return { open, failed };
}

const STEPS = ['Apply on your phone', 'See every cost, then sign', 'Pay the deposit, collect the bike', 'Pay daily until it is yours'] as const;

const VALUES = [
  ['Empowerment', 'We finance the tools people work with, so they can own them.'],
  ['Transparency', 'Price, deposit, daily payment and total in plain naira, before you sign.'],
  ['Honesty', 'We never ask for money before you sign, and only into the account in your app.'],
] as const;

/** The signed-out front page. Every button leads to SMS sign-in, then to what was chosen. */
export function Landing({ signIn }: { signIn: (next?: string) => void }) {
  const { open } = useOpenNow();
  const bike = open?.products.some((p) => p.productCode === 'motorcycle_ride_to_own');

  return (
    <section className="landing">
      <div className="hero">
        <div className="label">{brand.serviceArea}</div>
        <h1>{bike ? 'Own the bike that earns your living.' : 'Work, earn and own, close to home.'}</h1>
        <p>{bike ? 'Ride for work. Pay a little each day. It becomes yours.' : 'Clear terms, on your phone.'}</p>
        <button onClick={() => signIn()}>Get started with your phone number</button>
        <div className="small muted center">No app to download.</div>
      </div>

      {open && (open.products.length > 0 || open.deliveries) && (
        <div className="offers">
          <div className="label">What we offer</div>
          {open.products.map((p) => (
            <button key={p.productCode} className="offer" onClick={() => signIn(`/app/apply?product=${p.productCode}`)}>
              <span className="offer-name">{p.name}</span>
              <span className="offer-text">{p.summary}</span>
              <span className="offer-action">Apply now</span>
            </button>
          ))}
          {open.deliveries && (
            <>
              <button className="offer" onClick={() => signIn('/app/send')}>
                <span className="offer-name">Send across town</span>
                <span className="offer-text">Every delivery connects people and pays a local rider.</span>
                <span className="offer-action">Send a parcel</span>
              </button>
              <button className="offer" onClick={() => signIn('/app/earnings')}>
                <span className="offer-name">Earn a living riding</span>
                <span className="offer-text">Deliver near you, get paid to your bank.</span>
                <span className="offer-action">Apply to ride</span>
              </button>
            </>
          )}
        </div>
      )}

      {bike && (
        <div className="howto">
          <div className="label">How ride-to-own works</div>
          <ol>
            {STEPS.map((title) => (
              <li key={title}>
                <strong>{title}</strong>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="values">
        <div className="label">What we stand for</div>
        {VALUES.map(([title, text]) => (
          <div key={title} className="value">
            <strong>{title}</strong>
            <span>{text}</span>
          </div>
        ))}
      </div>

      <div className="stack">
        <button onClick={() => signIn()}>Get started</button>
        <button className="secondary" onClick={() => signIn()}>
          I already have an account
        </button>
      </div>
    </section>
  );
}
