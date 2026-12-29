# DinkusKit Coupons

Give shoppers a discount code they can enter at checkout. For example,
offer 10% off selected products for a weekend, exclude sale items and
limit the code to one use per shopper.

**In development.** The sandboxed EmDash plugin is built and tested locally.
The package is private at `0.0.0`. It has no native entry or hosted service.

## How a code reaches checkout

1. An administrator creates the code in **Coupons**. The code, limits and
   usage records stay in the store’s database.
2. The storefront asks Coupons which discounts apply and holds a use when
   the shopper starts payment. [Commerce](https://github.com/dinkuskit/commerce)
   checks the items and prices and calculates the final total.
3. [Courier](https://github.com/dinkuskit/courier) delivers the paid order
   event so Coupons can count each use once.

Codes can take a percentage or fixed amount off an order or item, or
cover shipping. Set eligible products or categories, dates, minimum spend
or item count, and usage limits. A checkout can combine up to five money
discounts and one free shipping code when their rules allow it.

## Try the checkout rules locally

Use the Node version in [`.nvmrc`](.nvmrc).

```sh
npm ci
npm run typecheck
npm test
```

The suite builds the plugin, checks Registry packaging and exercises the
[checkout rules](tests/checkout.test.mjs). See the [integration guide](docs/plugin.md)
for the storefront calls, holds, limits and administrator tools.

[Plugin packaging](https://dinkuskit.com/docs/developers/contribute#what-ships-and-where-it-runs) · [DinkusKit](https://github.com/dinkuskit)
