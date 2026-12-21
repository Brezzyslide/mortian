import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { setSession } from './api';

const tracking = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock('./native-location', () => ({ startTracking: tracking.start, stopTracking: tracking.stop }));
const push = vi.hoisted(() => ({ start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }));
vi.mock('./native-push', () => ({ startPush: push.start, stopPush: push.stop }));

type Reply = { status: number; body?: unknown };
let handler: (path: string, init: RequestInit) => Reply | undefined;
let calls: { method: string; path: string; body: unknown; auth: string | null }[];
const uploads: { path: string; type: string; size: number; headers?: Record<string, string> }[] = [];

beforeEach(() => {
  calls = [];
  localStorage.clear();
  setSession(null);
  window.history.pushState({}, '', '/app/');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = url.replace('/v1', '');
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method ?? 'GET', path, body, auth: (init.headers as Record<string, string> | undefined)?.authorization ?? null });
      if (init.body instanceof Blob) {
        const h = init.headers as Record<string, string>;
        const extra = Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('x-')));
        uploads.push({ path, type: h['content-type']!, size: init.body.size, ...(Object.keys(extra).length ? { headers: extra } : {}) });
      }
      // Most tests are about other things: a BVN is on file unless a test says otherwise.
      // ...and so are their applicant details, unless a test says otherwise.
      const r =
        handler(path, init) ??
        (path === '/me/kyc/bvn'
          ? { status: 200, body: { bvn: BVN_ON_FILE } }
          : path === '/me/profile/applicant'
            ? { status: 200, body: { profile: { version: 3, answers: APPLICANT } } }
            : { status: 404, body: { error: 'not_found' } });
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
    }),
  );
});

const QUOTE_EXTRA = { liabilityCapKobo: '5000000', prohibitedItems: { version: 1, items: ['Cash and cheques', 'Weapons and ammunition'] } };
const ME = { id: 'p1', kind: 'customer', phone: '+2348061234567', fullName: 'Bola Rider' };
const APPLICANT = {
  address: { line: '12 Ahmadu Bello Way', area: 'Mararaba', landmark: 'Motor park', lga: 'Karu', state: 'Nasarawa', yearsAtAddress: 3 },
  work: { type: 'rider', name: 'Self', years: 2 },
  incomeBand: '50k_150k',
  rentBand: 'under_20k',
  otherLoans: [],
  repaymentSource: 'dispatch_earnings',
  repaymentSourceOther: null,
};

/** Walks the application form: details still correct, the product, a guarantor, the declarations. */
async function fillApplication(user: ReturnType<typeof userEvent.setup>, product: 'motorcycle' | 'phone') {
  await user.click(await screen.findByRole('button', { name: 'Yes, still correct' }));
  if (product === 'motorcycle') {
    await user.type(screen.getByLabelText('Years riding a motorcycle'), '4');
    await user.selectOptions(screen.getByLabelText('What the motorcycle is for'), 'dispatch');
  } else {
    for (const [label, value] of [['Phone make (e.g. Tecno)', 'Tecno'], ['Model', 'Spark 20'], ['Storage (e.g. 128GB)', '128GB'], ['Price (₦)', '450,000'], ['Seller or shop', 'Banex'], ["Seller's phone", '08031234567']]) {
      await user.type(screen.getByLabelText(label!), value!);
    }
  }
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await user.type(screen.getByLabelText("Guarantor's full name"), 'Gbenga Okafor');
  await user.type(screen.getByLabelText("Guarantor's phone"), '08093334444');
  await user.type(screen.getByLabelText('How you know them'), 'Brother');
  await user.type(screen.getByLabelText("Guarantor's address"), '4 Keffi Road');
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  for (const box of screen.getAllByRole('checkbox')) await user.click(box);
  await user.click(screen.getByRole('button', { name: 'Send application' }));
}
const BVN_ON_FILE = { bvnLast4: '8901', bankName: 'GTBank', accountLast4: '6789', accountName: 'BOLA RIDER', consentedAt: '2026-12-01T00:00:00Z' };

const STATEMENT = {
  reference: 'FA-000007',
  status: 'repossession_review',
  isPlaceholderTerms: false,
  outstanding: { principal: '90000000', interest: '10000000', fees: '0', penalty: '500000', total: '100500000' },
  credit: '0',
  leftToPay: '125500000',
  missed: { instalments: 3, amount: '9415383', toClear: '9915383', oldestDueDate: '2026-11-01', daysOverdue: 22 },
  next: { dueDate: '2026-11-29', amount: '3138461' },
  paidOffPercent: 30,
  schedule: [
    { seq: 1, dueDate: '2026-11-01', principal: '2500000', interest: '638461', paid: '0', state: 'missed' },
    { seq: 2, dueDate: '2026-11-29', principal: '2500000', interest: '638461', paid: '0', state: 'upcoming' },
  ],
  arrears: {
    reactivationAmount: '9915383',
    penaltyOutstanding: '500000',
    cureDeadline: '2026-12-07',
    reviewStartsOn: null,
    steps: [
      { code: 'pay_to_reactivate', text: 'Pay ₦99,153.83 to Sandbox Bank account 9900000007 by 2026-12-07.' },
      { code: 'automatic_return', text: 'When the full amount arrives, your account returns to active automatically.' },
    ],
  },
  repaymentAccount: { accountNumber: '9900000007', bankName: 'Sandbox Bank' },
};

describe('customer app', () => {
  it('first visit: sign in by SMS code, give a name, apply, and see the reference', async () => {
    const user = userEvent.setup();
    let named = false;
    handler = (path, init) => {
      if (path === '/auth/otp/request') return { status: 200, body: { challengeId: 'c1', sentTo: '+234 806 *** 4567' } };
      if (path === '/auth/otp/verify') return { status: 200, body: { accessToken: 'a1', refreshToken: 'r'.repeat(40) } };
      if (path === '/me') return { status: 200, body: { ...ME, fullName: named ? 'Bola Rider' : null } };
      if (path === '/me/profile') return (named = true), { status: 200, body: { fullName: 'Bola Rider' } };
      if (path === '/me/accounts') return { status: 200, body: { accounts: [] } };
      if (path === '/me/products' || path === '/products')
        return { status: 200, body: { products: [{ productCode: 'motorcycle_ride_to_own', name: 'Motorcycle ride-to-own', summary: 'Ride and own.' }], deliveries: false } };
      if (path === '/me/applications' && init.method === 'POST')
        return { status: 201, body: { reference: 'FA-000007', status: 'applied', repaymentAccount: { accountNumber: '9900000007', bankName: 'Sandbox Bank' } } };
      return undefined;
    };
    render(<App />);
    // signed out: the landing page, with what is open
    expect(await screen.findByRole('heading', { name: 'Own the bike that earns your living.' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: /Motorcycle ride-to-own/ }));
    expect(window.location.pathname).toBe('/app/signin');
    await user.type(await screen.findByLabelText('Phone number'), '0806 123 4567');
    await user.click(screen.getByRole('button', { name: 'Send me a code' }));
    await user.type(await screen.findByLabelText('Code from SMS'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    // must give a full name before anything else
    const name = await screen.findByLabelText('Full name');
    await user.type(name, 'Bola');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await user.type(name, ' Rider');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    // straight on to what they chose on the landing page, already selected
    expect(localStorage.getItem('app.refresh')).toBe('r'.repeat(40));
    expect(window.location.pathname).toBe('/app/apply');
    await fillApplication(user, 'motorcycle');
    expect(await screen.findByRole('status')).toHaveTextContent('FA-000007');
    expect(screen.getByText(/Do not pay anything until your agreement is signed/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/me/applications')).toMatchObject({
      auth: 'Bearer a1',
      body: {
        productCode: 'motorcycle_ride_to_own',
        profileVersion: 3,
        details: { yearsRiding: 4, use: 'dispatch' },
        guarantors: [{ name: 'Gbenga Okafor', phone: '08093334444', relationship: 'Brother', address: '4 Keffi Road' }],
        declarations: { truthful: true, creditCheck: true, termsRead: true },
      },
    });
  });

  it('an account at risk shows how much to pay, by when, and where', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts/FA-000007' ? { status: 200, body: STATEMENT } : undefined;
    window.history.pushState({}, '', '/app/accounts/FA-000007');
    render(<App />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('₦99,153.83');
    expect(alert).toHaveTextContent('3 missed, 22 days overdue');
    expect(alert).toHaveTextContent('Includes ₦5,000.00 penalty interest');
    expect(alert).toHaveTextContent('by 2026-12-07');
    expect(screen.getByText('At risk')).toBeInTheDocument();
    expect(screen.getByText('9900000007')).toBeInTheDocument();
    // the whole plan still to pay, not only what has fallen due
    expect(screen.getByText('Left to pay').nextElementSibling).toHaveTextContent('₦1,255,000.00');
    expect(screen.queryByRole('button', { name: 'Withdraw this application' })).toBeNull();
  });

  it('a running plan on the home screen pays in one tap: the next instalment, landing on the account number', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me'
        ? { status: 200, body: ME }
        : path === '/me/accounts'
          ? { status: 200, body: { accounts: [{ reference: 'FA-000007', productCode: 'motorcycle_ride_to_own', productName: 'Motorcycle ride-to-own', status: 'active', outstanding: '98500000', missed: { instalments: 0, amount: '0', toClear: '0', daysOverdue: 0 }, next: { dueDate: '2026-12-22', amount: '3138461' }, paidOffPercent: 38 }] } }
          : path === '/me/accounts/FA-000007'
            ? { status: 200, body: { ...STATEMENT, status: 'active', missed: { instalments: 0, amount: '0', toClear: '0', oldestDueDate: null, daysOverdue: 0 }, arrears: null } }
            : undefined;
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Pay ₦31,384.61' }));
    expect(window.location.pathname).toBe('/app/accounts/FA-000007');
    expect(window.location.hash).toBe('#pay');
    expect(await screen.findByText('9900000007')).toBeInTheDocument();
  });

  it('the home screen quotes what clears the arrears, penalty included, not just the missed instalments', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me'
        ? { status: 200, body: ME }
        : path === '/me/accounts'
          ? {
              status: 200,
              body: {
                accounts: [
                  { reference: 'FA-000007', productCode: 'motorcycle_ride_to_own', productName: 'Motorcycle ride-to-own', status: 'in_arrears', outstanding: '125500000', missed: { instalments: 1, amount: '3138461', toClear: '3141599', daysOverdue: 2 }, next: null, paidOffPercent: 2 },
                ],
              },
            }
          : path === '/me/documents'
            ? { status: 200, body: { documents: [] } }
            : undefined;
    window.history.pushState({}, '', '/app/');
    render(<App />);
    expect(await screen.findByText(/Pay ₦31,415.99 to catch up/)).toBeInTheDocument();
    expect(screen.queryByText(/₦31,384.61/)).toBeNull();
  });

  it('withdraws an application that is still under review', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let st = { ...STATEMENT, status: 'applied', arrears: null, schedule: [], missed: { instalments: 0, amount: '0', toClear: '0', oldestDueDate: null, daysOverdue: 0 } };
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts/FA-000007') return { status: 200, body: st };
      if (path === '/me/applications/FA-000007/withdraw') return (st = { ...st, status: 'withdrawn' }), { status: 200, body: {} };
      return undefined;
    };
    window.history.pushState({}, '', '/app/accounts/FA-000007');
    render(<App />);
    expect(await screen.findByText(/do not pay until your agreement is signed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Withdraw this application' }));
    expect(await screen.findByText('Withdrawn')).toBeInTheDocument();
    expect(screen.queryByText('9900000007')).toBeNull();
  });

  it('an expired access token is refreshed once and the request retried', async () => {
    localStorage.setItem('app.refresh', 'old'.repeat(10));
    handler = (path, init) => {
      if (path === '/auth/refresh') {
        const sent = JSON.parse(String(init.body)).refreshToken;
        return sent === 'old'.repeat(10) ? { status: 200, body: { accessToken: 'fresh', refreshToken: 'new'.repeat(10) } } : { status: 401, body: {} };
      }
      const auth = (init.headers as Record<string, string>).authorization;
      if (auth !== 'Bearer fresh') return { status: 401, body: { error: 'session_invalid' } };
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts') return { status: 200, body: { accounts: [] } };
      return undefined;
    };
    render(<App />);
    expect(await screen.findByText('Hello, Bola')).toBeInTheDocument();
    expect(localStorage.getItem('app.refresh')).toBe('new'.repeat(10));
    expect(calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });

  it('a revoked session signs the customer out instead of looping', async () => {
    localStorage.setItem('app.refresh', 'dead'.repeat(10));
    handler = (path) => (path === '/auth/refresh' ? { status: 401, body: { error: 'session_reused' } } : { status: 401, body: {} });
    render(<App />);
    expect((await screen.findAllByRole('button', { name: 'Get started' })).length).toBeGreaterThan(0);
    expect(localStorage.getItem('app.refresh')).toBeNull();
    await waitFor(() => expect(calls.filter((c) => c.path === '/auth/refresh').length).toBeLessThanOrEqual(1));
  });

  it('asks for the BVN before the first application: consent required, the full number sent once, only the last four shown', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let bvn: typeof BVN_ON_FILE | null = null;
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts') return { status: 200, body: { accounts: [] } };
      if (path === '/me/products') return { status: 200, body: { products: [{ productCode: 'phone_financing', name: 'Phone financing', summary: 'A phone.' }] } };
      if (path === '/me/kyc/bvn' && init.method === 'PUT') return (bvn = BVN_ON_FILE), { status: 200, body: { bvn } };
      if (path === '/me/kyc/bvn') return { status: 200, body: { bvn } };
      if (path === '/me/banks') return { status: 200, body: { banks: [{ code: '058', name: 'GTBank' }] } };
      if (path === '/me/applications') return { status: 201, body: { reference: 'FA-000009', status: 'applied', repaymentAccount: null, repaymentAccountStatus: 'setting_up' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/apply?product=phone_financing');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Before you apply: your BVN' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Yes, still correct' })).toBeNull();
    await user.type(screen.getByLabelText('BVN'), '2234 5678 901');
    await user.selectOptions(await screen.findByLabelText('Your bank'), '058');
    await user.type(screen.getByLabelText(/Account number/), '0123456789');
    expect(screen.getByRole('button', { name: 'Save BVN' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Save BVN' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/me/kyc/bvn' && c.method === 'PUT')?.body).toEqual({ bvn: '22345678901', bankCode: '058', accountNumber: '0123456789', consent: true }));
    await fillApplication(user, 'phone');
    expect(await screen.findByRole('status')).toHaveTextContent('FA-000009');
    // Naira typed with commas goes to the API as whole kobo, as text.
    expect(calls.find((c) => c.path === '/me/applications' && c.method === 'POST')?.body).toMatchObject({ details: { priceKobo: '45000000' } });
  });

  it('a repayment account still opening, or refused, is explained on the account page with a way to retry', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let st: Record<string, unknown> = { ...STATEMENT, repaymentAccount: null, repaymentAccountStatus: 'failed', repaymentAccountProblem: 'Account name or BVN is incorrect' };
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === `/me/accounts/${STATEMENT.reference}/repayment-account/retry`) return (st = { ...st, repaymentAccountStatus: 'setting_up', repaymentAccountProblem: null }), { status: 200, body: {} };
      if (path === `/me/accounts/${STATEMENT.reference}`) return { status: 200, body: st };
      return undefined;
    };
    window.history.pushState({}, '', `/app/accounts/${STATEMENT.reference}`);
    render(<App />);
    expect(await screen.findByText(/We could not open it: Account name or BVN is incorrect/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/We are opening an account number just for this loan/)).toBeInTheDocument();
  });

  it('explains a second application for the same product', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/products') return { status: 200, body: { products: [{ productCode: 'phone_financing', name: 'Phone on instalments', summary: 'x' }] } };
      if (path === '/me/applications') return { status: 409, body: { error: 'application_open', reference: 'FA-000003' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/apply');
    render(<App />);
    await user.click(await screen.findByText('Phone on instalments'));
    await fillApplication(user, 'phone');
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have an open application (FA-000003).');
  });
});

describe('before handover', () => {
  it('shows the agreed terms and how much deposit is left once the agreement is signed', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    const st = {
      ...STATEMENT,
      status: 'contracted',
      arrears: null,
      schedule: [],
      missed: { instalments: 0, amount: '0', toClear: '0', oldestDueDate: null, daysOverdue: 0 },
      terms: { assetPrice: '150000000', deposit: '30000000', financed: '120000000', firstInstalment: '3138461', instalments: 52, frequency: 'weekly', instalmentsTotal: '163199972', totalCost: '193199972', annualInterestBps: 3600, interestMethod: 'flat' },
      deposit: { required: '30000000', paid: '10000000', remaining: '20000000' },
      asset: { description: 'Bajaj Boxer 2026', idKind: 'chassis', identifier: 'MD2A12BZ7LC000111', plateNumber: 'KUJ123AB' },
    };
    handler = (path) => (path === '/me' ? { status: 200, body: ME } : path === '/me/accounts/FA-000007' ? { status: 200, body: st } : undefined);
    window.history.pushState({}, '', '/app/accounts/FA-000007');
    render(<App />);
    expect(await screen.findByText(/Pay ₦200,000.00 into the account below/)).toBeInTheDocument();
    expect(screen.getByText('52 × ₦31,384.61 a week')).toBeInTheDocument();
    expect(screen.getByText('₦1,931,999.72')).toBeInTheDocument();
    expect(screen.getByText('36% a year (flat)')).toBeInTheDocument();
    expect(screen.getByText(/Plate KUJ123AB/)).toBeInTheDocument();
  });

  it('the ID check: sends an ID with its number and printed name in headers, and shows why an earlier one was not accepted', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    uploads.length = 0;
    const item = (state: string, note: string | null = null) => ({ state, documentId: null, note });
    let identity = {
      items: { id: item('rejected', 'Photo is blurred'), id_back: item('missing'), id_selfie: item('missing'), proof_of_address: item('accepted') },
      complete: false,
      expired: false,
      idKind: 'national_id',
      idExpiresOn: null,
    };
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts') return { status: 200, body: { accounts: [] } };
      if (path === '/me/documents') return { status: 200, body: { documents: [] } };
      if (path === '/me/identity') return { status: 200, body: identity };
      if (path === '/me/documents?kind=drivers_licence' && init.method === 'POST') {
        identity = { ...identity, idKind: 'drivers_licence', items: { ...identity.items, id: item('submitted') } };
        return { status: 201, body: { id: 'd2', kind: 'drivers_licence', status: 'submitted' } };
      }
      return undefined;
    };
    window.history.pushState({}, '', '/app/profile');
    render(<App />);
    expect(await screen.findByText(/Photo is blurred. Please send a new one./)).toBeInTheDocument();
    // A NIN slip has no back, so that item is not asked for.
    expect(screen.queryByText('Back of your ID')).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Send again' })[0]!);
    await user.selectOptions(screen.getByLabelText('Type of ID'), 'drivers_licence');
    await user.type(screen.getByLabelText('Licence number'), 'abc12345678');
    await user.type(screen.getByLabelText('Your name exactly as printed on it'), 'Ìbùkún Adé');
    fireEvent.change(screen.getByLabelText('Expiry date'), { target: { value: '2030-06-30' } });
    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], 'licence.jpg', { type: 'image/jpeg' });
    await user.upload(screen.getByLabelText('Photo of the front'), photo);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Being checked')).toBeInTheDocument();
    expect(uploads).toEqual([
      {
        path: '/me/documents?kind=drivers_licence',
        type: 'image/jpeg',
        size: 7,
        headers: { 'x-document-number': 'ABC12345678', 'x-document-name': encodeURIComponent('Ìbùkún Adé'), 'x-document-expires': '2030-06-30' },
      },
    ]);
    // A licence has a back: now asked for.
    expect(screen.getByText('Back of your ID')).toBeInTheDocument();
  });
});

describe('after applying', () => {
  it('shows each part of the application, the reason for a rejection, and lets the applicant fix it and send the quote', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    uploads.length = 0;
    const PHONE_DETAILS = { productCode: 'phone_financing', make: 'Tecno', model: 'Spark 20', storage: '128GB', priceKobo: '45000000', sellerName: 'Banex', sellerPhone: '+2348031234567' };
    let app = {
      reference: 'FA-000011',
      productCode: 'phone_financing',
      status: 'applied',
      profile: { version: 3, answers: APPLICANT },
      newerProfileVersion: null,
      details: PHONE_DETAILS,
      guarantors: [{ name: 'Gbenga', phone: '+2348093334444', relationship: 'Brother', address: '4 Keffi Road', enteredBy: 'applicant' }],
      items: { profile: { state: 'accepted', note: null as string | null }, details: { state: 'rejected', note: 'The quote says 64GB' as string | null }, guarantors: { state: 'pending', note: null } },
      documents: [{ kind: 'purchase_quote', state: 'missing', note: null }],
      complete: false,
    };
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts/FA-000011') return { status: 200, body: { ...STATEMENT, reference: 'FA-000011', status: 'applied', arrears: null, missed: null, schedule: [] } };
      if (path === '/me/applications/FA-000011' && init.method === 'PUT') {
        app = { ...app, details: { ...PHONE_DETAILS, storage: '64GB' }, items: { ...app.items, details: { state: 'pending', note: null } } };
        return { status: 200, body: app };
      }
      if (path === '/me/applications/FA-000011') return { status: 200, body: app };
      if (path === '/me/documents?kind=purchase_quote&application=FA-000011') return { status: 201, body: { id: 'q1' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/accounts/FA-000011');
    render(<App />);
    expect(await screen.findByText('The quote says 64GB')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Fix this' }));
    const storage = screen.getByLabelText('Storage (e.g. 128GB)');
    expect(screen.getByLabelText('Price (₦)')).toHaveValue('450000');
    await user.clear(storage);
    await user.type(storage, '64GB');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT' && c.path === '/me/applications/FA-000011')?.body).toEqual({ details: { make: 'Tecno', model: 'Spark 20', storage: '64GB', priceKobo: '45000000', sellerName: 'Banex', sellerPhone: '+2348031234567' } }));
    expect(screen.queryByText('The quote says 64GB')).toBeNull();
    const quote = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9])], 'quote.jpg', { type: 'image/jpeg' });
    await user.upload(screen.getByLabelText("Seller's quote or invoice"), quote);
    await waitFor(() => expect(uploads.map((u) => u.path)).toEqual(['/me/documents?kind=purchase_quote&application=FA-000011']));
  });
});

describe('sending a parcel', () => {
  const JOB = {
    reference: 'DJ-000012',
    status: 'searching',
    paymentMethod: 'cash',
    fareKobo: '150000',
    pickupAddress: 'Shop 4, Mararaba market',
    dropoffAddress: 'Karu site, plot 12',
    distanceMeters: 4200,
    recipient: { name: 'Ada Okafor', phone: '+234 803 *** 0101' },
    rider: null,
    pickupCode: '482913',
    deliveryCode: '730255',
    createdAt: '2026-11-30T09:00:00Z',
    deliveredAt: null,
    cancelReason: null,
    payUrl: null,
    refund: null,
  };

  function geolocate(...spots: { lat: number; lng: number }[]) {
    let i = 0;
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { getCurrentPosition: (ok: (p: { coords: { latitude: number; longitude: number } }) => void) => ok({ coords: { latitude: spots[i]!.lat, longitude: spots[i++]!.lng } }) },
    });
  }

  it('the Parcels tab offers it only once deliveries are live', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let live = false;
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts' ? { status: 200, body: { accounts: [] } } : path === '/me/documents' ? { status: 200, body: { documents: [] } } : path === '/me/dispatch' ? { status: 200, body: { live } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [JOB] } } : undefined;
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    await screen.findByText('Hello, Bola');
    await user.click(await screen.findByRole('button', { name: 'Parcels' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/me/dispatch')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Send a parcel' })).toBeNull();
    unmount();
    live = true;
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Send a parcel' })).toBeInTheDocument();
    expect(await screen.findByText('To Ada Okafor')).toBeInTheDocument();
    expect(screen.getByText('Finding a rider')).toBeInTheDocument();
  });

  it('without a map: pickup and drop-off by phone location with a typed landmark, then price, recipient, cash, booked', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    geolocate({ lat: 9.0331, lng: 7.5835 }, { lat: 9.0169, lng: 7.5671 });
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/quotes') return { status: 201, body: { quoteId: 'q-1', fareKobo: '150000', distanceMeters: 4200, expiresAt: new Date(Date.now() + 600_000).toISOString(), isPlaceholderPricing: true, ...QUOTE_EXTRA } };
      if (path === '/me/dispatch/jobs' && init.method === 'POST') return { status: 201, body: { ...JOB, payUrl: null } };
      if (path === '/me/dispatch/jobs/DJ-000012') return { status: 200, body: JOB };
      return undefined;
    };
    window.history.pushState({}, '', '/app/send');
    render(<App />);
    expect(await screen.findByText(/Map not available/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: drop-off' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Use my location' }));
    const pickupAddress = screen.getByLabelText(/Address the rider will see/);
    await user.type(pickupAddress, 'Sh');
    expect(screen.getByRole('button', { name: 'Next: drop-off' })).toBeDisabled(); // an address line is required
    await user.type(pickupAddress, 'op 4, Mararaba market');
    await user.click(screen.getByRole('button', { name: 'Next: drop-off' }));

    await user.click(await screen.findByRole('button', { name: 'Use my location' }));
    await user.type(screen.getByLabelText(/Address the rider will see/), 'Karu site, plot 12');
    await user.click(screen.getByRole('button', { name: 'See the price' }));
    expect(calls.find((c) => c.path === '/me/dispatch/quotes')!.body).toEqual({
      pickup: { lat: 9.0331, lng: 7.5835, address: 'Shop 4, Mararaba market' },
      dropoff: { lat: 9.0169, lng: 7.5671, address: 'Karu site, plot 12' },
    });
    expect(await screen.findByText('₦1,500.00')).toBeInTheDocument();
    expect(screen.getByText(/About 4\.2 km by road/)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Recipient's name"), 'Ada Okafor');
    await user.type(screen.getByLabelText("Recipient's phone"), '0803 555 0101');
    await user.type(screen.getByLabelText(/What is it\?/), 'Documents');
    expect(screen.getByRole('button', { name: 'Check details' })).toBeDisabled();
    await user.click(screen.getByLabelText('Small: fits a backpack'));
    await user.selectOptions(screen.getByLabelText('What type of item?'), 'documents');
    // Above the ₦50,000 limit the sender is told and must accept the risk.
    await user.type(screen.getByLabelText('What is it worth? (₦)'), '80,000');
    expect(screen.getByText(/Anything above that travels at your own risk/)).toBeInTheDocument();
    expect(screen.getByText('Weapons and ammunition')).toBeInTheDocument();
    await user.click(screen.getByLabelText(/Nothing on this list is inside/));
    expect(screen.getByRole('button', { name: 'Check details' })).toBeDisabled();
    await user.click(screen.getByLabelText('I understand and want to send it'));
    await user.click(screen.getByRole('button', { name: 'Check details' }));
    // The details are read back before anything is booked, so a mistyped number is caught.
    expect(screen.getByText('Check before you book')).toBeInTheDocument();
    expect(screen.getByText('Ada Okafor, 0803 555 0101')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument(); // the sender hands it over
    expect(calls.some((c) => c.path === '/me/dispatch/jobs' && c.method === 'POST')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Book for ₦1,500.00' }));
    expect(calls.find((c) => c.path === '/me/dispatch/jobs' && c.method === 'POST')!.body).toEqual({
      quoteId: 'q-1',
      paymentMethod: 'cash',
      recipientName: 'Ada Okafor',
      recipientPhone: '0803 555 0101',
      packageNote: 'Documents',
      parcel: { size: 'small', category: 'documents', declaredValueKobo: '8000000', fragile: false, prohibitedListVersion: 1, prohibitedConfirmed: true, acceptOverCap: true },
    });
    expect(await screen.findByText('Delivery to Ada Okafor')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/app/deliveries/DJ-000012');
    expect(screen.getByText('482913')).toBeInTheDocument();
    expect(screen.getByText('730255')).toBeInTheDocument();
  });

  it('someone else can hand the parcel over: their name and number are booked and read back', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    geolocate({ lat: 9.0331, lng: 7.5835 }, { lat: 9.0169, lng: 7.5671 });
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/quotes') return { status: 201, body: { quoteId: 'q-9', fareKobo: '150000', distanceMeters: 4200, expiresAt: new Date(Date.now() + 600_000).toISOString(), isPlaceholderPricing: false, ...QUOTE_EXTRA } };
      if (path === '/me/dispatch/jobs' && init.method === 'POST') return { status: 201, body: { ...JOB, payUrl: null } };
      if (path === '/me/dispatch/jobs/DJ-000012') return { status: 200, body: { ...JOB, pickupContact: { name: 'Chidi', phone: '+234 816 *** 2233' } } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/send');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Use my location' }));
    await user.type(screen.getByLabelText(/Address the rider will see/), 'Mararaba market');
    await user.click(screen.getByRole('button', { name: 'Next: drop-off' }));
    await user.click(await screen.findByRole('button', { name: 'Use my location' }));
    await user.type(screen.getByLabelText(/Address the rider will see/), 'Karu plot 12');
    await user.click(screen.getByRole('button', { name: 'See the price' }));
    await user.type(await screen.findByLabelText("Recipient's name"), 'Ada Okafor');
    await user.type(screen.getByLabelText("Recipient's phone"), '0803 555 0101');
    await user.click(screen.getByLabelText('Someone else'));
    await user.click(screen.getByLabelText('Small: fits a backpack'));
    await user.selectOptions(screen.getByLabelText('What type of item?'), 'documents');
    await user.type(screen.getByLabelText('What is it worth? (₦)'), '5000');
    await user.click(screen.getByLabelText(/Nothing on this list is inside/));
    expect(screen.getByRole('button', { name: 'Check details' })).toBeDisabled(); // their name and number are needed
    await user.type(screen.getByLabelText('Their name'), 'Chidi');
    await user.type(screen.getByLabelText('Their phone'), '0816 111 2233');
    await user.click(screen.getByRole('button', { name: 'Check details' }));
    expect(screen.getByText('Chidi, 0816 111 2233')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Book for ₦1,500.00' }));
    expect(calls.find((c) => c.path === '/me/dispatch/jobs' && c.method === 'POST')!.body).toMatchObject({ pickupContact: { name: 'Chidi', phone: '0816 111 2233' } });
    expect(await screen.findByText(/Chidi gives it to the rider/)).toBeInTheDocument();
  });

  it('a delivered parcel shows the proof: confirmed with the recipient\'s code, and both photos', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/jobs/DJ-000012')
        return {
          status: 200,
          body: {
            ...JOB,
            status: 'delivered',
            pickupCode: null,
            deliveryCode: null,
            deliveredAt: '2026-12-18T13:32:00Z',
            proof: {
              pickupPhoto: { id: '11111111-1111-4111-8111-111111111111', capturedAt: '2026-12-18T13:05:00Z' },
              dropoffPhoto: { id: '22222222-2222-4222-8222-222222222222', capturedAt: '2026-12-18T13:31:00Z' },
              pickedUpAt: '2026-12-18T13:06:00Z',
              confirmedWithCodeAt: '2026-12-18T13:32:00Z',
            },
          },
        };
      return undefined;
    };
    window.history.pushState({}, '', '/app/deliveries/DJ-000012');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Proof of delivery' })).toBeInTheDocument();
    expect(screen.getByText(/confirmed with the code we texted to Ada Okafor/)).toBeInTheDocument();
    expect(screen.getByText(/^At pickup,/)).toBeInTheDocument();
    expect(screen.getByText(/^At drop-off,/)).toBeInTheDocument();
    // Each photo is fetched with the session, from the sender's own delivery.
    await waitFor(() => expect(calls.some((c) => c.path === '/me/dispatch/jobs/DJ-000012/photos/22222222-2222-4222-8222-222222222222')).toBe(true));
  });

  it('an old price is refreshed instead of booked', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    geolocate({ lat: 9.0331, lng: 7.5835 }, { lat: 9.0169, lng: 7.5671 });
    let quotes = 0;
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/quotes')
        return (quotes++, { status: 201, body: { quoteId: `q-${quotes}`, fareKobo: quotes === 1 ? '150000' : '160000', distanceMeters: 4200, expiresAt: new Date(Date.now() + (quotes === 1 ? -1000 : 600_000)).toISOString(), isPlaceholderPricing: false, ...QUOTE_EXTRA } });
      return undefined;
    };
    window.history.pushState({}, '', '/app/send');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Use my location' }));
    await user.type(screen.getByLabelText(/Address the rider will see/), 'Mararaba market');
    await user.click(screen.getByRole('button', { name: 'Next: drop-off' }));
    await user.click(await screen.findByRole('button', { name: 'Use my location' }));
    await user.type(screen.getByLabelText(/Address the rider will see/), 'Karu plot 12');
    await user.click(screen.getByRole('button', { name: 'See the price' }));
    await user.type(await screen.findByLabelText("Recipient's name"), 'Ada Okafor');
    await user.type(screen.getByLabelText("Recipient's phone"), '0803 555 0101');
    await user.click(screen.getByLabelText('Small: fits a backpack'));
    await user.selectOptions(screen.getByLabelText('What type of item?'), 'documents');
    await user.type(screen.getByLabelText('What is it worth? (₦)'), '5000');
    await user.click(screen.getByLabelText(/Nothing on this list is inside/));
    await user.click(screen.getByRole('button', { name: 'Check details' }));
    await user.click(screen.getByRole('button', { name: 'Book for ₦1,500.00' }));
    expect(await screen.findByRole('status')).toHaveTextContent('more than 10 minutes old');
    expect(screen.getByRole('button', { name: 'Book for ₦1,600.00' })).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/me/dispatch/jobs' && c.method === 'POST')).toBe(false);
  });

  it('a delivery awaiting payment offers the pay link; a delivery can be cancelled with a reason before pickup', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let status = 'awaiting_payment';
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/jobs/DJ-000012')
        return { status: 200, body: { ...JOB, status, paymentMethod: 'in_app', payUrl: status === 'awaiting_payment' ? 'https://checkout.example/pay/DJ-000012' : null, cancelReason: status === 'cancelled' ? 'No longer needed' : null } };
      if (path === '/me/dispatch/jobs/DJ-000012/cancel' && init.method === 'POST') return (status = 'cancelled'), { status: 200, body: { reference: 'DJ-000012', status: 'cancelled', refundKobo: '0' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/deliveries/DJ-000012');
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Pay ₦1,500.00' })).toHaveAttribute('href', 'https://checkout.example/pay/DJ-000012');
    expect(screen.queryByText('730255')).toBeNull(); // no delivery code until it is paid
    await user.click(screen.getByRole('button', { name: 'Cancel delivery' }));
    await user.type(screen.getByLabelText('Why are you cancelling?'), 'No longer needed');
    await user.click(screen.getByRole('button', { name: 'Cancel this delivery' }));
    expect(calls.find((c) => c.path === '/me/dispatch/jobs/DJ-000012/cancel')!.body).toEqual({ reason: 'No longer needed' });
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(screen.getByText('Reason: No longer needed')).toBeInTheDocument();
    expect(screen.queryByText(/refund/i)).toBeNull(); // it was never paid
    expect(screen.queryByRole('button', { name: 'Cancel delivery' })).toBeNull();
  });
});

it('a cancelled paid delivery shows its refund on its way, then refunded', async () => {
  setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
  let done = false;
  const job = {
    reference: 'DJ-000013', status: 'cancelled', paymentMethod: 'in_app', fareKobo: '150000', pickupAddress: 'A', dropoffAddress: 'B', distanceMeters: 4200,
    recipient: { name: 'Ada Okafor', phone: '+234 803 *** 0101' }, rider: null, pickupCode: null, deliveryCode: null, createdAt: '2026-11-30T09:00:00Z',
    deliveredAt: null, cancelReason: 'changed my mind', payUrl: null,
  };
  handler = (path) =>
    path === '/me' ? { status: 200, body: ME }
    : path === '/me/dispatch/jobs/DJ-000013' ? { status: 200, body: { ...job, refund: { amountKobo: '150000', status: done ? 'refunded' : 'in_progress', refundedAt: done ? '2026-12-02T10:00:00Z' : null } } }
    : undefined;
  window.history.pushState({}, '', '/app/deliveries/DJ-000013');
  const { unmount } = render(<App />);
  expect(await screen.findByText('Refund of ₦1,500.00 on its way')).toBeInTheDocument();
  unmount();
  done = true;
  render(<App />);
  expect(await screen.findByText('₦1,500.00 refunded')).toBeInTheDocument();
});

describe('tabs and the rider app', () => {
  const RIDER = { personId: 'p1', reference: 'RD-000004', kind: 'financed', status: 'active', online: false, financeReference: 'FA-000007', statusNote: null, fullName: 'Bola Rider', phone: ME.phone, earningsBalanceKobo: '0' };
  const OFFER = { reference: 'DJ-000031', paymentMethod: 'cash', fareKobo: '250000', earningKobo: '200000', pickupAddress: 'Mararaba junction', dropoffAddress: 'Karu market', tripMeters: 4200, toPickupMeters: 650, parcel: { size: 'medium', category: 'food', fragile: true } };
  const CURRENT = {
    reference: 'DJ-000031', status: 'accepted', paymentMethod: 'cash', fareKobo: '250000', earningKobo: '200000',
    pickupAddress: 'Mararaba junction', pickupLat: 9.03, pickupLng: 7.6, dropoffAddress: 'Karu market', dropoffLat: 9.01, dropoffLng: 7.57,
    recipientName: 'Ada Okafor', recipientPhone: null as string | null, packageNote: 'Shoe box', senderName: 'Tunde', senderPhone: '+2348030000001',
    parcelSize: 'medium', parcelCategory: 'food', fragile: true, pickupPhoto: false, dropoffPhoto: false,
  };
  const EARNINGS = {
    balanceKobo: '-150000', cashBlocked: false, cashDebtLimitKobo: '500000',
    today: { earnedKobo: '400000', trips: 2 }, thisWeek: { earnedKobo: '1250000', trips: 6 },
    entries: [{ occurredAt: '2026-11-30T10:00:00Z', description: 'Delivery DJ-000030', side: 'credit', amountKobo: '200000' }],
  };
  const PAYOUTS = {
    availableKobo: '0', loanShareBps: 0, canSetLoanShare: true, bankAccount: null,
    settings: { weeklyWeekday: 1, minPayoutKobo: '100000', instantEnabled: true, instantFeePaidByRider: true, maxLoanShareBps: 5000 },
    instantRemainingTodayKobo: '5000000', instantFeeForAllKobo: '0', history: [],
  };
  const signedIn = () => setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
  const item = (key: string, state = 'missing', required = true) => ({ key, required, state, ok: state === 'accepted', expiresOn: null, note: null });
  const ONBOARDING_FINANCED = { kind: 'financed', profile: null, vehicle: null, complete: false, items: [item('profile'), item('drivers_licence')] };
  const ONBOARDING_OWN_BIKE = {
    kind: 'own_bike',
    profile: null,
    vehicle: null,
    complete: false,
    items: ['profile', 'drivers_licence', 'vehicle', 'motorcycle_insurance', 'vehicle_licence', 'bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider']
      .map((k) => item(k))
      .concat(item('roadworthiness', 'missing', false)),
  };
  function geolocate(ok = true) {
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: {
        getCurrentPosition: (yes: (p: { coords: { latitude: number; longitude: number } }) => void, no: (e: { code: number; PERMISSION_DENIED: number }) => void) =>
          ok ? yes({ coords: { latitude: 9.03, longitude: 7.6 } }) : no({ code: 1, PERMISSION_DENIED: 1 }),
      },
    });
  }

  it('a bottom menu moves between Home, Parcels, Earnings and Profile and marks where you are', async () => {
    const user = userEvent.setup();
    signedIn();
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts' ? { status: 200, body: { accounts: [] } } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [] } } : path === '/me/documents' ? { status: 200, body: { documents: [] } } : undefined;
    render(<App />);
    await screen.findByText('Hello, Bola');
    expect(screen.getByRole('button', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByText('Your ID check')).toBeNull();

    // not a rider: the tab is about the parcels they send
    await user.click(await screen.findByRole('button', { name: 'Parcels' }));
    expect(await screen.findByRole('heading', { name: 'Parcels' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Send a parcel' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/app/trips');

    await user.click(screen.getByRole('button', { name: 'Earnings' }));
    expect(await screen.findByRole('heading', { name: 'Earn as a rider' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(await screen.findByText('Your ID check')).toBeInTheDocument();
    expect(screen.getByText(ME.phone)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('no menu before sign-in is finished', async () => {
    handler = () => undefined;
    render(<App />);
    await screen.findAllByRole('button', { name: 'Get started' });
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  });

  it('a rider goes online with their location, accepts a job, picks up and delivers with the codes', async () => {
    const user = userEvent.setup();
    signedIn();
    geolocate();
    let rider = { ...RIDER };
    let current: typeof CURRENT | null = null;
    handler = (path, init) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/rider') return { status: 200, body: rider };
      if (path === '/me/dispatch') return { status: 200, body: { live: true } };
      if (path === '/me/dispatch/jobs') return { status: 200, body: { jobs: [] } };
      if (path === '/rider/online') return (rider = { ...rider, online: body.online }), { status: 204 };
      if (path === '/rider/jobs/current') return { status: 200, body: { job: current } };
      if (path === '/rider/jobs/available') return { status: 200, body: { jobs: [OFFER], cashBlocked: false } };
      if (path === '/rider/jobs/DJ-000031/accept') return (current = { ...CURRENT }), { status: 200, body: {} };
      if (path === '/rider/jobs/DJ-000031/photos?stage=pickup') return (current = { ...current!, pickupPhoto: true }), { status: 201, body: {} };
      if (path === '/rider/jobs/DJ-000031/photos?stage=dropoff') return (current = { ...current!, dropoffPhoto: true }), { status: 201, body: {} };
      if (path === '/rider/jobs/DJ-000031/pickup') {
        if (body.code !== '123456') return { status: 409, body: { error: 'wrong_code', message: 'That code is not right' } };
        current = { ...CURRENT, pickupPhoto: true, status: 'picked_up', recipientPhone: '+2348099999999' };
        return { status: 200, body: { reference: 'DJ-000031', status: 'picked_up' } };
      }
      if (path === '/rider/jobs/DJ-000031/deliver') return (current = null), { status: 200, body: { status: 'delivered', collectCashKobo: '250000', earningKobo: '200000', flaggedFarFromDropoff: false } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/trips');
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: 'Online' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await user.click(toggle);
    expect(calls.find((c) => c.path === '/rider/online')?.body).toEqual({ online: true, lat: 9.03, lng: 7.6 });
    expect(await screen.findByText('You are online')).toBeInTheDocument();

    expect(await screen.findByText('From Mararaba junction')).toBeInTheDocument();
    expect(screen.getByText('650 m to pickup · 4.2 km trip')).toBeInTheDocument();
    expect(screen.getByText(/Fragile/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept DJ-000031' }));

    expect(await screen.findByRole('heading', { name: 'Go to pickup' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+2348030000001');
    expect(screen.getByRole('switch', { name: 'Online' })).toBeDisabled();
    // A photo of the parcel first, from the camera, with time and place.
    expect(screen.queryByLabelText('Pickup code from the sender')).toBeNull();
    uploads.length = 0;
    const shot = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7])], 'p.jpg', { type: 'image/jpeg', lastModified: Date.now() });
    await user.upload(screen.getByLabelText('Take a photo of the parcel'), shot);
    await waitFor(() => expect(uploads[0]).toMatchObject({ path: '/rider/jobs/DJ-000031/photos?stage=pickup', headers: { 'x-capture-lat': '9.03', 'x-capture-lng': '7.6' } }));
    await user.type(await screen.findByLabelText('Pickup code from the sender'), '999999');
    await user.click(screen.getByRole('button', { name: 'Confirm pickup' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not right');
    await user.clear(screen.getByLabelText('Pickup code from the sender'));
    await user.type(screen.getByLabelText('Pickup code from the sender'), '123456');
    await user.click(screen.getByRole('button', { name: 'Confirm pickup' }));
    expect(calls.filter((c) => c.path === '/rider/jobs/DJ-000031/pickup').at(-1)?.body).toEqual({ code: '123456', lat: 9.03, lng: 7.6 });

    expect(await screen.findByRole('heading', { name: 'Deliver the parcel' })).toBeInTheDocument();
    expect(screen.getByText(/Collect ₦2,500.00 in cash/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+2348099999999');
    await user.upload(screen.getByLabelText('Take a photo at drop-off'), shot);
    await user.type(await screen.findByLabelText('Delivery code from the recipient'), '654321');
    await user.click(screen.getByRole('button', { name: 'Confirm delivery' }));
    expect(await screen.findByText('Delivered. You earned ₦2,000.00.')).toBeInTheDocument();
  });

  it("a rider who cannot carry the parcel cancels with a reason before pickup", async () => {
    const user = userEvent.setup();
    signedIn();
    geolocate();
    let current: typeof CURRENT | null = { ...CURRENT };
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/rider') return { status: 200, body: { ...RIDER, online: true } };
      if (path === '/me/dispatch') return { status: 200, body: { live: true } };
      if (path === '/me/dispatch/jobs') return { status: 200, body: { jobs: [] } };
      if (path === '/rider/jobs/current') return { status: 200, body: { job: current } };
      if (path === '/rider/jobs/available') return { status: 200, body: { jobs: [], cashBlocked: false } };
      if (path === '/rider/jobs/DJ-000031/refuse') return (current = null), { status: 200, body: { status: 'cancelled', calloutFeeKobo: '50000', refundKobo: '200000' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/trips');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: "Can't carry this" }));
    expect(screen.getByRole('button', { name: 'Cancel this job' })).toBeDisabled();
    await user.click(screen.getByLabelText('Something prohibited is inside'));
    await user.type(screen.getByLabelText('Note (optional)'), 'Bottles of gin');
    await user.click(screen.getByRole('button', { name: 'Cancel this job' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/rider/jobs/DJ-000031/refuse')?.body).toEqual({ reason: 'prohibited', note: 'Bottles of gin' }));
    expect(await screen.findByText(/call-out fee of ₦500.00/)).toBeInTheDocument();
  });

  it('without location the rider stays offline and is told why', async () => {
    const user = userEvent.setup();
    signedIn();
    geolocate(false);
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 200, body: RIDER } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [] } } : path === '/rider/jobs/current' ? { status: 200, body: { job: null } } : undefined;
    window.history.pushState({}, '', '/app/trips');
    render(<App />);
    await user.click(await screen.findByRole('switch', { name: 'Online' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Location is blocked for this site');
    expect(calls.some((c) => c.path === '/rider/online')).toBe(false);
  });

  it('in the phone app, the native layer shares location while online and stops when offline', async () => {
    const user = userEvent.setup();
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    tracking.start.mockReset().mockImplementation(async (onProblem: (p: string) => void) => onProblem('not_authorized'));
    tracking.stop.mockReset().mockResolvedValue(undefined);
    try {
      signedIn();
      geolocate();
      let rider = { ...RIDER, online: true };
      handler = (path, init) => {
        if (path === '/rider/online') return (rider = { ...rider, online: JSON.parse(init.body as string).online }), { status: 204 };
        return path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 200, body: rider } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [] } } : path === '/rider/jobs/current' ? { status: 200, body: { job: null } } : path === '/rider/jobs/available' ? { status: 200, body: { jobs: [], cashBlocked: false } } : undefined;
      };
      window.history.pushState({}, '', '/app/trips');
      render(<App />);
      await waitFor(() => expect(tracking.start).toHaveBeenCalledTimes(1));
      // Signed in inside the phone app: this device is registered for notifications.
      expect(push.start).toHaveBeenCalled();
      expect(await screen.findByText(/Location is off for this app, so jobs cannot find you/)).toBeInTheDocument();
      await user.click(screen.getByRole('switch', { name: 'Online' }));
      await waitFor(() => expect(tracking.stop).toHaveBeenCalled());
      expect(screen.queryByText(/Location is off for this app/)).toBeNull();
    } finally {
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    }
  });

  it('a rider owing too much commission is told cash jobs are hidden', async () => {
    signedIn();
    geolocate();
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 200, body: { ...RIDER, online: true } } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [] } } : path === '/rider/jobs/current' ? { status: 200, body: { job: null } } : path === '/rider/jobs/available' ? { status: 200, body: { jobs: [], cashBlocked: true } } : undefined;
    window.history.pushState({}, '', '/app/trips');
    render(<App />);
    expect(await screen.findByText(/Cash jobs are hidden until you settle/)).toBeInTheDocument();
    expect(screen.getByText(/No jobs right now/)).toBeInTheDocument();
  });

  it('earnings: today, this week, commission owed, no withdrawal without a bank account, loan share saved', async () => {
    const user = userEvent.setup();
    signedIn();
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 200, body: RIDER } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/rider/earnings' ? { status: 200, body: EARNINGS } : path === '/rider/payouts' ? { status: 200, body: PAYOUTS } : path === '/rider/loan-share' ? { status: 204 } : undefined;
    window.history.pushState({}, '', '/app/earnings');
    render(<App />);
    expect(await screen.findByText('₦4,000.00')).toBeInTheDocument();
    expect(screen.getByText('2 trips')).toBeInTheDocument();
    expect(screen.getByText('₦12,500.00')).toBeInTheDocument();
    expect(screen.getByText('Commission you owe from cash jobs')).toBeInTheDocument();
    expect(screen.getByText(/Cash jobs pause if this goes above ₦5,000.00/)).toBeInTheDocument();
    expect(screen.getByText('Paid automatically every Monday.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw now' })).toBeDisabled();
    expect(screen.getByText('Add your bank account in Profile to get paid.')).toBeInTheDocument();
    expect(screen.getByText('Delivery DJ-000030')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Share of each payout'), '2000');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(calls.find((c) => c.path === '/rider/loan-share')?.body).toEqual({ bps: 2000 });
  });

  it('a rider with a ready bank account withdraws everything available', async () => {
    const user = userEvent.setup();
    signedIn();
    const ready = { ...PAYOUTS, availableKobo: '800000', instantFeeForAllKobo: '5000', bankAccount: { bankName: 'Sandbox Bank', accountNumberMasked: '******4321', accountName: 'BOLA RIDER', nameCheck: 'matched', usableFrom: '2026-11-01T00:00:00Z', reviewNote: null, ready: true } };
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 200, body: RIDER } : path === '/me/dispatch' ? { status: 200, body: { live: true } } : path === '/rider/earnings' ? { status: 200, body: { ...EARNINGS, balanceKobo: '800000' } } : path === '/rider/payouts' ? { status: 200, body: ready } : undefined;
    window.history.pushState({}, '', '/app/earnings');
    render(<App />);
    expect(await screen.findByText('Fee ₦50.00')).toBeInTheDocument();
    expect(screen.queryByText('Commission you owe from cash jobs')).toBeNull();
    handler = (path, init) => (path === '/rider/payouts' ? (init.method === 'POST' ? { status: 201, body: { payouts: [] } } : { status: 200, body: PAYOUTS }) : path === '/rider/earnings' ? { status: 200, body: EARNINGS } : undefined);
    await user.click(screen.getByRole('button', { name: 'Withdraw now' }));
    expect(calls.find((c) => c.path === '/rider/payouts' && c.method === 'POST')?.body).toEqual({});
    expect(await screen.findByText(/Withdrawal sent/)).toBeInTheDocument();
  });

  it('someone who is not a rider applies with their financed bike reference', async () => {
    const user = userEvent.setup();
    signedIn();
    let rider: unknown = null;
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch') return { status: 200, body: { live: true } };
      if (path === '/me/rider' && init.method === 'POST') return (rider = { ...RIDER, status: 'pending' }), { status: 201, body: rider };
      if (path === '/me/rider') return rider ? { status: 200, body: rider } : { status: 404, body: { error: 'not_a_rider' } };
      if (path === '/me/rider/onboarding') return { status: 200, body: ONBOARDING_FINANCED };
      return undefined;
    };
    window.history.pushState({}, '', '/app/earnings');
    render(<App />);
    await screen.findByRole('heading', { name: 'Earn as a rider' });
    await user.click(screen.getByLabelText('I am paying for a bike with you'));
    await user.type(screen.getByLabelText('Account reference'), 'fa-12');
    expect(screen.getByRole('button', { name: 'Apply to ride' })).toBeDisabled();
    await user.type(screen.getByLabelText('Account reference'), '3456');
    await user.click(screen.getByRole('button', { name: 'Apply to ride' }));
    expect(calls.find((c) => c.path === '/me/rider' && c.method === 'POST')?.body).toEqual({ kind: 'financed', financeReference: 'FA-123456' });
    expect(await screen.findByRole('heading', { name: 'Finish your rider application' })).toBeInTheDocument();
    expect(screen.getByText('2 things left to do. You can stop and come back any time.')).toBeInTheDocument();
  });

  it('a new rider fills in their details, agrees to the terms, and takes bike photos with the camera', async () => {
    const user = userEvent.setup();
    signedIn();
    geolocate();
    let saved: unknown = null;
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch') return { status: 200, body: { live: true } };
      if (path === '/me/rider') return { status: 200, body: { ...RIDER, status: 'pending' } };
      if (path === '/me/rider/onboarding') return { status: 200, body: ONBOARDING_OWN_BIKE };
      if (path === '/me/rider/profile' && init.method === 'PUT') return (saved = JSON.parse(init.body as string)), { status: 204 };
      if (path.startsWith('/me/documents?kind=bike_front')) return { status: 201, body: { id: 'p1' } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/earnings');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /Your details/ }));
    await user.type(screen.getByLabelText('Street and house number'), '4 Ada Close');
    await user.type(screen.getByLabelText('Area'), 'Mararaba');
    await user.type(screen.getByLabelText('Landmark'), 'Opposite the mosque');
    await user.type(screen.getByLabelText('Local government area'), 'Karu');
    await user.type(screen.getByLabelText('Years riding a motorcycle'), '4');
    const [gName, eName] = screen.getAllByLabelText('Full name');
    const [gPhone, ePhone] = screen.getAllByLabelText('Phone');
    await user.type(gName!, 'Musa Bello');
    await user.type(gPhone!, '08031112222');
    await user.type(screen.getByLabelText('How you know them'), 'Uncle');
    await user.type(screen.getByLabelText('Their address'), '6 Ada Close');
    await user.type(eName!, 'Amina Bello');
    await user.type(ePhone!, '08033334444');
    await user.type(screen.getByLabelText('Relationship'), 'Sister');
    const save = screen.getByRole('button', { name: 'Save my details' });
    expect(save).toBeDisabled(); // nothing is saved until both agreements are ticked
    await user.click(screen.getByLabelText(/I accept the rider terms/));
    expect(save).toBeDisabled();
    await user.click(screen.getByLabelText(/my location is shared while I am online/));
    await user.click(save);
    await waitFor(() => expect(saved).toMatchObject({ yearsRiding: 4, acceptTerms: true, acceptLocation: true, guarantor: { phone: '08031112222' }, dispatchWith: null }));

    await user.click(await screen.findByRole('button', { name: /Photo: front, plate readable/ }));
    const taken = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9])], 'front.jpg', { type: 'image/jpeg', lastModified: Date.parse('2026-12-12T08:59:30Z') });
    const input = screen.getByLabelText('Take photo') as HTMLInputElement;
    expect(input).toHaveAttribute('capture', 'environment');
    uploads.length = 0;
    await user.upload(input, taken);
    await waitFor(() =>
      expect(uploads).toEqual([
        {
          path: '/me/documents?kind=bike_front',
          type: 'image/jpeg',
          size: 5,
          headers: { 'x-capture-at': '2026-12-12T08:59:30.000Z', 'x-capture-lat': '9.03', 'x-capture-lng': '7.6' },
        },
      ]),
    );
  });

  it('before deliveries open, no one is invited to ride', async () => {
    signedIn();
    handler = (path) => (path === '/me' ? { status: 200, body: ME } : path === '/me/dispatch' ? { status: 200, body: { live: false } } : path === '/me/rider' ? { status: 404, body: { error: 'not_a_rider' } } : undefined);
    window.history.pushState({}, '', '/app/earnings');
    render(<App />);
    expect(await screen.findByText('Riding with us opens soon.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply to ride' })).toBeNull();
  });

  it('profile: a rider adds their payout bank account; the number must have 10 digits', async () => {
    const user = userEvent.setup();
    signedIn();
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/rider') return { status: 200, body: RIDER };
      if (path === '/me/documents') return { status: 200, body: { documents: [] } };
      if (path === '/rider/payouts') return { status: 200, body: PAYOUTS };
      if (path === '/rider/banks') return { status: 200, body: { banks: [{ code: '999', name: 'Sandbox Bank' }] } };
      if (path === '/rider/bank-account' && init.method === 'POST')
        return { status: 201, body: { bankName: 'Sandbox Bank', accountNumberMasked: '******4321', accountName: 'BOLA RIDER', nameCheck: 'matched', usableFrom: '2026-12-01T10:00:00Z', reviewNote: null, ready: false } };
      return undefined;
    };
    window.history.pushState({}, '', '/app/profile');
    render(<App />);
    expect(await screen.findByText('Rider RD-000004')).toBeInTheDocument();
    expect(screen.getByText('Riding a financed bike (FA-000007)')).toBeInTheDocument();
    await screen.findByRole('option', { name: 'Sandbox Bank' });
    await user.selectOptions(screen.getByLabelText('Bank'), '999');
    await user.type(screen.getByLabelText('Account number'), '012345678');
    expect(screen.getByRole('button', { name: 'Save account' })).toBeDisabled();
    await user.type(screen.getByLabelText('Account number'), '1');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    expect(calls.find((c) => c.path === '/rider/bank-account')?.body).toEqual({ bankCode: '999', accountNumber: '0123456781' });
    expect(await screen.findByText('Sandbox Bank ******4321')).toBeInTheDocument();
    expect(screen.getByText('Being checked')).toBeInTheDocument();
  });
});

describe('landing and home', () => {
  const BIKE = { productCode: 'motorcycle_ride_to_own', name: 'Motorcycle ride-to-own', summary: 'Ride for work and pay daily until you own it.' };

  it('signed out, without the bike live: no ride-to-own promises, deliveries and riding offered, sign in from the header', async () => {
    const user = userEvent.setup();
    handler = (path) => (path === '/products' ? { status: 200, body: { products: [], deliveries: true } } : undefined);
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Work, earn and own, close to home.' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Send across town/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Earn a living riding/ })).toBeInTheDocument();
    expect(screen.queryByText('How ride-to-own works')).toBeNull();
    for (const v of ['Empowerment', 'Transparency', 'Honesty']) expect(screen.getByText(v)).toBeInTheDocument();
    expect(screen.getByText('No payment before you sign.')).toBeInTheDocument();
    expect(screen.getByText('Earn. Own. Grow.')).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/products')?.auth).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByLabelText('Phone number')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('after sign-in it only returns to a page in this app', async () => {
    const user = userEvent.setup();
    handler = (path) =>
      path === '/auth/otp/request'
        ? { status: 200, body: { challengeId: 'c1', sentTo: '+234 806 *** 4567' } }
        : path === '/auth/otp/verify'
          ? { status: 200, body: { accessToken: 'a1', refreshToken: 'r'.repeat(40) } }
          : path === '/me'
            ? { status: 200, body: ME }
            : path === '/me/accounts'
              ? { status: 200, body: { accounts: [] } }
              : undefined;
    window.history.pushState({}, '', '/app/signin?next=' + encodeURIComponent('//evil.example/app/'));
    render(<App />);
    await user.type(await screen.findByLabelText('Phone number'), '0806 123 4567');
    await user.click(screen.getByRole('button', { name: 'Send me a code' }));
    await user.type(await screen.findByLabelText('Code from SMS'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Hello, Bola')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/app/');
  });

  it('home lists what is open; riders are not invited to ride again', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let isRider = false;
    handler = (path) =>
      path === '/me'
        ? { status: 200, body: ME }
        : path === '/me/accounts'
          ? { status: 200, body: { accounts: [] } }
          : path === '/products'
            ? { status: 200, body: { products: [BIKE], deliveries: true } }
            : path === '/me/products'
              ? { status: 200, body: { products: [BIKE] } }
              : path === '/me/rider'
                ? isRider
                  ? { status: 200, body: { reference: 'RD-000004', kind: 'own_bike', status: 'active', online: false, financeReference: null, statusNote: null, earningsBalanceKobo: '0' } }
                  : { status: 404, body: { error: 'not_a_rider' } }
                : undefined;
    const { unmount } = render(<App />);
    await screen.findByText('Hello, Bola');
    expect(await screen.findByRole('button', { name: /Earn as a rider/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Send a parcel/ })).toBeInTheDocument();
    expect(screen.queryByText('Your plans')).toBeNull();
    unmount();

    isRider = true;
    render(<App />);
    await screen.findByRole('button', { name: /Send a parcel/ });
    // a rider: the tab is their trips, and they are not invited to ride again
    expect(await screen.findByRole('button', { name: 'Trips' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Earn as a rider/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: /Motorcycle ride-to-own/ }));
    expect(window.location.pathname).toBe('/app/apply');
    expect(await screen.findByRole('button', { name: 'Yes, still correct' })).toBeInTheDocument();
  });

  it('home says so when nothing is open', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts' ? { status: 200, body: { accounts: [] } } : path === '/products' ? { status: 200, body: { products: [], deliveries: false } } : undefined;
    render(<App />);
    expect(await screen.findByText('Nothing new is open right now. Check back soon.')).toBeInTheDocument();
  });
});

describe('home account cards', () => {
  it('an application under review shows what happens next, not an amount left to pay, and its product is not offered again', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me'
        ? { status: 200, body: ME }
        : path === '/me/accounts'
          ? {
              status: 200,
              body: {
                accounts: [
                  { reference: 'FA-000001', productCode: 'motorcycle_ride_to_own', productName: 'Motorcycle ride-to-own', status: 'applied', outstanding: '500000', missed: { instalments: 0, amount: '0', toClear: '0', daysOverdue: 0 }, next: null, paidOffPercent: 0 },
                ],
              },
            }
          : path === '/products'
            ? { status: 200, body: { products: [{ productCode: 'motorcycle_ride_to_own', name: 'Motorcycle ride-to-own', summary: 'x' }, { productCode: 'phone_financing', name: 'Phone on instalments', summary: 'y' }], deliveries: false } }
            : path === '/me/rider'
              ? { status: 404, body: {} }
              : undefined;
    render(<App />);
    expect(await screen.findByText('Under review')).toBeInTheDocument();
    expect(screen.getByText('We have your application. Our team will review it and contact you.')).toBeInTheDocument();
    expect(screen.queryByText('left to pay on your plan')).toBeNull();
    expect(screen.queryByText('₦5,000')).toBeNull();
    expect(await screen.findByRole('button', { name: /Phone on instalments/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Motorcycle ride-to-own.*Apply/ })).toBeNull();
  });
});

describe('school fee account', () => {
  it('says we pay the school (no handover, no asset), then when it was paid', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    const school = { schoolName: 'Bright Future Academy', studentName: 'Tolu Adeyemi', termLabel: '2026/27 second term', paidOn: null as string | null };
    let st = { ...STATEMENT, status: 'contracted', productCode: 'school_fee_financing', asset: null, school, deposit: { required: '3500000', paid: '0', remaining: '3500000' } };
    handler = (path) => (path === '/me' ? { status: 200, body: ME } : path === '/me/accounts/FA-000007' ? { status: 200, body: st } : undefined);
    window.history.pushState({}, '', '/app/accounts/FA-000007');
    const { unmount } = render(<App />);
    expect(await screen.findByText('Bright Future Academy')).toBeInTheDocument();
    expect(screen.getByText('Tolu Adeyemi · 2026/27 second term')).toBeInTheDocument();
    expect(screen.getByText('We pay the school directly. No cash is paid to you.')).toBeInTheDocument();
    expect(screen.getByText(/We pay the school once it arrives/)).toBeInTheDocument();
    expect(screen.queryByText(/handover/i)).toBeNull();
    unmount();

    st = { ...st, status: 'active', deposit: null as never, school: { ...school, paidOn: '2026-12-02' } };
    render(<App />);
    expect(await screen.findByText(/We paid the school on/)).toBeInTheDocument();
    expect(screen.getByText('We have paid the school. Keep paying on time.')).toBeInTheDocument();
  });
});

describe('home when the offers cannot load', () => {
  it('says it could not load, rather than claiming nothing is open', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts' ? { status: 200, body: { accounts: [] } } : path === '/products' ? { status: 404, body: {} } : undefined;
    render(<App />);
    expect(await screen.findByText(/Could not load what we offer/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing new is open/)).toBeNull();
  });
});

describe('landing when little is open', () => {
  it('shows what is coming instead of an empty page, and coming-soon items cannot be applied for', async () => {
    handler = (path) =>
      path === '/products'
        ? {
            status: 200,
            body: {
              products: [],
              deliveries: false,
              comingSoon: [
                { productCode: 'motorcycle_ride_to_own', name: 'Motorcycle ride-to-own', summary: 'x' },
                { productCode: 'school_fee_financing', name: 'School fees', summary: 'y' },
              ],
            },
          }
        : undefined;
    render(<App />);
    expect(await screen.findByText('Coming soon')).toBeInTheDocument();
    expect(screen.getByText('School fees')).toBeInTheDocument();
    expect(screen.getByText('We pay the school.')).toBeInTheDocument();
    expect(screen.getByText('Send across town')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /School fees/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Send across town/ })).toBeNull();
  });
});

describe('notifications', () => {
  it('turns on: asks permission after the tap, subscribes with the server key, and registers the device', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    const subJson = { endpoint: 'https://push.example.net/send/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } };
    let subscribed: unknown = null;
    const pushManager = {
      getSubscription: async () => subscribed,
      subscribe: async (opts: { applicationServerKey: Uint8Array }) => {
        expect(opts.applicationServerKey).toBeInstanceOf(Uint8Array);
        subscribed = { endpoint: subJson.endpoint, toJSON: () => subJson, unsubscribe: async () => true };
        return subscribed;
      },
    };
    const reg = { pushManager };
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) } });
    vi.stubGlobal('PushManager', function PushManager() {});
    const requestPermission = vi.fn(async () => 'granted');
    vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'default', requestPermission }));
    handler = (path) =>
      path === '/me'
        ? { status: 200, body: ME }
        : path === '/me/rider'
          ? { status: 404, body: {} }
          : path === '/me/documents'
            ? { status: 200, body: { documents: [] } }
            : path === '/push/key'
              ? { status: 200, body: { publicKey: 'B' + 'A'.repeat(86) } }
              : path === '/me/push/subscriptions'
                ? { status: 204 }
                : undefined;
    window.history.pushState({}, '', '/app/profile');
    render(<App />);
    const on = await screen.findByRole('button', { name: 'Turn on notifications' });
    expect(requestPermission).not.toHaveBeenCalled();
    await user.click(on);
    await waitFor(() => expect(calls.find((c) => c.path === '/me/push/subscriptions')?.body).toEqual(subJson));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('On for this phone.')).toBeInTheDocument();
  });

  it('says so when the server has no push key yet, without asking permission', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    const reg = { pushManager: { getSubscription: async () => null } };
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) } });
    vi.stubGlobal('PushManager', function PushManager() {});
    const requestPermission = vi.fn(async () => 'granted');
    vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'default', requestPermission }));
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/rider' ? { status: 404, body: {} } : path === '/me/documents' ? { status: 200, body: { documents: [] } } : path === '/push/key' ? { status: 200, body: { publicKey: null } } : undefined;
    window.history.pushState({}, '', '/app/profile');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Notifications are not switched on yet');
    expect(requestPermission).not.toHaveBeenCalled();
  });
});

describe('messages in the app', () => {
  it('the bell shows how many are unread; opening one marks it read and goes to what it is about', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let read: string[] = [];
    const items = () => [
      { id: '11111111-1111-4111-8111-111111111111', templateId: 'push_job_delivered', title: 'Delivered', body: 'DJ-000012 was delivered to Ada Okafor at 14:32, confirmed with their code. See the photos.', url: '/app/deliveries/DJ-000012', createdAt: '2026-12-18T13:32:00Z', readAt: read.includes('11111111-1111-4111-8111-111111111111') ? '2026-12-18T13:40:00Z' : null },
      { id: '22222222-2222-4222-8222-222222222222', templateId: 'push_payment_received', title: 'Payment received', body: '₦1,000.00 for FA-000007. Thank you.', url: '/app/accounts/FA-000007', createdAt: '2026-12-17T09:00:00Z', readAt: '2026-12-17T10:00:00Z' },
    ];
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/notifications') return { status: 200, body: { items: items(), unread: items().filter((i) => !i.readAt).length } };
      if (path === '/me/notifications/read' && init.method === 'POST') {
        read = [...read, ...((JSON.parse(String(init.body)) as { ids?: string[] }).ids ?? [])];
        return { status: 204 };
      }
      if (path === '/me/dispatch/jobs/DJ-000012')
        return {
          status: 200,
          body: { reference: 'DJ-000012', status: 'delivered', paymentMethod: 'cash', fareKobo: '150000', pickupAddress: 'Mararaba', dropoffAddress: 'Karu', distanceMeters: 4200, recipient: { name: 'Ada Okafor', phone: '+234 803 *** 0101' }, rider: null, pickupCode: null, deliveryCode: null, createdAt: '2026-12-18T12:00:00Z', deliveredAt: '2026-12-18T13:32:00Z', cancelReason: null, payUrl: null, refund: null },
        };
      return undefined;
    };
    window.history.pushState({}, '', '/app/');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Messages, 1 unread' }));
    expect(window.location.pathname).toBe('/app/inbox');
    expect(await screen.findByText(/confirmed with their code/)).toBeInTheDocument();
    expect(screen.getByText('Unread')).toBeInTheDocument(); // said in words, not only by the colour bar
    await user.click(screen.getByRole('button', { name: /Delivered/ }));
    expect(read).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(window.location.pathname).toBe('/app/deliveries/DJ-000012');
    expect(await screen.findByRole('button', { name: 'Messages' })).toBeInTheDocument(); // nothing unread now
  });
});
