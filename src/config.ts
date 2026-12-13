import { readFile } from 'node:fs/promises';
import { LineCounter, parseDocument } from 'yaml';
import { z } from 'zod';

const identifier = z.string().trim().min(1, 'Expected a nonempty identifier');

const configSchema = z.strictObject({
  version: z.literal(1),
  actual: z.strictObject({
    accountId: identifier,
    feesCategoryId: identifier,
  }),
  products: z
    .record(
      z.string().regex(/^prod_[A-Za-z0-9_]+$/, 'Expected a Stripe product ID'),
      identifier,
    )
    .refine(
      (products) => Object.keys(products).length > 0,
      'Expected at least one product mapping',
    ),
});

export type IntegrationConfig = z.infer<typeof configSchema>;

export function parseConfig(source: string): IntegrationConfig {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    lineCounter,
    prettyErrors: false,
    uniqueKeys: true,
  });
  const yamlError = document.errors[0];

  if (yamlError) {
    const position = lineCounter.linePos(yamlError.pos[0]);
    throw new Error(
      `Invalid YAML configuration at line ${position.line}, column ${position.col} (${yamlError.code}).`,
    );
  }

  const result = configSchema.safeParse(document.toJS());
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }

  return result.data;
}

export async function loadConfig(path: string): Promise<IntegrationConfig> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read configuration "${path}": ${detail}`, {
      cause: error,
    });
  }

  return parseConfig(source);
}
