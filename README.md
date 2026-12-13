# Actual Stripe Integration

Read-only TypeScript CLI for previewing Stripe activity as categorised Actual
Budget entries. Receipts are allocated using Stripe product IDs; recorded Stripe
fees are shown separately.

**No command connects to Actual or imports transactions.** The preview is a
review report, not an import-ready Actual API payload.

## Requirements

- Node.js 22.18 or newer
- npm

## Getting started

```sh
npm ci
cp config.example.yaml config.yaml
npm run dev -- validate --config config.yaml
```

Replace the example IDs in `config.yaml` with your own:

```yaml
version: 1
actual:
  accountId: stripe-account-id
  feesCategoryId: stripe-fees-category-id
products:
  prod_membership: membership-category-id
  prod_conference: conference-category-id
```

| Field                   | Meaning                                         |
| ----------------------- | ----------------------------------------------- |
| `version`               | Configuration format version; currently `1`     |
| `actual.accountId`      | ID of the account representing Stripe in Actual |
| `actual.feesCategoryId` | Actual category ID for Stripe fees              |
| `products`              | Stripe product ID to Actual category ID mapping |

Use IDs rather than product or category names. Multiple Stripe products can map
to the same Actual category. At least one product mapping is required.

Validation checks YAML syntax, duplicate keys, required fields, identifier
shapes, and unexpected fields. It does **not** check whether IDs exist in either
service. Actual account and category IDs must be nonempty; Stripe product IDs
must start with `prod_`. This example contains illustrative placeholder IDs.

`config.yaml` and `config.local.yaml` are gitignored. Keep local financial
configuration in these files, not in the committed example.

## Generate mappings from Stripe

Instead of copying `config.example.yaml`, set `STRIPE_SECRET_KEY` in your
environment and run:

```sh
npm run dev -- prepare-config
```

This creates `config.yaml` with a mapping for every Stripe product, including
archived products. Product names appear as YAML comments; archived products are
marked. Stripe does not return deleted products.

Replace **all placeholder Actual IDs**: the Stripe account ID, fees category ID,
and each product's category ID. The generated file passes offline validation,
but its placeholders are not real Actual IDs.

Use `--output config.local.yaml` to choose another path. The destination directory
must already exist. Existing files are never overwritten, and an empty product
catalogue or Stripe API failure leaves no output file. Custom output filenames
are not automatically gitignored.

Use a restricted Stripe key with **Products read permission**. This command only
reads Stripe; it does not connect to Actual or change Stripe products. It returns
exit code `0` after creating the file, or `1` on failure.

The CLI does not load `.env` automatically. For a built CLI with credentials in
`.env`, use `node --env-file=.env dist/cli.js prepare-config`.

## Preview Stripe activity

```sh
npm run build
cp .env.example .env
```

Set `STRIPE_SECRET_KEY` in `.env`, then run:

```sh
node --env-file=.env dist/cli.js preview \
  --config config.yaml --from 2026-01-01 --to 2026-02-01
```

Alternatively, supply `STRIPE_SECRET_KEY` through your environment and use
`npm run dev -- preview ...` or `npm start -- preview ...`.

The CLI does not load `.env` automatically; `--env-file` above is a Node.js
option. Never pass a secret key as a CLI argument or put it in YAML.

Dates are **UTC**, with an inclusive `--from` and exclusive `--to`. This example
selects balance transactions **created** during January, not payments created
during January, funds becoming available, or payouts arriving in your bank.

Prefer a restricted Stripe API key with read-only access to the resources used:
balance transactions, charges, refunds, invoice payments, invoices and invoice
lines, and Checkout Sessions and line items. The SDK performs only GET requests.
Permission, authentication, and network failures abort the preview; they never
become an empty successful result. Stripe requests use API version
`2026-11-18.endive`, a 30-second request timeout, and up to two retries.

### Report

The CLI prints a single JSON document after collection succeeds. Amounts are
**integer minor units in the indicated currency**, not decimal dollars.

| Field         | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `range`       | UTC interval, with an exclusive end                                                                      |
| `needsReview` | Whether any movement needs review or totals disagree                                                     |
| `movements`   | Every retrieved balance entry, source ID, dates, status, amounts, proposed components, and review issues |
| `totals`      | Separate ledger and allocation totals for each currency                                                  |

Each proposed component has a stable ID, Actual account/category IDs, an amount,
and applicable product/line IDs. Component kinds are `income`, `refund`, `fee`,
`transfer`, and `unresolved`. Unresolved components have no category.

For each currency, `gross` is the sum of ledger `amount` values, `fees` is the sum
of their embedded `fee` fields, and `ledgerNet` is the sum of Stripe's `net`
values. Standalone Stripe fee movements are already included in `gross`, not
counted again in `fees`. `proposedNet` includes all components, including
unresolved ones; `difference` is `ledgerNet - proposedNet`.

**A zero difference alone does not mean the report is ready.** Check
`needsReview`, each movement's `issues`, and `unresolvedAbsolute`. The signed
`unresolved` total may cancel between inflows and outflows; `unresolvedAbsolute`
does not.

Exit codes:

- `0`: collection and allocation succeeded without review issues.
- `1`: invalid arguments/configuration, missing credentials, API failure, or
  malformed monetary data. Error goes to stderr; no partial report is printed.
- `2`: a complete report was produced, but review is required.

### Allocation and limitations

- Checkout purchases use all purchased line items, including quantity,
  discounts, and tax in their totals. Invoice-backed payments use that invoice's
  lines, not the subscription's original Checkout basket.
- Invoice allocation requires one unambiguous full payment. Partial payments,
  multiple invoice associations, credit notes, and credit grants need review.
  Line discounts are subtracted and recorded taxes added once to the API's
  tax-exclusive subtotal. Tax stays in gross receipts; separate tax liability
  accounting is not implemented.
- Full refunds reverse the original allocation. A partial refund is assigned
  only if every original product maps to the same category; otherwise it stays
  unresolved even if its amount matches a particular item.
- Processing fees use recorded balance amounts, never advertised percentages.
  Pending funds are flagged for review. Payouts and payout reversals are
  transfers, not income; their destination Actual bank account is not mapped yet.
- Unknown products, direct PaymentIntents without catalogue-backed invoice or
  Checkout lines, unsupported activity (including disputes), and currency or
  amount mismatches are preserved as unresolved. No exchange rate, metadata,
  product-name, or refund-item allocation is guessed.
- Each currency is reconciled separately. This checks period movements against
  their proposed components, **not** opening/closing Stripe balances or the
  correctness of your category mappings.
- Stripe can create balance transactions after payment success. Payments with
  no balance transaction yet are absent, not assumed to have zero fees. Rerun
  overlapping recent periods once Stripe has recorded them.

Financial reports are private. The application does not cache or save them;
protect any output you choose to redirect to a file.

## Credentials for future importing

Besides `STRIPE_SECRET_KEY`, `.env.example` reserves:

- `ACTUAL_SERVER_URL`
- `ACTUAL_PASSWORD`

The CLI does not read these Actual connection settings.
Configuration validation needs no credentials. Keep secrets out of YAML and
source control; `.env` files are gitignored except for `.env.example`.

## Commands

```sh
npm run dev -- --help
npm run typecheck
npm test
npm run lint
npm run format:check
npm run format
npm run build
npm start -- validate --config config.yaml
```

The CLI returns exit code `0` for successful validation or help, and `1` for
invalid arguments, unreadable files, or invalid configuration.

## Layout

- `src/config.ts`: YAML parsing and validation.
- `src/prepare-config.ts`: Stripe product discovery and YAML config generation.
- `src/dates.ts`: UTC date-range validation.
- `src/stripe.ts`: read-only Stripe retrieval and product resolution.
- `src/preview.ts`: allocation and per-currency reconciliation.
- `src/cli.ts`: commands, JSON output, and exit codes.
- `src/*.test.ts`, `src/test/`: synthetic unit and local HTTP integration tests.

The official Stripe SDK is included; the Actual SDK is not. Future importing
must validate Actual IDs, implement persistent deduplication, resolve review
issues, and map payout transfers before it writes to a live budget. Fixture tests
do not establish that a live charity account reconciles; inspect a representative
historical period with your own read key first.
