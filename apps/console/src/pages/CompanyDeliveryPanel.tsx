import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, useAction, useLoad } from '../components/ui';
import { dateTime, naira } from '../format';

interface Delivery {
  reference: string;
  status: string;
  fareKobo: string;
  pickupAddress: string;
  dropoffAddress: string;
  rider: { name: string; phone: string | null } | null;
  pickupCode: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

const EMPTY = { address: '', coords: '' };

/** "9.0412, 7.5835" as pasted from Google Maps (right-click on the map, click the numbers to copy). */
function parseCoords(s: string): { lat: number; lng: number } {
  const m = s.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) throw new Error('Coordinates look like "9.0412, 7.5835": copy them from Google Maps');
  return { lat: Number(m[1]), lng: Number(m[2]) };
}

/**
 * Buy and deliver: once the account has started, book a rider to bring the item from the
 * supplier to the customer. The company pays the fare; give the pickup code to the rider at the
 * supplier. The customer has the delivery code in their app.
 */
export function CompanyDeliveryPanel({ reference, status }: { reference: string; status: string }) {
  const { can } = useAuth();
  const d = useLoad(() => api<{ delivery: Delivery | null }>(`/admin/lending/accounts/${reference}/delivery`), [reference]);
  const [pickup, setPickup] = useState(EMPTY);
  const [size, setSize] = useState('');
  const [category, setCategory] = useState('');
  const [fragile, setFragile] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const list = useLoad(() => api<{ version: number; items: string[] }>('/dispatch/prohibited-items'), []);
  const [dropoff, setDropoff] = useState(EMPTY);
  const action = useAction();
  const delivery = d.data?.delivery ?? null;
  const canBook = ['active', 'in_arrears'].includes(status) && can('dispatch_ops', 'manager') && (!delivery || delivery.status === 'cancelled');

  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>Delivery to the customer</h2>
      <ErrorBox error={d.error ?? action.error} />
      {d.data && !delivery && !canBook && <p className="muted">Book the delivery once the account has started.</p>}
      {delivery && (
        <table>
          <tbody>
            <tr>
              <th>Delivery</th>
              <td>
                {delivery.reference} · {delivery.status.replace('_', ' ')}
              </td>
            </tr>
            <tr>
              <th>Route</th>
              <td>
                {delivery.pickupAddress} → {delivery.dropoffAddress}
              </td>
            </tr>
            <tr>
              <th>Fare (paid by us)</th>
              <td>{naira(delivery.fareKobo)}</td>
            </tr>
            <tr>
              <th>Rider</th>
              <td>{delivery.rider ? `${delivery.rider.name}${delivery.rider.phone ? `, ${delivery.rider.phone}` : ''}` : 'Not yet'}</td>
            </tr>
            {delivery.pickupCode && (
              <tr>
                <th>Pickup code</th>
                <td>
                  <strong style={{ fontSize: 20, letterSpacing: 2 }}>{delivery.pickupCode}</strong>
                  <div className="muted">Give it to the rider at the supplier, when they collect the item.</div>
                </td>
              </tr>
            )}
            {delivery.deliveredAt && (
              <tr>
                <th>Delivered</th>
                <td>{dateTime(delivery.deliveredAt)}</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      {canBook && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await action.run(() =>
              api(`/admin/lending/accounts/${reference}/delivery`, {
                body: {
                  pickup: { address: pickup.address, ...parseCoords(pickup.coords) },
                  dropoff: { address: dropoff.address, ...parseCoords(dropoff.coords) },
                  parcel: { size, category, fragile, prohibitedListVersion: list.data?.version, prohibitedConfirmed: confirmed },
                },
              }),
            );
            if (ok) d.reload();
          }}
        >
          <p className="muted">From the supplier to the customer. Paste each place's coordinates from Google Maps.</p>
          <div className="row">
            <label>
              Pickup (supplier) address
              <input value={pickup.address} onChange={(e) => setPickup({ ...pickup, address: e.target.value })} required minLength={3} />
            </label>
            <label>
              Pickup coordinates
              <input value={pickup.coords} onChange={(e) => setPickup({ ...pickup, coords: e.target.value })} placeholder="9.0412, 7.5835" required />
            </label>
          </div>
          <div className="row">
            <label>
              Customer's address
              <input value={dropoff.address} onChange={(e) => setDropoff({ ...dropoff, address: e.target.value })} required minLength={3} />
            </label>
            <label>
              Customer's coordinates
              <input value={dropoff.coords} onChange={(e) => setDropoff({ ...dropoff, coords: e.target.value })} placeholder="9.0167, 7.5667" required />
            </label>
          </div>
          <div className="row">
            <label>
              Size
              <select value={size} onChange={(e) => setSize(e.target.value)} required>
                <option value="">Choose…</option>
                <option value="small">Small: fits a backpack</option>
                <option value="medium">Medium: fits a delivery box</option>
                <option value="large">Large: needs to be tied on</option>
              </select>
            </label>
            <label>
              Type of item
              <select value={category} onChange={(e) => setCategory(e.target.value)} required>
                <option value="">Choose…</option>
                {['documents', 'food', 'clothing', 'electronics', 'other'].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input type="checkbox" checked={fragile} onChange={(e) => setFragile(e.target.checked)} /> Fragile
            </label>
          </div>
          <p className="muted">The declared value is what the item cost us (its asset record).</p>
          <label className="check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} required /> Nothing on the prohibited list (v{list.data?.version}) is in it:{' '}
            {list.data?.items?.join(', ')}
          </label>
          <button disabled={action.busy || !confirmed}>Book the delivery</button>
        </form>
      )}
    </div>
  );
}
