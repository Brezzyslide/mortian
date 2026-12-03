/**
 * The only place brand strings live. Placeholders still to fill are marked PROJECT_*.
 * Values can be overridden per environment through BRAND_* variables at build time.
 */
export interface BrandConfig {
  /** Product name shown to customers and staff. */
  readonly name: string;
  /**
   * The registered company that is party to every agreement, exactly as registered with CAC.
   * Not the product name: contracts are between the customer and the company.
   */
  readonly legalName: string;
  readonly shortName: string;
  /** The registered office address, as filed with CAC. Shown with the legal name on public pages. */
  readonly registeredAddress: string;
  /** The brand line in three words, shown on the landing page. */
  readonly tagline: string;
  /** Where the service runs, in the customer's words. Shown on the landing page. */
  readonly serviceArea: string;
  readonly supportPhone: string;
  readonly supportEmail: string;
  readonly primaryColor: string;
  /**
   * The phone apps' identifier (Android applicationId, iOS bundle ID). PERMANENT once the app is
   * published: Google Play and the App Store never let it change. Confirm before the first upload.
   */
  readonly appId: string;
}

export const brand: BrandConfig = {
  name: 'Ownam',
  // CONFIRM against the CAC certificate (e.g. whether it ends in "Limited"): agreements use it verbatim.
  legalName: 'Mortian Innovative Consulting',
  shortName: 'ownam',
  registeredAddress: 'PROJECT_REGISTERED_ADDRESS',
  tagline: 'Earn. Own. Grow.',
  serviceArea: 'Mararaba · Nasarawa · Abuja',
  supportPhone: '+234 000 000 0000',
  supportEmail: 'support@example.com',
  primaryColor: '#1F4E79',
  // CONFIRM before the first store upload (see appId above).
  appId: 'com.mortian.ownam',
};
