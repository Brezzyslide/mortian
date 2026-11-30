/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Browser key for Google Maps, restricted to our sites. Unset: deliveries work without the map. */
  readonly VITE_GOOGLE_MAPS_KEY?: string;
}
