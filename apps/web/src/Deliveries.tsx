import { toKobo } from './Application';
import { useEffect, useState } from 'react';
import { api, fetchBlob, message } from './api';
import { MapPicker, type Place } from './MapPicker';
import { LiveMap, type LatLng, type Pin } from './LiveMap';
import { CopyButton, ErrorBox, naira, useAction } from './ui';

export interface Delivery {
  reference: string;
  status: 'awaiting_payment' | 'searching' | 'accepted' | 'picked_up' | 'delivered' | 'cancelled';
  paymentMethod: 'cash' | 'in_app' | 'company';
  fareKobo: string;
  pickupAddress: string;
  dropoffAddress: string;
  distanceMeters: number;
  /** Older API versions leave it out. The rider is there only while on the job with a recent position. */
  map?: { pickup: LatLng; dropoff: LatLng; rider: (LatLng & { at: string }) | null };
  recipient: { name: string; phone: string };
  rider: { reference: string; name: string | null; phone: string | null } | null;
  pickupCode: string | null;
  deliveryCode: string | null;
  createdAt: string;
  deliveredAt: string | null;
  cancelReason: string | null;
  payUrl: string | null;
  refund: { amountKobo: string; status: 'in_progress' | 'refunded'; refundedAt: string | null } | null;
  /** Someone other than the sender hands it over (phone masked). Older API versions leave it out. */
  pickupContact?: { name: string; phone: string } | null;
  /** How the delivery was checked. Older API versions leave it out. */
  proof?: {
    pickupPhoto: { id: string; capturedAt: string } | null;
    dropoffPhoto: { id: string; capturedAt: string } | null;
    pickedUpAt: string | null;
    confirmedWithCodeAt: string | null;
  };
}

export const DELIVERY_STATUS: Record<Delivery['status'], { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral'; explain: string }> = {
  awaiting_payment: { label: 'Waiting for payment', tone: 'warn', explain: 'Pay to send it to riders.' },
  searching: { label: 'Finding a rider', tone: 'warn', explain: 'Riders nearby can see your delivery. This usually takes a few minutes.' },
  accepted: { label: 'Rider on the way', tone: 'good', explain: 'Your rider is coming to collect the parcel. Give them the pickup code only when they arrive.' },
  picked_up: { label: 'On its way', tone: 'good', explain: 'The parcel has been collected. The recipient gives the rider the delivery code when it arrives.' },
  delivered: { label: 'Delivered', tone: 'good', explain: '' },
  cancelled: { label: 'Cancelled', tone: 'neutral', explain: '' },
};

const km = (m: number) => `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
const sandboxLink = (url: string) => url.startsWith('sandbox://');

/** Home screen block: send a parcel and the latest deliveries. Hidden until deliveries are live. */
export function DeliveriesBlock({ go }: { go: (p: string) => void }) {
  const [live, setLive] = useState<boolean | null>(null);
  const [jobs, setJobs] = useState<Delivery[]>([]);
  useEffect(() => {
    api<{ live: boolean }>('/me/dispatch')
      .then(async (r) => {
        setLive(r.live);
        if (r.live) setJobs((await api<{ jobs: Delivery[] }>('/me/dispatch/jobs')).jobs);
      })
      .catch(() => setLive(false));
  }, []);
  if (!live) return null;
  return (
    <div className="panel">
      <h2>Deliveries</h2>
      <button onClick={() => go('/app/send')}>Send a parcel</button>
      {jobs.slice(0, 5).map((j) => {
        const s = DELIVERY_STATUS[j.status];
        return (
          <button key={j.reference} className="card" onClick={() => go(`/app/deliveries/${j.reference}`)}>
            <div className="row">
              <strong>To {j.recipient.name}</strong>
              <span className={`badge ${s.tone}`}>{s.label}</span>
            </div>
            <div className="small muted">
              {j.reference} · {naira(j.fareKobo)}
            </div>
          </button>
        );
      })}
    </div>
  );
}

type Quote = {
  quoteId: string;
  fareKobo: string;
  distanceMeters: number;
  expiresAt: string;
  isPlaceholderPricing: boolean;
  liabilityCapKobo: string;
  prohibitedItems: { version: number; items: string[] };
};
const SIZES = { small: 'Small: fits a backpack', medium: 'Medium: fits a delivery box', large: 'Large: needs to be tied on' } as const;
const CATEGORIES = { documents: 'Documents', food: 'Food', clothing: 'Clothing', electronics: 'Electronics', other: 'Other' } as const;

/** Pickup → drop-off → price → recipient and payment → booked. */
export function SendParcel({ go }: { go: (p: string) => void }) {
  const [step, setStep] = useState<'pickup' | 'dropoff' | 'details'>('pickup');
  const [pickup, setPickup] = useState<Place | null>(null);
  const [dropoff, setDropoff] = useState<Place | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  // Who hands the parcel to the rider: the sender, or someone else (shop staff, a relative).
  const [handover, setHandover] = useState<'me' | 'someone'>('me');
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  // Book only after the sender has seen the details back: a mistyped number is caught before paying.
  const [confirming, setConfirming] = useState(false);
  const [packageNote, setPackageNote] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'in_app'>('cash');
  const [size, setSize] = useState<keyof typeof SIZES | ''>('');
  const [category, setCategory] = useState<keyof typeof CATEGORIES | ''>('');
  const [value, setValue] = useState('');
  const [fragile, setFragile] = useState(false);
  const [noProhibited, setNoProhibited] = useState(false);
  const [ownRisk, setOwnRisk] = useState(false);
  const valueKobo = toKobo(value);
  const overCap = !!quote && !!valueKobo && BigInt(valueKobo) > BigInt(quote.liabilityCapKobo);
  const [notice, setNotice] = useState<string | null>(null);
  const a = useAction();

  const ready = (p: Place | null) => !!p && p.address.trim().length >= 3;

  const getQuote = () =>
    a.run(async () => {
      setQuote(await api<Quote>('/me/dispatch/quotes', { body: { pickup, dropoff } }));
      setStep('details');
    });

  const book = () =>
    a.run(async () => {
      setNotice(null);
      if (quote && new Date(quote.expiresAt).getTime() < Date.now()) {
        // Prices hold for 10 minutes: get a fresh one rather than fail.
        setQuote(await api<Quote>('/me/dispatch/quotes', { body: { pickup, dropoff } }));
        setNotice('The price was more than 10 minutes old, so here is an up-to-date one. Check it and book again.');
        return;
      }
      const job = await api<Delivery>('/me/dispatch/jobs', {
        body: {
          quoteId: quote!.quoteId,
          paymentMethod,
          recipientName: recipientName.trim(),
          recipientPhone,
          ...(handover === 'someone' ? { pickupContact: { name: contactName.trim(), phone: contactPhone } } : {}),
          packageNote: packageNote.trim() || null,
          parcel: {
            size,
            category,
            declaredValueKobo: valueKobo,
            fragile,
            prohibitedListVersion: quote!.prohibitedItems.version,
            prohibitedConfirmed: noProhibited,
            ...(overCap ? { acceptOverCap: ownRisk } : {}),
          },
        },
      });
      go(`/app/deliveries/${job.reference}`);
    });

  return (
    <section>
      <button
        className="link"
        onClick={() => (confirming ? setConfirming(false) : step === 'pickup' ? go('/app/') : setStep(step === 'details' ? 'dropoff' : 'pickup'))}
      >
        ← Back
      </button>
      <h1>Send a parcel</h1>
      <ol className="steps small muted">
        <li className={step === 'pickup' ? 'current' : ''}>Pickup</li>
        <li className={step === 'dropoff' ? 'current' : ''}>Drop-off</li>
        <li className={step === 'details' ? 'current' : ''}>Price and recipient</li>
      </ol>

      {step === 'pickup' && (
        <>
          <MapPicker label="Pickup" value={pickup} onChange={setPickup} />
          <button disabled={!ready(pickup)} onClick={() => setStep('dropoff')}>
            Next: drop-off
          </button>
        </>
      )}

      {step === 'dropoff' && (
        <>
          <p className="small">
            Pickup: <strong>{pickup?.address}</strong>
          </p>
          <MapPicker label="Drop-off" value={dropoff} onChange={setDropoff} />
          <button disabled={!ready(dropoff) || a.busy} onClick={() => void getQuote()}>
            {a.busy ? 'Working out the price…' : 'See the price'}
          </button>
        </>
      )}

      {step === 'details' && quote && confirming && (
        <div className="stack">
          {notice && (
            <div className="notice" role="status">
              {notice}
            </div>
          )}
          <h2>Check before you book</h2>
          <div className="panel confirm">
            <ConfirmRow label="Pickup" value={pickup?.address ?? ''} />
            <ConfirmRow
              label="Handed to the rider by"
              value={handover === 'someone' ? `${contactName.trim()}, ${contactPhone.trim()}` : 'You'}
              note={handover === 'someone' ? 'We text them the pickup code when a rider is on the way.' : undefined}
            />
            <ConfirmRow label="Drop-off" value={dropoff?.address ?? ''} />
            <ConfirmRow label="Recipient" value={`${recipientName.trim()}, ${recipientPhone.trim()}`} note="We text this number the code that confirms delivery. Check it is right." />
            <ConfirmRow
              label="Parcel"
              value={[size && SIZES[size], category && CATEGORIES[category], fragile ? 'Fragile' : null, valueKobo ? `worth ${naira(valueKobo)}` : null].filter(Boolean).join(' · ')}
            />
            <ConfirmRow label="Payment" value={paymentMethod === 'cash' ? 'Cash to the rider at pickup' : 'Pay now (card or transfer)'} />
          </div>
          <button disabled={a.busy} onClick={() => void book()}>
            Book for {naira(quote.fareKobo)}
          </button>
          <button className="secondary" onClick={() => (setNotice(null), setConfirming(false))}>
            Change details
          </button>
        </div>
      )}

      {step === 'details' && quote && !confirming && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setNotice(null);
            setConfirming(true);
          }}
        >
          {notice && (
            <div className="notice" role="status">
              {notice}
            </div>
          )}
          <div className="panel">
            <div className="row">
              <span>Price</span>
              <strong className="big">{naira(quote.fareKobo)}</strong>
            </div>
            <div className="small muted">
              About {km(quote.distanceMeters)} by road, from {pickup?.address} to {dropoff?.address}.
            </div>
            {quote.isPlaceholderPricing && <div className="small muted">Test prices.</div>}
          </div>
          <label>
            Recipient's name
            <input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} autoComplete="off" required minLength={2} />
          </label>
          <label>
            Recipient's phone
            <input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} inputMode="tel" placeholder="0803 123 4567" required />
          </label>
          <p className="small muted">We text them a code to give the rider when the parcel arrives.</p>
          <fieldset>
            <legend>Who hands it to the rider?</legend>
            <label className="radio">
              <input type="radio" name="handover" checked={handover === 'me'} onChange={() => setHandover('me')} /> Me
            </label>
            <label className="radio">
              <input type="radio" name="handover" checked={handover === 'someone'} onChange={() => setHandover('someone')} /> Someone else
            </label>
          </fieldset>
          {handover === 'someone' && (
            <>
              <label>
                Their name
                <input value={contactName} onChange={(e) => setContactName(e.target.value)} autoComplete="off" required minLength={2} maxLength={80} />
              </label>
              <label>
                Their phone
                <input value={contactPhone} onChange={(e) => setContactPhone(e.target.value)} inputMode="tel" placeholder="0803 123 4567" required />
              </label>
              <p className="small muted">The rider calls them, and we text them the pickup code when a rider is on the way.</p>
            </>
          )}
          <fieldset>
            <legend>How big is it?</legend>
            {(Object.keys(SIZES) as (keyof typeof SIZES)[]).map((k) => (
              <label key={k} className="radio">
                <input type="radio" name="size" checked={size === k} onChange={() => setSize(k)} required /> {SIZES[k]}
              </label>
            ))}
          </fieldset>
          <label>
            What type of item?
            <select value={category} onChange={(e) => setCategory(e.target.value as keyof typeof CATEGORIES)} required>
              <option value="">Choose…</option>
              {Object.entries(CATEGORIES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            What is it worth? (₦)
            <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" placeholder="e.g. 20,000" required />
          </label>
          <p className="small muted">If it is lost or damaged we pay its value, up to {naira(quote.liabilityCapKobo)}.</p>
          {overCap && (
            <div className="notice" role="status">
              <p className="small">
                This is worth more than {naira(quote.liabilityCapKobo)}. Anything above that travels at your own risk. You can cancel now at no charge.
              </p>
              <label className="check">
                <input type="checkbox" checked={ownRisk} onChange={(e) => setOwnRisk(e.target.checked)} required /> I understand and want to send it
              </label>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={fragile} onChange={(e) => setFragile(e.target.checked)} /> Fragile: handle with care
          </label>
          <div className="panel">
            <strong className="small">We cannot carry:</strong>
            <ul className="small">
              {quote.prohibitedItems.items.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
            <label className="check">
              <input type="checkbox" checked={noProhibited} onChange={(e) => setNoProhibited(e.target.checked)} required /> Nothing on this list is inside. The rider may refuse it if it is.
            </label>
          </div>
          <label>
            What is it? (optional)
            <input value={packageNote} onChange={(e) => setPackageNote(e.target.value)} maxLength={300} placeholder="e.g. Documents in an envelope" />
          </label>
          <fieldset>
            <legend>How will you pay?</legend>
            <label className="radio">
              <input type="radio" name="pay" checked={paymentMethod === 'cash'} onChange={() => setPaymentMethod('cash')} /> Cash to the rider at pickup
            </label>
            <label className="radio">
              <input type="radio" name="pay" checked={paymentMethod === 'in_app'} onChange={() => setPaymentMethod('in_app')} /> Pay now (card or transfer)
            </label>
          </fieldset>
          <button
            disabled={
              a.busy ||
              recipientName.trim().length < 2 ||
              recipientPhone.trim().length < 7 ||
              (handover === 'someone' && (contactName.trim().length < 2 || contactPhone.trim().length < 7)) ||
              !size ||
              !category ||
              !valueKobo ||
              !noProhibited ||
              (overCap && !ownRisk)
            }
          >
            Check details
          </button>
        </form>
      )}
      <ErrorBox error={a.error} />
    </section>
  );
}

function ConfirmRow({ label, value, note }: { label: string; value: string; note?: string | undefined }) {
  return (
    <div className="confirm-row">
      <span className="small muted">{label}</span>
      <strong>{value}</strong>
      {note && <span className="small muted">{note}</span>}
    </div>
  );
}

/** Pickup (A), drop-off (B), and the rider while they are on the job. */
function DeliveryMap({ d }: { d: Delivery }) {
  const m = d.map!;
  const pins: Pin[] = [
    { kind: 'pickup', ...m.pickup },
    { kind: 'dropoff', ...m.dropoff },
    ...(m.rider ? [{ kind: 'rider' as const, lat: m.rider.lat, lng: m.rider.lng }] : []),
  ];
  const mins = m.rider ? Math.max(0, Math.round((Date.now() - new Date(m.rider.at).getTime()) / 60_000)) : null;
  return (
    <div className="map-block">
      <LiveMap pins={pins} label={`Map: pickup ${d.pickupAddress}, drop-off ${d.dropoffAddress}${m.rider ? ', and your rider' : ''}`}>
        <div className="map-key small">
          <span>
            <i className="dot pickup" aria-hidden="true">A</i> Pickup
          </span>
          <span>
            <i className="dot dropoff" aria-hidden="true">B</i> Drop-off
          </span>
          {m.rider && (
            <span>
              <i className="dot rider" aria-hidden="true" /> Rider, {mins === 0 ? 'just now' : `${mins} min ago`}
            </span>
          )}
        </div>
      </LiveMap>
    </div>
  );
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });

/** The rider's photos at each end, and how the drop-off was confirmed. */
function Proof({ d }: { d: Delivery }) {
  const p = d.proof!;
  return (
    <div className="panel">
      <h2>Proof of delivery</h2>
      {p.confirmedWithCodeAt && (
        <p className="small">
          Delivered at {timeOf(p.confirmedWithCodeAt)}, confirmed with the code we texted to {d.recipient.name} ({d.recipient.phone}).
        </p>
      )}
      <div className="proof-photos">
        {p.pickupPhoto && <ProofPhoto reference={d.reference} photo={p.pickupPhoto} label="At pickup" />}
        {p.dropoffPhoto && <ProofPhoto reference={d.reference} photo={p.dropoffPhoto} label="At drop-off" />}
      </div>
    </div>
  );
}

/** A photo fetched with the session (an <img> cannot send it), shown from a local object URL. */
function ProofPhoto({ reference, photo, label }: { reference: string; photo: { id: string; capturedAt: string }; label: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let u: string | null = null;
    let cancelled = false;
    fetchBlob(`/me/dispatch/jobs/${reference}/photos/${photo.id}`)
      .then((b) => {
        if (cancelled) return;
        u = URL.createObjectURL(b);
        setUrl(u);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      if (u) URL.revokeObjectURL(u);
    };
  }, [reference, photo.id]);
  return (
    <figure className="proof-photo">
      {url ? <img src={url} alt={`Rider's photo of the parcel ${label.toLowerCase()}`} /> : <div className="proof-wait">{failed ? 'Photo not available' : 'Loading photo…'}</div>}
      <figcaption className="small muted">
        {label}, {timeOf(photo.capturedAt)}
      </figcaption>
    </figure>
  );
}

/** One delivery: status, codes, rider, pay or cancel. Refreshes every 15 seconds while it is moving. */
export function DeliveryView({ reference, go }: { reference: string; go: (p: string) => void }) {
  const [d, setD] = useState<Delivery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const a = useAction();

  const load = () =>
    api<Delivery>(`/me/dispatch/jobs/${reference}`)
      .then((r) => (setD(r), setError(null)))
      .catch((e) => setError(message(e)));

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reference]);
  useEffect(() => {
    if (!d || ['delivered', 'cancelled'].includes(d.status)) return;
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.status, reference]);

  const s = d ? DELIVERY_STATUS[d.status] : null;
  const canCancel = d && d.paymentMethod !== 'company' && ['awaiting_payment', 'searching', 'accepted'].includes(d.status);

  return (
    <section>
      <button className="link" onClick={() => go('/app/')}>
        ← Home
      </button>
      <ErrorBox error={error} />
      {d && s && (
        <>
          <h1>Delivery to {d.recipient.name}</h1>
          <div className="row">
            <span className={`badge ${s.tone}`}>{s.label}</span>
            <span className="small muted">{d.reference}</span>
          </div>
          {s.explain && <p>{s.explain}</p>}
          {d.map && !['delivered', 'cancelled'].includes(d.status) && <DeliveryMap d={d} />}
          {d.status === 'cancelled' && d.cancelReason && <p className="muted">Reason: {d.cancelReason}</p>}
          {d.refund && (
            <div className="panel" role="status">
              {d.refund.status === 'refunded' ? (
                <>
                  <strong>{naira(d.refund.amountKobo)} refunded</strong>
                  {d.refund.refundedAt && <span className="small muted"> on {new Date(d.refund.refundedAt).toLocaleDateString('en-NG')}</span>}
                  <div className="small muted">It goes back to the card or account you paid with. Banks can take a few days to show it.</div>
                </>
              ) : (
                <>
                  <strong>Refund of {naira(d.refund.amountKobo)} on its way</strong>
                  <div className="small muted">To the card or account you paid with. This usually takes a few working days.</div>
                </>
              )}
            </div>
          )}

          {d.status === 'awaiting_payment' && d.payUrl && (
            <div className="panel">
              {sandboxLink(d.payUrl) ? (
                <p className="small">Test mode: payments are simulated by staff in the console.</p>
              ) : (
                <a className="button" href={d.payUrl}>
                  Pay {naira(d.fareKobo)}
                </a>
              )}
            </div>
          )}

          {d.proof && (d.proof.pickupPhoto || d.proof.dropoffPhoto || d.proof.confirmedWithCodeAt) && <Proof d={d} />}

          {d.pickupCode && (
            <div className="panel">
              <div className="small muted">
                {d.pickupContact
                  ? `Pickup code: ${d.pickupContact.name} gives it to the rider. We text it to them (${d.pickupContact.phone}) when a rider is on the way.`
                  : 'Pickup code: give it to the rider when they collect the parcel'}
              </div>
              <div className="row">
                <strong className="code">{d.pickupCode}</strong>
                <CopyButton text={d.pickupCode} />
              </div>
            </div>
          )}
          {d.deliveryCode && d.status !== 'awaiting_payment' && (
            <div className="panel">
              <div className="small muted">
                {d.paymentMethod === 'company'
                  ? 'We bought this for you and are delivering it. Give this code to the rider when it arrives, not before.'
                  : `Delivery code: we texted it to ${d.recipient.phone}. The recipient gives it to the rider on arrival.`}
              </div>
              <strong className="code">{d.deliveryCode}</strong>
            </div>
          )}

          {d.rider && (
            <div className="panel">
              <div className="small muted">Rider</div>
              <div className="row">
                <strong>{d.rider.name ?? d.rider.reference}</strong>
                {d.rider.phone && (
                  <a className="button secondary" href={`tel:${d.rider.phone}`}>
                    Call
                  </a>
                )}
              </div>
            </div>
          )}

          <div className="panel small">
            <div>
              <span className="muted">From </span>
              {d.pickupAddress}
            </div>
            <div>
              <span className="muted">To </span>
              {d.dropoffAddress}
            </div>
            <div>
              <span className="muted">Price </span>
              {naira(d.fareKobo)} · {d.paymentMethod === 'cash' ? 'cash to the rider at pickup' : d.paymentMethod === 'company' ? 'delivery paid by us' : 'paid in the app'} · about {km(d.distanceMeters)}
            </div>
          </div>

          {canCancel &&
            (cancelling ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void a.run(async () => {
                    await api(`/me/dispatch/jobs/${reference}/cancel`, { body: { reason: reason.trim() } });
                    setCancelling(false);
                    await load();
                  });
                }}
              >
                <label>
                  Why are you cancelling?
                  <input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} />
                </label>
                {d.paymentMethod === 'in_app' && d.status !== 'awaiting_payment' && <p className="small">Your payment will be refunded.</p>}
                <button className="danger" disabled={a.busy || reason.trim().length < 3}>
                  Cancel this delivery
                </button>
                <button type="button" className="link" onClick={() => setCancelling(false)}>
                  Keep it
                </button>
              </form>
            ) : (
              <button className="link" onClick={() => setCancelling(true)}>
                Cancel delivery
              </button>
            ))}
          <ErrorBox error={a.error} />
        </>
      )}
    </section>
  );
}
