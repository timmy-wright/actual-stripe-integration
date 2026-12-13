import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, parseConfig } from './config.js';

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
      expect(Object.keys(config.products)).toEqual(['__proto__', 'Conference']);
      expect(config.products['__proto__']).toEqual({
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
        parseConfig(
          nameConfig.replace(
            'actual-category-name: Membership',
            'actual-category-name: Membership\n    actual-category-id: membership-category-id',
          ),
        ).products.Membership,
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
    expect(config.version).toBe(2);
    expect(config.products).toEqual({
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
