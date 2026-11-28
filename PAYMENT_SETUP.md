# WinterAura payment and Meta Purchase setup

The checkout uses one server-allocated five-digit reference for PhonePe, Paytm and QR. Product price, size, stock, delivery address and payment receipt are validated on the server. A browser never decides whether an order is paid.

## Local configuration

Copy `.env.example` to `.env.local` and fill the real values. `.env.local` is ignored by Git and is loaded automatically by `npm run dev` and `npm start`.

## Vercel configuration

Keep only these server-only Secret variables in Production:

- `MONGODB_URI`
- `PAYTM_UPI_ID`
- `META_CAPI_ACCESS_TOKEN`
- `CRON_SECRET`

Keep these Config variables:

- `PAYMENT_ENABLED` (`true` only after the receipt importer is tested)
- `META_PIXEL_ID`

WinterAura is used as the merchant display name. The production URL and Meta API version are detected automatically, so they do not need separate variables.

The MongoDB connection must point to the database populated by the successful-payment importer. The application user needs read/write/index permissions for `transactions`, `store_orders`, `payment_comment_counters` and `meta_purchase_orders`.

## Meta Purchase behavior

The browser Pixel sends `PageView`, `AddPaymentInfo` and a verified `Purchase`. The server-side Conversions API sends the same `Purchase` event ID, so Meta can deduplicate browser and server events. The scheduled reporter also detects a verified payment when the customer does not return to the website.

Raw Meta access tokens are never returned to the browser. Phone numbers are normalized and SHA-256 hashed before being stored in the Meta reporting queue.

Before enabling payments, run `npm test` and `npm run build`, then complete one real low-value order and confirm the Purchase event in Meta Events Manager.
