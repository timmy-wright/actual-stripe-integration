import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Stripe from 'stripe';
import {
  type ActualValidationResult,
  readActualConnection,
  readActualPayoutData,
  validateActual,
} from './actual.js';
import { type IntegrationConfig, loadConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { prepareConfig } from './prepare-config.js';
import { buildPreview } from './preview.js';
import {
  buildPayoutReport,
  collectPayouts,
  payoutSearchRange,
  readPayoutOptions,
} from './payouts.js';
import {
  collectMovements,
  createStripeClient,
  listStripeProducts,
  resolveStripeProducts,
} from './stripe.js';

const help = `Usage:
  actual-stripe-integration --help
  actual-stripe-integration prepare-config [--output config.yaml]
  actual-stripe-integration validate --config <path>
  actual-stripe-integration validate-actual --config <path>
  actual-stripe-integration preview --config <path> --from YYYY-MM-DD --to YYYY-MM-DD
  actual-stripe-integration validate-payouts --config <path> --currency <code> --from YYYY-MM-DD --to YYYY-MM-DD [--date-tolerance-days 3]

validate: Checks YAML mappings offline, without credentials.
validate-actual: Resolves account/category names or IDs against the Actual budget.
prepare-config: Creates YAML keyed by Stripe product names with placeholder Actual names.
preview: Reads Stripe and prints a JSON report; version 2 also resolves Actual names.
validate-payouts: Checks bank deposits and category splits against Stripe payouts, using the configured Actual account.
prepare-config, preview, and validate-payouts require STRIPE_SECRET_KEY.
Dates are UTC: --from is inclusive and --to is exclusive.
validate-actual, validate-payouts, and version 2 preview require ACTUAL_SERVER_URL, ACTUAL_PASSWORD, and ACTUAL_SYNC_ID.
validate-payouts selects by payout arrival date and requires a two-decimal budget currency (such as NZD).
Encrypted budgets also require ACTUAL_ENCRYPTION_PASSWORD.
Exit codes: 0 = success, 1 = error, 2 = report needs review.
No command imports transactions. Version 1 preview does not connect to Actual.`;

function stripeClientFromEnvironment(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new Error(
      'Set STRIPE_SECRET_KEY to a Stripe key with read permissions.',
    );
  }
  return createStripeClient(secretKey);
}

async function resolveActualMapping(config: IntegrationConfig) {
  const result = await validateActual(config, readActualConnection());
  assertActualValid(result);
  return result.config;
}

function assertActualValid(
  result: ActualValidationResult,
): asserts result is Extract<ActualValidationResult, { valid: true }> {
  if (!result.valid) {
    throw new Error(
      `Actual configuration invalid:\n${result.issues
        .map(
          (issue) =>
            `${issue.path}: ${issue.kind} ${JSON.stringify(issue.value)} ${issue.reason === 'ambiguous' ? 'is ambiguous' : 'not found'}.`,
        )
        .join('\n')}`,
    );
  }
}

export async function runCli(args: string[]): Promise<number> {
  try {
    const { values, positionals, tokens } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string', short: 'c' },
        output: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        currency: { type: 'string' },
        'date-tolerance-days': { type: 'string' },
      },
      strict: true,
      allowPositionals: true,
      tokens: true,
    });

    const options = tokens.filter((token) => token.kind === 'option');
    if (new Set(options.map((token) => token.name)).size !== options.length) {
      throw new Error('Options must not be repeated. Use --help for usage.');
    }
    if (
      positionals[0] !== 'validate-payouts' &&
      (values.currency !== undefined ||
        values['date-tolerance-days'] !== undefined)
    ) {
      throw new Error(
        '--currency and --date-tolerance-days are only supported by validate-payouts.',
      );
    }

    if (
      values.help &&
      positionals.length === 0 &&
      values.config === undefined &&
      values.output === undefined &&
      values.from === undefined &&
      values.to === undefined
    ) {
      console.log(help);
      return 0;
    }

    if (values.help || positionals.length !== 1) {
      throw new Error('Expected one command. Use --help for usage.');
    }

    if (positionals[0] === 'prepare-config') {
      if (
        values.config !== undefined ||
        values.from !== undefined ||
        values.to !== undefined ||
        (values.output !== undefined && !values.output.trim())
      ) {
        throw new Error('Expected: prepare-config [--output <path>].');
      }
      const output = values.output ?? 'config.yaml';
      const count = await prepareConfig(stripeClientFromEnvironment(), output);
      console.log(
        `Created "${output}" with ${count} product mappings. Replace all placeholder Actual names before use.`,
      );
      return 0;
    }

    if (values.output !== undefined) {
      throw new Error('--output is only supported by prepare-config.');
    }
    if (!values.config?.trim()) {
      throw new Error(
        'Expected a command and --config <path>. Use --help for usage.',
      );
    }

    if (positionals[0] === 'validate' || positionals[0] === 'validate-actual') {
      if (values.from !== undefined || values.to !== undefined) {
        throw new Error(
          'Date options are only supported by preview and validate-payouts.',
        );
      }
      const config = await loadConfig(values.config);
      if (positionals[0] === 'validate-actual') {
        await resolveActualMapping(config);
        console.log(
          'Actual configuration valid: the account and all mapped categories exist. No transactions imported.',
        );
        return 0;
      }
      console.log(
        `Configuration valid: ${Object.keys(config.products).length} product mappings. Offline validation only; no connections or budget changes made.`,
      );
      return 0;
    }
    if (positionals[0] !== 'preview' && positionals[0] !== 'validate-payouts') {
      throw new Error('Unknown command. Use --help for usage.');
    }
    if (!values.from || !values.to) {
      throw new Error(
        `${positionals[0]} requires --from and --to dates in YYYY-MM-DD format.`,
      );
    }
    const range = parseDateRange(values.from, values.to);
    const config = await loadConfig(values.config);
    if (positionals[0] === 'validate-payouts') {
      const settings = readPayoutOptions(
        values.currency,
        values['date-tolerance-days'],
      );
      const searchRange = payoutSearchRange(range, settings.dateToleranceDays);
      const connection = readActualConnection();
      const stripe = stripeClientFromEnvironment();
      const actual = await readActualPayoutData(
        config,
        connection,
        searchRange,
      );
      assertActualValid(actual);
      const resolved =
        actual.config.version === 2
          ? resolveStripeProducts(
              actual.config,
              await listStripeProducts(stripe),
            )
          : actual.config;
      const batches = await collectPayouts(stripe, range, settings.currency);
      const report = buildPayoutReport(
        batches,
        actual,
        resolved,
        range,
        settings.currency,
        settings.dateToleranceDays,
      );
      console.log(JSON.stringify(report, null, 2));
      return report.needsReview ? 2 : 0;
    }
    const stripe = stripeClientFromEnvironment();
    const actual =
      config.version === 2 ? await resolveActualMapping(config) : config;
    const resolved =
      actual.version === 2
        ? resolveStripeProducts(actual, await listStripeProducts(stripe))
        : actual;
    const movements = await collectMovements(stripe, range);
    const report = buildPreview(movements, resolved, range);
    console.log(JSON.stringify(report, null, 2));
    return report.needsReview ? 2 : 0;
  } catch (error) {
    if (error instanceof Stripe.errors.StripeError) {
      console.error(
        `Error: Stripe request failed (${error.type}, HTTP ${error.statusCode ?? 'unavailable'}${error.requestId ? `, request ${error.requestId}` : ''}). Check credentials, read permissions, and connectivity.`,
      );
      return 1;
    }
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await runCli(process.argv.slice(2));
}
