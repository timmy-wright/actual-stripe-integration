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
const matchCondition = z.strictObject({
  keys: z.array(name).min(1, 'Expected at least one metadata key'),
  pattern: name,
});
const eventMapping = categoryReference.safeExtend({
  matchOn: z
    .array(matchCondition)
    .min(1, 'Expected at least one match condition'),
});
function namedRecord<T extends z.ZodType>(value: T) {
  // Map validation preserves names such as "__proto__".
  return z
    .preprocess(
      (input) =>
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? new Map(Object.entries(input))
          : input,
      z.map(name, value),
    )
    .transform((entries) => Object.fromEntries(entries));
}
const namedCategories = namedRecord(categoryReference);
const namedActual = z.strictObject({
  accountName: name,
  feesCategory: categoryReference,
});
const nameConfigSchema = z.strictObject({
  version: z.literal(2),
  actual: namedActual,
  products: namedCategories.refine(
    (products) => Object.keys(products).length > 0,
    'Expected at least one product mapping',
  ),
});
const integrationRule = z.strictObject({
  applicationId: identifier,
  events: z.array(eventMapping).min(1, 'Expected at least one event mapping'),
});
const version3Schema = z
  .strictObject({
    version: z.literal(3),
    actual: namedActual,
    stripe: z
      .strictObject({
        products: namedCategories.optional(),
        integrations: namedRecord(integrationRule).optional(),
      })
      .refine(
        (stripe) =>
          Object.keys(stripe.products ?? {}).length > 0 ||
          Object.keys(stripe.integrations ?? {}).length > 0,
        'Expected at least one product or integration event mapping',
      ),
  })
  .superRefine((config, context) => {
    const seen = new Map<string, string>();
    for (const [label, rule] of Object.entries(
      config.stripe.integrations ?? {},
    )) {
      for (const [index, event] of rule.events.entries()) {
        const key = JSON.stringify([
          rule.applicationId,
          event.matchOn
            .map((condition) =>
              JSON.stringify([
                [...new Set(condition.keys)].sort(),
                condition.pattern,
              ]),
            )
            .sort(),
        ]);
        if (seen.has(key) && seen.get(key) !== label)
          context.addIssue({
            code: 'custom',
            path: ['stripe', 'integrations', label, 'events', index, 'matchOn'],
            message:
              'Integration event mappings overlap; labels must not affect matching.',
          });
        seen.set(key, label);
      }
    }
  });
const configSchema = z.discriminatedUnion('version', [
  idConfigSchema,
  nameConfigSchema,
  version3Schema,
]);

export type IdConfig = z.infer<typeof idConfigSchema>;
export type NameConfig = z.infer<typeof nameConfigSchema>;
export type Version3Config = z.infer<typeof version3Schema>;
export type CategoryReference = z.infer<typeof categoryReference>;
export type IntegrationRule = z.infer<typeof integrationRule>;
export type MatchCondition = z.infer<typeof matchCondition>;
export type IntegrationConfig = z.infer<typeof configSchema>;
export type ResolvedIntegrationRules = Record<
  string,
  {
    applicationId: string;
    events: { matchOn: MatchCondition[]; categoryId: string }[];
  }
>;
export type ResolvedConfig = IdConfig & {
  integrations?: ResolvedIntegrationRules;
};

export function getProductMappings(config: IntegrationConfig) {
  return config.version === 3
    ? (config.stripe.products ?? {})
    : config.products;
}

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
