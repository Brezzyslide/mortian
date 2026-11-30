/// <reference types="google.maps" />
import { useEffect, useRef, useState } from 'react';
import { loadGoogleMaps, MAPS_KEY, START } from './maps';

export interface Place {
  lat: number;
  lng: number;
  address: string;
}

/**
 * Choose a place: drop a pin (tap the map or drag the pin), use the phone's location, or search
 * for an address. The pin is what counts; the address line is what the rider reads, so the
 * customer can always correct it and add a landmark ("opposite the mosque, blue gate").
 *
 * Without a maps key, or if the map fails to load, "Use my location" still works.
 */
export function MapPicker({ label, value, onChange }: { label: string; value: Place | null; onChange: (p: Place | null) => void }) {
  const mapDiv = useRef<HTMLDivElement>(null);
  const searchDiv = useRef<HTMLDivElement>(null);
  const map = useRef<google.maps.Map | null>(null);
  const marker = useRef<google.maps.Marker | null>(null);
  const geocoder = useRef<google.maps.Geocoder | null>(null);
  // Fill the address from the pin only until the customer types their own.
  const typed = useRef(false);
  const latest = useRef(value);
  latest.current = value;
  const [mapError, setMapError] = useState<string | null>(MAPS_KEY ? null : 'Map not available');
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);

  const setPin = (lat: number, lng: number, address?: string) => {
    onChange({ lat, lng, address: address ?? latest.current?.address ?? '' });
    if (map.current) {
      if (!marker.current) {
        marker.current = new google.maps.Marker({ map: map.current, position: { lat, lng }, draggable: true });
        marker.current.addListener('dragend', (e: google.maps.MapMouseEvent) => e.latLng && pinMoved(e.latLng.lat(), e.latLng.lng()));
      } else marker.current.setPosition({ lat, lng });
      map.current.panTo({ lat, lng });
    }
  };

  /** One reverse geocode per pin, to suggest an address line the customer can correct. */
  const pinMoved = (lat: number, lng: number) => {
    setPin(lat, lng);
    if (typed.current || !geocoder.current) return;
    geocoder.current
      .geocode({ location: { lat, lng } })
      .then((r) => {
        const a = r.results[0]?.formatted_address;
        if (a && !typed.current) onChange({ lat, lng, address: a.replace(/, Nigeria$/, '') });
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    if (!MAPS_KEY) return;
    let cancelled = false;
    loadGoogleMaps()
      .then(async (g) => {
        if (cancelled || !mapDiv.current) return;
        const { Map } = (await g.maps.importLibrary('maps')) as google.maps.MapsLibrary;
        const { Geocoder } = (await g.maps.importLibrary('geocoding')) as google.maps.GeocodingLibrary;
        const start = latest.current ?? START;
        map.current = new Map(mapDiv.current, {
          center: start,
          zoom: latest.current ? 17 : 14,
          disableDefaultUI: true,
          zoomControl: true,
          clickableIcons: false,
          gestureHandling: 'greedy',
        });
        geocoder.current = new Geocoder();
        map.current.addListener('click', (e: google.maps.MapMouseEvent) => e.latLng && pinMoved(e.latLng.lat(), e.latLng.lng()));
        if (latest.current) setPin(latest.current.lat, latest.current.lng, latest.current.address);
        // Address search (optional): Places Autocomplete, limited to Nigeria, biased to the map.
        try {
          const places = (await g.maps.importLibrary('places')) as google.maps.PlacesLibrary & {
            PlaceAutocompleteElement?: new (o: object) => HTMLElement;
          };
          if (places.PlaceAutocompleteElement && searchDiv.current && !cancelled) {
            const el = new places.PlaceAutocompleteElement({ includedRegionCodes: ['ng'], locationBias: { center: START, radius: 30000 } });
            el.setAttribute('placeholder', 'Search for an address or place');
            const onPick = async (e: Event) => {
              const ev = e as Event & { placePrediction?: { toPlace(): google.maps.places.Place }; place?: google.maps.places.Place };
              const place = ev.placePrediction ? ev.placePrediction.toPlace() : ev.place;
              if (!place) return;
              await place.fetchFields({ fields: ['location', 'formattedAddress', 'displayName'] });
              if (!place.location) return;
              typed.current = false;
              const name = place.displayName && !place.formattedAddress?.startsWith(place.displayName) ? `${place.displayName}, ` : '';
              setPin(place.location.lat(), place.location.lng(), `${name}${(place.formattedAddress ?? '').replace(/, Nigeria$/, '')}`);
              map.current?.setZoom(17);
            };
            el.addEventListener('gmp-select', (e) => void onPick(e));
            el.addEventListener('gmp-placeselect', (e) => void onPick(e)); // earlier API versions
            searchDiv.current.replaceChildren(el);
          }
        } catch {
          /* search is optional: the pin and "Use my location" still work */
        }
      })
      .catch((e: Error) => !cancelled && setMapError(e.message));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const useMyLocation = () => {
    if (!navigator.geolocation) return setLocError('This phone cannot share its location. Drop a pin on the map instead.');
    setLocating(true);
    setLocError(null);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLocating(false);
        map.current?.setZoom(17);
        pinMoved(p.coords.latitude, p.coords.longitude);
      },
      (err) => {
        setLocating(false);
        setLocError(err.code === err.PERMISSION_DENIED ? 'Location is blocked for this site. Allow it in your browser, or drop a pin.' : 'Could not find your location. Drop a pin on the map instead.');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  };

  return (
    <fieldset className="place">
      <legend>{label}</legend>
      {!mapError && <div ref={searchDiv} className="place-search" />}
      {mapError ? (
        <p className="muted small">{mapError === 'No maps key' ? 'Map not available.' : mapError} Use your location below.</p>
      ) : (
        <>
          <div ref={mapDiv} className="map" role="application" aria-label={`Map: tap to place the ${label.toLowerCase()} pin`} />
          <p className="muted small">Tap the map to drop the pin, or drag it to the exact spot.</p>
        </>
      )}
      <button type="button" className="secondary" disabled={locating} onClick={useMyLocation}>
        {locating ? 'Finding you…' : 'Use my location'}
      </button>
      {locError && <p className="error small">{locError}</p>}
      {value && (
        <label>
          Address the rider will see (add a landmark)
          <input
            value={value.address}
            onChange={(e) => {
              typed.current = true;
              onChange({ ...value, address: e.target.value });
            }}
            placeholder="e.g. Shop 4, Mararaba market, opposite the mosque"
            required
          />
        </label>
      )}
    </fieldset>
  );
}
