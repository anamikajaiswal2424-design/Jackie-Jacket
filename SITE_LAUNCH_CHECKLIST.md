# Before publishing this store and running Google Ads

This project is **source-code complete**, not a verified live payment merchant. Neither building policy pages nor adding robots.txt guarantees Google Ads approval. Be transparent with customers and crawlers.

## 1. Seller information — fill using genuine information

- [ ] Verified business / seller legal name, trading brand name, registration or GST details where applicable.
- [ ] Verifiable business address and reachable customer-support email and phone number.
- [ ] Support hours and procedure for order questions, cancellations and grievances.
- [ ] Edit both the **actual static pages** `about.html`, `contact.html`, `privacy.html`, `terms.html`, `shipping.html`, `returns.html`. Footer links go to these real pages.
- [ ] Set realistic and consistent shipping coverage, dispatch/arrival estimates, actual delivery fees, refund timing and return/cancellation conditions. Do not claim Free Delivery or a 7-day return policy without honoring it.
- [ ] Remove all template/incomplete-policy language after filling the truthful terms.

## 2. Inventory and storefront

- [ ] Confirm you have authorization to sell the Shopify products imported from winteraura1.myshopify.com.
- [ ] Confirm that product photos, variants, stock, MRP/compare-at pricing and descriptions are accurate.
- [ ] Test on Android Chrome, iPhone Safari and in-app browser. Product images use `object-fit: contain` to avoid cropping.
- [ ] Confirm order-summary total equals actual payment amount; no surprise fees.

## 3. Payments and MongoDB

- [ ] Supply **server-side** `MONGODB_URI`, merchant UPI VPA and actual merchant display name on your hosting provider; do not commit `.env` files or credentials.
- [ ] Configure and test the real external bank/Paytm transaction receipt importer into `paytm_db.transactions` with `status=SUCCESS`, matching five-digit `comment`, exact `amount`. This importer is **not included in the supplied ZIP**.
- [ ] Test with your **own authorized small real payment** on PhonePe, Paytm and QR. Test app launch, actual transfer, receipt import, automatic status polling, one-time receipt claim, and Thank You page. Do not fake live payment success.
- [ ] Keep `PAYMENT_ENABLED=false` until verification is proven end-to-end. Then explicitly set it to `true` in host environment variables.
- [ ] Enable `GOOGLE_TAG_ID` and `GOOGLE_ADS_PURCHASE_SEND_TO` only for your correct conversion action. Purchase event is emitted only after server confirms a paid order.

## 4. Google Ads / crawlers

- [ ] Host the website publicly on **HTTPS** and set `PUBLIC_BASE_URL=https://your-real-domain`.
- [ ] Use a server host that supports Node APIs + MongoDB; **GitHub Pages cannot run the checkout backend**.
- [ ] Verify `/robots.txt`, `/sitemap.xml`, **`/api/products`**, product pages, contact, refund, privacy, shipping, terms, and checkout are accessible on the live domain. The catalog API must be crawlable so Google can render JavaScript product pages.
- [ ] Ensure normal users, Google AdsBot and Googlebot see identical product contents and pricing; no UA-based bot redirection or cloaking.
- [ ] Verify domain and advertiser/business identity when required by Google Ads and Google Merchant Center.
- [ ] Review the final landing page for Google's Destination requirements and Misrepresentation policy. An already-suspended Google Ads account needs its own policy-resolution process; a new host does not reset it.
