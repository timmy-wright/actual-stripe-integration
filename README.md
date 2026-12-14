# Actual Stripe Integration

TypeScript CLI for previewing Stripe activity and validating categorised Actual
Budget entries. Receipts are mapped by Stripe product or configured application
and event metadata; recorded Stripe fees are shown separately. Commands are
read-only by default; `validate-payouts --fix` offers confirmed category and split repairs.

**No command imports transactions.** `validate-actual`, `validate-payouts`, and version 2/3 `preview`
read Actual accounts, category groups, and categories. The preview is a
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

Use your exact Stripe product names and Actual account, group, and category names:

```yaml
version: 3
actual:
  accountName: Stripe
  feesCategory:
    actual-group: Bank Charges
    actual-category-name: Stripe Fees
stripe:
  products:
    Membership:
      actual-group: Income
      actual-category-name: Membership
    Conference:
      actual-category-id: your-actual-category-id
  integrations:
    humanitix:
      applicationId: ca_replace_with_application_id
      events:
        - matchOn:
            - keys: [event_id, eventId, event_code]
              pattern: 'conference-*'
            - keys: [from_app, fromApp]
              pattern: 'com.example.tickets'
          actual-group: Income
          actual-category-name: Conference
        - matchOn:
            - keys: [event_id, eventId, event_code]
              pattern: '*'
          actual-group: Income
          actual-category-name: Membership
```

Version 3 `stripe.products` keys are exact, case-sensitive **Stripe product names**.
Each category selector uses `actual-group` plus `actual-category-name`, or an
`actual-category-id`. The same selector format applies to integration events and
`actual.feesCategory`.
If an ID is supplied, it takes precedence over names; a missing ID is an error,
not a reason to fall back to names.

Category names are matched within their group. Ambiguous account names, group
names, or category names within one group are errors. Names are not trimmed.
All Stripe product IDs sharing a configured name receive the same mapping,
including archived products. Renaming a Stripe product requires updating the
configuration; deleted products cannot be resolved through the catalogue.
Product-only, integration-only, and combined configurations are supported.
At least one product or integration event mapping is required.

Integration labels such as `humanitix` are descriptive only. Matching uses the
Stripe application ID and Charge or PaymentIntent metadata. Each integration's
`events` is an ordered array of category selectors with a nonempty `matchOn`
array. Every condition has a nonempty list of alternative metadata `keys` and
a `pattern`. **All conditions must match**; each condition needs at least one of
its keys to be present. Keys and values are used exactly as supplied: there is no
camelCase conversion, case folding, or trimming. Patterns use
[picomatch](https://www.npmjs.com/package/picomatch) glob syntax and are
case-sensitive: `conference-*` matches event values beginning with `conference-`.
The **first event whose conditions all match wins**, even when a later event
uses exact patterns.
Put specific patterns first and a quoted `"*"` fallback last. Standard picomatch
path conventions apply: `*` does not match `/` or leading dots; `**` and the
appropriate explicit dot patterns are needed for those values. Escape glob
metacharacters with a backslash for literal matching; YAML single quotes preserve
backslashes. Conflicting values among a condition's alternative keys, or between
the Charge and PaymentIntent, require review even if both values match its glob.
The old event-object format, top-level event `pattern`, and integration-level
`eventIdMetadataKey` are no longer accepted.

Replace the example application ID and patterns with values appropriate to
your Stripe account. No Humanitix-specific API or logic is used.

Native invoice or Checkout line allocation takes precedence. Only payments
without either association can use an integration mapping, which assigns the
**whole payment** to its event category. Conflicting application IDs or metadata,
unmatched events, and matches in multiple integrations require review rather than
guessing. A wildcard still requires one of its condition's metadata keys to exist.
Event order applies only within an integration, not between integration labels.
Duplicate application/match-condition rules across integrations are rejected
during config validation regardless of key or condition ordering; other
overlapping integration rules can still be ambiguous for a given payment.
Mixed-category tickets within one event and external order API lookups are not
supported.

Missing application or event mappings include the application ID, charge and
PaymentIntent references, business metadata candidates, and a flow-style YAML
fragment to add under `stripe.integrations`. Replace the integration label and
Actual category placeholders. Observed business metadata fields become separate
AND conditions with literal escaped patterns. Missing metadata or conflicting
values for the same key require choosing the conditions explicitly.
With `--human-output`, these diagnostics instead identify the payment and show
indented, copyable YAML to add under `stripe.integrations`, with sample Actual
group and category names to replace. Existing integrations with unmatched events
are distinguished from missing integration sections.
Only standard event/plan/product/price fields, app identifiers, and app-provided
charge descriptions are suggested, not customer, contact, IP, or order metadata.
Matching supports any explicitly configured metadata key; custom fields may
require inspecting the referenced payment. Suggestions never apply mappings or
change the config.

`validate` checks YAML syntax, duplicate keys, required fields, nonempty names
or IDs, and unexpected fields. It does **not** check either service.

Existing version 2 configurations still work unchanged: they retain
`actual.accountName`, name-based category selectors, and root-level `products`.
Version 1 ID-based configurations also remain supported:

```yaml
version: 1
actual:
  accountId: stripe-account-id
  feesCategoryId: stripe-fees-category-id
products:
  prod_membership: membership-category-id
  prod_conference: conference-category-id
```

Version 1 Stripe keys must start with `prod_`. Its preview remains Stripe-only
and does not require Actual credentials. Existing configuration files are never
automatically migrated.

`config.yaml` and `config.local.yaml` are gitignored. Keep local financial
configuration in these files, not in the committed example.

## Generate mappings from Stripe

Instead of copying `config.example.yaml`, set `STRIPE_SECRET_KEY` in your
environment and run:

```sh
npm run dev -- prepare-config
```

This creates version 3 `config.yaml` with one mapping under `stripe.products` per distinct Stripe product
name, including archived products. Stripe IDs appear as YAML comments; archived
products are marked. Stripe does not return deleted products.
Add `stripe.integrations` manually when needed; generation does not discover
applications or events.

Replace **all placeholder Actual names**: the Stripe account name, fees group
and category names, and each product's group and category names. You can instead
use `actual-category-id` for any category. The generated file passes offline
validation, but its placeholders do not identify real Actual entities.

Use `--output config.local.yaml` to choose another path. The destination directory
must already exist. Existing files are never overwritten, and an empty product
catalogue or Stripe API failure leaves no output file. Custom output filenames
are not automatically gitignored.

Use a restricted Stripe key with **Products read permission**. This command only
reads Stripe; it does not connect to Actual or change Stripe products. It returns
exit code `0` after creating the file, or `1` on failure.

The CLI does not load `.env` automatically. For a built CLI with credentials in
`.env`, use `node --env-file=.env dist/cli.js prepare-config`.

## Validate Actual mappings

Use `validate-actual` to check the configured account and category references against
your Actual budget:

```sh
npm run build
node --env-file=.env dist/cli.js validate-actual --config config.yaml
```

Set these values in `.env` or your environment:

| Variable                     | Meaning                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `ACTUAL_SERVER_URL`          | Actual server URL, such as `http://localhost:5006`                         |
| `ACTUAL_PASSWORD`            | Password used to sign into the Actual server                               |
| `ACTUAL_SYNC_ID`             | Budget Settings > Show advanced settings > Sync ID, **not** the account ID |
| `ACTUAL_ENCRYPTION_PASSWORD` | End-to-end encryption password, if enabled; separate from server password  |

The desktop app normally serves its local server on port **5007**; standalone
servers normally use **5006**. Use the URL of your running server.

The command resolves version 2/3 account and group-qualified category names, or
checks version 1 IDs, including every product, integration event, and fees category.
It reports missing or ambiguous references with their config locations and
returns exit code `1`. Connection, authentication, download, and
cleanup failures also return `1`; successful validation returns `0`.

This checks **existence only**: closed accounts and hidden categories still
exist, while deleted accounts/categories do not. It does not check category
income/expense suitability, account currency, or Stripe data. `STRIPE_SECRET_KEY`
is not required. The existing `validate` command remains offline.

The official Actual SDK downloads a local budget copy into a private temporary
directory, including decrypted data for encrypted budgets. These commands and
version 2/3 preview shut down the SDK and remove that directory after success or
a handled failure.
Abrupt process termination can leave a temporary copy. No transaction, account,
or category mutation methods are called.

## Validate payout deposits and coding

Use `validate-payouts` when a Stripe payout is recorded as a bank deposit split
between income categories and Stripe fees:

```sh
npm run build
node --env-file=.env dist/cli.js validate-payouts \
  --config config.yaml --currency NZD --from 2026-01-01 --to 2026-02-01
```

The receiving bank account is the **Actual account in your config**:
`actual.accountName` in version 2/3, or `actual.accountId` in version 1. There is
no separate account argument. Product, integration, and fees category mappings use that same
configuration. Use a config pointing to the receiving bank account, not a
separate Stripe clearing account.

Set `STRIPE_SECRET_KEY` and the Actual connection variables above. The Stripe
key needs **Payouts read permission**, the preview permissions below, and Products
read permission when the config contains product-name mappings. Integration-only
configs do not list Stripe products.

Dates select payouts by **expected arrival date**, not payment creation date.
As with preview, the UTC start is inclusive and the end exclusive. The command
retrieves all balance transactions belonging to each eligible payout, including
payments made before the selected period, and excludes that payout's own
balance withdrawal from the income allocation.

The command downloads a private temporary Actual budget copy and checks:

- The deposit amount equals the payout, and its split lines sum to the deposit.
- Amounts assigned to each Actual category equal the allocation of Stripe
  products, integration events, refunds, and recorded fees. Multiple lines in one category are
  summed; their ordering does not matter.
- The itemised Stripe net equals the payout amount. Unknown products, ambiguous
  refunds, unsupported activity, and currency mismatches require review.

Adjustments Stripe classifies as `fee`, including application-fee refunds, use
the configured fees category. Credits reduce fees; debits increase them.
Other adjustments remain unsupported and require review.

Matching prefers an exact payout ID or supported bank trace reference in
Actual's imported ID, imported description, notes, or payee name. Without such a
reference, it requires a Stripe-labelled deposit with the exact amount and a
unique match within **three calendar days either side** of the arrival date.
The report distinguishes `payout-id`, `bank-reference`, and `amount-date`
matches. Date/amount matching is heuristic, not proof of payout identity.
Conflicting references, duplicate candidates, and candidates shared between
payouts require review; a reference-confirmed deposit cannot be claimed by an
amount/date match to another payout.

Use `--date-tolerance-days 5` to widen the search, or `0` for same-day fallback
matches. Actual transactions are searched from the selected start minus that
tolerance through the last selected day plus the tolerance, inclusive. A
missing match means none was found **within this search range**. Exact-reference
matches can use any date within that searched range.

`--currency` explicitly specifies the Actual budget currency, since Actual
transactions do not carry individual currency codes. This command currently
supports two-decimal budget currencies such as NZD, AUD, USD, EUR, and GBP.
It never infers exchange rates or compares foreign-currency ledger amounts as
budget-currency amounts.

[Stripe cannot itemise manual payouts](https://docs.stripe.com/payouts/reconciliation).
Manual, unpaid, or not-yet-reconciled payouts are reported as requiring review,
not silently skipped or marked correct.

The command prints one JSON report with payout and matched Actual transaction
IDs, candidate IDs, matching methods, expected and actual category totals,
amounts, and issues. Amounts are integer hundredths of the indicated currency.
Entries in `expectedCategories` and `actualCategories` contain `categoryGroup`,
`categoryName`, and `amount`, using Actual's current names. Comparisons still use
category IDs internally. Unavailable names are `null`, with explicit review
issues for missing category/group references.
`allocationComplete` indicates whether the Stripe allocation is fully resolved
and reconciled. When false, expected category totals may be partial, and Actual
category totals are not reported as incorrect on that incomplete basis.
Exit codes are `0` when all selected payouts pass, `2` when any require review,
and `1` for invalid input or an operational failure. An empty payout list is
reported explicitly as `payouts: []`. No partial report is printed on an API
failure.

Add `--human-output` to `validate-payouts` for readable issue bullets instead of
JSON:

```text
* Stripe transaction po_example on 2026-01-05 missing in Actual (within the searched date range).
* Stripe transaction po_example on 2026-01-05 has unexpected category amount NZD 99.35 for Income / Conference in Actual. Expected: NZD 100.00.
```

Messages identify the **payout ID and expected arrival date**, not an individual
payment. Missing or uncoded deposits, unexpected categories, and category amount
differences get specific messages; other review reasons remain visible.
Category amounts are shown as currency decimals. Successful and empty selections
get short summaries. JSON remains the default, and exit codes and error handling
are unchanged.

Without `--fix`, no transactions, splits, payees, or categories are changed.
The temporary budget is removed after success or a handled read-only failure;
abrupt termination can leave a temporary copy. Reports contain private financial
information.

### Confirm payout allocation fixes

Add `--fix` to repair categories, split amounts, and split structure for matched
deposits, including uncategorised or unsplit deposits. The bank deposit total
always stays unchanged:

```sh
node --env-file=.env dist/cli.js validate-payouts \
  --config config.yaml --currency NZD \
  --from 2026-01-05 --to 2026-01-06 --human-output --fix
```

Each prompt identifies the payout/date, matching method, Actual transaction,
amounts, and current and proposed category groups/names. Category-only changes
are confirmed per part. Amount or structure repairs show the complete before/after
split and require one confirmation for the whole transaction. The preview
includes part notes and payees and warns about removed parts and their metadata.
Enter
`yes` to apply that change, `no` or an empty answer to decline, or `quit`
to stop. EOF and Ctrl-C stop further proposals. Previously confirmed changes
are not rolled back. Interactive stdin and stderr are required; there is no
confirmation-bypass flag.

Both rules require a unique payout-ID or supported bank-reference match;
amount/date-only matches cannot be fixed. The Stripe allocation must be complete
and reconcile to the existing deposit total. The first rule changes only
categories when exact signed part amounts identify unambiguous targets.
Otherwise, the allocation rule rebuilds the split with one part per expected
category, correcting amounts and adding or removing parts as needed. It reuses
existing parts where possible, preserving their IDs, notes, and payees.
Already-valid transactions are not normalised. Unsupported allocations,
transfers, invalid split identities, missing expected category references, and
deposits whose totals differ from Stripe remain for manual review.

The deposit ID, amount, account, date, payee, notes, import references, and
cleared/reconciled state are preserved. No deposits are created or deleted,
and nothing is written to Stripe. The command syncs and checks fresh Actual
state after confirmation, then verifies and syncs each repair.
Avoid editing these deposits while it runs: the SDK has no atomic
compare-and-swap protection against concurrent edits. Stale proposals are
skipped rather than applied to changed data.

Prompts and progress go to stderr. JSON stdout contains the final validation
report and a `fixes` object with individual outcomes and skipped-payout reasons;
`--human-output` shows a short fix summary followed by the final audit.
Declining some changes may leave a payout needing review. Exit `0` means the
final audit passes, `2` means review remains or the run was cancelled, and `1`
means an operational/input failure.

If a write or sync cannot be verified, the command stops and reports verified
progress and the uncertain change. **A failed request may still have reached
the server.** Run the same command **without `--fix`** before retrying.
The error identifies a retained private recovery-budget directory when a write
is uncertain or SDK shutdown fails after writing. Keep it until the outcome is
resolved, then remove that specific directory; it contains sensitive budget
data. Successful runs remove their temporary copy.

## Preview Stripe activity

```sh
npm run build
cp .env.example .env
```

Set `STRIPE_SECRET_KEY` in `.env`. For versions 2 and 3, also set the Actual connection
values listed above, then run:

```sh
node --env-file=.env dist/cli.js preview \
  --config config.yaml --from 2026-01-01 --to 2026-02-01
```

Alternatively, supply credentials through your environment and use
`npm run dev -- preview ...` or `npm start -- preview ...`.

The CLI does not load `.env` automatically; `--env-file` above is a Node.js
option. Never pass a secret key as a CLI argument or put it in YAML.

Dates are **UTC**, with an inclusive `--from` and exclusive `--to`. This example
selects balance transactions **created** during January, not payments created
during January, funds becoming available, or payouts arriving in your bank.

Prefer a restricted Stripe API key with read-only access to the resources used:
balance transactions, charges, refunds, invoice payments, invoices and invoice
lines, and Checkout Sessions and line items. Configured integration mappings
also require **PaymentIntents read permission** for metadata fallback, including
diagnostics for previously unmapped applications.
Versions 2 and 3 need Products read permission when product-name mappings are
configured. Configured product names absent from the
catalogue abort the preview. The Stripe SDK performs only GET requests.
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
Integration-allocated income and full refund components also include the
matched application ID and a `matchedOn` array containing the actual key/value
pair used for each condition, not unrelated metadata. Explicitly configuring
sensitive metadata keys will include their matched values in the JSON report.
Renaming a config's integration label does not change component IDs.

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
- Unknown products, payments without native lines or a unique configured
  integration match, unsupported activity (including disputes), and currency or
  amount mismatches are preserved as unresolved. No exchange rate, unconfigured
  metadata, product-name, or refund-item allocation is guessed.
- Each currency is reconciled separately. This checks period movements against
  their proposed components, **not** opening/closing Stripe balances or the
  correctness of your category mappings.
- Stripe can create balance transactions after payment success. Payments with
  no balance transaction yet are absent, not assumed to have zero fees. Rerun
  overlapping recent periods once Stripe has recorded them.

Financial reports are private. The application does not cache or save them;
protect any output you choose to redirect to a file.

## Credentials

`prepare-config`, `preview`, and `validate-payouts` use `STRIPE_SECRET_KEY`.
`validate-actual`, `validate-payouts`, and version 2/3 `preview` use the Actual
connection settings listed above.
Offline `validate` needs no credentials. Keep secrets out of YAML and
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
- `src/actual.ts`: Actual connection, account/category ID checks, and cleanup.
- `src/prepare-config.ts`: Stripe product discovery and YAML config generation.
- `src/dates.ts`: UTC date-range validation.
- `src/stripe.ts`: read-only Stripe retrieval and product resolution.
- `src/preview.ts`: allocation and per-currency reconciliation.
- `src/cli.ts`: commands, JSON output, and exit codes.
- `src/*.test.ts`, `src/test/`: synthetic unit and local HTTP integration tests.

The official Stripe and Actual SDKs are included. Future importing
must validate Actual IDs, implement persistent deduplication, resolve review
issues, and map payout transfers before it writes to a live budget. Fixture tests
do not establish that a live charity account reconciles; inspect a representative
historical period with your own read key first.
