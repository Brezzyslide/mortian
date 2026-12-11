import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, Page, useAction, useLoad } from '../components/ui';
import { dateTime } from '../format';

type LatLng = [number, number];
interface Zone {
  zoneKey: string;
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
function Outline({ points }: { points: LatLng[] }) {
  if (points.length < 3) return null;
  const lats = points.map((p) => p[0]);
  const lngs = points.map((p) => p[1]);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const span = Math.max(maxLat - minLat, maxLng - minLng) || 1;
  const xy = points.map(([lat, lng]) => `${(((lng - minLng) / span) * 180 + 10).toFixed(1)},${(((maxLat - lat) / span) * 180 + 10).toFixed(1)}`).join(' ');
  return (
    <svg viewBox="0 0 200 200" width={160} height={160} role="img" aria-label="Zone outline" style={{ border: '1px solid var(--line)', background: 'var(--panel)' }}>
      <polygon points={xy} fill="rgba(200,60,60,0.15)" stroke="rgb(200,60,60)" strokeWidth={2} />
    </svg>
  );
}

/**
 * Restricted delivery zones: areas where commercial motorcycles are banned (the FCT okada ban).
 * A pickup or drop-off inside one is refused at quote time, before anyone pays.
 */
export function Zones() {
  const { can } = useAuth();
  const { data, error, reload } = useLoad(() => api<{ zones: Zone[] }>('/admin/dispatch/zones'), []);
  const [editing, setEditing] = useState<Zone | 'new' | null>(null);
  const canEdit = can('dispatch_ops', 'manager');
  return (
    <Page title="Delivery zones" actions={canEdit && !editing ? <button onClick={() => setEditing('new')}>Add a zone</button> : undefined}>
      <p className="muted">
        Deliveries starting or ending inside a zone are refused, with the zone named to the customer. Keep the list to the areas the FCT Administration currently bans; it
        changes, so note where each boundary comes from. Every change is kept as a new version.
      </p>
      <ErrorBox error={error} />
      {editing && <ZoneForm zone={editing === 'new' ? null : editing} onDone={() => (setEditing(null), reload())} onCancel={() => setEditing(null)} />}
      {data?.zones.length === 0 && <p className="muted">No zones yet: deliveries are allowed everywhere.</p>}
      {data && data.zones.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Zone</th>
              <th>Shape</th>
              <th>Source</th>
              <th>Since</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.zones.map((z) => (
              <ZoneRow key={z.zoneKey} z={z} canEdit={canEdit} onEdit={() => setEditing(z)} onDone={reload} />
            ))}
          </tbody>
        </table>
      )}
    </Page>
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
        <Outline points={z.polygon} />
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

function ZoneForm({ zone, onDone, onCancel }: { zone: Zone | null; onDone: () => void; onCancel: () => void }) {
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
          .run(() => (zone ? api(`/admin/dispatch/zones/${zone.zoneKey}`, { method: 'PUT', body: { ...body, replacesVersion: zone.version } }) : api('/admin/dispatch/zones', { body })))
          .then((ok) => ok && onDone());
      }}
    >
      <h2 style={{ marginTop: 0 }}>{zone ? `Change ${zone.name}` : 'Add a zone'}</h2>
      <label>
        Name customers will see
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Central Area" required />
      </label>
      <label>
        Where the boundary comes from
        <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="e.g. FCTA notice of 14 Oct 2022, enforcement list" required />
      </label>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <label style={{ flex: 1 }}>
          Boundary: one point per line, latitude then longitude, going round the edge
          <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder={'9.0500, 7.4800\n9.0500, 7.5200\n9.0900, 7.5200\n9.0900, 7.4800'} />
        </label>
        <Outline points={points} />
      </div>
      {'badLine' in parsed && <p className="error">Line {parsed.badLine} is not "latitude, longitude".</p>}
      <p className="muted small">Copy points from Google Maps (right-click a spot, then click the numbers). The shape closes itself.</p>
      <div className="row">
        <button disabled={action.busy || !('points' in parsed) || points.length < 3}>{zone ? `Save version ${zone.version + 1}` : 'Add zone'}</button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ErrorBox error={action.error} />
    </form>
  );
}
