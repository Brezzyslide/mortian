import { type ReactNode, useEffect, useRef, useState } from 'react';
import { loadGoogleMaps, MAPS_KEY } from './maps';

export interface LatLng {
  lat: number;
  lng: number;
}

/** One pin on the map. The label (A/B) and colour repeat the words beside the map, never replace them. */
export interface Pin extends LatLng {
  kind: 'pickup' | 'dropoff' | 'rider';
}

const STYLE: Record<Pin['kind'], { fill: string; label: string; title: string }> = {
  pickup: { fill: '#0A6B47', label: 'A', title: 'Pickup' },
  dropoff: { fill: '#C2410C', label: 'B', title: 'Drop-off' },
  rider: { fill: '#0E1A14', label: '', title: 'Rider' },
};

/**
 * A map that shows where a delivery is: pickup (A), drop-off (B) and, when known, the rider.
 * One map load per screen; pins move in place when the screen refreshes, so polling costs no
 * extra map loads. Without a maps key, or if the map fails, nothing is drawn: the addresses
 * beside it carry the same facts. Children (a key to the pins) show only with the map.
 */
export function LiveMap({ pins, label, children }: { pins: Pin[]; label: string; children?: ReactNode }) {
  const div = useRef<HTMLDivElement | null>(null);
  const map = useRef<google.maps.Map | null>(null);
  const markers = useRef(new Map<Pin['kind'], google.maps.Marker>());
  const fitted = useRef('');
  const [failed, setFailed] = useState(!MAPS_KEY);

  useEffect(() => {
    if (!MAPS_KEY) return;
    let cancelled = false;
    loadGoogleMaps()
      .then(async (g) => {
        if (cancelled || !div.current) return;
        const { Map } = (await g.maps.importLibrary('maps')) as google.maps.MapsLibrary;
        map.current = new Map(div.current, { disableDefaultUI: true, zoomControl: true, clickableIcons: false, gestureHandling: 'cooperative' });
        draw(pins);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    draw(pins);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(pins)]);

  function draw(next: Pin[]) {
    const m = map.current;
    if (!m) return;
    const seen = new Set<Pin['kind']>();
    for (const p of next) {
      seen.add(p.kind);
      const s = STYLE[p.kind];
      const existing = markers.current.get(p.kind);
      if (existing) existing.setPosition(p);
      else
        markers.current.set(
          p.kind,
          new google.maps.Marker({
            map: m,
            position: p,
            title: s.title,
            zIndex: p.kind === 'rider' ? 3 : 2,
            label: s.label ? { text: s.label, color: '#ffffff', fontWeight: '800', fontSize: '13px' } : null,
            icon: {
              path: google.maps.SymbolPath.CIRCLE,
              scale: p.kind === 'rider' ? 9 : 13,
              fillColor: s.fill,
              fillOpacity: 1,
              strokeColor: '#ffffff',
              strokeWeight: 3,
            },
          }),
        );
    }
    for (const [kind, mk] of markers.current) if (!seen.has(kind)) (mk.setMap(null), markers.current.delete(kind));
    // Frame the pins once per set of pins (not on every refresh, so a zoom the user chose is kept).
    const key = next.map((p) => p.kind).join();
    if (key !== fitted.current && next.length) {
      fitted.current = key;
      if (next.length === 1) (m.setCenter(next[0]!), m.setZoom(16));
      else {
        const b = new google.maps.LatLngBounds();
        next.forEach((p) => b.extend(p));
        m.fitBounds(b, 48);
      }
    }
  }

  if (failed) return null;
  return (
    <>
      <div ref={div} className="map live-map" role="img" aria-label={label} />
      {children}
    </>
  );
}
