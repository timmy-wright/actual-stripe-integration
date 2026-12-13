import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';

const help = `Usage:
  actual-stripe-integration --help
  actual-stripe-integration validate --config <path>

Validates YAML product-to-category mappings offline.
This scaffold does not connect to Stripe or Actual, or import transactions.`;

export async function runCli(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string', short: 'c' },
      },
      strict: true,
      allowPositionals: true,
    });

    if (
      values.help &&
      positionals.length === 0 &&
      values.config === undefined
    ) {
      console.log(help);
      return 0;
    }

    if (
      values.help ||
      positionals.length !== 1 ||
      positionals[0] !== 'validate' ||
      !values.config?.trim()
    ) {
      throw new Error(
        'Expected: validate --config <path>. Use --help for usage.',
      );
    }

    const config = await loadConfig(values.config);
    console.log(
      `Configuration valid: ${Object.keys(config.products).length} product mappings. Offline validation only; no connections or budget changes made.`,
    );
    return 0;
  } catch (error) {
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
