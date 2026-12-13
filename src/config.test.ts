import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getProductMappings, loadConfig, parseConfig } from './config.js';

const validConfig = `
version: 1
actual:
  accountId: stripe-account-id
  feesCategoryId: stripe-fees-category-id
products:
  prod_membership: membership-category-id
  prod_conference: conference-category-id
`;

const nameConfig = `
version: 2
actual:
  accountName: Stripe
  feesCategory:
    actual-group: Bank Charges
    actual-category-name: Stripe Fees
products:
  Membership:
    actual-group: Income
    actual-category-name: Membership
  Conference:
    actual-category-id: conference-category-id
`;

describe('configuration', () => {
  describe('version 3', () => {
    it('loads exact metadata alias lists with AND conditions', () => {
      const config = parseConfig(`
version: 3
actual:
  accountName: Stripe
  feesCategory:
    actual-category-id: fees
stripe:
  integrations:
    app:
      applicationId: ca_example
      events:
        - matchOn:
            - keys: [event_id, eventId]
              pattern: " Conference-* "
            - keys: [from_app]
              pattern: vendor
          actual-category-id: conference
`);
      if (config.version !== 3) throw new Error('Expected version 3');
      expect(config.stripe.integrations?.app?.events).toEqual([
        {
          matchOn: [
            { keys: ['event_id', 'eventId'], pattern: ' Conference-* ' },
            { keys: ['from_app'], pattern: 'vendor' },
          ],
          'actual-category-id': 'conference',
        },
      ]);
    });

    const source = `
version: 3
actual:
  accountName: Stripe
  feesCategory:
    actual-category-id: fees
stripe:
  products:
    Membership:
      actual-group: Income
      actual-category-name: Membership
  integrations:
    arbitrary-label:
      applicationId: ca_example
      events:
        - matchOn:
            - keys: [event_code]
              pattern: event-example
          actual-category-id: conference
`;
    it('loads nested Stripe products and generic application/metadata mappings', () => {
      expect(parseConfig(source)).toMatchObject({
        version: 3,
        stripe: {
          products: {
            Membership: {
              'actual-group': 'Income',
              'actual-category-name': 'Membership',
            },
          },
          integrations: {
            'arbitrary-label': {
              applicationId: 'ca_example',
              events: [
                {
                  matchOn: [{ keys: ['event_code'], pattern: 'event-example' }],
                  'actual-category-id': 'conference',
                },
              ],
            },
          },
        },
      });
    });

    it('supports integration-only configuration with arbitrary property-name labels and event IDs', () => {
      const input = source
        .replace(/ {2}products:[\s\S]*? {2}integrations:/, '  integrations:')
        .replace('arbitrary-label:', '__proto__:')
        .replace('pattern: event-example', 'pattern: __proto__');
      const config = parseConfig(input);
      if (config.version !== 3) throw new Error('Expected version 3');
      expect(Object.keys(config.stripe.integrations ?? {})).toEqual([
        '__proto__',
      ]);
      expect(
        config.stripe.integrations?.['__proto__']?.events.map(
          (event) => event.matchOn[0]?.pattern,
        ),
      ).toEqual(['__proto__']);
    });

    it('supports native product-only configuration', () => {
      expect(
        parseConfig(source.replace(/ {2}integrations:[\s\S]*/, '')),
      ).toMatchObject({ version: 3 });
    });

    it.each([
      [
        'missing metadata keys',
        source.replace(
          '            - keys: [event_code]\n              pattern:',
          '            - pattern:',
        ),
      ],
      ['empty metadata keys', source.replace('keys: [event_code]', 'keys: []')],
      [
        'empty match conditions',
        source.replace(
          /- matchOn:[\s\S]*?pattern: event-example/,
          '- matchOn: []',
        ),
      ],
      [
        'blank metadata key',
        source.replace('keys: [event_code]', 'keys: [" "]'),
      ],
      [
        'old metadata selector',
        source.replace(
          'applicationId: ca_example',
          'applicationId: ca_example\n      eventIdMetadataKey: event_code',
        ),
      ],
      [
        'old top-level event pattern',
        source.replace(
          /- matchOn:[\s\S]*?pattern: event-example/,
          '- pattern: event-example',
        ),
      ],
      [
        'blank application',
        source.replace('applicationId: ca_example', 'applicationId: " "'),
      ],
      [
        'blank event pattern',
        source.replace('pattern: event-example', 'pattern: " "'),
      ],
      [
        'empty event mappings',
        source.replace(/ {6}events:[\s\S]*/, '      events: []'),
      ],
      [
        'old event object format',
        source.replace(
          /- matchOn:[\s\S]*?pattern: event-example/,
          'event-example:',
        ),
      ],
      ['no mappings', source.replace(/stripe:[\s\S]*/, 'stripe: {}')],
      [
        'legacy root products',
        source.replace('stripe:\n  products:', 'products:'),
      ],
      [
        'unknown integration option',
        source.replace('applicationId:', 'application-id:'),
      ],
      [
        'invalid category selector',
        source.replace(
          '          actual-category-id: conference',
          '          actual-category-name: Conference',
        ),
      ],
    ])('rejects %s', (_label, input) => {
      expect(() => parseConfig(input)).toThrow(/configuration/i);
    });

    it('rejects overlapping rules regardless of their descriptive labels', () => {
      const input = source
        .replace('keys: [event_code]', 'keys: [event_code, eventCode]')
        .replace(
          '              pattern: event-example',
          '              pattern: event-example\n            - keys: [from_app, fromApp]\n              pattern: vendor',
        );
      expect(() =>
        parseConfig(`${input}    another-label:
      applicationId: ca_example
      events:
        - matchOn:
            - keys: [fromApp, from_app]
              pattern: vendor
            - keys: [eventCode, event_code]
              pattern: event-example
          actual-category-id: other-category
`),
      ).toThrow(/overlap|ambiguous/i);
    });

    it('preserves pattern order including numeric-looking event identifiers', () => {
      const config = parseConfig(
        source.replace(
          '        - matchOn:\n            - keys: [event_code]\n              pattern: event-example\n          actual-category-id: conference',
          `        - matchOn:
            - keys: [event_code]
              pattern: "20"
          actual-category-id: first
        - matchOn:
            - keys: [event_code]
              pattern: "3"
          actual-category-id: second
        - matchOn:
            - keys: [event_code]
              pattern: "*"
          actual-category-id: fallback`,
        ),
      );
      if (config.version !== 3) throw new Error('Expected version 3');
      expect(config.stripe.integrations?.['arbitrary-label']?.events).toEqual([
        {
          matchOn: [{ keys: ['event_code'], pattern: '20' }],
          'actual-category-id': 'first',
        },
        {
          matchOn: [{ keys: ['event_code'], pattern: '3' }],
          'actual-category-id': 'second',
        },
        {
          matchOn: [{ keys: ['event_code'], pattern: '*' }],
          'actual-category-id': 'fallback',
        },
      ]);
    });
  });

  it('loads product mappings and trims identifiers', () => {
    expect(
      parseConfig(validConfig.replace('stripe-account-id', '"  account-id  "')),
    ).toEqual({
      version: 1,
      actual: {
        accountId: 'account-id',
        feesCategoryId: 'stripe-fees-category-id',
      },
      products: {
        prod_membership: 'membership-category-id',
        prod_conference: 'conference-category-id',
      },
    });
  });

  it.each([
    ['unsupported version', validConfig.replace('version: 1', 'version: 99')],
    [
      'missing account',
      validConfig.replace('  accountId: stripe-account-id', ''),
    ],
    ['wrong identifier type', validConfig.replace('stripe-account-id', '123')],
    ['blank identifier', validConfig.replace('stripe-account-id', '"  "')],
    ['blank category', validConfig.replace('membership-category-id', '""')],
    ['empty mapping', validConfig.replace(/products:[\s\S]*/, 'products: {}')],
    [
      'invalid product ID',
      validConfig.replace('prod_membership', 'membership'),
    ],
    ['unknown top-level field', `${validConfig}\nsecret: not-a-real-secret`],
    [
      'unknown account field',
      validConfig.replace('actual:', 'actual:\n  typo: value'),
    ],
    ['null document', 'null'],
    ['empty document', ''],
  ])('rejects %s', (_name, source) => {
    expect(() => parseConfig(source)).toThrow(/configuration/i);
  });

  describe('name-based configuration', () => {
    it('preserves product names that match JavaScript object properties', () => {
      const config = parseConfig(
        nameConfig.replace('  Membership:', '  __proto__:'),
      );
      expect(Object.keys(getProductMappings(config))).toEqual([
        '__proto__',
        'Conference',
      ]);
      expect(getProductMappings(config)['__proto__']).toEqual({
        'actual-group': 'Income',
        'actual-category-name': 'Membership',
      });
    });

    it('accepts product names with qualified category names or category IDs', () => {
      expect(parseConfig(nameConfig)).toEqual({
        version: 2,
        actual: {
          accountName: 'Stripe',
          feesCategory: {
            'actual-group': 'Bank Charges',
            'actual-category-name': 'Stripe Fees',
          },
        },
        products: {
          Membership: {
            'actual-group': 'Income',
            'actual-category-name': 'Membership',
          },
          Conference: { 'actual-category-id': 'conference-category-id' },
        },
      });
    });

    it('allows an explicit category ID alongside group and category names', () => {
      expect(
        getProductMappings(
          parseConfig(
            nameConfig.replace(
              'actual-category-name: Membership',
              'actual-category-name: Membership\n    actual-category-id: membership-category-id',
            ),
          ),
        ).Membership,
      ).toEqual({
        'actual-group': 'Income',
        'actual-category-name': 'Membership',
        'actual-category-id': 'membership-category-id',
      });
    });

    it.each([
      [
        'blank account name',
        nameConfig.replace('accountName: Stripe', 'accountName: "  "'),
      ],
      ['blank product name', nameConfig.replace('  Membership:', '  "":')],
      ['missing group', nameConfig.replace('    actual-group: Income\n', '')],
      [
        'missing category name',
        nameConfig.replace('    actual-category-name: Membership\n', ''),
      ],
      [
        'blank category ID',
        nameConfig.replace(
          'actual-category-id: conference-category-id',
          'actual-category-id: ""',
        ),
      ],
      [
        'plain category string',
        nameConfig.replace(
          '  Membership:\n    actual-group: Income\n    actual-category-name: Membership',
          '  Membership: Membership',
        ),
      ],
      [
        'unknown category field',
        nameConfig.replace(
          'actual-category-id: conference-category-id',
          'category-id: conference-category-id',
        ),
      ],
      [
        'empty products',
        nameConfig.replace(/products:[\s\S]*/, 'products: {}'),
      ],
    ])('rejects %s', (_name, source) => {
      expect(() => parseConfig(source)).toThrow(/configuration/i);
    });

    it('rejects duplicate Stripe product-name keys', () => {
      expect(() =>
        parseConfig(
          `${nameConfig}  Membership:\n    actual-category-id: another-id\n`,
        ),
      ).toThrow(/YAML/);
    });
  });

  it('rejects malformed YAML without exposing source values', () => {
    expect(() => parseConfig('password: [do-not-print-this')).toThrow(/YAML/);
    expect(() => parseConfig('password: [do-not-print-this')).not.toThrow(
      /do-not-print-this/,
    );
  });

  it('rejects duplicate product keys rather than silently replacing a category', () => {
    const source = `${validConfig}  prod_membership: other-category-id\n`;
    expect(() => parseConfig(source)).toThrow(/YAML/);
  });

  it('includes the path when a configuration file cannot be read', async () => {
    const path = fileURLToPath(
      new URL('../missing-config-for-test.yaml', import.meta.url),
    );
    await expect(loadConfig(path)).rejects.toThrow(path);
  });

  it('loads the shipped example without credentials', async () => {
    const path = fileURLToPath(
      new URL('../config.example.yaml', import.meta.url),
    );
    const config = await loadConfig(path);
    expect(config.version).toBe(3);
    expect(getProductMappings(config)).toEqual({
      Membership: {
        'actual-group': 'Income',
        'actual-category-name': 'Membership',
      },
      Conference: {
        'actual-group': 'Income',
        'actual-category-name': 'Conference',
      },
    });
    expect(parseConfig(await readFile(path, 'utf8'))).toEqual(config);
  });
});
