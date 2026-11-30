# Look and feel

Minimalist and quiet: warm ivory ground, near-black ink, **one** accent used sparingly,
hairline dividers instead of boxes, generous space, and a serif (Fraunces) only for headings
and money. One large figure per screen carries the meaning (left to pay, a price, a code).

All colours, fonts and sizes live in `packages/theme/tokens.css`, imported by the customer
app, the signing page and the console. **To change the accent, change `--accent` (and
`--accent-wash`) there**: emerald `#1f4d3f` today, brass `#8a6a2f` is the alternative.

- **Fonts:** Fraunces regular only, self-hosted (`packages/theme/fonts`, SIL OFL), about 18 KB
  for latin; the latin-ext file (which has ₦) loads only when a ₦ is on screen. Body text uses
  the phone's own font, so nothing else downloads.
- **Contrast:** `--muted` text is 5.3:1 on the ground; status colours are told apart by a
  labelled dot, not colour alone. Touch targets are at least 48 px.
- **Customer app:** status is a dot and a word; money figures show kobo smaller but exact
  (`Figure` in `apps/web/src/ui.tsx`); account page leads with arrears (if any), then left to
  pay.
- **Signing page:** the agreement is set in the serif on a lighter sheet, like a document.
- **Console:** same colours and type, denser; ink sidebar.

The approved mockups are on the design canvas "Customer app — minimalist luxury direction".
