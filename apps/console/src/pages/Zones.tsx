import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, Page, useAction, useLoad } from '../components/ui';
import { dateTime } from '../format';

type LatLng = [number, number];
type Kind = 'service' | 'restricted';
interface Zone {
  zoneKey: string;
  kind: Kind;
  version: number;
  name: string;
  polygon: LatLng[];
  sourceNote: string;
  createdAt: string;
}

/** "9.05, 7.48" per line → [[9.05, 7.48], …]; returns the line number of the first bad line. */
export function parsePoints(text: string): { points: LatLng[] } | { badLine: number } {
  const points: LatLng[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const m = /^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/.exec(line);
    if (!m) return { badLine: i + 1 };
    points.push([Number(m[1]), Number(m[2])]);
  }
  return { points };
}

/** The outline, scaled to fit; enough to see the shape is not crossed or misplaced. */
function Outline({ points, kind = 'restricted' }: { points: LatLng[]; kind?: Kind }) {
  if (points.length < 3) return null;
  const lats = points.map((p) => p[0]);
  const lngs = points.map((p) => p[1]);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const span = Math.max(maxLat - minLat, maxLng - minLng) || 1;
  const xy = points.map(([lat, lng]) => `${(((lng - minLng) / span) * 180 + 10).toFixed(1)},${(((maxLat - lat) / span) * 180 + 10).toFixed(1)}`).join(' ');
  return (
    <svg viewBox="0 0 200 200" width={160} height={160} role="img" aria-label="Zone outline" style={{ border: '1px solid var(--line)', background: 'var(--panel)' }}>
      {kind === 'service' ? (
        <polygon points={xy} fill="rgba(10,107,71,0.15)" stroke="rgb(10,107,71)" strokeWidth={2} />
      ) : (
        <polygon points={xy} fill="rgba(200,60,60,0.15)" stroke="rgb(200,60,60)" strokeWidth={2} />
      )}
    </svg>
  );
}

/**
 * Delivery zones, two kinds. Service areas: where we deliver; a pickup or drop-off outside all of
 * them is refused, and with none drawn no delivery can be booked. Restricted zones: where commercial
 * motorcycles are banned (the FCT okada ban); deliveries starting or ending inside are refused.
 */
export function Zones() {
  const { can } = useAuth();
  const { data, error, reload } = useLoad(() => api<{ zones: Zone[] }>('/admin/dispatch/zones'), []);
  const [editing, setEditing] = useState<Zone | Kind | null>(null);
  const canEdit = can('dispatch_ops', 'manager');
  const service = data?.zones.filter((z) => z.kind === 'service') ?? [];
  const restricted = data?.zones.filter((z) => z.kind !== 'service') ?? [];
  return (
    <Page title="Delivery zones">
      <ErrorBox error={error} />
      {editing && <ZoneForm zone={typeof editing === 'string' ? null : editing} kind={typeof editing === 'string' ? editing : editing.kind} onDone={() => (setEditing(null), reload())} onCancel={() => setEditing(null)} />}

      <section>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>Service areas</h2>
          {canEdit && !editing && <button onClick={() => setEditing('service')}>Add a service area</button>}
        </div>
        <p className="muted">Where we deliver. A pickup or drop-off outside every service area is refused, telling the customer where we do deliver.</p>
        {data && service.length === 0 && <p className="error">No service area yet: customers cannot book any delivery. Add one to open deliveries.</p>}
        <ZoneTable zones={service} canEdit={canEdit} onEdit={setEditing} onDone={reload} />
      </section>

      <section>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>Restricted zones</h2>
          {canEdit && !editing && <button className="secondary" onClick={() => setEditing('restricted')}>Add a restricted zone</button>}
        </div>
        <p className="muted">
          Areas where commercial motorcycles are banned. Deliveries starting or ending inside are refused, with the zone named. Keep the list to the areas the FCT Administration
          currently bans; it changes, so note where each boundary comes from. Every change is kept as a new version.
        </p>
        {data && restricted.length === 0 && <p className="muted">No restricted zones.</p>}
        <ZoneTable zones={restricted} canEdit={canEdit} onEdit={setEditing} onDone={reload} />
      </section>
    </Page>
  );
}

function ZoneTable({ zones, canEdit, onEdit, onDone }: { zones: Zone[]; canEdit: boolean; onEdit: (z: Zone) => void; onDone: () => void }) {
  if (zones.length === 0) return null;
  return (
    <table>
      <thead>
        <tr>
          <th>Name</th>
          <th>Shape</th>
          <th>Source</th>
          <th>Since</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {zones.map((z) => (
          <ZoneRow key={z.zoneKey} z={z} canEdit={canEdit} onEdit={() => onEdit(z)} onDone={onDone} />
        ))}
      </tbody>
    </table>
  );
}

function ZoneRow({ z, canEdit, onEdit, onDone }: { z: Zone; canEdit: boolean; onEdit: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [removing, setRemoving] = useState(false);
  const action = useAction();
  return (
    <tr>
      <td>
        {z.name} <span className="muted">v{z.version}</span>
        <div className="muted small">{z.polygon.length} points</div>
      </td>
      <td>
        <Outline points={z.polygon} kind={z.kind} />
      </td>
      <td className="small">{z.sourceNote}</td>
      <td>{dateTime(z.createdAt)}</td>
      <td>
        {canEdit && (
          <div className="row">
            <button className="secondary" onClick={onEdit}>
              Edit
            </button>
            {removing ? (
              <>
                <input aria-label={`Why remove ${z.name}`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why" style={{ width: 140 }} />
                <button
                  className="danger"
                  disabled={action.busy || reason.trim().length < 5}
                  onClick={() => void action.run(() => api(`/admin/dispatch/zones/${z.zoneKey}`, { method: 'DELETE', body: { version: z.version, reason } })).then((ok) => ok && onDone())}
                >
                  Remove
                </button>
              </>
            ) : (
              <button className="danger" onClick={() => setRemoving(true)}>
                Remove…
              </button>
            )}
          </div>
        )}
        <ErrorBox error={action.error} />
      </td>
    </tr>
  );
}

function ZoneForm({ zone, kind, onDone, onCancel }: { zone: Zone | null; kind: Kind; onDone: () => void; onCancel: () => void }) {
  const isService = kind === 'service';
  const [name, setName] = useState(zone?.name ?? '');
  const [source, setSource] = useState(zone?.sourceNote ?? '');
  const [text, setText] = useState(zone ? zone.polygon.map(([a, b]) => `${a}, ${b}`).join('\n') : '');
  const action = useAction();
  const parsed = parsePoints(text);
  const points = 'points' in parsed ? parsed.points : [];
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        if (!('points' in parsed)) return;
        const body = { name, sourceNote: source, polygon: parsed.points };
        void action
          .run(() =>
            zone ? api(`/admin/dispatch/zones/${zone.zoneKey}`, { method: 'PUT', body: { ...body, replacesVersion: zone.version } }) : api('/admin/dispatch/zones', { body: { ...body, kind } }),
          )
          .then((ok) => ok && onDone());
      }}
    >
      <h2 style={{ marginTop: 0 }}>{zone ? `Change ${zone.name}` : isService ? 'Add a service area' : 'Add a restricted zone'}</h2>
      <label>
        Name customers will see
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={isService ? 'e.g. Mararaba and Abuja' : 'e.g. Central Area'} required />
      </label>
      <label>
        {isService ? 'Why this boundary' : 'Where the boundary comes from'}
        <input
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder={isService ? 'e.g. Where our riders operate at launch, agreed Dec 2026' : 'e.g. FCTA notice of 14 Oct 2022, enforcement list'}
          required
        />
      </label>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <label style={{ flex: 1 }}>
          Boundary: one point per line, latitude then longitude, going round the edge
          <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder={'9.0500, 7.4800\n9.0500, 7.5200\n9.0900, 7.5200\n9.0900, 7.4800'} />
        </label>
        <Outline points={points} kind={kind} />
      </div>
      {'badLine' in parsed && <p className="error">Line {parsed.badLine} is not "latitude, longitude".</p>}
      <p className="muted small">Copy points from Google Maps (right-click a spot, then click the numbers). The shape closes itself.</p>
      <div className="row">
        <button disabled={action.busy || !('points' in parsed) || points.length < 3}>{zone ? `Save version ${zone.version + 1}` : isService ? 'Add service area' : 'Add restricted zone'}</button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ErrorBox error={action.error} />
    </form>
  );
}
