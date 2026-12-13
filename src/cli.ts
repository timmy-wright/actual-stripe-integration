import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Stripe from 'stripe';
import { loadConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { prepareConfig } from './prepare-config.js';
import { buildPreview } from './preview.js';
import { collectMovements, createStripeClient } from './stripe.js';

const help = `Usage:
  actual-stripe-integration --help
  actual-stripe-integration prepare-config [--output config.yaml]
  actual-stripe-integration validate --config <path>
  actual-stripe-integration preview --config <path> --from YYYY-MM-DD --to YYYY-MM-DD

validate: Checks YAML mappings offline, without credentials.
prepare-config: Creates YAML from all Stripe products with placeholder Actual IDs.
preview: Reads Stripe using STRIPE_SECRET_KEY and prints a JSON report.
prepare-config and preview require STRIPE_SECRET_KEY.
Dates are UTC: --from is inclusive and --to is exclusive.
Exit codes: 0 = resolved, 1 = error, 2 = preview needs review.
No command connects to Actual or imports transactions.`;

function stripeClientFromEnvironment(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new Error(
      'Set STRIPE_SECRET_KEY to a Stripe key with read permissions.',
    );
  }
  return createStripeClient(secretKey);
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
        `Created "${output}" with ${count} product mappings. Replace all placeholder Actual IDs before use.`,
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

    if (positionals[0] === 'validate') {
      if (values.from !== undefined || values.to !== undefined) {
        throw new Error('Date options are only supported by preview.');
      }
      const config = await loadConfig(values.config);
      console.log(
        `Configuration valid: ${Object.keys(config.products).length} product mappings. Offline validation only; no connections or budget changes made.`,
      );
      return 0;
    }
    if (positionals[0] !== 'preview') {
      throw new Error('Unknown command. Use --help for usage.');
    }
    if (!values.from || !values.to) {
      throw new Error(
        'Preview requires --from and --to dates in YYYY-MM-DD format.',
      );
    }
    const range = parseDateRange(values.from, values.to);
    const config = await loadConfig(values.config);
    const movements = await collectMovements(
      stripeClientFromEnvironment(),
      range,
    );
    const report = buildPreview(movements, config, range);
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
