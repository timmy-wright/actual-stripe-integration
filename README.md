# Actual Stripe Integration

TypeScript application scaffold for importing Stripe activity into Actual Budget.
The intended importer will categorise receipts using Stripe product IDs and
record Stripe fees separately.

**Current scope:** offline YAML configuration validation only. There are no
Stripe or Actual connections, transaction imports, or scheduled jobs.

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

## Credentials

`.env.example` documents environment variable names reserved for the future
importer:

- `STRIPE_SECRET_KEY`
- `ACTUAL_SERVER_URL`
- `ACTUAL_PASSWORD`

The scaffold neither reads these variables nor loads `.env` files.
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

- `src/config.ts`: YAML parsing, schema validation, and configuration loading.
- `src/cli.ts`: command-line arguments and validation reporting.
- `src/*.test.ts`: configuration and CLI tests.

Stripe and Actual SDKs are intentionally deferred until the importer is
implemented. Future importing must handle deduplication, refunds, product
allocation, and payout transfers before it writes to a live budget.
