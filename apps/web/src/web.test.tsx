import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { setSession } from './api';

type Reply = { status: number; body?: unknown };
let handler: (path: string, init: RequestInit) => Reply | undefined;
let calls: { method: string; path: string; body: unknown; auth: string | null }[];
const uploads: { path: string; type: string; size: number }[] = [];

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
      if (init.body instanceof Blob) uploads.push({ path, type: (init.headers as Record<string, string>)['content-type']!, size: init.body.size });
      const r = handler(path, init) ?? { status: 404, body: { error: 'not_found' } };
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
    }),
  );
});

const ME = { id: 'p1', kind: 'customer', phone: '+2348061234567', fullName: 'Bola Rider' };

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
      if (path === '/me/products')
        return { status: 200, body: { products: [{ productCode: 'motorcycle_ride_to_own', name: 'Motorcycle ride-to-own', summary: 'Ride and own.' }] } };
      if (path === '/me/applications' && init.method === 'POST')
        return { status: 201, body: { reference: 'FA-000007', status: 'applied', repaymentAccount: { accountNumber: '9900000007', bankName: 'Sandbox Bank' } } };
      return undefined;
    };
    render(<App />);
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

    expect(await screen.findByText('Hello, Bola')).toBeInTheDocument();
    expect(localStorage.getItem('app.refresh')).toBe('r'.repeat(40));
    await user.click(screen.getByRole('button', { name: 'Apply for something new' }));
    expect(window.location.pathname).toBe('/app/apply');
    await user.click(await screen.findByText('Motorcycle ride-to-own'));
    await user.click(screen.getByRole('button', { name: 'Send application' }));
    expect(await screen.findByRole('status')).toHaveTextContent('FA-000007');
    expect(screen.getByText(/Do not pay anything until your agreement is signed/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/me/applications')).toMatchObject({ auth: 'Bearer a1', body: { productCode: 'motorcycle_ride_to_own' } });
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
    expect(await screen.findByLabelText('Phone number')).toBeInTheDocument();
    expect(localStorage.getItem('app.refresh')).toBeNull();
    await waitFor(() => expect(calls.filter((c) => c.path === '/auth/refresh').length).toBeLessThanOrEqual(1));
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
    await user.click(screen.getByRole('button', { name: 'Send application' }));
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

  it('uploads an ID photo as the raw file and shows why an earlier one was not accepted', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    uploads.length = 0;
    let docs = [{ id: 'd1', kind: 'national_id', status: 'rejected', uploadedAt: '2026-11-24T09:00:00Z', reviewNote: 'Photo is blurred' }];
    handler = (path, init) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/accounts') return { status: 200, body: { accounts: [] } };
      if (path === '/me/documents') return { status: 200, body: { documents: docs } };
      if (path === '/me/documents?kind=drivers_licence' && init.method === 'POST') {
        docs = [{ id: 'd2', kind: 'drivers_licence', status: 'submitted', uploadedAt: '2026-11-24T10:00:00Z', reviewNote: null }, ...docs] as typeof docs;
        return { status: 201, body: docs[0] };
      }
      return undefined;
    };
    render(<App />);
    expect(await screen.findByText(/Photo is blurred. Please upload a new one./)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Document'), 'drivers_licence');
    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], 'licence.jpg', { type: 'image/jpeg' });
    await user.upload(screen.getByLabelText('Photo or PDF'), photo);
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText('Uploaded. We will check it.')).toBeInTheDocument();
    expect(uploads).toEqual([{ path: '/me/documents?kind=drivers_licence', type: 'image/jpeg', size: 7 }]);
    expect(await screen.findByText('Being checked')).toBeInTheDocument();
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

  it('the home screen offers it only once deliveries are live', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    let live = false;
    handler = (path) =>
      path === '/me' ? { status: 200, body: ME } : path === '/me/accounts' ? { status: 200, body: { accounts: [] } } : path === '/me/documents' ? { status: 200, body: { documents: [] } } : path === '/me/dispatch' ? { status: 200, body: { live } } : path === '/me/dispatch/jobs' ? { status: 200, body: { jobs: [JOB] } } : undefined;
    const { unmount } = render(<App />);
    await screen.findByText('Hello, Bola');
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
      if (path === '/me/dispatch/quotes') return { status: 201, body: { quoteId: 'q-1', fareKobo: '150000', distanceMeters: 4200, expiresAt: new Date(Date.now() + 600_000).toISOString(), isPlaceholderPricing: true } };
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
    await user.type(screen.getByLabelText(/What is it/), 'Documents');
    await user.click(screen.getByRole('button', { name: 'Book for ₦1,500.00' }));
    expect(calls.find((c) => c.path === '/me/dispatch/jobs' && c.method === 'POST')!.body).toEqual({
      quoteId: 'q-1',
      paymentMethod: 'cash',
      recipientName: 'Ada Okafor',
      recipientPhone: '0803 555 0101',
      packageNote: 'Documents',
    });
    expect(await screen.findByText('Delivery to Ada Okafor')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/app/deliveries/DJ-000012');
    expect(screen.getByText('482913')).toBeInTheDocument();
    expect(screen.getByText('730255')).toBeInTheDocument();
  });

  it('an old price is refreshed instead of booked', async () => {
    const user = userEvent.setup();
    setSession({ accessToken: 'a1', refreshToken: 'r'.repeat(40) });
    geolocate({ lat: 9.0331, lng: 7.5835 }, { lat: 9.0169, lng: 7.5671 });
    let quotes = 0;
    handler = (path) => {
      if (path === '/me') return { status: 200, body: ME };
      if (path === '/me/dispatch/quotes')
        return (quotes++, { status: 201, body: { quoteId: `q-${quotes}`, fareKobo: quotes === 1 ? '150000' : '160000', distanceMeters: 4200, expiresAt: new Date(Date.now() + (quotes === 1 ? -1000 : 600_000)).toISOString(), isPlaceholderPricing: false } });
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
