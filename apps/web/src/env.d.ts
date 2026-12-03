/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Browser key for Google Maps, restricted to our sites. Unset: deliveries work without the map. */
  readonly VITE_GOOGLE_MAPS_KEY?: string;
  /** Set only for the phone apps' build: the API's address, e.g. https://app.example.ng. */
  readonly VITE_API_ORIGIN?: string;
}
