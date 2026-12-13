import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Stripe from 'stripe';
import { loadConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { buildPreview } from './preview.js';
import { collectMovements, createStripeClient } from './stripe.js';

const help = `Usage:
  actual-stripe-integration --help
  actual-stripe-integration validate --config <path>
  actual-stripe-integration preview --config <path> --from YYYY-MM-DD --to YYYY-MM-DD

validate: Checks YAML mappings offline, without credentials.
preview: Reads Stripe using STRIPE_SECRET_KEY and prints a JSON report.
Dates are UTC: --from is inclusive and --to is exclusive.
Exit codes: 0 = resolved, 1 = error, 2 = preview needs review.
Neither command connects to Actual or imports transactions.`;

export async function runCli(args: string[]): Promise<number> {
  try {
    const { values, positionals, tokens } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string', short: 'c' },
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
      values.from === undefined &&
      values.to === undefined
    ) {
      console.log(help);
      return 0;
    }

    if (values.help || positionals.length !== 1 || !values.config?.trim()) {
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
    const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
    if (!secretKey) {
      throw new Error(
        'Set STRIPE_SECRET_KEY to a Stripe key with read permissions.',
      );
    }
    const movements = await collectMovements(
      createStripeClient(secretKey),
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
