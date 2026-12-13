import assert from 'node:assert/strict';
import { access, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readActualConnection, validateActual } from './actual.js';
import { runCli } from './cli.js';
import { type IdConfig, type NameConfig } from './config.js';
import * as stripeAdapter from './stripe.js';
import {
  balance,
  chargeFixture,
  checkoutLine,
  createStripeFixture,
  page,
} from './test/stripe-fixture.js';

type ActualSdk = typeof import('@actual-app/api');
const sdk = vi.hoisted(() => ({
  init: vi.fn<(options: Parameters<ActualSdk['init']>[0]) => Promise<void>>(),
  downloadBudget: vi.fn<ActualSdk['downloadBudget']>(),
  getAccounts: vi.fn<ActualSdk['getAccounts']>(),
  getCategories: vi.fn<ActualSdk['getCategories']>(),
  getCategoryGroups: vi.fn<ActualSdk['getCategoryGroups']>(),
  shutdown: vi.fn<ActualSdk['shutdown']>(),
}));
vi.mock('@actual-app/api', () => sdk);

const configPath = fileURLToPath(
  new URL('./test/config-v1.yaml', import.meta.url),
);
const namedConfigPath = fileURLToPath(
  new URL('./test/config-v2.yaml', import.meta.url),
);
const args = ['validate-actual', '--config', configPath];
const connection = {
  serverURL: 'https://actual.example.test',
  password: 'synthetic-server-password',
  syncId: 'synthetic-sync-id',
};
let config: IdConfig;
let directory: string | undefined;
let stdout: string[];
let stderr: string[];

beforeEach(() => {
  config = {
    version: 1,
    actual: {
      accountId: 'stripe-account-id',
      feesCategoryId: 'stripe-fees-category-id',
    },
    products: {
      prod_membership: 'membership-category-id',
      prod_conference: 'conference-category-id',
    },
  };
  directory = undefined;
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((message: string) =>
    stdout.push(message),
  );
  vi.spyOn(console, 'error').mockImplementation((message: string) =>
    stderr.push(message),
  );
  vi.stubEnv('ACTUAL_SERVER_URL', connection.serverURL);
  vi.stubEnv('ACTUAL_PASSWORD', connection.password);
  vi.stubEnv('ACTUAL_SYNC_ID', connection.syncId);
  vi.stubEnv('ACTUAL_ENCRYPTION_PASSWORD', '');
  vi.stubEnv('STRIPE_SECRET_KEY', '');
  sdk.init.mockImplementation(async (options) => {
    assert.ok(options?.dataDir);
    directory = options.dataDir;
    await writeFile(
      join(directory, 'synthetic-budget'),
      'private fixture data',
    );
  });
  sdk.downloadBudget.mockResolvedValue(undefined);
  sdk.getAccounts.mockResolvedValue([
    {
      id: 'stripe-account-id',
      name: 'Stripe',
      closed: true,
      offbudget: false,
      balance_current: null,
      account_group_id: null,
    },
  ]);
  sdk.getCategories.mockResolvedValue([
    {
      id: 'stripe-fees-category-id',
      name: 'Stripe Fees',
      group_id: 'expenses',
      hidden: false,
      is_income: false,
    },
    {
      id: 'membership-category-id',
      name: 'Membership',
      group_id: 'income',
      hidden: false,
      is_income: true,
    },
    {
      id: 'conference-category-id',
      name: 'Conference',
      group_id: 'income',
      hidden: true,
      is_income: true,
    },
  ]);
  sdk.getCategoryGroups.mockResolvedValue([
    { id: 'expenses', name: 'Bank Charges', hidden: false, is_income: false },
    { id: 'income', name: 'Income', hidden: false, is_income: true },
  ]);
  sdk.shutdown.mockResolvedValue(undefined);
});

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Actual credentials', () => {
  it('normalizes the URL and Sync ID without changing passwords', () => {
    expect(
      readActualConnection({
        ACTUAL_SERVER_URL: ' https://actual.example.test/budget/ ',
        ACTUAL_SYNC_ID: ' sync-id ',
        ACTUAL_PASSWORD: ' password with spaces ',
        ACTUAL_ENCRYPTION_PASSWORD: ' encryption password ',
      }),
    ).toEqual({
      serverURL: 'https://actual.example.test/budget/',
      syncId: 'sync-id',
      password: ' password with spaces ',
      encryptionPassword: ' encryption password ',
    });
  });

  it.each(['ACTUAL_SERVER_URL', 'ACTUAL_PASSWORD', 'ACTUAL_SYNC_ID'])(
    'requires %s before starting the SDK',
    async (name) => {
      vi.stubEnv(name, '');
      expect(await runCli(args)).toBe(1);
      expect(stderr.join(' ')).toContain(name);
      expect(sdk.init).not.toHaveBeenCalled();
      expect(stdout).toEqual([]);
    },
  );

  it.each([
    'not a URL',
    'file:///tmp/budget',
    'https://user:do-not-print@example.test',
    'https://example.test?password=do-not-print',
  ])('rejects unsafe or invalid URLs without exposing their values', (url) => {
    const read = () =>
      readActualConnection({
        ...process.env,
        ACTUAL_SERVER_URL: url,
      });
    expect(read).toThrow(/ACTUAL_SERVER_URL/);
    expect(read).not.toThrow(/do-not-print/);
  });
});

describe('Actual reference validation', () => {
  it('checks one budget, accepts existing closed accounts and hidden categories, and removes its local copy', async () => {
    expect(await validateActual(config, connection)).toEqual({
      valid: true,
      config,
      issues: [],
    });
    expect(sdk.init).toHaveBeenCalledWith(
      expect.objectContaining({
        serverURL: connection.serverURL,
        password: connection.password,
        verbose: false,
      }),
    );
    expect(sdk.downloadBudget).toHaveBeenCalledWith('synthetic-sync-id', {});
    expect(sdk.getCategories).toHaveBeenCalledWith();
    expect(sdk.shutdown).toHaveBeenCalledOnce();
    assert.ok(directory);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns every missing reference with its config location, including repeated category mappings', async () => {
    sdk.getAccounts.mockResolvedValue([]);
    sdk.getCategories.mockResolvedValue([]);
    config.products.prod_extra = 'membership-category-id';
    expect((await validateActual(config, connection)).issues).toEqual([
      {
        path: 'actual.accountId',
        kind: 'account',
        value: 'stripe-account-id',
        reason: 'not-found',
      },
      {
        path: 'actual.feesCategoryId',
        kind: 'category',
        value: 'stripe-fees-category-id',
        reason: 'not-found',
      },
      {
        path: 'products.prod_membership',
        kind: 'category',
        value: 'membership-category-id',
        reason: 'not-found',
      },
      {
        path: 'products.prod_conference',
        kind: 'category',
        value: 'conference-category-id',
        reason: 'not-found',
      },
      {
        path: 'products.prod_extra',
        kind: 'category',
        value: 'membership-category-id',
        reason: 'not-found',
      },
    ]);
  });

  function namedConfig(): NameConfig {
    return {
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
        Conference: {
          'actual-group': 'Income',
          'actual-category-name': 'Conference',
        },
      },
    };
  }

  describe('Actual name resolution', () => {
    it('resolves group-qualified names to IDs without confusing categories in different groups', async () => {
      sdk.getCategories.mockResolvedValue([
        ...(await sdk.getCategories()),
        {
          id: 'other-membership',
          name: 'Membership',
          group_id: 'expenses',
          hidden: false,
          is_income: false,
        },
      ]);
      expect(await validateActual(namedConfig(), connection)).toEqual({
        valid: true,
        config: {
          version: 2,
          actual: {
            accountId: 'stripe-account-id',
            feesCategoryId: 'stripe-fees-category-id',
          },
          products: {
            Membership: 'membership-category-id',
            Conference: 'conference-category-id',
          },
        },
        issues: [],
      });
    });

    it('gives category IDs precedence over name fields', async () => {
      const source = namedConfig();
      source.products.Membership = {
        'actual-category-id': 'membership-category-id',
        'actual-group': 'Ignored group',
        'actual-category-name': 'Ignored name',
      };
      const result = await validateActual(source, connection);
      assert.ok(result.valid);
      expect(result.config.products.Membership).toBe('membership-category-id');
    });

    it('does not fall back to names when an explicit category ID is missing', async () => {
      const source = namedConfig();
      source.products.Membership = {
        'actual-category-id': 'missing-id',
        'actual-group': 'Income',
        'actual-category-name': 'Membership',
      };
      expect((await validateActual(source, connection)).issues).toEqual([
        {
          path: 'products["Membership"].actual-category-id',
          kind: 'category',
          value: 'missing-id',
          reason: 'not-found',
        },
      ]);
    });

    it('reports all missing names and matches case exactly', async () => {
      const source = namedConfig();
      source.actual.accountName = 'stripe';
      source.products.Membership = {
        'actual-group': 'Missing group',
        'actual-category-name': 'Membership',
      };
      source.products.Conference = {
        'actual-group': 'Income',
        'actual-category-name': 'conference',
      };
      expect((await validateActual(source, connection)).issues).toEqual([
        {
          path: 'actual.accountName',
          kind: 'account',
          value: 'stripe',
          reason: 'not-found',
        },
        {
          path: 'products["Membership"].actual-group',
          kind: 'category group',
          value: 'Missing group',
          reason: 'not-found',
        },
        {
          path: 'products["Conference"].actual-category-name',
          kind: 'category',
          value: 'conference',
          reason: 'not-found',
        },
      ]);
    });

    it('rejects duplicate account names', async () => {
      const [account] = await sdk.getAccounts();
      assert.ok(account);
      sdk.getAccounts.mockResolvedValue([
        account,
        { ...account, id: 'another-account' },
      ]);
      expect((await validateActual(namedConfig(), connection)).issues).toEqual([
        {
          path: 'actual.accountName',
          kind: 'account',
          value: 'Stripe',
          reason: 'ambiguous',
        },
      ]);
    });

    it('rejects duplicate group names instead of choosing one', async () => {
      sdk.getCategoryGroups.mockResolvedValue([
        ...(await sdk.getCategoryGroups()),
        {
          id: 'another-income',
          name: 'Income',
          hidden: false,
          is_income: true,
        },
      ]);
      const result = await validateActual(namedConfig(), connection);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual([
        {
          path: 'products["Membership"].actual-group',
          kind: 'category group',
          value: 'Income',
          reason: 'ambiguous',
        },
        {
          path: 'products["Conference"].actual-group',
          kind: 'category group',
          value: 'Income',
          reason: 'ambiguous',
        },
      ]);
    });

    it('rejects duplicate category names within the selected group', async () => {
      sdk.getCategories.mockResolvedValue([
        ...(await sdk.getCategories()),
        {
          id: 'duplicate-membership',
          name: 'Membership',
          group_id: 'income',
          hidden: true,
          is_income: true,
        },
      ]);
      expect((await validateActual(namedConfig(), connection)).issues).toEqual([
        {
          path: 'products["Membership"].actual-category-name',
          kind: 'category',
          value: 'Membership',
          reason: 'ambiguous',
        },
      ]);
    });

    it('cleans up and reports category-group API failures', async () => {
      sdk.getCategoryGroups.mockRejectedValueOnce(new Error('do-not-print'));
      await expect(validateActual(namedConfig(), connection)).rejects.toThrow(
        /Actual/,
      );
      assert.ok(directory);
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('validates name-based config through the CLI without Stripe credentials', async () => {
      expect(
        await runCli(['validate-actual', '--config', namedConfigPath]),
      ).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout.join(' ')).toMatch(/Actual.*valid/i);
    });
  });

  it('passes the separate encryption password to budget download', async () => {
    await validateActual(config, {
      ...connection,
      encryptionPassword: 'synthetic-encryption-password',
    });
    expect(sdk.downloadBudget).toHaveBeenCalledWith('synthetic-sync-id', {
      password: 'synthetic-encryption-password',
    });
  });

  it.each([
    'init',
    'downloadBudget',
    'getAccounts',
    'getCategories',
    'shutdown',
  ] as const)(
    'fails explicitly and removes local data when %s fails',
    async (method) => {
      if (method === 'init') {
        sdk.init.mockImplementationOnce(async (options) => {
          assert.ok(options?.dataDir);
          directory = options.dataDir;
          throw new Error('upstream-do-not-print');
        });
      } else {
        sdk[method].mockRejectedValueOnce(new Error('upstream-do-not-print'));
      }
      await expect(validateActual(config, connection)).rejects.toThrow(
        /Actual/,
      );
      expect(sdk.shutdown).toHaveBeenCalledOnce();
      assert.ok(directory);
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('preserves both connection and shutdown failures without exposing upstream details', async () => {
    sdk.downloadBudget.mockRejectedValueOnce(
      Object.assign(new Error('do-not-print'), { code: 'budget-not-found' }),
    );
    sdk.shutdown.mockRejectedValueOnce(new Error('do-not-print'));
    await expect(validateActual(config, connection)).rejects.toThrow(
      /budget-not-found.*shut.*down/i,
    );
  });
});

describe('validate-actual CLI', () => {
  it('validates existing IDs without Stripe credentials or mutation methods', async () => {
    expect(await runCli(args)).toBe(0);
    expect(stdout.join(' ')).toMatch(/Actual.*valid/i);
    expect(stderr).toEqual([]);
  });

  async function stripePreviewFixture(membershipName = 'Membership') {
    return createStripeFixture((url) => {
      switch (url.pathname) {
        case '/v1/products':
          return {
            body: url.searchParams.has('starting_after')
              ? page(
                  [
                    {
                      id: 'prod_conference',
                      object: 'product',
                      active: true,
                      name: 'Conference',
                    },
                  ],
                  url.pathname,
                )
              : page(
                  [
                    {
                      id: 'prod_member_old',
                      object: 'product',
                      active: false,
                      name: membershipName,
                    },
                    {
                      id: 'prod_member_new',
                      object: 'product',
                      active: true,
                      name: membershipName,
                    },
                  ],
                  url.pathname,
                  true,
                ),
          };
        case '/v1/balance_transactions':
          return { body: page([balance()], url.pathname) };
        case '/v1/charges/ch_payment':
          return { body: chargeFixture };
        case '/v1/invoice_payments':
          return { body: page([], url.pathname) };
        case '/v1/checkout/sessions':
          return {
            body: page(
              [
                {
                  id: 'cs_payment',
                  payment_status: 'paid',
                  amount_total: 15000,
                  currency: 'nzd',
                },
              ],
              url.pathname,
            ),
          };
        case '/v1/checkout/sessions/cs_payment/line_items':
          return {
            body: page(
              [
                checkoutLine('li_old', 'prod_member_old', 2500),
                checkoutLine('li_new', 'prod_member_new', 2500),
                checkoutLine('li_conference', 'prod_conference', 10000),
              ],
              url.pathname,
            ),
          };
        default:
          return {
            status: 404,
            body: { error: { message: 'Unexpected fixture route' } },
          };
      }
    });
  }

  describe('name-based preview CLI', () => {
    const previewArgs = [
      'preview',
      '--config',
      namedConfigPath,
      '--from',
      '2026-01-01',
      '--to',
      '2026-02-01',
    ];

    it('resolves every matching Stripe product to real Actual IDs, including archived products', async () => {
      const server = await stripePreviewFixture();
      try {
        vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
        vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
          server.stripe,
        );
        expect(await runCli(previewArgs)).toBe(0);
        expect(stderr).toEqual([]);
        expect(stdout).toHaveLength(1);
        expect(JSON.parse(stdout[0] ?? '')).toMatchObject({
          accountId: 'stripe-account-id',
          needsReview: false,
          movements: [
            {
              entries: [
                {
                  accountId: 'stripe-account-id',
                  productId: 'prod_member_old',
                  categoryId: 'membership-category-id',
                  amount: 2500,
                },
                {
                  accountId: 'stripe-account-id',
                  productId: 'prod_member_new',
                  categoryId: 'membership-category-id',
                  amount: 2500,
                },
                {
                  accountId: 'stripe-account-id',
                  productId: 'prod_conference',
                  categoryId: 'conference-category-id',
                  amount: 10000,
                },
                {
                  accountId: 'stripe-account-id',
                  categoryId: 'stripe-fees-category-id',
                  amount: -465,
                },
              ],
            },
          ],
        });
        expect(
          server.requests.some(
            (url) =>
              url.searchParams.get('starting_after') === 'prod_member_new',
          ),
        ).toBe(true);
        assert.ok(directory);
        await expect(access(directory)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await server.close();
      }
    });

    it('fails without a partial report if a configured Stripe product name is absent or renamed', async () => {
      const server = await stripePreviewFixture('membership');
      try {
        vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
        vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
          server.stripe,
        );
        expect(await runCli(previewArgs)).toBe(1);
        expect(stdout).toEqual([]);
        expect(stderr.join(' ')).toMatch(/Membership.*not found/);
        expect(
          server.requests.some(
            (url) => url.pathname === '/v1/balance_transactions',
          ),
        ).toBe(false);
      } finally {
        await server.close();
      }
    });

    it('rejects invalid Actual mappings before reading Stripe financial activity', async () => {
      const server = await stripePreviewFixture();
      try {
        sdk.getAccounts.mockResolvedValue([]);
        vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
        vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
          server.stripe,
        );
        expect(await runCli(previewArgs)).toBe(1);
        expect(stdout).toEqual([]);
        expect(stderr.join(' ')).toContain('actual.accountName');
        expect(server.requests).toEqual([]);
      } finally {
        await server.close();
      }
    });
  });

  it('reports all missing IDs rather than stopping at the first one', async () => {
    sdk.getAccounts.mockResolvedValue([]);
    sdk.getCategories.mockResolvedValue([]);
    expect(await runCli(args)).toBe(1);
    for (const path of [
      'actual.accountId',
      'actual.feesCategoryId',
      'products.prod_membership',
      'products.prod_conference',
    ]) {
      expect(stderr.join('\n')).toContain(path);
    }
    expect(stdout).toEqual([]);
  });

  it('reports safe connection errors and never claims validation succeeded', async () => {
    sdk.downloadBudget.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'do-not-print synthetic-server-password synthetic-encryption-password',
        ),
        { code: 'budget-not-found' },
      ),
    );
    expect(await runCli(args)).toBe(1);
    expect(stderr.join(' ')).toContain('budget-not-found');
    expect(stderr.join(' ')).not.toContain('do-not-print');
    expect(stderr.join(' ')).not.toContain('synthetic-server-password');
    expect(stdout).toEqual([]);
  });

  it.each([
    ['validate-actual'],
    [...args, '--from', '2026-01-01'],
    [...args, '--to', '2026-02-01'],
    [...args, '--output', 'unused.yaml'],
    ['validate-actual', '--config', 'missing-config-for-actual-test.yaml'],
  ])(
    'rejects invalid arguments/configuration before connecting for %j',
    async (...command) => {
      expect(await runCli(command)).toBe(1);
      expect(sdk.init).not.toHaveBeenCalled();
      expect(stderr.length).toBeGreaterThan(0);
      expect(stdout).toEqual([]);
    },
  );
});
