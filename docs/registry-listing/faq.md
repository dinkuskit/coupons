**Where are coupons and usage records stored?**

In your store's own EmDash plugin storage. DinkusKit Coupons requests no outbound network hosts and sends no data outside your store.

**Can shoppers combine multiple discount codes at checkout?**

Yes. A checkout can combine up to five product or order discounts and one free shipping code when each coupon's "Combines with" settings allow the other's class. Only the best product discount applies to any single line.

**How are limited-use codes protected when two shoppers check out at once?**

When a shopper starts payment, the storefront holds the code's use and pins it before payment issuance. Courier counts the use once when the order is paid, and unpinned holds expire automatically.

**Does the plugin store shopper emails or IP addresses in plain text?**

No. Cart keys, order emails (used for one-use-per-shopper checks), and connection identifiers (used for guess throttling) are kept only as one-way hashes.

**Can AI agents create or edit coupons automatically?**

Editors and Administrators can inspect coupon rules and usage counts with `coupons_list` and `coupons_show`. Writes through `coupons_upsert` are disabled until an Administrator provisions an independent P-256 public key for short-lived signed human approvals.

**Where can I learn more or contribute?**

[Browse the source](https://github.com/dinkuskit/coupons) or [report an issue](https://github.com/dinkuskit/coupons/issues).
