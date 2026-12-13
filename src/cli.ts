import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Stripe from 'stripe';
import {
  type ActualValidationResult,
  type ResolvedActualConfig,
  readActualConnection,
  readActualPayoutData,
  validateActual,
} from './actual.js';
import {
  type IntegrationConfig,
  type ResolvedConfig,
  getProductMappings,
  loadConfig,
} from './config.js';
import { parseDateRange } from './dates.js';
import { formatHumanPayoutReport } from './human-output.js';
import {
  assertInteractiveTerminal,
  createFixPrompter,
  formatFixSummary,
} from './fix-prompts.js';
import { runPayoutFixes } from './fixes.js';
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
  actual-stripe-integration validate-payouts --config <path> --currency <code> --from YYYY-MM-DD --to YYYY-MM-DD [--date-tolerance-days 3] [--human-output] [--fix]

validate: Checks YAML mappings offline, without credentials.
validate-actual: Resolves account/category names or IDs against the Actual budget.
prepare-config: Creates YAML keyed by Stripe product names with placeholder Actual names.
preview: Reads Stripe and prints a JSON report; versions 2 and 3 also resolve Actual names.
validate-payouts: Checks bank deposits and category splits against Stripe payouts, using the configured Actual account.
prepare-config, preview, and validate-payouts require STRIPE_SECRET_KEY.
Dates are UTC: --from is inclusive and --to is exclusive.
validate-actual, validate-payouts, and version 2/3 preview require ACTUAL_SERVER_URL, ACTUAL_PASSWORD, and ACTUAL_SYNC_ID.
validate-payouts selects by payout arrival date and requires a two-decimal budget currency (such as NZD).
--human-output prints readable payout validation messages instead of JSON; exit codes are unchanged.
--fix offers confirmed category, split-amount, and split-structure repairs (default no); deposit totals stay unchanged.
Fixes require payout-ID or bank-reference matches. Without --fix, validation is read-only.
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

async function resolveStripeMapping(
  stripe: Stripe,
  config: ResolvedActualConfig,
): Promise<ResolvedConfig> {
  if (config.version === 1) return config;
  return resolveStripeProducts(
    config,
    Object.keys(config.products).length > 0
      ? await listStripeProducts(stripe)
      : [],
  );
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
        'human-output': { type: 'boolean' },
        fix: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: true,
      tokens: true,
    });

    const options = tokens.filter((token) => token.kind === 'option');
    if (new Set(options.map((token) => token.name)).size !== options.length) {
      throw new Error('Options must not be repeated. Use --help for usage.');
    }
    if (values.fix !== undefined && positionals[0] !== 'validate-payouts') {
      throw new Error('--fix is only supported by validate-payouts.');
    }
    if (values.fix) assertInteractiveTerminal();
    if (
      values['human-output'] !== undefined &&
      positionals[0] !== 'validate-payouts'
    ) {
      throw new Error('--human-output is only supported by validate-payouts.');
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
      let mappings = `${Object.keys(getProductMappings(config)).length} product mappings`;
      if (config.version === 3) {
        const events = Object.values(config.stripe.integrations ?? {}).reduce(
          (count, rule) => count + rule.events.length,
          0,
        );
        mappings += `, ${events} integration event mappings`;
      }
      console.log(
        `Configuration valid: ${mappings}. Offline validation only; no connections or budget changes made.`,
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
      const resolved = await resolveStripeMapping(stripe, actual.config);
      const batches = await collectPayouts(
        stripe,
        range,
        settings.currency,
        resolved.integrations,
      );
      if (values.fix) {
        const prompter = createFixPrompter();
        try {
          const result = await runPayoutFixes({
            config,
            connection,
            referenceConfig: actual.config,
            context: {
              batches,
              config: resolved,
              range,
              currency: settings.currency,
              dateToleranceDays: settings.dateToleranceDays,
            },
            confirm: prompter.confirm,
            progress: prompter.progress,
          });
          console.log(
            values['human-output']
              ? `${formatFixSummary(result.fixes)}\n${formatHumanPayoutReport(result.report, batches)}`
              : JSON.stringify(
                  { ...result.report, fixes: result.fixes },
                  null,
                  2,
                ),
          );
          return result.report.needsReview || result.fixes.cancelled ? 2 : 0;
        } finally {
          prompter.close();
        }
      }
      const report = buildPayoutReport(
        batches,
        actual,
        resolved,
        range,
        settings.currency,
        settings.dateToleranceDays,
      );
      console.log(
        values['human-output']
          ? formatHumanPayoutReport(report, batches)
          : JSON.stringify(report, null, 2),
      );
      return report.needsReview ? 2 : 0;
    }
    const stripe = stripeClientFromEnvironment();
    const actual =
      config.version !== 1 ? await resolveActualMapping(config) : config;
    const resolved = await resolveStripeMapping(stripe, actual);
    const movements = await collectMovements(
      stripe,
      range,
      resolved.integrations,
    );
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
