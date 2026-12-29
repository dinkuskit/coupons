# How the Coupons plugin works

DinkusKit Coupons is the `dinkus-coupons` EmDash Registry plugin. The owner
approved the design on 24 Nov 2026 (GrillTrack `coupons-plugin-home-20261124`,
`coupons-v1-settings-20261124`, `coupons-combining-20261124`,
`coupons-hold-20261124`, `coupons-guessing-20261124`,
`coupons-agent-tools-20261124` and `coupons-audit-requirements-20261124`).

## The path of a code

EmDash plugins cannot call each other, so the store carries the answer:

1. The shopper types codes in the box on the store's `/checkout` page, a plain
   form with no script.
2. The store's own server code reads the cart's lines from Commerce, in
   Commerce's line order (cart lines sorted by catalog item id), and asks
   `POST checkout/answer` with nobody signed in.
3. When the shopper goes to pay, it asks again with `hold: true`. If every
   distinct code applies, the store hands the `answer` to Commerce's private
   add-ons door, `checkout/addons/start`.
   Commerce checks every line's item and unit price again, does the totals and
   keeps `{ from, ref, codes }` on the order.
4. Commerce's `order.paid` news, carried by the store's courier, names the
   order's add-ons. Coupons counts one use per order and coupon and drops the
   hold.

## `POST checkout/answer`

Private (`plugins:manage`). A call with a signed-in person is refused with
`STORE_ONLY`, so only the store's own code can use it. Unknown keys and values
out of bounds are refused with `BAD_REQUEST`.

| Field | Meaning | Bound |
| --- | --- | --- |
| `cart` | the cart's key; kept only as a one-way hash | 1 to 200 characters |
| `connection` | the shopper's connection, such as the IP address; kept only as a one-way hash for an hour | 1 to 200, optional |
| `email` | the order email, for one use per shopper; kept only as a one-way hash | optional |
| `codes` | what the shopper typed; not case-sensitive; English letters, numbers, dashes and underscores only | at most 6, each 1 to 64 |
| `lines` | `[{ item, product?, price, quantity, sale?, categories? }]`, every checkout line in Commerce's order | 1 to 100 |
| `hold` | `true` when checkout starts | optional |

`price` is the unit price in whole cents as a string, at most 1,000,000,000.
`product` is the catalog product an item belongs to (the item itself when
left out); `categories` are the product's category slugs; `sale` says whether
the item is on sale now.

The answer is `{ codes, answer }`. `codes` has one entry per different code,
in the order typed: `{ code, ok: true, off, freeShipping }` (with optional
`reason: "displaced"` and `message` when a product code is wholly displaced by
a better product code) or `{ code, ok: false, reason, message }`, where
`message` is what to show the shopper. `answer` is what goes to Commerce
unchanged, or `null` when no code applies. With `hold: true`, a refused
(`ok: false`) code also makes `answer` null and leaves existing holds
unchanged. The per-code results are still returned so the store can show what
would apply and what needs correcting:

```json
{ "from": "dinkus-coupons", "ref": "h_….c_…", "codes": ["SPRING25"], "ship": "free",
  "lines": [{ "item": "boots", "price": "8000", "qty": 1, "off": "2000" }] }
```

Each answer line names the item, unit price and quantity it priced. Commerce
refuses the answer with `CONTENTION` when the cart no longer matches, and the
store asks again.

`ref` is present on a held answer. An empty code list with `hold: true`
releases the cart's existing holds. Refusal (`ok: false`) reasons: `not_found`
(also a turned-off code, answered exactly the same way), `not_started`,
`expired`, `minimum`, `no_items`, `used_up`, `used_by_you`, `not_combinable`,
`needs_email`, `try_later` and `unsupported` (an older saved code whose letters
are not English, so checkout cannot store it on the order). `needs_email` comes
only with `hold`: a one-use-per-shopper code is held only with the order's
email. Without `hold`, it is shown as applying.

If two checkouts try to hold the same limited code at once, one may need to
retry even when uses remain. For a per-shopper limit alone, only checkouts
with the same order email compete. A check in progress is not a refusal: on
`CONTENTION` (HTTP 409, surfaced in the EmDash sandbox as `ROUTE_ERROR` with
leading `CONTENTION:`), keep the codes and check again before starting payment.
The short claim covers only the check and write, not the time spent paying. If
the worker stops, the claim expires after a minute and the next check or the
hold sweep clears it.

When a `checkout/answer` invocation cannot finish within EmDash's 30-call
storage and KV bridge budget — including claim cleanup and pre-mutation
reservation — it fails closed with `CHECKOUT_BUDGET_EXCEEDED` (HTTP 409,
`retryable: false`, message `"Try fewer discount codes or check again later."`,
surfaced in the EmDash sandbox as `ROUTE_ERROR` with leading
`CHECKOUT_BUDGET_EXCEEDED:`). Callers must not auto-retry the unchanged request
and must preserve the shopper's cart codes. Prior cart holds, lineage deadlines,
and fence markers remain untouched, zero claims are leaked, and the condition
can clear as active holds expire or when fewer limited codes are submitted
(`coupons-checkout-bridge-budget-20261229`).

When a money code ends up taking $0 — a product code that lost every line it
could discount to another product code, an order code fully covered by the
order codes before it, or a code whose lines are so small that its percent
rounds to $0 — and does not waive shipping, its `codes` entry stays
non-blocking (`{ code, ok: true, off: "0", freeShipping: false }`, with
`reason: "displaced"` and a `message` when better or earlier codes left it
nothing) so checkout proceeds and existing consumers accept it. The code is
left out of `answer.codes`, is not held, and is not counted when the order is
paid, so a limited use stays available while the winning codes are priced and
held; limits and combining slots are settled only on the codes that actually
price something, so a $0 code neither blocks checkout with its own limit nor
takes a slot from a later code. A code that waives shipping stays applied when
its merchandise savings are $0. A product code that loses one line and saves
money on another stays applied.

## `POST checkout/release`

`{ cart }`, store code only. The payment page closed without a payment, so the
cart's unpinned held uses go back. Unpinned holds lapse on their own after at
most 60 minutes. Pinned holds are kept until explicit `holds/release` or
`order.paid` settlement.

## `POST holds/pin` and `POST holds/release`

Private (`plugins:manage`, store code only). Both take
`{ orderId, attemptId, operationKey, holdRef }` (each 1 to 200 characters):

- `POST holds/pin` pins every coupon encoded in the exact live hold reference
  before payment issuance so limit checks, counts, and the 5-minute sweep keep
  the liability counted even past the normal 60-minute hold expiry. It is
  idempotent for the same `(orderId, attemptId, operationKey)` and returns
  `{ ok: true, holdRef, pinned: true, couponDeadlineAt, alreadyPinned }`. A
  missing, partial, expired, mismatched, already-released, or already-settled
  hold is refused with `HOLD_PIN_FAILED`.
- `POST holds/release` writes a completion marker before deleting the hold rows
  matching `holdRef` (verifying `orderId` and `attemptId` for pinned holds),
  and returns `{ ok: true, holdRef, released, alreadyReleased }`. Delayed
  `holds/pin` retries fail closed after release or `order.paid` settlement, and
  repeated `holds/release` calls finish deleting any leftover rows before
  reporting no work remaining.

## Fixed 60-minute lineage deadline

Each cart's first held claim for a coupon starts a fixed 60-minute epoch keyed
by hashed cart and coupon id. Releases and reclaims inside that epoch reuse the
original `couponDeadlineAt` (Unix seconds, returned at the top level of
`checkout/answer` and `holds/pin`) so callers can refuse checkouts whose
remaining coupon window does not cover the payment and reconciliation window.
After the epoch expires, a fresh claim competes normally with no priority or
extra cooldown. Pinning preserves an unresolved liability and never extends
re-grant eligibility.

Lineage entries and hold markers live in the existing swept `guesses`
collection with bounded `until` timestamps (expired epochs and finished
`released`/`settled`/`replaced` markers age out through the 5-minute `sweep`
cron, while `pinned` markers stay until release or `order.paid` settlement),
preserving bounded temporary history with zero new storage collections or KV
growth. Reusing the cart's hold query, batching `oncePerShopper` and limit lookups,
coalescing wrong-code guess writes, and using one optimistic CAS marker on hold
replacement keep ordinary six-code checkouts and replacements within the
combined 30-call storage and KV bridge budget.

## Bridge-call budget and workload boundaries

EmDash caps each sandboxed route invocation at 30 combined storage and KV
bridge calls. `checkout/answer` meters every storage and KV call (including
claim cleanup), reserves revision-checked release capacity for every acquired
claim, and preflights the remaining mutation sequence before writing lineage,
fencing outgoing references, deleting prior holds, or writing replacement holds
(`coupons-checkout-bridge-budget-20261229`).

Two operating properties apply to this initial-release boundary:

- **Combined batch pagination (`>100` rows):** Active-hold and paid-use batch
  queries cover all limited coupons in the request together. One popular coupon
  with `>100` active holds and `>100` paid uses triggers both `hasMore`
  fallbacks even alongside five quiet limited coupons.
- **Preview vs. hold:** A successful `hold: false` preview does not guarantee
  that `hold: true` fits within 30 calls, because reserving holds also acquires
  and releases per-coupon claims and writes lineage and hold rows.

Measured `checkout/answer` storage+KV call counts (all limited coupons also set
`oncePerShopper: true`, single shared outgoing ref on ordinary replacement):

| Workload | Mode | Measured calls | Outcome / boundary |
| --- | --- | --- | --- |
| 6 invalid codes | `hold: true` | 6 | Succeeds (`not_found` / `try_later`) |
| 6 limited codes, normal (`<=100` holds, `<=100` uses) | retry / fresh / replace | 18 / 20 / 22 | Succeeds (verified) |
| 6 limited codes, normal, 6 distinct outgoing refs | replace | 27 | Succeeds (verified) |
| 1 unlimited `oncePerShopper` (`>100` holds & uses) + 5 limited | fresh / replace | 22 / 22 | Succeeds (email-filtered, does not poison limited batch) |
| 6 limited codes, single overflow (`>100` holds **or** `>100` uses) | fresh / ordinary replace | 27 / 29 | Succeeds with 1 shared outgoing ref; multi-ref replacement (`>1` distinct outgoing refs) can exceed 30 calls and reject with `CHECKOUT_BUDGET_EXCEEDED` |
| 1–6 limited codes, simultaneous double overflow (`>100` holds **and** `>100` uses) | preview (`hold: false`) | 9–19 (`19` for 6 codes) | Succeeds (verified) |
| 1–4 limited codes, simultaneous double overflow | fresh / retry / ordinary replace | 14–26 / 12–24 / 16–28 | Best-effort within 30 calls with 1 shared outgoing ref (additional distinct outgoing refs or shopper-filtered `hasMore` fallbacks can still trigger `CHECKOUT_BUDGET_EXCEEDED`) |
| 5 limited codes, simultaneous double overflow | fresh / retry | 30 / 28 | Best-effort within 30 calls on clean single-pass fresh/retry |
| 5 limited codes, simultaneous double overflow | replace | 27 (rejected) | Fails closed with `CHECKOUT_BUDGET_EXCEEDED` before mutating lineage, markers, or prior holds (`0` claims leaked) |
| 6 limited codes, simultaneous double overflow | fresh / retry / replace | 30 (rejected; ~34+ unbudgeted) | Fails closed with `CHECKOUT_BUDGET_EXCEEDED` (`0` claims leaked, prior holds intact) |

Because single-overflow replacements with multiple distinct outgoing refs and
5-code double-overflow replacements reject cleanly before mutating cart state,
callers should treat simultaneous double-overflow holds as bounded by the
30-call admission gate rather than assuming `<=5` limited codes or every
single-overflow replacement always fits.

## The rules

- **Discount:** percent off; dollars off the order, spread over the lines it
  reaches by price; dollars off each item; free shipping, alone or with money
  off. Whole cents; no line ever goes below $0.
- **Applies to:** every product, chosen products or chosen categories, at most
  100 ids of at most 200 characters. Enter a comma-separated list in the form.
  A list that is too long is refused rather than saved with some ids missing.
  Sale items are discounted unless "Don't discount items already on sale" is on.
- **Minimum:** an order amount or a number of items, counted on the lines the
  coupon reaches.
- **Dates:** a first and last day in the store's time zone, set on the
  Coupons page (Eastern until changed): 12:00 AM to 11:59 PM.
- **Uses:** a total limit across all shoppers, and one use per shopper by
  order email. A checkout holds a use while the shopper pays. A payment that
  arrives after its hold lapsed still counts, even over the limit. Test orders
  are kept but never count.
- **Combining (Shopify's rule, without Shopify Plus):** each coupon is a
  product discount (chosen products or categories, or dollars off each item),
  an order discount (the whole order) or a shipping discount (free shipping
  only). Two codes go together only when each one's "Combines with" box
  allows the other's class. At most 5 product or order codes and 1 shipping
  code. Product discounts apply first, and only the best one on one line;
  order discounts each apply to what product discounts left, and are added
  up; free shipping comes last. A money code that ends up taking $0 and does
  not waive shipping returns `ok: true` with `off: "0"` (and `reason:
  "displaced"` when other codes left it nothing; see above), does not hold or
  use up a limited code, and does not take a combining slot.
- **Guessing & email probing:** after 10 wrong codes on one cart, or 50 from
  one connection, that cart or connection waits an hour before another code is
  checked. Likewise, after 5 distinct `used_by_you` email probes on one cart, or
  25 across carts from one connection, that cart or connection waits an hour
  (`try_later`); retries with an email already checked on the same cart are not
  counted again. Guess and probe counter updates fail closed with `CONTENTION`
  (or `CHECKOUT_BUDGET_EXCEEDED` on bridge-budget exhaustion) rather than
  allowing unthrottled checks.
- **Edits:** an edit keeps the coupon's id and bumps its version. Checkouts
  already started keep the terms they were priced with, because Commerce froze
  them.

## The courier inbox

`POST courier/inbox` follows dinkuskit/courier's door rules: `wants` asks
Commerce (`dinkus-commerce`) for `order.paid`, 50 at a time; `deliver` counts
each order whose `addons` include `dinkus-coupons`. The ref names the coupons
it held, so a rename after checkout never loses a use. The bookmark moves only
after the uses are saved. A batch taller than one invocation's D1 budget
pauses where it stopped, keeps the bookmark, and resumes there on the next
tick; it never skips an unsaved use to move the bookmark.

## The owner's page and agent tools

The Coupons page (Administrators) lists coupons with their uses, creates and
edits them, and turns them on and off; it warns when the courier has not come
by, because uses are counted only then. EmDash's agent tools
`list_coupons`, `get_coupon`, `save_coupon` and `turn_coupon` use private
routes with the same permission and take the same field names as the form.
Dollar amounts (`dollars` and `minimumDollars`) are US dollars such as
`12.50` or `$1,200.50`: commas are allowed only as thousands separators, so a
malformed amount such as `0,25` is refused and nothing is saved. Amounts
already saved as whole cents are read back unchanged.

A timer every 5 minutes deletes ended holds and finished guess counts, so a
store's history stays bounded: one row per coupon, one per paid use, and short-
lived holds and guess counts.
