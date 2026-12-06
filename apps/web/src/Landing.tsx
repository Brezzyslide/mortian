import { useEffect, useState } from 'react';
import { brand } from '@project/domain';
import { api } from './api';
import { EarnPicture, Icon, OwnPicture, ParcelPicture, RiderPicture } from './Pictures';

export interface OpenNow {
  products: { productCode: string; name: string; summary: string }[];
  deliveries: boolean;
  /** Built but not open yet. Absent from older APIs. */
  comingSoon?: { productCode: string; name: string; summary: string }[];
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
  ['phone', 'Apply on your phone'],
  ['sign', 'See costs, then sign'],
  ['key', 'Pay deposit, collect'],
  ['calendar', 'Pay daily, own it'],
] as const;

const VALUES = [
  ['grow', 'Empowerment', 'Tools you own.'],
  ['eye', 'Transparency', 'Every naira shown before you sign.'],
  ['shield', 'Honesty', 'No payment before you sign.'],
] as const;

/** Short words for the landing cards; the app's other screens use the full product summary. */
const SHORT: Record<string, string> = {
  motorcycle_ride_to_own: 'Pay daily. Keep it.',
  phone_financing: 'Pay small small.',
  school_fee_financing: 'We pay the school.',
  business_equipment_finance: 'Tools to grow.',
  purchase_and_deliver: 'Bought and brought to you.',
};

/** The signed-out front page: pictures first, a few words each. Every button leads to SMS sign-in. */
export function Landing({ signIn }: { signIn: (next?: string) => void }) {
  const { open } = useOpenNow();
  const bike = open?.products.some((p) => p.productCode === 'motorcycle_ride_to_own');

  return (
    <section className="landing">
      <div className="hero">
        <RiderPicture />
        <div className="tagline">{brand.tagline}</div>
        <h1>{bike ? 'Own the bike that earns your living.' : 'Work, earn and own, close to home.'}</h1>
        <button onClick={() => signIn()}>Get started</button>
        <div className="small muted center">{brand.serviceArea}</div>
      </div>

      {open && (open.products.length > 0 || open.deliveries) && (
        <div className="cards">
          {open.products.map((p) => (
            <button key={p.productCode} className="card-pic" onClick={() => signIn(`/app/apply?product=${p.productCode}`)}>
              {p.productCode === 'motorcycle_ride_to_own' && <OwnPicture />}
              <span className="offer-name">{p.name}</span>
              <span className="offer-text">{SHORT[p.productCode] ?? p.summary}</span>
              <span className="offer-action">Apply</span>
            </button>
          ))}
          {open.deliveries && (
            <>
              <button className="card-pic" onClick={() => signIn('/app/send')}>
                <ParcelPicture />
                <span className="offer-name">Send across town</span>
                <span className="offer-text">Connecting people.</span>
                <span className="offer-action">Send a parcel</span>
              </button>
              <button className="card-pic" onClick={() => signIn('/app/earnings')}>
                <EarnPicture />
                <span className="offer-name">Earn a living riding</span>
                <span className="offer-text">Paid to your bank.</span>
                <span className="offer-action">Apply to ride</span>
              </button>
            </>
          )}
        </div>
      )}

      {open && (open.comingSoon?.length || !open.deliveries) ? (
        <div className="soon">
          <div className="label">Coming soon</div>
          {open.comingSoon?.map((p) => (
            <div key={p.productCode} className="soon-item">
              <span className="offer-name">{p.name}</span>
              <span className="offer-text">{SHORT[p.productCode] ?? p.summary}</span>
            </div>
          ))}
          {!open.deliveries && (
            <>
              <div className="soon-item">
                <span className="offer-name">Send across town</span>
                <span className="offer-text">Connecting people.</span>
              </div>
              <div className="soon-item">
                <span className="offer-name">Earn a living riding</span>
                <span className="offer-text">Paid to your bank.</span>
              </div>
            </>
          )}
        </div>
      ) : null}

      {bike && (
        <div>
          <div className="label">How ride-to-own works</div>
          <ol className="icon-grid">
            {STEPS.map(([icon, text]) => (
              <li key={text}>
                <Icon name={icon} />
                <span>{text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="values">
        {VALUES.map(([icon, title, text]) => (
          <div key={title} className="value">
            <Icon name={icon} />
            <span>
              <strong>{title}</strong>
              <span>{text}</span>
            </span>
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
