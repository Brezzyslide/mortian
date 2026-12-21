import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Bell, Inbox, useUnread } from './Inbox';
import { brand } from '@project/domain';
import { api, ApiError, hasStoredSession, logout, message, setSession, uploadFile } from './api';
import { nativeLocation, nativePush } from './platform';
import { BvnForm, useBvn } from './Bvn';
import { ApplicationForm, ApplicationStatus } from './Application';
import { shrinkImage } from './shrink';
import { CopyButton, date, ErrorBox, Figure, naira, useAction } from './ui';
import { DeliveryView, SendParcel } from './Deliveries';
import { ProfileTab } from './Profile';
import { EarningsTab, TripsTab, tripsLabel, useRider } from './Rider';
import { Landing, useOpenNow } from './Landing';

// ---------------- types ----------------

interface Me {
  id: string;
  kind: string;
  phone: string | null;
  fullName: string | null;
}
interface Product {
  productCode: string;
  name: string;
  summary: string;
}
interface AccountSummary {
  reference: string;
  productCode: string;
  productName: string;
  status: string;
  outstanding: string;
  missed: { instalments: number; amount: string; toClear: string; daysOverdue: number };
  next: { dueDate: string; amount: string } | null;
  paidOffPercent: number;
}
interface Statement {
  reference: string;
  status: string;
  productCode: string;
  isPlaceholderTerms: boolean;
  outstanding: { principal: string; interest: string; fees: string; penalty: string; total: string };
  credit: string;
  leftToPay: string;
  missed: { instalments: number; amount: string; oldestDueDate: string | null; daysOverdue: number };
  next: { dueDate: string; amount: string } | null;
  paidOffPercent: number;
  schedule: { seq: number; dueDate: string; principal: string; interest: string; paid: string; state: string }[];
  arrears: {
    reactivationAmount: string;
    penaltyOutstanding: string;
    cureDeadline: string | null;
    reviewStartsOn: string | null;
    steps: { code: string; text: string }[];
  } | null;
  repaymentAccount: { accountNumber: string; bankName: string } | null;
  repaymentAccountStatus?: 'active' | 'setting_up' | 'failed';
  repaymentAccountProblem?: string | null;
  terms: {
    assetPrice: string;
    deposit: string;
    financed: string;
    firstInstalment: string;
    instalments: number;
    frequency: string;
    instalmentsTotal: string;
    totalCost: string;
    annualInterestBps: number;
    interestMethod: string;
  } | null;
  deposit: { required: string; paid: string; remaining: string } | null;
  asset: { description: string; idKind: string; identifier: string; plateNumber: string | null } | null;
  school: { schoolName: string; studentName: string; termLabel: string; paidOn: string | null } | null;
}
const PER: Record<string, string> = { daily: 'day', weekly: 'week', fortnightly: 'fortnight', monthly: 'month' };


/** What each status means for the customer, in plain words. */
export const STATUS: Record<string, { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral'; explain: string }> = {
  applied: { label: 'Under review', tone: 'neutral', explain: 'We have your application. Our team will review it and contact you.' },
  approved: { label: 'Approved', tone: 'good', explain: 'You will get an SMS with a link to read and sign your agreement.' },
  contracted: { label: 'Agreement signed', tone: 'good', explain: 'Pay your deposit to the account below. We will then arrange handover.' },
  deposit_paid: { label: 'Deposit paid', tone: 'good', explain: 'We will contact you to arrange handover.' },
  active: { label: 'Active', tone: 'good', explain: 'Keep paying on time to own it.' },
  in_arrears: { label: 'Payment missed', tone: 'warn', explain: 'You have missed a payment. Pay the amount below to catch up.' },
  repossession_review: { label: 'At risk', tone: 'bad', explain: 'Your account is in repossession review. Pay the amount below to keep it.' },
  repossessed: { label: 'Repossessed', tone: 'bad', explain: 'The asset has been recovered. You can still reactivate by paying the amount below.' },
  closed_recovered: { label: 'Closed', tone: 'neutral', explain: 'This account is closed.' },
  settled: { label: 'Paid off', tone: 'good', explain: 'You have paid in full. Well done.' },
  title_transferred: { label: 'Yours', tone: 'good', explain: 'Paid in full and transferred to you.' },
  declined: { label: 'Not approved', tone: 'neutral', explain: 'This application was not approved.' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral', explain: 'You withdrew this application.' },
  written_off: { label: 'Closed', tone: 'neutral', explain: 'This account is closed. Call us to discuss it.' },
};
/** School fees finance no asset: nothing is handed over or recovered; we pay the school. */
const SCHOOL_STATUS: Record<string, string> = {
  contracted: 'Pay your deposit to the account below. We will then pay the school.',
  deposit_paid: 'We will pay the school and text you when it is done.',
  active: 'We have paid the school. Keep paying on time.',
  repossession_review: 'Your account is under review. Pay the amount below by the deadline, or your guarantors may be asked to pay.',
};
const status = (s: string, product?: string) => {
  const base = STATUS[s] ?? { label: s, tone: 'neutral' as const, explain: '' };
  return product === 'school_fee_financing' && SCHOOL_STATUS[s] ? { ...base, label: s === 'repossession_review' ? 'Under review' : base.label, explain: SCHOOL_STATUS[s] } : base;
};
/** Statuses with a repayment plan running: only these show an amount left to pay. */
const PLAN_RUNNING = new Set(['deposit_paid', 'active', 'in_arrears', 'repossession_review', 'repossessed']);
/** Statuses after which the customer can apply for the same product again. */
const FINISHED = new Set(['declined', 'withdrawn', 'settled', 'title_transferred', 'closed_recovered', 'written_off']);

// ---------------- routing (no library) ----------------

type Route = { name: 'home' } | { name: 'signin' } | { name: 'trips' } | { name: 'earnings' } | { name: 'profile' } | { name: 'apply' } | { name: 'account'; reference: string } | { name: 'send' } | { name: 'delivery'; reference: string } | { name: 'inbox' };

function parse(full: string): Route {
  const path = full.split(/[?#]/)[0]!;
  if (path === '/app/signin') return { name: 'signin' };
  const m = /^\/app\/accounts\/(FA-\d{6,})$/.exec(path);
  if (m) return { name: 'account', reference: m[1]! };
  if (path === '/app/apply') return { name: 'apply' };
  if (path === '/app/send') return { name: 'send' };
  if (path === '/app/trips') return { name: 'trips' };
  if (path === '/app/earnings') return { name: 'earnings' };
  if (path === '/app/profile') return { name: 'profile' };
  if (path === '/app/inbox') return { name: 'inbox' };
  const d = /^\/app\/deliveries\/(DJ-\d{6,})$/.exec(path);
  if (d) return { name: 'delivery', reference: d[1]! };
  return { name: 'home' };
}

function useRoute(): [Route, (path: string) => void] {
  const [route, setRoute] = useState(() => parse(window.location.pathname));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.pathname));
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  const go = useCallback((path: string) => {
    window.history.pushState(null, '', path);
    setRoute(parse(path));
    window.scrollTo?.(0, 0);
  }, []);
  return [route, go];
}

// ---------------- app ----------------

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(hasStoredSession() ? undefined : null);
  const [route, go] = useRoute();

  const loadMe = useCallback(() => {
    api<Me>('/me')
      .then((m) => setMe(m.kind === 'customer' ? m : null))
      .catch(() => setMe(null));
  }, []);
  useEffect(() => {
    if (me === undefined) loadMe();
  }, [me, loadMe]);

  // The device stops getting this person's notifications before the session ends (the API call needs it).
  const signOut = () =>
    void (nativePush()?.then((m) => m.stopPush()) ?? Promise.resolve())
      .then(() => Promise.all([logout(), nativeLocation()?.then((m) => m.stopTracking())]))
      .then(() => (setMe(null), go('/app/')));
  const signIn = (next?: string) => go(next ? `/app/signin?next=${encodeURIComponent(next)}` : '/app/signin');
  const ready = !!me?.fullName;
  const [unread, checkUnread] = useUnread(ready);
  // In the phone apps: ask for notifications once signed in, and register this device.
  useEffect(() => {
    if (ready) void nativePush()?.then((m) => m.startPush(go)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  // Moving between screens is a good moment to look for new messages.
  useEffect(() => checkUnread(), [route, checkUnread]);
  let body: ReactNode;
  if (me === undefined) body = <p className="muted">Loading…</p>;
  else if (me === null && route.name === 'signin')
    body = (
      <SignIn
        onDone={() => {
          setMe(undefined); // loads /me, showing "Loading" rather than the landing page meanwhile
          go(safeNext(new URLSearchParams(window.location.search).get('next')));
        }}
      />
    );
  else if (me === null) body = <Landing signIn={signIn} />;
  else if (!me.fullName) body = <NameStep onDone={(fullName) => setMe({ ...me, fullName })} />;
  else if (route.name === 'apply') body = <Apply go={go} />;
  else if (route.name === 'account') body = <Account reference={route.reference} go={go} />;
  else if (route.name === 'send') body = <SendParcel go={go} />;
  else if (route.name === 'delivery') body = <DeliveryView reference={route.reference} go={go} />;
  else if (route.name === 'trips') body = <TripsTab go={go} />;
  else if (route.name === 'earnings') body = <EarningsTab go={go} />;
  else if (route.name === 'profile') body = <ProfileTab me={me} onSignOut={signOut} />;
  else if (route.name === 'inbox') body = <Inbox go={go} onRead={checkUnread} />;
  else body = <Home me={me} go={go} />;

  return (
    <main className={ready ? 'with-tabs' : undefined}>
      <header>
        <strong onClick={() => go('/app/')}>{brand.name}</strong>
        {ready && <Bell unread={unread} onClick={() => go('/app/inbox')} />}
        {me === null && route.name !== 'signin' && (
          <button className="link" onClick={() => signIn()}>
            Sign in
          </button>
        )}
      </header>
      {body}
      {!ready && (
        <footer className="muted">
          <div>
            Help: {brand.supportPhone} · {brand.supportEmail}
          </div>
          <div>
            {brand.name} by {brand.legalName}
          </div>
          <div>{brand.registeredAddress}</div>
        </footer>
      )}
      {ready && <TabBar active={TAB_OF[route.name]} go={go} />}
    </main>
  );
}

/** Where to go after signing in: only a path inside this app, never another site. */
function safeNext(next: string | null): string {
  return next && /^\/app\/[A-Za-z0-9/_?=&.-]*$/.test(next) && !next.startsWith('/app/signin') ? next : '/app/';
}

// ---------------- tab bar ----------------

type Tab = 'home' | 'trips' | 'earnings' | 'profile';
const TAB_OF: Record<Route['name'], Tab> = { home: 'home', signin: 'home', apply: 'home', account: 'home', trips: 'trips', send: 'trips', delivery: 'trips', earnings: 'earnings', profile: 'profile', inbox: 'home' };
const TABS: { tab: Tab; label: string; path: string; icon: ReactNode }[] = [
  { tab: 'home', label: 'Home', path: '/app/', icon: <path d="M4 11l8-6 8 6v8H4zM10 19v-5h4v5" /> },
  { tab: 'trips', label: 'Trips', path: '/app/trips', icon: <path d="M6 18a2.5 2.5 0 1 0 0-.01M18 18a2.5 2.5 0 1 0 0-.01M6 18l4-7h5l3 7M13 11l-2-4h-2" /> },
  { tab: 'earnings', label: 'Earnings', path: '/app/earnings', icon: <path d="M4 18h16M7 15v-4M12 15V7M17 15v-6" /> },
  { tab: 'profile', label: 'Profile', path: '/app/profile', icon: <path d="M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM5 20c1-3.5 3.8-5 7-5s6 1.5 7 5" /> },
];

function TabBar({ active, go }: { active: Tab; go: (p: string) => void }) {
  const { rider } = useRider();
  return (
    <nav className="tabbar" aria-label="Main">
      {TABS.map((t) => ({ ...t, label: t.tab === 'trips' ? tripsLabel(rider) : t.label })).map((t) => (
        <button key={t.tab} className={t.tab === active ? 'active' : undefined} aria-current={t.tab === active ? 'page' : undefined} onClick={() => go(t.path)}>
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {t.icon}
          </svg>
          {t.label}
        </button>
      ))}
    </nav>
  );
}

// ---------------- sign in ----------------

function SignIn({ onDone }: { onDone: () => void }) {
  const [phone, setPhone] = useState('');
  const [challenge, setChallenge] = useState<{ id: string; sentTo: string } | null>(null);
  const [code, setCode] = useState('');
  const a = useAction();

  const request = () =>
    a.run(async () => {
      const r = await api<{ challengeId: string; sentTo: string }>('/auth/otp/request', { body: { phone } });
      setChallenge({ id: r.challengeId, sentTo: r.sentTo });
      setCode('');
    });

  return (
    <section>
      <h1>Sign in</h1>
      {!challenge ? (
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void request();
          }}
        >
          <label>
            Phone number
            <input type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0803 123 4567" required />
          </label>
          <button disabled={a.busy || phone.replace(/\D/g, '').length < 10}>Send me a code</button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              setSession(await api('/auth/otp/verify', { body: { challengeId: challenge.id, code } }));
              onDone();
            });
          }}
        >
          <p>We sent a 6-digit code to {challenge.sentTo}.</p>
          <label>
            Code from SMS
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
          </label>
          <button disabled={a.busy || code.length !== 6}>Sign in</button>
          <button type="button" className="link" disabled={a.busy} onClick={() => void request()}>
            Send a new code
          </button>
          <button type="button" className="link" onClick={() => setChallenge(null)}>
            Use a different number
          </button>
        </form>
      )}
      <ErrorBox error={a.error} />
    </section>
  );
}

function NameStep({ onDone }: { onDone: (name: string) => void }) {
  const [name, setName] = useState('');
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => onDone((await api<{ fullName: string }>('/me/profile', { body: { fullName: name } })).fullName));
      }}
    >
      <h1>Your name</h1>
      <p>Enter your full name exactly as it is on your ID. It goes on your agreement.</p>
      <label>
        Full name
        <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="First and last name" required />
      </label>
      <button disabled={a.busy || !name.trim().includes(' ')}>Continue</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

// ---------------- home ----------------

function Home({ me, go }: { me: Me; go: (p: string) => void }) {
  const [accounts, setAccounts] = useState<AccountSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ accounts: AccountSummary[] }>('/me/accounts')
      .then((r) => setAccounts(r.accounts))
      .catch((e) => setError(message(e)));
  }, []);

  return (
    <section>
      <h1>Hello, {me.fullName?.split(' ')[0]}</h1>
      <ErrorBox error={error} />
      {accounts === null && !error && <p className="muted">Loading your accounts…</p>}
      {!!accounts?.length && <div className="label">Your plans</div>}
      {accounts?.map((a) => {
        const s = status(a.status, a.productCode);
        const running = PLAN_RUNNING.has(a.status) && BigInt(a.outstanding) > 0n;
        const open = () => go(`/app/accounts/${a.reference}`);
        const head = (
          <>
            <div className="row">
              <span className="label">
                {a.productName} · <span style={{ whiteSpace: 'nowrap' }}>{a.reference}</span>
              </span>
              <span className={`badge ${s.tone}`}>{s.label}</span>
            </div>
            {!PLAN_RUNNING.has(a.status) && s.explain && <div className="small muted">{s.explain}</div>}
          </>
        );
        const missed = a.missed.instalments > 0 && (
          <div className="warn small">
            Missed {a.missed.instalments} payment{a.missed.instalments > 1 ? 's' : ''} ({a.missed.daysOverdue} days overdue). Pay {naira(a.missed.toClear)} to catch up.
          </div>
        );
        if (!running)
          return (
            <button key={a.reference} className="card" onClick={open}>
              {head}
              {missed}
            </button>
          );
        // A running plan: the money owed leads, with the way to pay one tap away.
        const payAmount = a.missed.instalments > 0 ? a.missed.toClear : a.next?.amount;
        return (
          <div key={a.reference} className="card plan">
            {head}
            <div style={{ marginTop: 10 }}>
              <Figure amount={a.outstanding} />
            </div>
            <div className="small muted">left to pay on your plan</div>
            <div className="progress" style={{ marginTop: 10 }}>
              <div style={{ width: `${Math.max(1, a.paidOffPercent)}%` }} />
            </div>
            {missed}
            {a.next && a.missed.instalments === 0 && (
              <div className="row small">
                <span>
                  Next <strong>{naira(a.next.amount)}</strong>
                </span>
                <span className="muted">{date(a.next.dueDate)}</span>
              </div>
            )}
            <div className="row plan-actions">
              <button className="pay" onClick={() => go(`/app/accounts/${a.reference}#pay`)}>
                {payAmount ? `Pay ${naira(payAmount)}` : 'How to pay'}
              </button>
              <button className="secondary" onClick={open}>
                See plan
              </button>
            </div>
          </div>
        );
      })}
      {accounts && <Offers go={go} taken={accounts.filter((a) => !FINISHED.has(a.status)).map((a) => a.productCode)} />}
    </section>
  );
}

/** What the customer can start now: live finance products, deliveries, riding. */
function Offers({ go, taken }: { go: (p: string) => void; taken: string[] }) {
  const { open: all, failed } = useOpenNow();
  // A product they already have open is not offered again (a second application would be refused).
  const open = all && { ...all, products: all.products.filter((p) => !taken.includes(p.productCode)) };
  const { rider } = useRider();
  if (failed) return <ErrorBox error="Could not load what we offer. Check your connection and open Home again." />;
  if (!open) return null;
  const ride = open.deliveries && rider === null;
  if (open.products.length === 0 && !open.deliveries) return <p className="small muted">Nothing new is open right now. Check back soon.</p>;
  return (
    <div className="offers">
      <div className="label">What do you need?</div>
      {open.products.map((p) => (
        <button key={p.productCode} className="offer" onClick={() => go(`/app/apply?product=${p.productCode}`)}>
          <OfferIcon d={PRODUCT_ICON[p.productCode] ?? PRODUCT_ICON['other']!} />
          <span>
            <span className="offer-name">{p.name}</span>
            <span className="offer-text">{p.summary}</span>
          </span>
          <span className="offer-action">Apply</span>
        </button>
      ))}
      {open.deliveries && (
        <button className="offer tone-action" onClick={() => go('/app/send')}>
          <OfferIcon d={PRODUCT_ICON['parcel']!} />
          <span>
            <span className="offer-name">Send a parcel</span>
            <span className="offer-text">Price first. A rider collects and delivers.</span>
          </span>
          <span className="offer-action">Send</span>
        </button>
      )}
      {ride && (
        <button className="offer" onClick={() => go('/app/earnings')}>
          <OfferIcon d={PRODUCT_ICON['ride']!} />
          <span>
            <span className="offer-name">Earn as a rider</span>
            <span className="offer-text">Deliver parcels and get paid to your bank.</span>
          </span>
          <span className="offer-action">Apply</span>
        </button>
      )}
    </div>
  );
}

/** Line icons for the home tiles (24×24, stroked). */
const PRODUCT_ICON: Record<string, string> = {
  motorcycle_ride_to_own: 'M6 18a3 3 0 1 0 0-.01M18 18a3 3 0 1 0 0-.01M9 18h6l-3-7h4M6 18l3-8h3',
  phone_financing: 'M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM12 18h.01',
  school_fee_financing: 'M22 10 12 5 2 10l10 5zM6 12v5c3 2 9 2 12 0v-5',
  business_equipment_finance: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z',
  purchase_and_deliver: 'M6 7h12l-1 13H7zM9 7a3 3 0 0 1 6 0',
  parcel: 'M21 8 12 3 3 8v8l9 5 9-5zM3 8l9 5 9-5M12 13v8',
  ride: 'M3 3v18h18M7 15l4-4 3 3 5-6',
  other: 'M12 5v14M5 12h14',
};
function OfferIcon({ d }: { d: string }) {
  return (
    <span className="offer-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d={d} />
      </svg>
    </span>
  );
}

function TermsPanel({ t }: { t: NonNullable<Statement['terms']> }) {
  const rate = `${(t.annualInterestBps / 100).toFixed(2).replace(/\.00$/, '')}% a year (${t.interestMethod === 'flat' ? 'flat' : 'reducing balance'})`;
  return (
    <div className="panel">
      <h2>Your terms</h2>
      <div className="row"><span>Price</span><strong>{naira(t.assetPrice)}</strong></div>
      <div className="row"><span>Deposit</span><strong>{naira(t.deposit)}</strong></div>
      <div className="row"><span>Financed</span><strong>{naira(t.financed)}</strong></div>
      <div className="row">
        <span>Repayments</span>
        <strong>
          {t.instalments} × {naira(t.firstInstalment)} a {PER[t.frequency] ?? t.frequency}
        </strong>
      </div>
      <div className="row"><span>Interest</span><span>{rate}</span></div>
      <div className="row"><span>Total you pay</span><strong>{naira(t.totalCost)}</strong></div>
      <div className="small muted">Deposit plus all repayments. Late payments add penalty interest. Your agreement has the full terms.</div>
    </div>
  );
}

// ---------------- apply ----------------

function Apply({ go }: { go: (p: string) => void }) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [chosen, setChosen] = useState<Product | null>(null);
  const [done, setDone] = useState<{ reference: string } | null>(null);
  const { bvn, setBvn } = useBvn();
  const [loadError, setLoadError] = useState<string | null>(null);
  const a = useAction();
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('product');
    api<{ products: Product[] }>('/me/products')
      .then((r) => {
        setProducts(r.products);
        setChosen(r.products.find((p) => p.productCode === wanted) ?? null);
      })
      .catch((e) => setLoadError(message(e)));
  }, []);

  if (done)
    return (
      <section>
        <div className="ok" role="status">
          Application sent. Your reference is <strong>{done.reference}</strong>.
        </div>
        <p>Our team will review it and contact you. Do not pay anything until your agreement is signed.</p>
        <button onClick={() => go(`/app/accounts/${done.reference}`)}>See your application</button>
      </section>
    );

  return (
    <section>
      <h1>Apply</h1>
      {products?.length === 0 && <p>Nothing is open for applications right now. Please check back soon.</p>}
      {!chosen &&
        products?.map((p) => (
          <button key={p.productCode} className="card" onClick={() => setChosen(p)}>
            <strong>{p.name}</strong>
            <span className="small muted">{p.summary}</span>
          </button>
        ))}
      {chosen && bvn === null && (
        <div className="panel">
          <h2>Before you apply: your BVN</h2>
          <BvnForm onSaved={setBvn} />
        </div>
      )}
      {chosen && bvn && (
        <div className="panel">
          <h2>{chosen.name}</h2>
          <p>{chosen.summary}</p>
          <p className="small muted">Our team sets your price and terms after review. You see everything before you sign.</p>
          <ApplicationForm productCode={chosen.productCode} onDone={setDone} />
          <button className="link" onClick={() => setChosen(null)}>
            Choose something else
          </button>
        </div>
      )}
      <ErrorBox error={a.error ?? loadError} />
      <button className="link" onClick={() => go('/app/')}>
        Back
      </button>
    </section>
  );
}

// ---------------- account ----------------

function Account({ reference, go }: { reference: string; go: (p: string) => void }) {
  const [st, setSt] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const a = useAction();
  const load = useCallback(() => {
    api<Statement>(`/me/accounts/${reference}`)
      .then(setSt)
      .catch((e) => setError(e instanceof ApiError && e.status === 404 ? 'Account not found.' : message(e)));
  }, [reference]);
  useEffect(load, [load]);
  // "Pay" on the home card lands on the account number.
  const loaded = st !== null;
  useEffect(() => {
    if (loaded && window.location.hash === '#pay') document.getElementById('pay')?.scrollIntoView?.({ block: 'center' });
  }, [loaded]);

  if (error)
    return (
      <section>
        <ErrorBox error={error} />
        <button className="link" onClick={() => go('/app/')}>
          Back
        </button>
      </section>
    );
  if (!st) return <p className="muted">Loading…</p>;
  const s = status(st.status, st.productCode);
  const upcoming = st.schedule.filter((i) => i.state !== 'paid');
  const rows = showAll ? st.schedule : upcoming.slice(0, 6);

  return (
    <section>
      <button className="link" onClick={() => go('/app/')}>
        ← All accounts
      </button>
      <div className="row">
        <h1>{st.reference}</h1>
        <span className={`badge ${s.tone}`}>{s.label}</span>
      </div>
      <p>{s.explain}</p>
      {st.status === 'applied' && <ApplicationStatus reference={st.reference} />}
      {st.isPlaceholderTerms && <div className="warn">Test terms. This is not a real agreement.</div>}
      {st.arrears && (
        <div className={`panel ${st.status === 'in_arrears' ? 'warn-panel' : 'bad-panel'}`} role="alert">
          <div className="big">{naira(st.arrears.reactivationAmount)}</div>
          <div className="small">
            {st.status === 'in_arrears' ? 'to catch up' : 'to reactivate'}
            {st.missed.instalments > 0 && ` · ${st.missed.instalments} missed, ${st.missed.daysOverdue} days overdue`}
          </div>
          {BigInt(st.arrears.penaltyOutstanding) > 0n && <div className="small">Includes {naira(st.arrears.penaltyOutstanding)} penalty interest.</div>}
          <ol>
            {st.arrears.steps.map((x) => (
              <li key={x.code}>{x.text}</li>
            ))}
          </ol>
        </div>
      )}
      {!['applied', 'approved', 'declined', 'withdrawn'].includes(st.status) && (
        <div className="panel hero">
          <div className="hero">
            <span className="muted">Left to pay</span>
            <Figure amount={st.leftToPay} />
          </div>
          {BigInt(st.leftToPay) > 0n && (
            <p className="small muted">Pay this at any time to own it outright now. Paying early does not reduce the interest.</p>
          )}
          {st.next && (
            <div className="row">
              <span>Next payment</span>
              <strong>
                {naira(st.next.amount)} · {date(st.next.dueDate)}
              </strong>
            </div>
          )}
          {BigInt(st.credit) > 0n && (
            <div className="row">
              <span>In credit</span>
              <strong>{naira(st.credit)}</strong>
            </div>
          )}
          <div className="progress" aria-label={`${st.paidOffPercent}% paid`}>
            <div style={{ width: `${Math.min(100, st.paidOffPercent)}%` }} />
          </div>
          <div className="small muted">{st.paidOffPercent}% paid</div>
        </div>
      )}

      {st.deposit && (
        <div className="panel">
          <h2>Deposit</h2>
          <div className="row"><span>Deposit</span><strong>{naira(st.deposit.required)}</strong></div>
          <div className="row"><span>Paid so far</span><strong>{naira(st.deposit.paid)}</strong></div>
          <div className="row"><span>Left to pay</span><strong>{naira(st.deposit.remaining)}</strong></div>
          <div className="small">
            {st.status === 'approved'
              ? 'Sign your agreement first (we will text you the link). Then pay the deposit into the account below.'
              : BigInt(st.deposit.remaining) > 0n
                ? `Pay ${naira(st.deposit.remaining)} into the account below. ${st.productCode === 'school_fee_financing' ? 'We pay the school once it arrives.' : 'We will contact you to arrange handover once it arrives.'}`
                : st.productCode === 'school_fee_financing'
                  ? 'Deposit paid. We will pay the school and text you.'
                  : 'Deposit paid. We will contact you to arrange handover.'}
          </div>
        </div>
      )}
      {st.terms && <TermsPanel t={st.terms} />}
      {st.school && (
        <div className="panel">
          <h2>School fees</h2>
          <div>{st.school.schoolName}</div>
          <div className="small muted">
            {st.school.studentName} · {st.school.termLabel}
          </div>
          <div className="small">{st.school.paidOn ? `We paid the school on ${date(st.school.paidOn)}.` : 'We pay the school directly. No cash is paid to you.'}</div>
        </div>
      )}
      {st.asset && (
        <div className="panel">
          <h2>Your {st.asset.idKind === 'imei' ? 'phone' : 'asset'}</h2>
          <div>{st.asset.description}</div>
          <div className="small muted">
            {st.asset.idKind === 'chassis' ? 'Chassis' : st.asset.idKind === 'imei' ? 'IMEI' : 'Serial'} {st.asset.identifier}
            {st.asset.plateNumber && ` · Plate ${st.asset.plateNumber}`}
          </div>
        </div>
      )}


      {st.repaymentAccount && !['declined', 'withdrawn', 'settled', 'title_transferred', 'written_off'].includes(st.status) && (
        <div className="panel" id="pay">
          <div className="small muted">{st.status === 'applied' ? 'Your repayment account (do not pay until your agreement is signed)' : 'Pay into'}</div>
          <div className="row">
            <div>
              <div className="big mono">{st.repaymentAccount.accountNumber}</div>
              <div>{st.repaymentAccount.bankName}</div>
            </div>
            <CopyButton text={st.repaymentAccount.accountNumber} />
          </div>
          <div className="small muted">This account is only for {st.reference}. Payments show here within minutes.</div>
        </div>
      )}
      {!st.repaymentAccount && st.repaymentAccountStatus === 'setting_up' && !['declined', 'withdrawn', 'settled', 'title_transferred', 'written_off'].includes(st.status) && (
        <div className="panel">
          <h2>Your repayment account</h2>
          <div className="small">We are opening an account number just for this loan. This usually takes a few minutes; check back here.</div>
        </div>
      )}
      {!st.repaymentAccount && st.repaymentAccountStatus === 'failed' && (
        <div className="panel">
          <h2>Your repayment account</h2>
          <div className="error" role="alert">
            We could not open it: {st.repaymentAccountProblem}
          </div>
          <div className="small">Check your BVN and bank account in Profile, then try again.</div>
          <div className="row">
            <button className="secondary" onClick={() => go('/app/profile')}>
              Open Profile
            </button>
            <button disabled={a.busy} onClick={() => void a.run(async () => (await api(`/me/accounts/${st.reference}/repayment-account/retry`, { body: {} }), load()))}>
              Try again
            </button>
          </div>
        </div>
      )}


      {st.schedule.length > 0 && (
        <div className="panel">
          <h2>Payments</h2>
          <table>
            <tbody>
              {rows.map((i) => (
                <tr key={i.seq} className={i.state}>
                  <td>{date(i.dueDate)}</td>
                  <td>{naira((BigInt(i.principal) + BigInt(i.interest)).toString())}</td>
                  <td className="small">{{ paid: 'Paid', part_paid: 'Part paid', missed: 'Missed', due: 'Due', upcoming: '' }[i.state] ?? i.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="link" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer' : `Show all ${st.schedule.length}`}
          </button>
        </div>
      )}

      {st.status === 'applied' && (
        <button
          className="link danger-link"
          disabled={a.busy}
          onClick={() => void a.run(async () => (await api(`/me/applications/${st.reference}/withdraw`, { body: {} }), load()))}
        >
          Withdraw this application
        </button>
      )}
      <ErrorBox error={a.error} />
    </section>
  );
}
