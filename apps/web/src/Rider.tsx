import { LiveMap } from './LiveMap';
import { RiderOnboarding } from './RiderOnboarding';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, NoticeError, api, uploadFile } from './api';
import { shrinkImage } from './shrink';
import { DeliveriesBlock } from './Deliveries';
import { isNativeApp, nativeLocation } from './platform';
import { ErrorBox, Figure, naira, useAction } from './ui';

// ---------------- data ----------------

export interface Rider {
  reference: string;
  kind: 'own_bike' | 'financed';
  status: 'pending' | 'active' | 'suspended';
  online: boolean;
  financeReference: string | null;
  statusNote: string | null;
  earningsBalanceKobo: string;
}
interface OfferedJob {
  reference: string;
  paymentMethod: 'cash' | 'in_app' | 'company';
  fareKobo: string;
  earningKobo: string;
  pickupAddress: string;
  dropoffAddress: string;
  tripMeters: number;
  toPickupMeters: number;
  parcel: { size: string; category: string; fragile: boolean } | null;
}
const CATEGORY: Record<string, string> = { documents: 'Documents', food: 'Food', clothing: 'Clothing', electronics: 'Electronics', other: 'Other' };
const SIZE: Record<string, string> = { small: 'Small', medium: 'Medium (box)', large: 'Large (tie on)' };
const REFUSE: Record<string, string> = { prohibited: 'Something prohibited is inside', too_big: 'Too big for my bike', not_as_described: 'Not what the sender described' };
function ParcelLine({ size, category, fragile }: { size: string | null; category: string | null; fragile: boolean | null }) {
  if (!size) return null;
  return (
    <div className="small">
      {SIZE[size] ?? size} · {CATEGORY[category ?? ''] ?? category}
      {fragile && <strong> · Fragile</strong>}
    </div>
  );
}
interface CurrentJob {
  reference: string;
  status: 'accepted' | 'picked_up';
  paymentMethod: 'cash' | 'in_app' | 'company';
  fareKobo: string;
  earningKobo: string;
  pickupAddress: string;
  pickupLat: number;
  pickupLng: number;
  dropoffAddress: string;
  dropoffLat: number;
  dropoffLng: number;
  recipientName: string;
  recipientPhone: string | null;
  packageNote: string | null;
  parcelSize: string | null;
  parcelCategory: string | null;
  fragile: boolean | null;
  pickupPhoto: boolean;
  dropoffPhoto: boolean;
  /** Who hands the parcel over: the sender, or the person they named. */
  senderName: string | null;
  senderPhone: string | null;
  handOverBySomeoneElse?: boolean;
}
interface Earnings {
  balanceKobo: string;
  cashBlocked: boolean;
  cashDebtLimitKobo: string;
  today: { earnedKobo: string; trips: number };
  thisWeek: { earnedKobo: string; trips: number };
  entries: { occurredAt: string; description: string; side: 'debit' | 'credit'; amountKobo: string }[];
}
export interface BankAccount {
  bankName: string;
  accountNumberMasked: string;
  accountName: string;
  nameCheck: string;
  usableFrom: string;
  reviewNote: string | null;
  ready: boolean;
}
interface Payouts {
  availableKobo: string;
  loanShareBps: number;
  canSetLoanShare: boolean;
  bankAccount: BankAccount | null;
  settings: { weeklyWeekday: number; minPayoutKobo: string; instantEnabled: boolean; instantFeePaidByRider: boolean; maxLoanShareBps: number } | null;
  instantRemainingTodayKobo: string;
  instantFeeForAllKobo: string;
  history: { reference: string; kind: string; trigger: string; netKobo: string; status: string; createdAt: string; destination: string }[];
}

/** The signed-in person's rider record: undefined while loading, null when they are not a rider. */
export function useRider(): { rider: Rider | null | undefined; error: string | null; reload: () => void } {
  const [rider, setRider] = useState<Rider | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api<Rider>('/me/rider')
      .then((r) => (setRider(r), setError(null)))
      .catch((e) => {
        if (e instanceof ApiError && e.status === 404) setRider(null);
        else setError('Could not load your rider details. Check your connection and open this tab again.');
      });
  }, []);
  useEffect(reload, [reload]);
  return { rider, error, reload };
}

function useDispatchLive(): boolean | null {
  const [live, setLive] = useState<boolean | null>(null);
  useEffect(() => {
    api<{ live: boolean }>('/me/dispatch')
      .then((r) => setLive(r.live))
      .catch(() => setLive(false));
  }, []);
  return live;
}

/** The phone's position. Jobs need it: online status, pickup and delivery are all checked against it. */
export function position(): Promise<{ lat: number; lng: number }> {
  return new Promise((ok, fail) => {
    if (!navigator.geolocation) return fail(new NoticeError('This phone cannot share its location, so it cannot take jobs.'));
    navigator.geolocation.getCurrentPosition(
      (p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude }),
      (err) => fail(new NoticeError(err.code === err.PERMISSION_DENIED ? isNativeApp() ? 'Location is off for this app. Allow it in your phone settings to take jobs.' : 'Location is blocked for this site. Allow it in your browser settings to take jobs.' : 'Could not find your location. Move to open sky and try again.')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  });
}
/** Runs fn every `ms` while the page is visible. */
function useInterval(fn: () => void, ms: number, on: boolean) {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => document.visibilityState === 'visible' && saved.current(), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

const km = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
const mapsLink = (lat: number, lng: number) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
const WEEKDAY = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const when = (iso: string) => new Date(iso).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

// ---------------- Trips tab ----------------

/** Riders see their trips; everyone else sees the parcels they send. */
export const tripsLabel = (rider: Rider | null | undefined) => (rider && rider.status !== 'pending' ? 'Trips' : 'Parcels');

export function TripsTab({ go }: { go: (p: string) => void }) {
  const { rider, error, reload } = useRider();
  return (
    <section>
      <h1>{rider === undefined ? '\u00a0' : tripsLabel(rider)}</h1>
      <ErrorBox error={error} />
      {rider?.status === 'active' && <RiderWork rider={rider} reload={reload} />}
      {rider?.status === 'suspended' && (
        <div className="panel">
          <h2>Riding is paused</h2>
          <p className="small">{rider.statusNote ?? 'Your rider account is paused.'} Call us to sort it out.</p>
        </div>
      )}
      <DeliveriesBlock go={go} />
    </section>
  );
}

function RiderWork({ rider, reload }: { rider: Rider; reload: () => void }) {
  const [current, setCurrent] = useState<CurrentJob | null | undefined>(undefined);
  const [offers, setOffers] = useState<{ jobs: OfferedJob[]; cashBlocked: boolean } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const a = useAction();

  const load = useCallback(() => {
    void api<{ job: CurrentJob | null }>('/rider/jobs/current')
      .then(async (r) => {
        setCurrent(r.job);
        if (!r.job && rider.online) setOffers(await api('/rider/jobs/available'));
        else setOffers(null);
      })
      .catch(() => undefined);
  }, [rider.online]);
  useEffect(load, [load]);
  useInterval(load, 15000, rider.online);
  // In the browser the page reports every 30 s while open. In the phone app the native layer
  // reports instead, also with the screen locked, for as long as the rider is online.
  const native = nativeLocation();
  useInterval(() => void position().then((p) => api('/rider/location', { body: p })).catch(() => undefined), 30000, rider.online && !native);
  const [trackingProblem, setTrackingProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!native) return;
    void native.then((m) =>
      rider.online
        ? m.startTracking((p) =>
            setTrackingProblem(
              p === 'not_authorized'
                ? 'Location is off for this app, so jobs cannot find you. Allow it "all the time" or "while using" in your phone settings.'
                : 'Your location could not be shared. Jobs may not find you.',
            ),
          )
        : (setTrackingProblem(null), m.stopTracking()),
    );
  }, [native, rider.online]);

  const setOnline = (online: boolean) =>
    a.run(async () => {
      await api('/rider/online', { body: online ? { online, ...(await position()) } : { online } });
      setDone(null);
      reload();
    });

  return (
    <>
      {trackingProblem && rider.online && (
        <div className="notice" role="alert">
          {trackingProblem}
        </div>
      )}
      <div className="panel">
        <div className="row">
          <div>
            <h2 style={{ margin: 0 }}>{rider.online ? 'You are online' : 'You are offline'}</h2>
            <div className="small muted">{rider.online ? 'Customers nearby can send you jobs.' : 'Go online to see jobs near you.'}</div>
          </div>
          <button
            role="switch"
            aria-checked={rider.online}
            aria-label="Online"
            className={`switch${rider.online ? ' on' : ''}`}
            disabled={a.busy || (!!current && rider.online)}
            onClick={() => void setOnline(!rider.online)}
          >
            <span />
          </button>
        </div>
        {current && rider.online && <div className="small muted">Finish your current job before going offline.</div>}
        <ErrorBox error={a.error} />
      </div>
      {done && (
        <div className="ok" role="status">
          {done}
        </div>
      )}
      {current && (
        <CurrentJobPanel
          job={current}
          onDone={(text) => {
            setDone(text);
            load();
          }}
        />
      )}
      {!current && rider.online && offers && <Offers offers={offers} onAccepted={load} />}
    </>
  );
}

function Offers({ offers, onAccepted }: { offers: { jobs: OfferedJob[]; cashBlocked: boolean }; onAccepted: () => void }) {
  const a = useAction();
  return (
    <div className="panel">
      <h2>Jobs near you</h2>
      {offers.cashBlocked && <div className="warn small">Cash jobs are hidden until you settle the commission you owe. See Earnings.</div>}
      {offers.jobs.length === 0 && <p className="small muted">No jobs right now. We check again every few seconds.</p>}
      {offers.jobs.map((j) => (
        <div key={j.reference} className="job">
          <div className="row">
            <Figure amount={j.earningKobo} className="figure small-figure" />
            <span className={`badge ${j.paymentMethod === 'cash' ? 'warn' : 'neutral'}`}>{j.paymentMethod === 'cash' ? 'Cash' : 'Prepaid'}</span>
          </div>
          {j.parcel && <ParcelLine size={j.parcel.size} category={j.parcel.category} fragile={j.parcel.fragile} />}
          <div className="small">From {j.pickupAddress}</div>
          <div className="small">To {j.dropoffAddress}</div>
          <div className="small muted">
            {km(j.toPickupMeters)} to pickup · {km(j.tripMeters)} trip
          </div>
          <button disabled={a.busy} onClick={() => void a.run(async () => (await api(`/rider/jobs/${j.reference}/accept`, { method: 'POST' }), onAccepted()))}>
            Accept {j.reference}
          </button>
        </div>
      ))}
      <ErrorBox error={a.error} />
    </div>
  );
}

function CurrentJobPanel({ job, onDone }: { job: CurrentJob; onDone: (text: string) => void }) {
  const [code, setCode] = useState('');
  const a = useAction();
  const atPickup = job.status === 'accepted';
  const target = atPickup ? { lat: job.pickupLat, lng: job.pickupLng, address: job.pickupAddress } : { lat: job.dropoffLat, lng: job.dropoffLng, address: job.dropoffAddress };
  const phone = atPickup ? job.senderPhone : job.recipientPhone;

  return (
    <div className="panel job-now">
      <div className="job-head">
        <div>
          <h2>{atPickup ? 'Go to pickup' : 'Deliver the parcel'}</h2>
          <div className="job-where">{target.address}</div>
          <div className="small">{job.reference}</div>
        </div>
      </div>
      <LiveMap
        pins={[
          { kind: 'pickup', lat: job.pickupLat, lng: job.pickupLng },
          { kind: 'dropoff', lat: job.dropoffLat, lng: job.dropoffLng },
        ]}
        label={`Map: pickup ${job.pickupAddress} (A), drop-off ${job.dropoffAddress} (B)`}
      />
      <div className="job-body">
      <div className="row">
        <span className="small muted">{atPickup ? `${job.handOverBySomeoneElse ? 'Hand-over' : 'Sender'}: ${job.senderName ?? 'Customer'}` : `Recipient: ${job.recipientName}`}</span>
        <span className="earn" aria-label={`You earn ${naira(job.earningKobo)} on this job`}>{naira(job.earningKobo)}</span>
      </div>
      {job.parcelSize && (
        <div className="parcel-tiles">
          <span>{SIZE[job.parcelSize] ?? job.parcelSize}</span>
          <span>{CATEGORY[job.parcelCategory ?? ''] ?? job.parcelCategory}</span>
          <span className={job.fragile ? 'fragile' : undefined}>{job.fragile ? 'Fragile' : 'Not fragile'}</span>
        </div>
      )}
      {job.packageNote && <div className="small muted">Parcel: {job.packageNote}</div>}
      <div className="row" style={{ gap: 8 }}>
        <a className="button secondary" href={mapsLink(target.lat, target.lng)} target="_blank" rel="noreferrer">
          Directions
        </a>
        {phone && (
          <a className="button secondary" href={`tel:${phone}`}>
            Call
          </a>
        )}
      </div>
      {!atPickup && job.paymentMethod === 'cash' && <div className="warn small">Collect {naira(job.fareKobo)} in cash before you hand over the parcel.</div>}
      {!(atPickup ? job.pickupPhoto : job.dropoffPhoto) ? (
        <label className="button">
          {a.busy ? 'Saving…' : atPickup ? 'Take a photo of the parcel' : 'Take a photo at drop-off'}
          <input
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            disabled={a.busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void a.run(async () => {
                const at = await position();
                await uploadFile(`/rider/jobs/${job.reference}/photos?stage=${atPickup ? 'pickup' : 'dropoff'}`, await shrinkImage(file), {
                  'x-capture-at': new Date(file.lastModified || Date.now()).toISOString(),
                  'x-capture-lat': String(at.lat),
                  'x-capture-lng': String(at.lng),
                });
                onDone('Photo saved.');
              });
            }}
          />
        </label>
      ) : (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void a.run(async () => {
            const at = await position();
            if (atPickup) {
              await api(`/rider/jobs/${job.reference}/pickup`, { body: { code, ...at } });
              setCode('');
              onDone('Picked up. Head to the drop-off.');
            } else {
              const r = await api<{ collectCashKobo: string | null; earningKobo: string }>(`/rider/jobs/${job.reference}/deliver`, { body: { code, ...at } });
              setCode('');
              onDone(`Delivered. You earned ${naira(r.earningKobo)}.`);
            }
          });
        }}
      >
        <label>
          {atPickup ? 'Pickup code from the sender' : 'Delivery code from the recipient'}
          <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoComplete="off" />
        </label>
        <button disabled={a.busy || code.length !== 6}>{atPickup ? 'Confirm pickup' : 'Confirm delivery'}</button>
      </form>
      )}
      {atPickup && <RefuseParcel reference={job.reference} onDone={onDone} />}
      <ErrorBox error={a.error} />
      </div>
    </div>
  );
}

/** "Can't carry this": before pickup, with a reason. A prohibited item still pays the call-out fee. */
function RefuseParcel({ reference, onDone }: { reference: string; onDone: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const a = useAction();
  if (!open)
    return (
      <button className="secondary refuse" onClick={() => setOpen(true)}>
        Can't carry this
      </button>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          const r = await api<{ calloutFeeKobo: string }>(`/rider/jobs/${reference}/refuse`, { body: { reason, note: note.trim() || null } });
          onDone(r.calloutFeeKobo !== '0' ? `Job cancelled. You are paid a call-out fee of ${naira(r.calloutFeeKobo)}.` : 'Job cancelled. The customer is refunded.');
        });
      }}
    >
      <fieldset>
        <legend>Why can't you carry it?</legend>
        {Object.entries(REFUSE).map(([k, v]) => (
          <label key={k} className="radio">
            <input type="radio" name="refuse" checked={reason === k} onChange={() => setReason(k)} required /> {v}
          </label>
        ))}
      </fieldset>
      <label>
        Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
      </label>
      <button disabled={a.busy || !reason}>Cancel this job</button>{' '}
      <button type="button" className="link" onClick={() => setOpen(false)}>
        Back
      </button>
      <ErrorBox error={a.error} />
    </form>
  );
}

// ---------------- Earnings tab ----------------

export function EarningsTab({ go }: { go: (p: string) => void }) {
  const { rider, error, reload } = useRider();
  const live = useDispatchLive();
  return (
    <section>
      <h1>Earnings</h1>
      <ErrorBox error={error} />
      {rider === undefined && !error && <p className="muted">Loading…</p>}
      {rider === null && live === false && <p className="small muted">Riding with us opens soon.</p>}
      {rider === null && live && <BecomeRider onDone={reload} />}
      {rider?.status === 'pending' && (
        <>
          {rider.statusNote && <p className="small">{rider.statusNote}</p>}
          <RiderOnboarding onChanged={reload} />
        </>
      )}
      {rider && rider.status !== 'pending' && <RiderEarnings />}
      {/* Renewals: a licence or insurance nearing expiry, or bike photos due again. */}
      {rider && rider.status !== 'pending' && <RiderOnboarding onChanged={reload} />}
    </section>
  );
}

function BecomeRider({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<'own_bike' | 'financed'>('own_bike');
  const [ref, setRef] = useState('');
  const a = useAction();
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          await api('/me/rider', { body: kind === 'own_bike' ? { kind } : { kind, financeReference: ref.trim().toUpperCase() } });
          onDone();
        });
      }}
    >
      <h2>Earn as a rider</h2>
      <p className="small">Deliver parcels around you and get paid to your bank account.</p>
      <label className="radio">
        <input type="radio" name="kind" checked={kind === 'own_bike'} onChange={() => setKind('own_bike')} /> I have my own motorcycle
      </label>
      <label className="radio">
        <input type="radio" name="kind" checked={kind === 'financed'} onChange={() => setKind('financed')} /> I am paying for a bike with you
      </label>
      {kind === 'financed' && (
        <label>
          Account reference
          <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="FA-000123" />
        </label>
      )}
      <button disabled={a.busy || (kind === 'financed' && !/^FA-\d{6,}$/i.test(ref.trim()))}>Apply to ride</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

function RiderEarnings() {
  const [e, setE] = useState<Earnings | null>(null);
  const [p, setP] = useState<Payouts | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const a = useAction();
  const load = useCallback(() => {
    Promise.all([api<Earnings>('/rider/earnings'), api<Payouts>('/rider/payouts')])
      .then(([e, p]) => (setE(e), setP(p)))
      .catch(() => setErr('Could not load your earnings.'));
  }, []);
  useEffect(load, [load]);
  if (err) return <ErrorBox error={err} />;
  if (!e || !p) return <p className="muted">Loading…</p>;

  const owed = BigInt(e.balanceKobo) < 0n ? -BigInt(e.balanceKobo) : 0n;
  const available = BigInt(p.availableKobo);
  const s = p.settings;
  const canWithdraw = !!s?.instantEnabled && !!p.bankAccount?.ready && available > 0n && available >= BigInt(s.minPayoutKobo);

  return (
    <>
      <div className="panel">
        <div className="label">Available to withdraw</div>
        <Figure amount={p.availableKobo} />
        {s && <div className="small muted">Paid automatically every {WEEKDAY[s.weeklyWeekday]}.</div>}
        {s?.instantEnabled && (
          <>
            <button disabled={a.busy || !canWithdraw} onClick={() => void a.run(async () => (await api('/rider/payouts', { body: {} }), setSent('Withdrawal sent. It usually lands in a few minutes.'), load()))}>
              Withdraw now
            </button>
            {s.instantFeePaidByRider && BigInt(p.instantFeeForAllKobo) > 0n && <div className="small muted">Fee {naira(p.instantFeeForAllKobo)}</div>}
          </>
        )}
        {!p.bankAccount && <div className="small warn">Add your bank account in Profile to get paid.</div>}
        {p.bankAccount && !p.bankAccount.ready && <div className="small muted">We are checking your bank account. Payouts start once it is ready.</div>}
        {sent && (
          <div className="ok" role="status">
            {sent}
          </div>
        )}
        <ErrorBox error={a.error} />
      </div>

      {owed > 0n && (
        <div className="panel">
          <div className="label">Commission you owe from cash jobs</div>
          <Figure amount={owed.toString()} />
          <div className="small">{e.cashBlocked ? 'Cash jobs are paused until you pay this.' : `Cash jobs pause if this goes above ${naira(e.cashDebtLimitKobo)}.`} We take it from your next in-app earnings, or pay at the office.</div>
        </div>
      )}

      <div className="panel stats">
        <div>
          <div className="label">Today</div>
          <strong>{naira(e.today.earnedKobo)}</strong>
          <div className="small muted">
            {e.today.trips} trip{e.today.trips === 1 ? '' : 's'}
          </div>
        </div>
        <div>
          <div className="label">This week</div>
          <strong>{naira(e.thisWeek.earnedKobo)}</strong>
          <div className="small muted">
            {e.thisWeek.trips} trip{e.thisWeek.trips === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {p.canSetLoanShare && s && <LoanShare current={p.loanShareBps} max={s.maxLoanShareBps} onSaved={load} />}

      <div className="panel">
        <h2>Recent activity</h2>
        {e.entries.length === 0 && <p className="small muted">Nothing yet. Your trips and payouts show here.</p>}
        {e.entries.slice(0, 20).map((x, i) => (
          <div key={i} className="row small entry">
            <span>
              {x.description}
              <span className="muted"> · {when(x.occurredAt)}</span>
            </span>
            <span className={`amount${x.side === 'credit' ? ' good-text' : ''}`}>
              {x.side === 'credit' ? '+' : '−'}
              {naira(x.amountKobo)}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

function LoanShare({ current, max, onSaved }: { current: number; max: number; onSaved: () => void }) {
  const [bps, setBps] = useState(current);
  const a = useAction();
  const options: number[] = [];
  for (let b = 0; b <= max; b += 500) options.push(b);
  if (!options.includes(current)) options.push(current);
  options.sort((x, y) => x - y);
  return (
    <div className="panel">
      <h2>Pay your bike from earnings</h2>
      <p className="small">Send part of every payout straight to your bike loan.</p>
      <label>
        Share of each payout
        <select value={bps} onChange={(e) => setBps(Number(e.target.value))}>
          {options.map((b) => (
            <option key={b} value={b}>
              {b === 0 ? 'None' : `${b / 100}%`}
            </option>
          ))}
        </select>
      </label>
      <button className="secondary" disabled={a.busy || bps === current} onClick={() => void a.run(async () => (await api('/rider/loan-share', { body: { bps } }), onSaved()))}>
        Save
      </button>
      <ErrorBox error={a.error} />
    </div>
  );
}

// ---------------- payout bank account (Profile) ----------------

export function PayoutAccount() {
  const [acct, setAcct] = useState<BankAccount | null | undefined>(undefined);
  const [banks, setBanks] = useState<{ code: string; name: string }[] | null>(null);
  const [bankCode, setBankCode] = useState('');
  const [number, setNumber] = useState('');
  const [editing, setEditing] = useState(false);
  const a = useAction();
  const load = useCallback(() => {
    api<Payouts>('/rider/payouts')
      .then((p) => setAcct(p.bankAccount))
      .catch(() => setAcct(null));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    if ((editing || acct === null) && !banks) void api<{ banks: { code: string; name: string }[] }>('/rider/banks').then((r) => setBanks(r.banks)).catch(() => setBanks([]));
  }, [editing, acct, banks]);
  if (acct === undefined) return null;

  return (
    <div className="panel">
      <h2>Payout bank account</h2>
      {acct && !editing && (
        <>
          <div className="row">
            <span>
              {acct.bankName} {acct.accountNumberMasked}
            </span>
            <span className={`badge ${acct.ready ? 'good' : acct.nameCheck === 'rejected' ? 'bad' : 'neutral'}`}>{acct.ready ? 'Ready' : acct.nameCheck === 'rejected' ? 'Not approved' : 'Being checked'}</span>
          </div>
          <div className="small muted">{acct.accountName}</div>
          {acct.reviewNote && <div className="small">{acct.reviewNote}</div>}
          <button className="link" onClick={() => setEditing(true)}>
            Change account
          </button>
        </>
      )}
      {(!acct || editing) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              setAcct(await api<BankAccount>('/rider/bank-account', { body: { bankCode, accountNumber: number } }));
              setEditing(false);
              setNumber('');
            });
          }}
        >
          <p className="small muted">The account must be in your own name. For your safety, a new account can be used only after a short waiting period.</p>
          <label>
            Bank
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
            Account number
            <input inputMode="numeric" maxLength={10} value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))} />
          </label>
          <button disabled={a.busy || !bankCode || number.length !== 10}>Save account</button>
          {editing && (
            <button type="button" className="link" onClick={() => setEditing(false)}>
              Keep current account
            </button>
          )}
        </form>
      )}
      <ErrorBox error={a.error} />
    </div>
  );
}
