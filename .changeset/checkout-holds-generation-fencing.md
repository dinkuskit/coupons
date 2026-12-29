---
"@dinkuskit/coupons": patch
---

Add versioned checkout hold capability preflight (`holds/capabilities`), deterministic `(orderId, generation, kind)` hold references (`dkh1:coupon:...`), durable `not-held` fencing tombstones, and monotonic generation fencing with atomic `holds/pin`, `holds/release`, and `courier/inbox` settlement serialization.
