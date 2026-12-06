/** The part of fetch the Paystack client uses, so tests can stand in for the network. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export const PAYSTACK_API = 'https://api.paystack.co';

/**
 * A Paystack call that did not succeed. `httpStatus` is null when no answer arrived (timeout,
 * connection error): the request may or may not have taken effect.
 */
export class PaystackError extends Error {
  constructor(
    readonly httpStatus: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'PaystackError';
  }

  /** Paystack answered and refused: nothing was created. */
  get refused(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500 && this.httpStatus !== 408 && this.httpStatus !== 429;
  }
}

export interface PaystackResponse<T> {
  readonly data: T;
  readonly meta?: { next?: string | null } & Record<string, unknown>;
}

/**
 * Minimal client for the Paystack REST API (https://paystack.com/docs/api). Bearer secret key,
 * JSON both ways. The key never appears in errors or logs.
 */
export class PaystackClient {
  constructor(
    private readonly secretKey: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl: string = PAYSTACK_API,
    private readonly timeoutMs = 20_000,
  ) {
    if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(secretKey)) throw new Error('PAYSTACK_SECRET_KEY must be a Paystack secret key (sk_test_… or sk_live_…)');
  }

  get live(): boolean {
    return this.secretKey.startsWith('sk_live_');
  }

  async call<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<PaystackResponse<T>> {
    let res: { status: number; text(): Promise<string> };
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.secretKey}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new PaystackError(null, `Paystack ${method} ${path.split('?')[0]}: no answer (${(e as Error).name})`);
    }
    const text = await res.text().catch(() => '');
    let json: { status?: unknown; message?: unknown; data?: unknown; meta?: unknown } = {};
    try {
      json = text ? (JSON.parse(text) as typeof json) : {};
    } catch {
      // Paystack answers JSON; anything else (a gateway error page) is treated as no clear answer.
      throw new PaystackError(res.status >= 500 ? null : res.status, `Paystack ${method} ${path.split('?')[0]}: HTTP ${res.status}, not JSON`);
    }
    const message = typeof json.message === 'string' ? json.message.slice(0, 200) : `HTTP ${res.status}`;
    if (res.status >= 500) throw new PaystackError(null, `Paystack ${method} ${path.split('?')[0]}: ${message}`);
    if (res.status < 200 || res.status >= 300 || json.status !== true) throw new PaystackError(res.status, message);
    const out: { data: T; meta?: NonNullable<PaystackResponse<T>['meta']> } = { data: json.data as T };
    if (json.meta && typeof json.meta === 'object') out.meta = json.meta as NonNullable<PaystackResponse<T>['meta']>;
    return out;
  }
}

/** Kobo as the integer Paystack expects. Refuses amounts JSON numbers cannot hold exactly. */
export function koboNumber(amount: bigint): number {
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`amount out of range: ${amount}`);
  return Number(amount);
}
