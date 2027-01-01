1. Use an EmDash site with Registry sandbox support, [DinkusKit Commerce](https://plugins.emdashcms.com/plugins/@dinkuskit.com/dinkus-commerce), and a storefront wired to Coupons' private checkout routes (`checkout/answer`, `checkout/release`, `holds/pin`, `holds/release`) and [DinkusKit Courier](https://github.com/dinkuskit/courier) for `order.paid` settlement.
2. Install DinkusKit Coupons. It requests no outbound network hosts and no additional runtime capabilities.
3. Open the **Coupons** page as an Administrator to set the store's time zone and create your first discount code.
4. Optional: to allow human-approved agent writes through `coupons_upsert`, provision a dedicated P-256 public key in plugin KV at `state:coupons:approval-p256` as documented in `docs/plugin.md`.
