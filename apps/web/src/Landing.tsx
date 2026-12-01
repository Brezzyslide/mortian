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

const STEPS = [
  ['Apply on your phone', 'Your name and a photo of your ID. We review it and contact you.'],
  ['See your terms, then sign', 'The price, deposit, daily payment and total cost in plain naira. You and your guarantor each sign on your own phones.'],
  ['Pay the deposit, collect the bike', 'You get your own account number to pay into. Payments show in the app once they arrive.'],
  ['Pay daily until it is yours', 'When the last payment lands, the bike is transferred to you.'],
] as const;

/** The signed-out front page. Every button leads to SMS sign-in, then to what was chosen. */
export function Landing({ signIn }: { signIn: (next?: string) => void }) {
  const { open } = useOpenNow();
  const bike = open?.products.some((p) => p.productCode === 'motorcycle_ride_to_own');

  return (
    <section className="landing">
      <div className="hero">
        <div className="label">{brand.serviceArea}</div>
        <h1>{bike ? 'Ride it today. Own it with daily payments.' : 'Finance and deliveries, on your phone.'}</h1>
        <p>
          {bike
            ? 'Get a motorcycle for work with a deposit, pay a small amount every day, and it becomes yours. Sign everything on your phone.'
            : 'Apply, sign and pay from your phone. Everything is in plain naira before you agree to anything.'}
        </p>
        <button onClick={() => signIn()}>Get started with your phone number</button>
        <div className="small muted center">No app to download. We send you a code by SMS.</div>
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
                <span className="offer-name">Send a parcel</span>
                <span className="offer-text">A rider picks it up and delivers it across town. See the price before you book; pay cash or in the app.</span>
                <span className="offer-action">Get a price</span>
              </button>
              <button className="offer" onClick={() => signIn('/app/earnings')}>
                <span className="offer-name">Earn as a rider</span>
                <span className="offer-text">Deliver parcels with your own bike or one you are paying for with us. Withdraw to your bank, or put part of every payout towards your bike.</span>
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
            {STEPS.map(([title, text]) => (
              <li key={title}>
                <strong>{title}</strong>
                <span>{text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="trust">
        <strong>Before you sign, pay nothing.</strong>
        <span>We never ask for money before your agreement is signed in the app, and we only take payments into the account shown there. If anyone asks otherwise, call us.</span>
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
