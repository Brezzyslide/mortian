import type { Queryable } from '@project/identity';

/**
 * What is being sent (onboarding plan, Plan 4). The sender says how big it is, what it is, what
 * it is worth and whether it is fragile, and confirms nothing on the prohibited list is inside.
 * The rider sees this before accepting and can refuse at pickup.
 */

export const PARCEL_SIZES = ['small', 'medium', 'large'] as const;
export const PARCEL_CATEGORIES = ['documents', 'food', 'clothing', 'electronics', 'other'] as const;
export const REFUSAL_REASONS = ['prohibited', 'too_big', 'not_as_described'] as const;
export type ParcelSize = (typeof PARCEL_SIZES)[number];
export type ParcelCategory = (typeof PARCEL_CATEGORIES)[number];
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export const SIZE_TEXT: Record<ParcelSize, string> = {
  small: 'Small: fits a backpack',
  medium: 'Medium: fits a delivery box',
  large: 'Large: needs to be tied on',
};

/** Declared values above this are refused outright: ₦100m, far beyond anything a motorcycle carries. */
const MAX_DECLARED_KOBO = 10_000_000_000n;

export interface ParcelInput {
  size: unknown;
  category: unknown;
  declaredValueKobo: unknown;
  fragile: unknown;
  prohibitedListVersion: unknown;
  prohibitedConfirmed: unknown;
  /** The sender was told the value is above the liability cap and chose to send at their own risk. */
  acceptOverCap?: unknown;
}

export interface Parcel {
  size: ParcelSize;
  category: ParcelCategory;
  declaredValueKobo: bigint;
  fragile: boolean;
  prohibitedListVersion: number;
  overCapAccepted: boolean;
}

export class ParcelError extends Error {
  constructor(
    readonly code: 'invalid_parcel' | 'prohibited_not_confirmed' | 'prohibited_list_changed' | 'over_liability_cap',
    message: string,
    /** For over_liability_cap: the cap, so the app can say it. */
    readonly capKobo?: string,
  ) {
    super(message);
    this.name = 'ParcelError';
  }
}

export async function currentProhibitedList(q: Queryable): Promise<{ version: number; items: string[] }> {
  const r = (await q.query<{ version: number; items: string[] }>('SELECT version, items FROM prohibited_item_list ORDER BY version DESC LIMIT 1')).rows[0];
  if (!r) throw new Error('No prohibited-items list');
  return r;
}

/**
 * Checks what the sender gave. Refused: anything missing, the prohibited box unticked, a list
 * version that is no longer current (they must see the list in force), and a value above the cap
 * the sender has not accepted carrying at their own risk.
 */
export function validateParcel(input: ParcelInput | null | undefined, current: { listVersion: number; capKobo: bigint }): Parcel {
  if (!input) throw new ParcelError('invalid_parcel', 'Say what you are sending: size, type and value');
  const bad: string[] = [];
  if (!PARCEL_SIZES.includes(input.size as ParcelSize)) bad.push('size');
  if (!PARCEL_CATEGORIES.includes(input.category as ParcelCategory)) bad.push('type of item');
  const v = input.declaredValueKobo;
  const value = typeof v === 'string' && /^\d{1,15}$/.test(v) ? BigInt(v) : null;
  if (value === null || value <= 0n || value > MAX_DECLARED_KOBO) bad.push('value');
  if (typeof input.fragile !== 'boolean') bad.push('fragile or not');
  if (bad.length) throw new ParcelError('invalid_parcel', `Check: ${bad.join(', ')}`);
  if (input.prohibitedConfirmed !== true) throw new ParcelError('prohibited_not_confirmed', 'Confirm that nothing on the prohibited list is inside');
  if (input.prohibitedListVersion !== current.listVersion) throw new ParcelError('prohibited_list_changed', 'The prohibited-items list has changed. Read it again and confirm.');
  const overCap = value! > current.capKobo;
  if (overCap && input.acceptOverCap !== true) {
    throw new ParcelError(
      'over_liability_cap',
      'We pay up to the liability limit if a parcel is lost or damaged. Anything above it travels at your own risk. Confirm to continue, or cancel at no charge.',
      current.capKobo.toString(),
    );
  }
  return {
    size: input.size as ParcelSize,
    category: input.category as ParcelCategory,
    declaredValueKobo: value!,
    fragile: input.fragile as boolean,
    prohibitedListVersion: current.listVersion,
    overCapAccepted: overCap,
  };
}

/** A Large parcel needs a delivery box on the rider's current bike. */
export const canCarry = (size: string | null, hasBox: boolean) => size !== 'large' || hasBox;
