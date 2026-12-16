import { randomUUID } from 'node:crypto';
import type { Point } from '@project/adapters';
import { inTransaction, recordAudit, type PoolLike, type Queryable } from '@project/identity';

export type LatLng = [lat: number, lng: number];

export class ZoneError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'stale',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ZoneError';
  }
}

/**
 * Whether a point lies inside a polygon (ray casting on latitude/longitude). Zones are a few
 * kilometres across, small enough to treat degrees as a flat plane. Points on the edge count as
 * inside: a boundary street is treated as banned.
 */
export function pointInPolygon(p: Point, polygon: LatLng[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i]!;
    const [yj, xj] = polygon[j]!;
    // On the edge between j and i: inside.
    const cross = (p.lng - xi) * (yj - yi) - (p.lat - yi) * (xj - xi);
    if (Math.abs(cross) < 1e-12 && p.lng >= Math.min(xi, xj) && p.lng <= Math.max(xi, xj) && p.lat >= Math.min(yi, yj) && p.lat <= Math.max(yi, yj)) return true;
    if (yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Twice the signed area; zero means the points are all on one line. */
const area2 = (poly: LatLng[]) => poly.reduce((s, [y1, x1], i) => {
  const [y2, x2] = poly[(i + 1) % poly.length]!;
  return s + (x1 * y2 - x2 * y1);
}, 0);

/** Checks a boundary from staff: a real area, inside Nigeria, without repeated closing points. */
export function validatePolygon(raw: unknown): LatLng[] {
  if (!Array.isArray(raw)) throw new ZoneError('invalid', 'Give the boundary as a list of points');
  const pts: LatLng[] = raw.map((p) => {
    if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => typeof v === 'number' && Number.isFinite(v))) throw new ZoneError('invalid', 'Each point is latitude, longitude');
    return [p[0], p[1]] as LatLng;
  });
  // A closing point equal to the first is dropped: the shape is always closed.
  if (pts.length > 1 && pts[0]![0] === pts.at(-1)![0] && pts[0]![1] === pts.at(-1)![1]) pts.pop();
  if (pts.length < 3) throw new ZoneError('invalid', 'A zone needs at least 3 points');
  if (pts.length > 500) throw new ZoneError('invalid', 'A zone can have at most 500 points');
  // Nigeria lies between about 4°N–14°N and 2.5°E–15°E: catches latitude and longitude swapped.
  if (pts.some(([lat, lng]) => lat < 4 || lat > 14 || lng < 2.5 || lng > 15)) throw new ZoneError('invalid', 'Points must be in Nigeria, as latitude then longitude (e.g. 9.05, 7.49)');
  if (Math.abs(area2(pts)) < 1e-10) throw new ZoneError('invalid', 'The points do not enclose an area');
  return pts;
}

/** restricted: motorcycles banned, deliveries refused inside. service: where we deliver, refused outside. */
export type ZoneKind = 'restricted' | 'service';

export interface Zone {
  zoneKey: string;
  kind: ZoneKind;
  version: number;
  name: string;
  polygon: LatLng[];
  sourceNote: string;
  createdAt: Date;
}

/**
 * Delivery zones of two kinds. Service areas: where we deliver; a pickup or drop-off outside all of
 * them is refused, and with none drawn every booking is. Restricted zones: where commercial
 * motorcycles are banned; deliveries starting or ending inside are refused.
 */
export class DeliveryZoneService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async current(db: Queryable = this.pool): Promise<Zone[]> {
    const { rows } = await db.query<{ zone_key: string; kind: ZoneKind; version: number; name: string; polygon: LatLng[]; source_note: string; created_at: Date }>(
      'SELECT zone_key, kind, version, name, polygon, source_note, created_at FROM delivery_zone WHERE retired_at IS NULL ORDER BY kind DESC, name',
    );
    return rows.map((r) => ({ zoneKey: r.zone_key, kind: r.kind, version: r.version, name: r.name, polygon: r.polygon, sourceNote: r.source_note, createdAt: r.created_at }));
  }

  /** The restricted zone a point falls in, if any. */
  async restrictedAt(p: Point, db: Queryable = this.pool): Promise<Zone | null> {
    return (await this.current(db)).find((z) => z.kind === 'restricted' && pointInPolygon(p, z.polygon)) ?? null;
  }

  /** Whether a point is inside a service area, and the areas' names (for the message when it is not). */
  async served(p: Point, db: Queryable = this.pool): Promise<{ inside: boolean; areas: string[] }> {
    const areas = (await this.current(db)).filter((z) => z.kind === 'service');
    return { inside: areas.some((z) => pointInPolygon(p, z.polygon)), areas: areas.map((z) => z.name) };
  }

  /** Adds a zone, or (with zoneKey and the version it replaces) a new version of one. */
  async save(staffId: string, input: { zoneKey?: string; replacesVersion?: number; kind?: ZoneKind; name: string; polygon: unknown; sourceNote: string }): Promise<Zone> {
    const polygon = validatePolygon(input.polygon);
    const name = input.name.trim();
    const sourceNote = input.sourceNote.trim();
    if (name.length < 3) throw new ZoneError('invalid', 'Name the zone');
    if (sourceNote.length < 5) throw new ZoneError('invalid', 'Say where the boundary comes from');
    const now = this.clock();
    return inTransaction(this.pool, async (tx) => {
      let zoneKey = input.zoneKey ?? randomUUID();
      let version = 1;
      let kind: ZoneKind = input.kind ?? 'restricted';
      if (input.zoneKey) {
        const cur = (
          await tx.query<{ id: string; version: number; kind: ZoneKind }>('SELECT id, version, kind FROM delivery_zone WHERE zone_key = $1 AND retired_at IS NULL FOR UPDATE', [input.zoneKey])
        ).rows[0];
        if (!cur) throw new ZoneError('not_found');
        // A zone keeps its kind: turning a banned area into a service area by editing it is a mistake waiting to happen.
        if (input.kind && input.kind !== cur.kind) throw new ZoneError('invalid', 'A zone cannot change kind. Add a new one instead.');
        kind = cur.kind;
        // Two people editing at once: the second is told, not silently overwritten.
        if (cur.version !== input.replacesVersion) throw new ZoneError('stale', 'Someone changed this zone. Reload and try again.');
        await tx.query('UPDATE delivery_zone SET retired_at = $2, retired_by = $3 WHERE id = $1', [cur.id, now, staffId]);
        version = cur.version + 1;
        zoneKey = input.zoneKey;
      }
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO delivery_zone (zone_key, kind, version, name, polygon, source_note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [zoneKey, kind, version, name, JSON.stringify(polygon), sourceNote, staffId, now],
      );
      await recordAudit(tx, {
        actorId: staffId,
        actorKind: 'person',
        action: version === 1 ? 'dispatch.zone_added' : 'dispatch.zone_changed',
        subjectType: 'delivery_zone',
        subjectId: rows[0]!.id,
        details: { zoneKey, kind, version, name, points: polygon.length, sourceNote },
      });
      return { zoneKey, kind, version, name, polygon, sourceNote, createdAt: now };
    });
  }

  async remove(staffId: string, zoneKey: string, version: number, reason: string) {
    if (reason.trim().length < 5) throw new ZoneError('invalid', 'Say why the zone is removed');
    await inTransaction(this.pool, async (tx) => {
      const cur = (await tx.query<{ id: string; version: number }>('SELECT id, version FROM delivery_zone WHERE zone_key = $1 AND retired_at IS NULL FOR UPDATE', [zoneKey])).rows[0];
      if (!cur) throw new ZoneError('not_found');
      if (cur.version !== version) throw new ZoneError('stale', 'Someone changed this zone. Reload and try again.');
      await tx.query('UPDATE delivery_zone SET retired_at = $2, retired_by = $3 WHERE id = $1', [cur.id, this.clock(), staffId]);
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: 'dispatch.zone_removed', subjectType: 'delivery_zone', subjectId: cur.id, details: { zoneKey, reason: reason.trim() } });
    });
  }
}
