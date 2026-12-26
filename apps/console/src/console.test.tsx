import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, setTokens } from './api';
import { App } from './App';
import { parsePoints } from './pages/Zones';
import { naira, toKobo } from './format';

function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256' })}.${b64({ exp: 9_999_999_999, ...claims })}.sig`;
}

type Handler = (url: string, init?: RequestInit) => { status: number; body?: unknown };
let handler: Handler;
const calls: string[] = [];
const bodies: Record<string, unknown> = {};

beforeEach(() => {
  calls.length = 0;
  sessionStorage.clear();
  setTokens(null);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.body) bodies[`${init.method ?? 'GET'} ${url}`] = JSON.parse(String(init.body));
      const r = handler(url, init);
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
    }),
  );
  window.history.pushState({}, '', '/console/');
});
afterEach(() => vi.unstubAllGlobals());

describe('money formatting', () => {
  it('shows kobo strings as naira without float error', () => {
    expect(naira('9007199254740993')).toBe('₦90,071,992,547,409.93');
    expect(naira('150000000')).toBe('₦1,500,000.00');
    expect(naira(null)).toBe('—');
  });

  it('parses naira input to kobo and rejects ambiguity', () => {
    expect(toKobo('1,500,000')).toBe('150000000');
    expect(toKobo('₦ 31,384.61')).toBe('3138461');
    expect(() => toKobo('12.345')).toThrow();
    expect(() => toKobo('0')).toThrow();
    expect(() => toKobo('abc')).toThrow();
  });
});

describe('token refresh', () => {
  it('refreshes once on 401, retries, and shares one refresh across concurrent calls', async () => {
    setTokens({ accessToken: 'old', refreshToken: 'r1' });
    let refreshes = 0;
    handler = (url, init) => {
      if (url === '/v1/auth/refresh') {
        refreshes++;
        return { status: 200, body: { accessToken: 'new', refreshToken: 'r2' } };
      }
      const auth = (init?.headers as Record<string, string>)['authorization'];
      return auth === 'Bearer new' ? { status: 200, body: { ok: true } } : { status: 401, body: { error: 'session_invalid' } };
    };
    const results = await Promise.all([api('/me'), api('/me'), api('/me')]);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(refreshes).toBe(1);
    expect(sessionStorage.getItem('console.refresh')).toBe('r2');
  });
});

describe('staff sign-in and navigation', () => {
  it('walks through authenticator enrolment, then shows only the screens the roles allow', async () => {
    const user = userEvent.setup();
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 401, body: { error: 'session_invalid' } };
      if (url === '/v1/auth/staff/login') {
        return {
          status: 200,
          body: {
            challengeId: 'c1',
            enrolmentRequired: true,
            enrolment: { secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/X:a@b.com?secret=JBSWY3DPEHPK3PXP' },
          },
        };
      }
      if (url === '/v1/auth/staff/mfa') {
        return { status: 200, body: { accessToken: jwt({ sub: 'u1', kind: 'staff', mfa: true, roles: ['manager'] }), refreshToken: 'r' } };
      }
      if (url.startsWith('/v1/admin/lending/approvals')) return { status: 200, body: { pending: [] } };
      if (url.startsWith('/v1/admin/lending/portfolio')) {
        return { status: 200, body: { asOf: '2026-11-23', buckets: {}, principalOutstanding: '0', par30Percent: 0 } };
      }
      return { status: 200, body: {} };
    };

    render(<App />);
    await user.type(await screen.findByLabelText('Email'), 'mgr@example.com');
    await user.type(screen.getByLabelText('Password'), 'a-long-password');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const nav = await screen.findByRole('navigation');
    const links = within(nav).getAllByRole('link').map((a) => a.textContent);
    expect(links).toEqual(['Overview', 'Customers', 'Applications', 'Approvals', 'Arrears', 'Deliveries', 'Delivery refunds', 'Riders', 'Rider payouts', 'Office cash', 'Delivery pricing', 'Delivery zones', 'Assets', 'Tiers', 'Contract templates', 'Products', 'Audit log', 'Sandbox SMS']);
    expect(links).not.toContain('Payment exceptions'); // finance only
    expect(sessionStorage.getItem('console.refresh')).toBe('r');
  });

  it('shows the API error for a wrong password', async () => {
    const user = userEvent.setup();
    handler = (url) =>
      url === '/v1/auth/staff/login'
        ? { status: 401, body: { error: 'invalid_credentials' } }
        : { status: 401, body: { error: 'session_invalid' } };
    render(<App />);
    await user.type(await screen.findByLabelText('Email'), 'x@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong-password');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid_credentials');
  });

  it('refuses customer sessions', async () => {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) =>
      url === '/v1/auth/refresh'
        ? { status: 200, body: { accessToken: jwt({ sub: 'c', kind: 'customer', mfa: false, roles: ['customer'] }), refreshToken: 'r2' } }
        : { status: 200, body: {} };
    render(<App />);
    expect(await screen.findByText('This console is for staff accounts only.')).toBeInTheDocument();
  });

  it('a finance user sees payment exceptions and the portfolio, not approvals', async () => {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') {
        return { status: 200, body: { accessToken: jwt({ sub: 'f', kind: 'staff', mfa: true, roles: ['finance'] }), refreshToken: 'r2' } };
      }
      if (url.startsWith('/v1/admin/lending/portfolio')) {
        return {
          status: 200,
          body: {
            asOf: '2026-11-23',
            buckets: { current: { accounts: 3, principal: '360000000' } },
            principalOutstanding: '360000000',
            par30Percent: 0,
          },
        };
      }
      return { status: 200, body: {} };
    };
    render(<App />);
    expect(await screen.findByText('₦3,600,000.00', { selector: '.v' })).toBeInTheDocument();
    const links = within(screen.getByRole('navigation')).getAllByRole('link').map((a) => a.textContent);
    expect(links).toEqual(['Overview', 'Customers', 'Payment exceptions', 'Deliveries', 'Delivery refunds', 'Riders', 'Rider payouts', 'Office cash', 'Delivery pricing', 'Delivery zones', 'Assets']);
    await waitFor(() => expect(calls.some((c) => c.includes('/admin/lending/approvals'))).toBe(false));
  });
});

describe('setup link page', () => {
  it('sets a password with the token from the URL fragment, then removes it from the address bar', async () => {
    const user = userEvent.setup();
    let sent: unknown = null;
    handler = (url, init) => {
      if (url === '/v1/auth/staff/setup') {
        sent = JSON.parse(String(init?.body));
        return { status: 200, body: { email: 'new@example.com' } };
      }
      return { status: 401, body: { error: 'session_invalid' } };
    };
    window.history.pushState({}, '', '/console/setup#tok-123456789012345678901234');
    render(<App />);
    await user.type(await screen.findByLabelText('New password'), 'a-long-new-password');
    await user.type(screen.getByLabelText('Repeat it'), 'a-long-new-password');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByText('Password set for new@example.com.')).toBeInTheDocument();
    expect(sent).toEqual({ token: 'tok-123456789012345678901234', password: 'a-long-new-password' });
    expect(window.location.hash).toBe('');
  });

  it('explains an expired or used link in plain words', async () => {
    const user = userEvent.setup();
    handler = (url) =>
      url === '/v1/auth/staff/setup' ? { status: 400, body: { error: 'setup_invalid' } } : { status: 401, body: {} };
    window.history.pushState({}, '', '/console/setup#tok-123456789012345678901234');
    render(<App />);
    await user.type(await screen.findByLabelText('New password'), 'a-long-new-password');
    await user.type(screen.getByLabelText('Repeat it'), 'a-long-new-password');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('expired or was already used');
  });

  it('does not call the API when the two passwords differ', async () => {
    const user = userEvent.setup();
    handler = () => ({ status: 401, body: {} });
    window.history.pushState({}, '', '/console/setup#tok-123456789012345678901234');
    render(<App />);
    await user.type(await screen.findByLabelText('New password'), 'a-long-new-password');
    await user.type(screen.getByLabelText('Repeat it'), 'a-different-password');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('do not match');
    expect(calls.some((c) => c.includes('/auth/staff/setup'))).toBe(false);
  });
});

describe('staff screen', () => {
  it('is only in the navigation for super admins, and setup links carry the token in the fragment', async () => {
    const { setupUrl } = await import('./pages/Staff');
    expect(setupUrl('abc')).toBe(`${window.location.origin}/console/setup#abc`);

    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') {
        return { status: 200, body: { accessToken: jwt({ sub: 's', kind: 'staff', mfa: true, roles: ['super_admin'] }), refreshToken: 'r2' } };
      }
      if (url === '/v1/admin/lending/approvals') return { status: 200, body: { pending: [] } };
      if (url.startsWith('/v1/admin/lending/accounts')) return { status: 200, body: { accounts: [] } };
      if (url === '/v1/admin/lending/portfolio') return { status: 200, body: { asOf: 'x', buckets: {}, principalOutstanding: '0', par30Percent: 0 } };
      return { status: 200, body: {} };
    };
    render(<App />);
    const nav = await screen.findByRole('navigation');
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toContain('Staff');
  });
});

describe('contract screens', () => {
  const signedIn = (roles: string[], sub = 'mgr') => (url: string) =>
    url === '/v1/auth/refresh'
      ? { status: 200, body: { accessToken: jwt({ sub, kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } }
      : undefined;

  const contract = (over: Record<string, unknown> = {}) => ({
    id: 'c-1',
    status: 'partially_signed',
    documentSha256: 'b'.repeat(64),
    isPlaceholder: true,
    issuedAt: '2026-11-20T10:00:00Z',
    executedAt: null,
    certificateSha256: null,
    closedReason: null,
    documentKey: null,
    signers: [
      { order: 1, role: 'borrower', name: 'Bola Rider', phone: '+234 806 *** 0001', status: 'signed', signedAt: '2026-11-20T11:00:00Z' },
      { order: 2, role: 'guarantor', name: 'Gbenga G', phone: '+234 803 *** 0002', status: 'signed', signedAt: '2026-11-20T12:00:00Z' },
      { order: 3, role: 'company', name: 'Company', phone: null, status: 'open', signedAt: null },
    ],
    flags: ['flag_same_network_as_borrower'],
    ...over,
  });

  async function renderAccount(roles: string[], c: ReturnType<typeof contract>) {
    sessionStorage.setItem('console.refresh', 'r');
    const auth = signedIn(roles);
    handler = (url, init) => {
      const a = auth(url);
      if (a) return a;
      if (url === '/v1/admin/lending/accounts/FA-000001')
        return { status: 200, body: {
            reference: 'FA-000001', status: 'contracted', productCode: 'motorcycle_ride_to_own', credit: '0',
            customer: { fullName: 'Bola', phone: '+234 806 *** 0001', bvn: { bvnLast4: '8901', bankName: 'GTBank', accountLast4: '6789', accountName: 'BOLA RIDER', consentedAt: '2026-12-01T00:00:00Z' } },
            repaymentAccount: null, repaymentAccountStatus: 'failed', repaymentAccountProblem: 'Account name or BVN is incorrect',
            outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' },
            next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [],
          } };
      if (url === '/v1/admin/contracts/accounts/FA-000001') return { status: 200, body: { contracts: [c] } };
      if (url === '/v1/admin/contracts/accounts/FA-000001/guarantors') return { status: 200, body: { guarantors: [] } };
      if (url === '/v1/admin/contracts/c-1/countersign' && init?.method === 'POST') return { status: 200, body: { status: 'fully_executed' } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000001');
    render(<App />);
    await screen.findByText('Bola Rider');
  }

  it('a manager countersigns on the company’s turn and sees independence flags', async () => {
    vi.stubGlobal('confirm', () => true);
    const user = userEvent.setup();
    await renderAccount(['manager'], contract());
    expect(screen.getByText(/same network as the borrower/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Countersign for the company' }));
    await waitFor(() => expect(calls).toContain('POST /v1/admin/contracts/c-1/countersign'));
  });

  it('staff see the BVN as its last four digits and why the repayment account failed', async () => {
    await renderAccount(['underwriter'], contract());
    expect(screen.getByText(/BVN ending 8901 · GTBank \*{6}6789 \(BOLA RIDER\)/)).toBeInTheDocument();
    expect(screen.getByText(/Repayment account failed: Account name or BVN is incorrect/)).toBeInTheDocument();
  });

  it('an underwriter cannot countersign or revoke', async () => {
    await renderAccount(['underwriter'], contract());
    expect(screen.queryByRole('button', { name: 'Countersign for the company' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });

  it('offers the signed PDF only once the agreement is executed', async () => {
    await renderAccount(['manager'], contract({ status: 'fully_executed', pdfKey: 'k.pdf', flags: [] }));
    expect(screen.getByRole('button', { name: 'Signed PDF' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Countersign for the company' })).toBeNull();
  });

  it('the author of a template draft cannot approve it; another manager can', async () => {
    const draft = { id: 't-2', version: 2, title: 'HP v2', body: 'x', isPlaceholder: false, status: 'draft', createdBy: 'author', createdAt: '2026-11-20T10:00:00Z', approvedAt: null, legalReviewNote: null };
    for (const [sub, approvable] of [['author', false], ['other', true]] as const) {
      setTokens(null);
      sessionStorage.setItem('console.refresh', 'r');
      const auth = signedIn(['manager'], sub);
      handler = (url) => auth(url) ?? (url.startsWith('/v1/admin/contracts/templates/') ? { status: 200, body: { templates: [draft] } } : { status: 200, body: {} });
      window.history.pushState({}, '', '/console/templates');
      const { unmount } = render(<App />);
      await screen.findByRole('heading', { name: 'v2 · HP v2' });
      expect(!!screen.queryByRole('button', { name: 'Approve this version' })).toBe(approvable);
      unmount();
    }
  });
});

describe('asset screens', () => {
  const as = (roles: string[], sub = 'u1') => {
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    return (url: string) =>
      url === '/v1/auth/refresh' ? { status: 200, body: { accessToken: jwt({ sub, kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } } : undefined;
  };
  const BIKE = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'motorcycle', make: 'Bajaj', model: 'Boxer', year: 2026, idKind: 'chassis',
    identifier: 'MD2A12BZ7LC000111', engineNumber: null, plateNumber: 'KUJ123AB', costKobo: '120000000', status: 'in_stock',
    location: 'Mararaba yard', reference: null, createdAt: '2026-11-24T09:00:00Z',
  };

  it('an operations user lands on their first screen (not a redirect loop) and registers a bike with the cost in kobo', async () => {
    const user = userEvent.setup();
    const auth = as(['dispatch_ops']);
    handler = (url, init) => auth(url) ?? (url.startsWith('/v1/admin/dispatch/jobs') ? { status: 200, body: { jobs: [] } } : url.startsWith('/v1/admin/assets') && init?.method !== 'POST' ? { status: 200, body: { assets: [BIKE] } } : { status: 201, body: BIKE });
    window.history.pushState({}, '', '/console/');
    const { unmount } = render(<App />);
    await waitFor(() => expect(window.location.pathname).toBe('/console/deliveries'));
    unmount();
    window.history.pushState({}, '', '/console/assets');
    render(<App />);
    expect(await screen.findByText('Bajaj Boxer (2026)')).toBeInTheDocument();
    expect(within(screen.getByRole('navigation')).getAllByRole('link').map((a) => a.textContent)).toEqual(['Deliveries', 'Delivery refunds', 'Riders', 'Delivery pricing', 'Delivery zones', 'Assets']);
    await user.click(screen.getByRole('button', { name: 'Register an asset' }));
    await user.type(screen.getByLabelText('Make'), 'Bajaj');
    await user.type(screen.getByLabelText('Model'), 'Boxer');
    await user.type(screen.getByLabelText('Chassis number'), 'MD2A12BZ7LC000222');
    await user.type(screen.getByLabelText('Cost to us (₦)'), '1,200,000.50');
    await user.type(screen.getByLabelText('Location'), 'Mararaba yard');
    await user.click(screen.getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(bodies['POST /v1/admin/assets']).toMatchObject({ kind: 'motorcycle', idKind: 'chassis', costKobo: '120000050' }));
  });

  it('a manager sees the sale price and buyer on an asset-sale approval', async () => {
    const auth = as(['manager'], 'm2');
    handler = (url) =>
      auth(url) ??
      (url === '/v1/admin/lending/approvals'
        ? { status: 200, body: { pending: [{ id: 'q1', kind: 'asset_sale', finance_account_reference: 'FA-000009', payload: { priceKobo: '80000000', buyerName: 'Musa Ibrahim', buyerPhone: null }, reason: 'best offer', requested_by: 'c1', requested_at: '2026-11-24T09:00:00Z' }] } }
        : { status: 200, body: {} });
    window.history.pushState({}, '', '/console/approvals');
    render(<App />);
    expect(await screen.findByText(/Sell recovered asset/)).toBeInTheDocument();
    expect(screen.getByText('₦800,000.00', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/Musa Ibrahim/)).toBeInTheDocument();
  });
});

describe('document review', () => {
  it('an underwriter views an ID photo and rejects it with a reason; a reason is required', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:doc', revokeObjectURL: () => undefined }));
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'uw', kind: 'staff', mfa: true, roles: ['underwriter'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/accounts/FA-000001')
        return { status: 200, body: { reference: 'FA-000001', status: 'approved', productCode: 'motorcycle_ride_to_own', credit: '0', customer: { fullName: 'Bola', phone: '+234 806 *** 0001' }, outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' }, next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [] } };
      if (url === '/v1/admin/lending/accounts/FA-000001/documents')
        return { status: 200, body: { documents: [{ id: 'd1', kind: 'national_id', contentType: 'image/jpeg', sizeBytes: 300000, status: 'submitted', uploadedAt: '2026-11-24T09:00:00Z', reviewedAt: null, reviewNote: null }] } };
      if (url === '/v1/admin/documents/d1/file') return { status: 200, body: 'jpeg-bytes' };
      if (url.endsWith('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url === '/v1/admin/contracts/accounts/FA-000001') return { status: 200, body: { contracts: [] } };
      if (url.endsWith('/asset')) return { status: 200, body: { asset: null } };
      if (url.endsWith('/fees')) return { status: 200, body: { fees: [] } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000001');
    render(<App />);
    expect(await screen.findByText('No accepted ID yet. Check one before approving.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View' }));
    expect(await screen.findByRole('img', { name: 'national_id document' })).toHaveAttribute('src', 'blob:doc');
    expect(calls).toContain('GET /v1/admin/documents/d1/file');
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
    await user.type(screen.getByLabelText(/Note/), 'Photo is blurred, retake in daylight');
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(bodies['POST /v1/admin/documents/d1/review']).toEqual({ decision: 'rejected', note: 'Photo is blurred, retake in daylight' }));
  });
});

describe('ID in a different name', () => {
  it('shows the names side by side; an underwriter cannot accept, a manager accepts with a reason', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:doc', revokeObjectURL: () => undefined }));
    sessionStorage.setItem('console.refresh', 'r');
    const item = (state: string) => ({ state });
    handler = (url, init) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'm', kind: 'staff', mfa: true, roles: ['manager'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/accounts/FA-000002')
        return { status: 200, body: { reference: 'FA-000002', status: 'approved', productCode: 'motorcycle_ride_to_own', credit: '0', customer: { fullName: 'Adaeze Okafor', phone: '+234 806 *** 0002' }, outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' }, next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [] } };
      if (url === '/v1/admin/lending/accounts/FA-000002/identity')
        return {
          status: 200,
          body: {
            items: { id: item('submitted'), id_back: item('accepted'), id_selfie: item('accepted'), proof_of_address: item('accepted') },
            missing: ['id'], complete: false, expired: false, idKind: 'national_id', idExpiresOn: null,
            names: { profile: 'Adaeze Okafor', onId: 'Ngozi Eze', bank: 'OKAFOR ADAEZE', idMatch: 'mismatch', bankMatch: 'match', overrideReason: null },
            bvnCheck: 'passed',
          },
        };
      if (url === '/v1/admin/lending/accounts/FA-000002/documents')
        return { status: 200, body: { documents: [{ id: 'd9', kind: 'national_id', contentType: 'image/jpeg', sizeBytes: 300000, status: 'submitted', uploadedAt: '2026-12-12T09:00:00Z', reviewedAt: null, reviewNote: null, numberLast4: '6789', nameOnDocument: 'Ngozi Eze' }] } };
      if (url === '/v1/admin/documents/d9/file') return { status: 200, body: 'jpeg-bytes' };
      if (url.endsWith('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url === '/v1/admin/contracts/accounts/FA-000002') return { status: 200, body: { contracts: [] } };
      if (url.endsWith('/asset')) return { status: 200, body: { asset: null } };
      if (url.endsWith('/fees')) return { status: 200, body: { fees: [] } };
      if (url === '/v1/admin/documents/d9/review') {
        const b = JSON.parse(String(init?.body));
        return b.nameOverrideReason ? { status: 200, body: { id: 'd9', status: 'accepted' } } : { status: 403, body: { error: 'name_mismatch', message: 'The name on this ID does not match. Only a manager can accept it, with a reason.' } };
      }
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000002');
    render(<App />);
    expect(await screen.findByText('Ngozi Eze')).toBeInTheDocument();
    expect(screen.getByText('different name')).toBeInTheDocument();
    expect(screen.getByText('same name')).toBeInTheDocument();
    expect(screen.getByText('BVN check passed')).toBeInTheDocument();
    expect(screen.getByText('Number ending 6789')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View' }));
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByText(/Only a manager can accept it, with a reason/, { selector: '.error, [role=alert], div' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
    await user.type(screen.getByLabelText(/Why accept an ID in a different name/), 'Married name; certificate seen in person');
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() =>
      expect(bodies['POST /v1/admin/documents/d9/review']).toEqual({ decision: 'accepted', note: null, nameOverrideReason: 'Married name; certificate seen in person' }),
    );
  });
});

describe('loan application review', () => {
  it('shows what the applicant gave, marks customer-entered bank details, reviews each part, and shows affordability without deciding', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('console.refresh', 'r');
    const item = (state: string, note: string | null = null) => ({ state, note, reviewedAt: null });
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'uw', kind: 'staff', mfa: true, roles: ['underwriter'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/accounts/FA-000021')
        return { status: 200, body: { reference: 'FA-000021', status: 'applied', productCode: 'school_fee_financing', credit: '0', customer: { fullName: 'Ada Okafor', phone: '+234 805 *** 0021' }, outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' }, next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [] } };
      if (url === '/v1/admin/lending/accounts/FA-000021/application')
        return {
          status: 200,
          body: {
            reference: 'FA-000021', productCode: 'school_fee_financing', newerProfileVersion: null, frozenAt: null, complete: false,
            profile: { version: 1, answers: { address: { line: '12 Ahmadu Bello Way', area: 'Mararaba', landmark: 'Motor park', lga: 'Karu', state: 'Nasarawa', yearsAtAddress: 3 }, work: { type: 'trader', name: 'Ada Provisions', years: 5 }, incomeBand: '150k_300k', rentBand: 'under_20k', otherLoans: [{ lender: 'Moniepoint', monthlyPaymentKobo: '1000000' }], repaymentSource: 'business_takings', repaymentSourceOther: null } },
            details: { productCode: 'school_fee_financing', schoolName: 'Bright Future Academy', feeKobo: '15000000', schoolBank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Bright Future' } },
            guarantors: [{ id: 'g1', name: 'Gbenga Okafor', phone: '+2348093334444', relationship: 'Brother', address: '4 Keffi Road', enteredBy: 'applicant' }],
            declarations: { version: '2026-12-v1', truthful: '2026-12-14T09:00:00Z' },
            items: { profile: item('pending'), details: item('pending'), guarantors: item('accepted') },
            documents: [{ kind: 'school_invoice', state: 'missing' }],
            missing: ['profile', 'details', 'school_invoice'],
          },
        };
      if (url === '/v1/admin/lending/tiers/school_fee_financing') return { status: 200, body: { tiers: [{ tier: 'B', version: 1, is_placeholder: true, config: { frequency: 'daily', interestMethod: 'flat', assetPriceKobo: { min: '1000000', max: '500000000' }, bounds: {} } }] } };
      if (url.startsWith('/v1/admin/lending/accounts/FA-000021/affordability'))
        return { status: 200, body: { monthlyRepaymentKobo: '4000000', monthlyCommitmentsKobo: '3000000', incomeLowerEdgeKobo: '15000000', ratioBps: 4667, warn: true, thresholdBps: 4000 } };
      if (url === '/v1/admin/lending/accounts/FA-000021/application/review') return { status: 200, body: {} };
      if (url.endsWith('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url.endsWith('/documents')) return { status: 200, body: { documents: [] } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000021');
    render(<App />);
    expect(await screen.findByText(/12 Ahmadu Bello Way, Mararaba/)).toBeInTheDocument();
    expect(screen.getByText('₦150k–300k')).toBeInTheDocument();
    expect(screen.getByText('Moniepoint ₦10,000.00/month')).toBeInTheDocument();
    expect(screen.getAllByText('customer-entered').length).toBeGreaterThan(0);
    expect(screen.getByText(/Still to accept: Applicant details, Product details, School's bill/)).toBeInTheDocument();
    // A rejection needs a note.
    expect(screen.getByRole('button', { name: 'Reject Product details' })).toBeDisabled();
    await user.type(screen.getByLabelText('Note on Product details'), 'The fee on the bill is different');
    await user.click(screen.getByRole('button', { name: 'Reject Product details' }));
    await waitFor(() => expect(bodies['POST /v1/admin/lending/accounts/FA-000021/application/review']).toEqual({ item: 'details', decision: 'rejected', note: 'The fee on the bill is different' }));
    await user.click(screen.getByRole('button', { name: 'Accept Applicant details' }));
    await waitFor(() => expect(bodies['POST /v1/admin/lending/accounts/FA-000021/application/review']).toEqual({ item: 'profile', decision: 'accepted', note: null }));
    // Affordability beside the approval form: a warning, not a decision.
    await user.selectOptions(screen.getByLabelText('Tier'), 'B');
    await user.type(screen.getByLabelText('School fees (₦)'), '150000');
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('47% of the lowest income in their band');
    expect(note).toHaveTextContent('Above 40%: check they can afford it.');
    expect(screen.getByRole('button', { name: /Approve/ })).toBeEnabled();
  });
});

describe('approve on a tier', () => {
  function setup() {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'uw', kind: 'staff', mfa: true, roles: ['underwriter'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/accounts/FA-000001')
        return { status: 200, body: { reference: 'FA-000001', status: 'applied', productCode: 'motorcycle_ride_to_own', credit: '0', customer: { fullName: 'Bola', phone: '+234 806 *** 0001' }, outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' }, next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [] } };
      if (url === '/v1/admin/lending/tiers/motorcycle_ride_to_own')
        return {
          status: 200,
          body: {
            tiers: [
              {
                tier: 'A',
                version: 1,
                is_placeholder: true,
                config: {
                  frequency: 'weekly',
                  interestMethod: 'flat',
                  assetPriceKobo: { min: '50000000', max: '300000000' },
                  bounds: {
                    annualInterestBps: { default: 3000, min: 2400, max: 3600 },
                    guarantorMaxLiabilityBps: { default: 10000, min: 5000, max: 10000 },
                    tenorPeriods: { default: 52, min: 26, max: 78 },
                  },
                },
              },
            ],
          },
        };
      if (url.endsWith('/documents')) return { status: 200, body: { documents: [] } };
      if (url.endsWith('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url === '/v1/admin/contracts/accounts/FA-000001') return { status: 200, body: { contracts: [] } };
      if (url.endsWith('/asset')) return { status: 200, body: { asset: null } };
      if (url.endsWith('/fees')) return { status: 200, body: { fees: [] } };
      if (url.endsWith('/approve')) return { status: 200, body: { status: 'approved' } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000001');
    render(<App />);
  }

  it('takes percentages as percent and sends basis points; in-range values approve directly', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByRole('option', { name: /^A \(v1/ });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Tier' }), 'A');
    await user.type(screen.getByLabelText('Asset price (₦)'), '1,500,000');
    await user.type(screen.getByLabelText('Guarantor max liability'), '100');
    await user.type(screen.getByLabelText('Interest (per year)'), '32.5');
    expect(screen.queryByText(/Outside this tier's limits/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(bodies['POST /v1/admin/lending/accounts/FA-000001/approve']).toEqual({
        tier: 'A',
        assetPriceKobo: '150000000',
        adjustments: { guarantorMaxLiabilityBps: 10000, annualInterestBps: 3250 },
      }),
    );
  });

  it('flags out-of-range and malformed values for second approval', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByRole('option', { name: /^A \(v1/ });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Tier' }), 'A');
    await user.type(screen.getByLabelText('Guarantor max liability'), '40');
    await user.type(screen.getByLabelText('Interest (per year)'), '30.555');
    expect(screen.getByText(/Outside this tier's limits: Guarantor max liability, Interest \(per year\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send for second approval' })).toBeInTheDocument();
  });
});

describe('dispatch screens', () => {
  it('a rider is activated with a note; the API refuses while items are still to approve, and says which', async () => {
    const user = userEvent.setup();
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    const base = { kind: 'own_bike', online: false, phone: '+2348060000001', financeReference: null, licenceAccepted: false, appliedAt: '2026-11-24T09:00:00Z', lastSeenAt: null, autoSuspendedFor: null, graceUntil: null };
    const riders = [
      { ...base, personId: 'p1', reference: 'R-00001', status: 'pending', fullName: 'Musa Rider', itemsWaiting: 0 },
      { ...base, personId: 'p2', reference: 'R-00002', kind: 'financed', status: 'suspended', fullName: 'Bola Rider', financeReference: 'FA-000004', itemsWaiting: 0, autoSuspendedFor: 'drivers_licence' },
    ];
    handler = (url) =>
      url === '/v1/auth/refresh'
        ? { status: 200, body: { accessToken: jwt({ sub: 'ops', kind: 'staff', mfa: true, roles: ['dispatch_ops'] }), refreshToken: 'r2' } }
        : url.startsWith('/v1/admin/dispatch/riders?')
          ? { status: 200, body: { riders } }
          : url === '/v1/admin/dispatch/riders/p1/decision'
            ? { status: 409, body: { error: 'onboarding_incomplete', message: 'Still to approve: profile, drivers_licence' } }
            : { status: 204 };
    window.history.pushState({}, '', '/console/riders');
    render(<App />);
    expect(await screen.findByText('Financed (FA-000004)')).toBeInTheDocument();
    expect(screen.getByText("auto-suspended: Driver's licence")).toBeInTheDocument();
    const [activate] = screen.getAllByRole('button', { name: 'Activate' });
    expect(activate).toBeDisabled(); // a note is required
    await user.type(screen.getByLabelText('Note for R-00001'), 'checked');
    await user.click(activate!);
    expect(await screen.findByText(/Still to approve: profile, drivers_licence/)).toBeInTheDocument();
  });

  it('staff open a rider’s checks, see the bike and where each photo was taken, and reject with a reason the rider sees', async () => {
    const user = userEvent.setup();
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    const rider = { personId: 'p1', reference: 'R-00001', kind: 'own_bike', status: 'pending', online: false, fullName: 'Musa Rider', phone: '+2348060000001', financeReference: null, licenceAccepted: false, itemsWaiting: 2, autoSuspendedFor: null, graceUntil: null, appliedAt: '2026-11-24T09:00:00Z', lastSeenAt: null };
    const item = (key: string, state: string) => ({ key, required: key !== 'roadworthiness', state, ok: state === 'accepted', expiresOn: null, note: null });
    const onboarding = {
      kind: 'own_bike',
      complete: false,
      missing: ['drivers_licence', 'bike_front'],
      profile: {
        addressLine: '4 Ada Close', area: 'Mararaba', landmark: 'Opposite the mosque', lga: 'Karu', state: 'Nasarawa', yearsRiding: 4, dispatchBefore: false, dispatchWith: null, androidPhone: true,
        guarantorName: 'Musa Bello', guarantorPhone: '+2348031112222', guarantorRelationship: 'Uncle', guarantorAddress: '6 Ada Close',
        emergencyName: 'Amina Bello', emergencyPhone: '+2348033334444', emergencyRelationship: 'Sister',
        termsVersion: 'rider-terms-v1', termsAcceptedAt: '2026-12-10T09:00:00Z', locationConsentAt: '2026-12-10T09:00:00Z',
      },
      vehicle: { plate: 'KRU123AB', make: 'Bajaj', model: 'Boxer', year: 2022, colour: 'Red', hasBox: true },
      items: [item('profile', 'accepted'), item('drivers_licence', 'submitted'), item('vehicle', 'accepted'), item('bike_front', 'submitted'), item('roadworthiness', 'missing')],
      documents: [
        { id: 'd1', kind: 'drivers_licence', contentType: 'image/jpeg', status: 'submitted', uploadedAt: '2026-12-10T09:00:00Z', reviewNote: null, numberLast4: '5678', expiresOn: '2030-06-30', capturedAt: null, captureLat: null, captureLng: null },
        { id: 'd2', kind: 'bike_front', contentType: 'image/jpeg', status: 'submitted', uploadedAt: '2026-12-10T09:05:00Z', reviewNote: null, numberLast4: null, expiresOn: null, capturedAt: '2026-12-10T09:04:30Z', captureLat: 9.0333, captureLng: 7.5833 },
      ],
    };
    handler = (url) =>
      url === '/v1/auth/refresh'
        ? { status: 200, body: { accessToken: jwt({ sub: 'ops', kind: 'staff', mfa: true, roles: ['dispatch_ops'] }), refreshToken: 'r2' } }
        : url.startsWith('/v1/admin/dispatch/riders?')
          ? { status: 200, body: { riders: [rider] } }
          : url === '/v1/admin/dispatch/riders/p1/onboarding'
            ? { status: 200, body: onboarding }
            : url.endsWith('/file')
              ? { status: 200, body: {} }
              : { status: 200, body: {} };
    window.history.pushState({}, '', '/console/riders');
    render(<App />);
    // A pending rider with items waiting opens on their checks.
    expect(await screen.findByText('KRU123AB')).toBeInTheDocument();
    expect(screen.getByText(/the plate in the photos is KRU123AB/)).toBeInTheDocument();
    expect(screen.getByText(/Musa Bello \(Uncle\)/)).toBeInTheDocument();
    expect(screen.getByText(/No\. …5678/)).toBeInTheDocument();
    expect(screen.getByText(/at 9\.0333, 7\.5833/)).toBeInTheDocument();
    const [licence] = screen.getAllByRole('button', { name: 'Review' });
    await user.click(licence!);
    const reject = await screen.findByRole('button', { name: 'Reject' });
    expect(reject).toBeDisabled(); // a reason is required
    await user.selectOptions(screen.getByLabelText('Reason (to reject)'), 'Wrong licence class (must cover motorcycles)');
    await user.type(screen.getByLabelText('Note for the rider'), 'Get class A');
    await user.click(reject);
    await waitFor(() =>
      expect(bodies['POST /v1/admin/dispatch/riders/p1/documents/d1/review']).toEqual({ decision: 'rejected', note: 'Wrong licence class (must cover motorcycles). Get class A' }),
    );
  });
});

describe('payout review', () => {
  it('finance sees the bank name next to the verified name, and must give a reason to approve', async () => {
    const user = userEvent.setup();
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'fin', kind: 'staff', mfa: true, roles: ['finance'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/payouts/bank-accounts/review')
        return { status: 200, body: { accounts: [{ id: 'a1', riderReference: 'R-00001', verifiedName: 'Bola Rider', accountName: 'MUSA IBRAHIM', bankName: 'Sandbox Bank', accountNumberMasked: '******5555', createdAt: '2026-11-24T09:00:00Z' }] } };
      if (url === '/v1/admin/payouts/settings') return { status: 200, body: { settings: null } };
      if (url.startsWith('/v1/admin/payouts')) return { status: 200, body: { payouts: [] } };
      return { status: 204 };
    };
    window.history.pushState({}, '', '/console/payouts');
    render(<App />);
    expect(await screen.findByText('MUSA IBRAHIM')).toBeInTheDocument();
    expect(screen.getByText('Bola Rider')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    await user.type(screen.getByLabelText('Note for R-00001'), 'Business name of the rider, proof seen');
    await user.click(approve);
    await waitFor(() => expect(bodies['POST /v1/admin/payouts/bank-accounts/a1/review']).toEqual({ decision: 'approved', note: 'Business name of the rider, proof seen' }));
  });
});

describe('customers', () => {
  it('finds a customer who has not applied, and shows replaced uploads as replaced, with no review buttons', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('console.refresh', 'r');
    const person = '11111111-1111-4111-8111-111111111111';
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'uw', kind: 'staff', mfa: true, roles: ['underwriter'] }), refreshToken: 'r2' } };
      if (url.startsWith('/v1/admin/customers?q=')) return { status: 200, body: { customers: [{ id: person, fullName: 'Emily Okafor', phone: '+2348035986714', status: 'active', createdAt: '2026-11-27T00:00:00Z', accounts: 0, documentsToReview: 1 }] } };
      if (url === '/v1/admin/customers') return { status: 200, body: { customers: [] } };
      if (url === `/v1/admin/customers/${person}`)
        return {
          status: 200,
          body: {
            customer: { id: person, fullName: 'Emily Okafor', phone: '+2348035986714', status: 'active', createdAt: '2026-11-27T00:00:00Z', roles: ['customer'] },
            accounts: [],
            documents: [
              { id: 'old', kind: 'national_id', contentType: 'image/jpeg', sizeBytes: 2048, status: 'replaced', uploadedAt: '2026-11-27T00:00:00Z', reviewedAt: null, reviewNote: null, replacedAt: '2026-11-27T00:05:00Z' },
              { id: 'new', kind: 'national_id', contentType: 'image/jpeg', sizeBytes: 2048, status: 'submitted', uploadedAt: '2026-11-27T00:05:00Z', reviewedAt: null, reviewNote: null, replacedAt: null },
            ],
          },
        };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/customers');
    render(<App />);
    await user.type(await screen.findByLabelText(/Phone, name or account/), '0803 598 6714');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(calls).toContain('GET /v1/admin/customers?q=0803%20598%206714');
    expect(await screen.findByText('1 to review')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Emily Okafor' }));
    expect(await screen.findByText('No applications yet.')).toBeInTheDocument();
    const rows = await screen.findAllByText('National ID / NIN slip');
    expect(rows).toHaveLength(2);
    expect(screen.getByText('replaced by a newer upload')).toBeInTheDocument();
    // newest pending first, replaced last
    expect(within(rows[0]!.closest('tr')!).getByText('to review')).toBeInTheDocument();
  });
});

describe('test clock', () => {
  function setup(enabled: boolean) {
    sessionStorage.setItem('console.refresh', 'r');
    let offset = 0;
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'root', kind: 'staff', mfa: true, roles: ['super_admin'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/dev/clock') return enabled ? { status: 200, body: { today: offset ? '2026-12-07' : '2026-11-30', realToday: '2026-11-30', offsetDays: offset } } : { status: 404, body: { message: 'Not Found' } };
      if (url === '/v1/admin/dev/clock/advance') {
        offset += 7;
        return { status: 200, body: { today: '2026-12-07', realToday: '2026-11-30', offsetDays: offset } };
      }
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/test-clock');
    render(<App />);
  }

  it('shows the test date and moves it forward', async () => {
    const user = userEvent.setup();
    setup(true);
    expect(await screen.findByText('Same as the real date.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '+7 days' }));
    expect(bodies['POST /v1/admin/dev/clock/advance']).toEqual({ days: 7 });
    expect(await screen.findByText('7 days ahead of the real date (2026-11-30).')).toBeInTheDocument();
  });

  it('says it is off outside a local run', async () => {
    setup(false);
    expect(await screen.findByText(/only exists when running locally/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+7 days' })).toBeNull();
  });
});

describe('commission owed by a rider', () => {
  function setup(roles: string[], debt: { owedKobo: string; settlements: unknown[] }) {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'staff1', kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } };
      if (url.startsWith('/v1/admin/dispatch/riders?'))
        return { status: 200, body: { riders: [{ personId: 'p1', reference: 'R-00001', fullName: 'Musa Rider', phone: '+2348030000001', kind: 'own_bike', financeReference: null, status: 'active', online: false, licenceAccepted: true, lastSeenAt: null }] } };
      if (url === '/v1/admin/dispatch/riders/p1/debt') return { status: 200, body: debt };
      return { status: 201, body: {} };
    };
    window.history.pushState({}, '', '/console/riders');
    render(<App />);
  }

  it('finance sees the debt, can text a link for part of it and record office cash with a receipt; cannot activate or suspend', async () => {
    const user = userEvent.setup();
    setup(['finance'], { owedKobo: '900000', settlements: [] });
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Rider status' }), 'active');
    await user.click(await screen.findByRole('button', { name: 'Commission owed' }));
    expect(await screen.findByText(/owes/)).toHaveTextContent('R-00001 owes ₦9,000.00');
    expect(screen.queryByRole('button', { name: 'Suspend' })).toBeNull();
    await user.type(screen.getByLabelText(/Send a payment link for/), '5,000');
    await user.click(screen.getByRole('button', { name: 'Text payment link' }));
    expect(bodies['POST /v1/admin/dispatch/riders/p1/settlement-link']).toEqual({ amountKobo: '500000' });
    await user.type(screen.getByLabelText('Cash received at the office (₦)'), '4000');
    await user.type(screen.getByLabelText('Receipt number'), 'RCPT-0042');
    await user.click(screen.getByRole('button', { name: 'Record cash' }));
    expect(bodies['POST /v1/admin/dispatch/riders/p1/office-cash']).toEqual({ amountKobo: '400000', receiptNumber: 'RCPT-0042' });
  });

  it('dispatch ops can text a link but cannot record cash; an open link can be cancelled', async () => {
    const user = userEvent.setup();
    setup(['dispatch_ops'], {
      owedKobo: '900000',
      settlements: [{ reference: 'RS-000001', method: 'link', amountKobo: '900000', status: 'awaiting_payment', receiptNumber: null, createdAt: '2026-11-30T09:00:00Z', paidAt: null }],
    });
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Rider status' }), 'active');
    await user.click(await screen.findByRole('button', { name: 'Commission owed' }));
    expect(await screen.findByText(/waiting for payment\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Text payment link' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Record cash' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Simulate payment (sandbox)' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel link' }));
    expect(calls).toContain('POST /v1/admin/dispatch/settlements/RS-000001/cancel');
  });
});

describe('delivery refunds', () => {
  function setup(roles: string[], refunds: unknown[]) {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 's1', kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } };
      if (url === '/v1/admin/dispatch/refunds') return { status: 200, body: { refunds } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/refunds');
    render(<App />);
  }
  const base = { jobReference: 'DJ-000012', customerName: 'Bola', amountKobo: '150000', attempts: 1, providerRefundId: null, updatedAt: '2026-11-30T09:00:00Z', processedAt: null };

  it('finance retries a failed refund; an unknown outcome warns against sending again and only a manager can resolve it', async () => {
    const user = userEvent.setup();
    setup(['finance'], [
      { ...base, reference: 'RF-000001', status: 'failed', lastError: 'Provider: card closed' },
      { ...base, reference: 'RF-000002', status: 'requesting', lastError: 'Outcome unknown: timeout' },
    ]);
    expect(await screen.findByText('Provider: card closed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(calls).toContain('POST /v1/admin/dispatch/refunds/RF-000001/retry');
    expect(screen.getByText(/sending it again could refund twice/)).toBeInTheDocument();
    expect(screen.getByText('A manager resolves this.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Provider has no record' })).toBeNull();
  });

  it('a manager records what the provider dashboard showed', async () => {
    const user = userEvent.setup();
    setup(['manager'], [{ ...base, reference: 'RF-000002', status: 'requesting', lastError: 'Outcome unknown: timeout' }]);
    await user.type(await screen.findByLabelText('Note for RF-000002'), 'Not on Paystack dashboard');
    await user.click(screen.getByRole('button', { name: 'Provider has no record' }));
    expect(bodies['POST /v1/admin/dispatch/refunds/RF-000002/resolve']).toEqual({ providerRefundId: null, note: 'Not on Paystack dashboard' });
  });
});

describe('school fee accounts', () => {
  const SCHOOL = {
    schoolName: 'Bright Future Academy',
    studentName: 'Tolu Adeyemi',
    termLabel: '2026/27 second term',
    bankName: 'Sandbox Bank',
    accountNumber: '0123456789',
    accountName: 'Bright Future Academy Ltd',
    recordedBy: 'uw',
    recordedAt: '2026-11-20T10:00:00Z',
    paid: null,
    confirmed: null as null | { at: string; by: string; how: string },
  };

  function renderSchool(roles: string[], status: string, school: typeof SCHOOL | null) {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url, init) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'me', kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/accounts/FA-000009')
        return {
          status: 200,
          body: {
            reference: 'FA-000009', status, productCode: 'school_fee_financing', credit: '0',
            customer: { fullName: 'Ada Parent', phone: '+234 806 *** 0001' },
            outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' },
            next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [],
          },
        };
      if (url === '/v1/admin/lending/accounts/FA-000009/school' && init?.method === 'POST') return { status: 200, body: { school: SCHOOL } };
      if (url === '/v1/admin/lending/accounts/FA-000009/school/confirm') return { status: 200, body: { school: { ...SCHOOL, confirmed: { at: '2026-12-02T08:00:00Z', by: 'me', how: 'Called the bursar' } } } };
      if (url === '/v1/admin/lending/accounts/FA-000009/application')
        return { status: 200, body: { details: { schoolBank: { bankName: 'Sandbox Bank', accountNumber: '1111111111', accountName: 'Tolu Parent' } } } };
      if (url === '/v1/admin/lending/accounts/FA-000009/school/paid') return { status: 200, body: { school: { ...SCHOOL, paid: { at: '2026-12-02T09:00:00Z', by: 'me', transferReference: 'TRF-1' } } } };
      if (url === '/v1/admin/lending/accounts/FA-000009/school') return { status: 200, body: { school } };
      if (url.includes('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url.includes('/contracts/accounts/')) return { status: 200, body: { contracts: [] } };
      if (url.includes('/notices')) return { status: 200, body: { notices: [] } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000009');
    render(<App />);
  }

  it('an underwriter records the school; there is no asset panel', async () => {
    const user = userEvent.setup();
    renderSchool(['underwriter'], 'approved', null);
    expect(await screen.findByText(/Not recorded yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Record school details' }));
    await user.type(screen.getByLabelText('School'), SCHOOL.schoolName);
    await user.type(screen.getByLabelText('Pupil'), SCHOOL.studentName);
    await user.type(screen.getByLabelText(/^Term/), SCHOOL.termLabel);
    await user.type(screen.getByLabelText("School's bank"), SCHOOL.bankName);
    await user.type(screen.getByLabelText('Account number'), SCHOOL.accountNumber);
    await user.type(screen.getByLabelText('Account name'), SCHOOL.accountName);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies['POST /v1/admin/lending/accounts/FA-000009/school']).toMatchObject({ schoolName: SCHOOL.schoolName, accountNumber: '0123456789' }));
    expect(screen.queryByRole('heading', { name: /Asset/ })).toBeNull();
  });

  it('finance records the transfer only after the loan has started', async () => {
    const user = userEvent.setup();
    renderSchool(['finance'], 'deposit_paid', SCHOOL);
    expect(await screen.findByText('After handover')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record payment to the school' })).toBeNull();
    cleanup();
    // Not confirmed with the school: no payment form, a confirmation form instead.
    renderSchool(['finance'], 'active', SCHOOL);
    expect(await screen.findByText(/Payment is blocked until someone other than the recorder confirms it/)).toBeInTheDocument();
    expect(screen.getByText(/Differs from the recorded account/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Bank transfer reference')).toBeNull();
    await user.type(screen.getByLabelText(/How you confirmed the account/), 'Called the bursar on the number on the school website');
    await user.click(screen.getByRole('button', { name: 'Confirm school account' }));
    await waitFor(() => expect(bodies['POST /v1/admin/lending/accounts/FA-000009/school/confirm']).toEqual({ how: 'Called the bursar on the number on the school website' }));
    cleanup();
    renderSchool(['finance'], 'active', { ...SCHOOL, confirmed: { at: '2026-12-02T08:00:00Z', by: 'other', how: 'Called the bursar' } });
    await user.type(await screen.findByLabelText('Bank transfer reference'), 'TRF-1');
    await user.click(screen.getByRole('button', { name: 'Record payment to the school' }));
    await waitFor(() => expect(bodies['POST /v1/admin/lending/accounts/FA-000009/school/paid']).toEqual({ transferReference: 'TRF-1' }));
    expect(screen.queryByRole('button', { name: 'Record school details' })).toBeNull();
  });
});

describe('office cash', () => {
  const DEP = {
    reference: 'OD-000001', amountKobo: '400000', depositSlip: 'SLIP-77', bankName: 'Sandbox Bank', bankedOn: '2026-12-01',
    recordedBy: 'fin-1', recordedByName: 'Funmi Finance', createdAt: '2026-12-01T10:00:00Z', confirmedBy: null, confirmedByName: null, confirmedAt: null,
  };
  function renderOffice(sub: string, roles: string[], counts: unknown[] = []) {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub, kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } };
      if (url === '/v1/admin/dispatch/office-cash/deposits') return { status: 201, body: DEP };
      if (url === '/v1/admin/dispatch/office-cash/counts') return { status: 201, body: COUNT };
      if (url.endsWith('/decision')) return { status: 200, body: { ...COUNT, status: 'approved' } };
      if (url.endsWith('/confirm')) return { status: 200, body: { ...DEP, confirmedAt: '2026-12-02T09:00:00Z' } };
      if (url === '/v1/admin/dispatch/office-cash')
        return {
          status: 200,
          body: {
            heldKobo: '400000', unconfirmed: { count: 1, totalKobo: '400000' },
            receipts: [{ reference: 'RS-000003', receiptNumber: 'RCPT-77', amountKobo: '400000', paidAt: '2026-12-01T09:00:00Z', riderReference: 'RD-000004', recordedByName: 'Funmi Finance' }],
            deposits: [DEP],
            counts,
          },
        };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/office-cash');
    render(<App />);
  }

  it('finance records a deposit in naira, sent as kobo; it cannot confirm its own', async () => {
    const user = userEvent.setup();
    renderOffice('fin-1', ['finance']);
    expect(await screen.findByText('RCPT-77')).toBeInTheDocument();
    expect(screen.getByText('Waiting for a manager')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Amount (₦)'), '4,000');
    await user.type(screen.getByLabelText('Deposit slip number'), 'SLIP-78');
    await user.type(screen.getByLabelText('Bank'), 'Sandbox Bank');
    await user.click(screen.getByRole('button', { name: 'Record deposit' }));
    await waitFor(() => expect(bodies['POST /v1/admin/dispatch/office-cash/deposits']).toMatchObject({ amountKobo: '400000', depositSlip: 'SLIP-78', bankName: 'Sandbox Bank' }));
  });

  const COUNT = {
    reference: 'OC-000002', countedKobo: '350000', bookKobo: '400000', differenceKobo: '-50000', reason: 'One ₦500 note missing', status: 'pending',
    countedBy: 'fin-1', countedByName: 'Funmi Finance', createdAt: '2026-12-02T10:00:00Z', decidedByName: null, decidedAt: null, decisionNote: null,
  };

  it('finance counts the cash: a difference needs a reason, sent in kobo', async () => {
    const user = userEvent.setup();
    renderOffice('fin-1', ['finance']);
    await user.type(await screen.findByLabelText('Counted (₦)'), '3,500');
    const reason = await screen.findByLabelText(/Why it differs \(₦500(\.00)? short\)/);
    await user.type(reason, 'One ₦500 note missing');
    await user.click(screen.getByRole('button', { name: 'Record count' }));
    await waitFor(() => expect(bodies['POST /v1/admin/dispatch/office-cash/counts']).toEqual({ countedKobo: '350000', reason: 'One ₦500 note missing' }));
  });

  it('a matching count needs no reason; an open count blocks the next one', async () => {
    const user = userEvent.setup();
    renderOffice('fin-1', ['finance']);
    await user.type(await screen.findByLabelText('Counted (₦)'), '4000');
    expect(screen.queryByLabelText(/Why it differs/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Record count' }));
    await waitFor(() => expect(bodies['POST /v1/admin/dispatch/office-cash/counts']).toEqual({ countedKobo: '400000', reason: null }));
    cleanup();
    renderOffice('fin-1', ['finance'], [COUNT]);
    expect(await screen.findByText(/OC-000002 has a difference and is waiting/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record count' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve and post' })).toBeNull();
  });

  it('a manager who did not count approves the difference', async () => {
    const user = userEvent.setup();
    renderOffice('mgr-1', ['manager'], [COUNT]);
    await user.type(await screen.findByLabelText('Note for OC-000002'), 'Checked CCTV');
    await user.click(screen.getByRole('button', { name: 'Approve and post' }));
    await waitFor(() => expect(bodies['POST /v1/admin/dispatch/office-cash/counts/OC-000002/decision']).toEqual({ decision: 'approved', note: 'Checked CCTV' }));
  });

  it('a manager who did not record the deposit confirms it', async () => {
    const user = userEvent.setup();
    renderOffice('mgr-1', ['manager']);
    await user.click(await screen.findByRole('button', { name: 'Confirm it is on the statement' }));
    await waitFor(() => expect(calls).toContain('POST /v1/admin/dispatch/office-cash/deposits/OD-000001/confirm'));
    expect(screen.queryByRole('button', { name: 'Record deposit' })).toBeNull();
  });
});

describe('tier APR', () => {
  const WARN = ["APR at the defaults is 52.7%, above the app stores' 36% limit."];
  const APR = { atDefault: { aprBps: 5270, effectiveBps: 6900, termDays: 365 }, highest: { aprBps: 7900, effectiveBps: 9000, termDays: 270 }, shortestTermDays: 270, storeWarnings: WARN };
  const CONFIG = {
    frequency: 'daily',
    interestMethod: 'flat',
    assetPriceKobo: { min: '50000000', max: '300000000' },
    bounds: { annualInterestBps: { default: 3000, min: 2400, max: 3600 }, tenorPeriods: { default: 365, min: 270, max: 545 } },
  };

  it('shows the true APR, warns past the app-store limits, and needs a deliberate yes to publish such terms', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'mgr', kind: 'staff', mfa: true, roles: ['manager'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/lending/tiers/motorcycle_ride_to_own')
        return { status: 200, body: { tiers: [{ id: 't1', tier: 'A', version: 1, is_placeholder: true, created_at: '2026-12-01T00:00:00Z', config: CONFIG, apr: APR }] } };
      if (url === '/v1/admin/lending/tiers/apr') return { status: 200, body: { apr: APR } };
      if (url === '/v1/admin/lending/tiers/motorcycle_ride_to_own/A') return { status: 201, body: {} };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/tiers');
    render(<App />);
    expect(await screen.findByText('APR 52.7%')).toBeInTheDocument();
    expect(screen.getByText(/up to 79\.0% within the bounds/)).toBeInTheDocument();
    expect(screen.getByText(WARN[0]!)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Publish a new version' }));
    await user.click(screen.getByRole('button', { name: 'Check APR and publish' }));
    await waitFor(() => expect(calls).toContain('POST /v1/admin/lending/tiers/apr'));
    expect(calls).not.toContain('POST /v1/admin/lending/tiers/motorcycle_ride_to_own/A');
    const publish = screen.getByRole('button', { name: 'Publish version 2' });
    expect(publish).toBeDisabled();
    await user.click(screen.getByLabelText(/Publish anyway/));
    await user.click(publish);
    await waitFor(() => expect(calls).toContain('POST /v1/admin/lending/tiers/motorcycle_ride_to_own/A'));
  });
});

describe('buy and deliver: booking the delivery', () => {
  function renderAcct(status: string, delivery: unknown) {
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url, init) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'mgr', kind: 'staff', mfa: true, roles: ['manager'] }), refreshToken: 'r2' } };
      if (url === '/v1/dispatch/prohibited-items') return { status: 200, body: { version: 3, items: ['Cash and cheques', 'Alcohol'] } };
      if (url === '/v1/admin/lending/accounts/FA-000012')
        return {
          status: 200,
          body: {
            reference: 'FA-000012', status, productCode: 'purchase_and_deliver', credit: '0',
            customer: { fullName: 'Ada Buyer', phone: '+234 806 *** 0001' },
            outstanding: { total: '0', principal: '0', interest: '0', penalty: '0', fees: '0' },
            next: null, missed: { instalments: 0, amount: '0', daysOverdue: 0 }, arrears: null, schedule: [],
          },
        };
      if (url === '/v1/admin/lending/accounts/FA-000012/delivery' && init?.method === 'POST') return { status: 201, body: { delivery } };
      if (url === '/v1/admin/lending/accounts/FA-000012/delivery') return { status: 200, body: { delivery } };
      if (url.includes('/guarantors')) return { status: 200, body: { guarantors: [] } };
      if (url.includes('/contracts/accounts/')) return { status: 200, body: { contracts: [] } };
      if (url.includes('/notices')) return { status: 200, body: { notices: [] } };
      if (url.endsWith('/asset')) return { status: 200, body: { asset: null } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/accounts/FA-000012');
    render(<App />);
  }

  it('books from the supplier to the customer with coordinates pasted from Google Maps', async () => {
    const user = userEvent.setup();
    renderAcct('active', null);
    await user.type(await screen.findByLabelText('Pickup (supplier) address'), 'LG shop, Wuse market');
    await user.type(screen.getByLabelText('Pickup coordinates'), '9.0765, 7.4895');
    await user.type(screen.getByLabelText("Customer's address"), 'Karu site, plot 12');
    await user.type(screen.getByLabelText("Customer's coordinates"), 'nonsense');
    await user.selectOptions(screen.getByLabelText('Size'), 'large');
    await user.selectOptions(screen.getByLabelText('Type of item'), 'electronics');
    await user.click(screen.getByLabelText('Fragile'));
    expect(screen.getByRole('button', { name: 'Book the delivery' })).toBeDisabled();
    await user.click(await screen.findByLabelText(/Nothing on the prohibited list \(v3\)/));
    await user.click(screen.getByRole('button', { name: 'Book the delivery' }));
    expect(await screen.findByText(/Coordinates look like/)).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Customer's coordinates"));
    await user.type(screen.getByLabelText("Customer's coordinates"), '9.0167,7.5667');
    await user.click(screen.getByRole('button', { name: 'Book the delivery' }));
    await waitFor(() =>
      expect(bodies['POST /v1/admin/lending/accounts/FA-000012/delivery']).toEqual({
        pickup: { address: 'LG shop, Wuse market', lat: 9.0765, lng: 7.4895 },
        dropoff: { address: 'Karu site, plot 12', lat: 9.0167, lng: 7.5667 },
        parcel: { size: 'large', category: 'electronics', fragile: true, prohibitedListVersion: 3, prohibitedConfirmed: true },
      }),
    );
  });

  it('shows the pickup code staff hand to the rider', async () => {
    renderAcct('active', { reference: 'DJ-000044', status: 'accepted', fareKobo: '150000', pickupAddress: 'LG shop', dropoffAddress: 'Karu', rider: { name: 'Emeka', phone: '+2348030000009' }, pickupCode: '482913', createdAt: '2026-12-03T09:00:00Z', deliveredAt: null });
    expect(await screen.findByText('482913')).toBeInTheDocument();
    expect(screen.getByText(/Emeka, \+2348030000009/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Book the delivery' })).toBeNull();
  });
});

describe('delivery pricing: liability cap, call-out fee and the prohibited list', () => {
  it('shows the cap and call-out fee and lets dispatch staff publish a new prohibited list', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) => {
      if (url === '/v1/auth/refresh') return { status: 200, body: { accessToken: jwt({ sub: 'ops', kind: 'staff', mfa: true, roles: ['dispatch_ops'] }), refreshToken: 'r2' } };
      if (url === '/v1/admin/dispatch/pricing')
        return { status: 200, body: { pricing: { baseFareKobo: '50000', perKmKobo: '15000', minFareKobo: '100000', commissionBps: 2000, cashDebtLimitKobo: '500000', searchRadiusM: 5000, liabilityCapKobo: '5000000', calloutFeeKobo: '50000', isPlaceholder: true, createdAt: '2026-12-01T09:00:00Z' } } };
      if (url === '/v1/dispatch/prohibited-items') return { status: 200, body: { version: 1, items: ['Cash and cheques', 'Alcohol'] } };
      if (url === '/v1/admin/dispatch/prohibited-items') return { status: 200, body: { version: 2, items: ['Cash and cheques', 'Alcohol', 'Fireworks'] } };
      return { status: 200, body: {} };
    };
    window.history.pushState({}, '', '/console/delivery-pricing');
    render(<App />);
    expect(await screen.findByText(/₦50,000.00 per delivery/)).toBeInTheDocument();
    expect(screen.getByText(/₦500.00 to a rider who refuses/)).toBeInTheDocument();
    expect(await screen.findByText('Alcohol')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Change the list' }));
    const box = screen.getByLabelText(/One item per line/);
    await user.type(box, '{enter}Fireworks');
    await user.click(screen.getByRole('button', { name: 'Publish new version' }));
    await waitFor(() => expect(bodies['PUT /v1/admin/dispatch/prohibited-items']).toEqual({ items: ['Cash and cheques', 'Alcohol', 'Fireworks'] }));
  });
});

describe('delivery zones', () => {
  it('reads a boundary as one "latitude, longitude" per line and flags the first bad line', () => {
    expect(parsePoints('9.05, 7.48\n9.05 7.52\n\n9.09,7.52')).toEqual({ points: [[9.05, 7.48], [9.05, 7.52], [9.09, 7.52]] });
    expect(parsePoints('9.05, 7.48\nnorth of the bridge')).toEqual({ badLine: 2 });
  });

  it('dispatch staff add a zone with its source; the API checks the shape', async () => {
    const user = userEvent.setup();
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    handler = (url) =>
      url === '/v1/auth/refresh'
        ? { status: 200, body: { accessToken: jwt({ sub: 'ops', kind: 'staff', mfa: true, roles: ['dispatch_ops'] }), refreshToken: 'r2' } }
        : url === '/v1/admin/dispatch/zones'
          ? { status: 200, body: { zones: [] } }
          : { status: 204 };
    window.history.pushState({}, '', '/console/delivery-zones');
    render(<App />);
    expect(await screen.findByText('No zones yet: deliveries are allowed everywhere.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add a zone' }));
    await user.type(screen.getByLabelText('Name customers will see'), 'Central Area');
    await user.type(screen.getByLabelText('Where the boundary comes from'), 'FCTA enforcement list');
    const add = screen.getByRole('button', { name: 'Add zone' });
    await user.type(screen.getByLabelText(/one point per line/), '9.05, 7.48{enter}9.05, 7.52');
    expect(add).toBeDisabled(); // two points are not an area
    await user.type(screen.getByLabelText(/one point per line/), '{enter}9.09, 7.52');
    expect(screen.getByRole('img', { name: 'Zone outline' })).toBeInTheDocument();
    await user.click(add);
    await waitFor(() =>
      expect(bodies['POST /v1/admin/dispatch/zones']).toEqual({ name: 'Central Area', sourceNote: 'FCTA enforcement list', polygon: [[9.05, 7.48], [9.05, 7.52], [9.09, 7.52]] }),
    );
  });
});

describe('placeholder settings', () => {
  const as = (roles: string[]) => {
    setTokens(null);
    sessionStorage.setItem('console.refresh', 'r');
    return (url: string) =>
      url === '/v1/auth/refresh' ? { status: 200, body: { accessToken: jwt({ sub: 'u1', kind: 'staff', mfa: true, roles }), refreshToken: 'r2' } } : undefined;
  };
  const empty = (url: string) =>
    url.startsWith('/v1/admin/payouts/bank-accounts') ? { status: 200, body: { accounts: [] } }
    : url.startsWith('/v1/admin/payouts?') || url === '/v1/admin/payouts' ? { status: 200, body: { payouts: [] } }
    : url === '/v1/admin/payouts/settings' ? { status: 200, body: { settings: null } }
    : url === '/v1/admin/dispatch/pricing' ? { status: 200, body: { pricing: null } }
    : url === '/v1/dispatch/prohibited-items' ? { status: 200, body: { version: 1, items: [] } }
    : { status: 201, body: { created: true } };

  it('a super admin loads the placeholder payout rules when none are set', async () => {
    const user = userEvent.setup();
    const auth = as(['super_admin']);
    handler = (url) => auth(url) ?? empty(url);
    window.history.pushState({}, '', '/console/payouts');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Load the placeholder payout rules' }));
    await waitFor(() => expect(calls).toContain('POST /v1/admin/payouts/settings/seed-placeholder'));
    await waitFor(() => expect(calls.filter((c) => c === 'GET /v1/admin/payouts/settings').length).toBeGreaterThan(1));
  });

  it('a super admin loads the placeholder delivery prices when none are set', async () => {
    const user = userEvent.setup();
    const auth = as(['super_admin']);
    handler = (url) => auth(url) ?? empty(url);
    window.history.pushState({}, '', '/console/delivery-pricing');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Load the placeholder prices' }));
    await waitFor(() => expect(calls).toContain('POST /v1/admin/dispatch/pricing/seed-placeholder'));
  });

  it('a manager is told the rules are missing but gets no load button', async () => {
    const auth = as(['manager']);
    handler = (url) => auth(url) ?? empty(url);
    window.history.pushState({}, '', '/console/payouts');
    render(<App />);
    expect(await screen.findByText(/Payout rules are not set/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load the placeholder payout rules' })).toBeNull();
  });
});
