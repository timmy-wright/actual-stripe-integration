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
    ['unsupported version', validConfig.replace('version: 1', 'version: 2')],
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
    expect(config.products).toEqual({
      prod_membership: 'membership-category-id',
      prod_conference: 'conference-category-id',
    });
    expect(parseConfig(await readFile(path, 'utf8'))).toEqual(config);
  });
});
