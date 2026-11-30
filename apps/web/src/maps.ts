/// <reference types="google.maps" />
/**
 * Loads the Google Maps JavaScript API once, on first use (the delivery screens only), so the
 * rest of the app never downloads it. The key is a browser key restricted to our sites in the
 * Google Cloud console; it comes from VITE_GOOGLE_MAPS_KEY at build time and is never in the repo.
 *
 * Billable calls are kept low on purpose: one map load per screen, address search only when
 * the customer types (one autocomplete session per search), one reverse geocode per pin.
 * Distance and fares never call Google (the API estimates them).
 */

export const MAPS_KEY: string | undefined = import.meta.env.VITE_GOOGLE_MAPS_KEY || undefined;

/** Mararaba, the launch area: where the map opens before the customer has a location. */
export const START = { lat: 9.0333, lng: 7.5833 };

let loading: Promise<typeof google> | null = null;

export function loadGoogleMaps(): Promise<typeof google> {
  if (!MAPS_KEY) return Promise.reject(new Error('No maps key'));
  if (loading) return loading;
  loading = new Promise<typeof google>((resolve, reject) => {
    const cb = `__mapsReady${Date.now()}`;
    (window as unknown as Record<string, () => void>)[cb] = () => resolve(window.google);
    const s = document.createElement('script');
    const q = new URLSearchParams({ key: MAPS_KEY, v: 'weekly', loading: 'async', callback: cb, region: 'NG', language: 'en' });
    s.src = `https://maps.googleapis.com/maps/api/js?${q}`;
    s.async = true;
    s.onerror = () => {
      loading = null;
      reject(new Error('The map could not load. Check your connection.'));
    };
    document.head.appendChild(s);
  });
  return loading;
}
