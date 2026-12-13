import { readFile } from 'node:fs/promises';
import { LineCounter, parseDocument } from 'yaml';
import { z } from 'zod';

const identifier = z.string().trim().min(1, 'Expected a nonempty identifier');

const idConfigSchema = z.strictObject({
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

const name = z
  .string()
  .refine((value) => value.trim().length > 0, 'Expected a nonempty name');
const categoryReference = z
  .strictObject({
    'actual-group': name.optional(),
    'actual-category-name': name.optional(),
    'actual-category-id': identifier.optional(),
  })
  .refine(
    (value) =>
      value['actual-category-id'] !== undefined ||
      (value['actual-group'] !== undefined &&
        value['actual-category-name'] !== undefined),
    'Specify actual-category-id or both actual-group and actual-category-name.',
  );
const nameConfigSchema = z.strictObject({
  version: z.literal(2),
  actual: z.strictObject({
    accountName: name,
    feesCategory: categoryReference,
  }),
  // Map validation preserves product names such as "__proto__".
  products: z
    .preprocess(
      (value) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? new Map(Object.entries(value))
          : value,
      z
        .map(name, categoryReference)
        .min(1, 'Expected at least one product mapping'),
    )
    .transform((products) => Object.fromEntries(products)),
});
const configSchema = z.discriminatedUnion('version', [
  idConfigSchema,
  nameConfigSchema,
]);

export type IdConfig = z.infer<typeof idConfigSchema>;
export type NameConfig = z.infer<typeof nameConfigSchema>;
export type CategoryReference = z.infer<typeof categoryReference>;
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
