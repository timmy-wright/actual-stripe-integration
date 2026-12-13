import assert from 'node:assert/strict';
import { access, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readActualConnection, validateActual } from './actual.js';
import { runCli } from './cli.js';
import { type IdConfig, type NameConfig } from './config.js';
import * as stripeAdapter from './stripe.js';
import { createPayoutFixture, payout } from './test/payout-fixture.js';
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
  getTransactions: vi.fn<ActualSdk['getTransactions']>(),
  getPayees: vi.fn<ActualSdk['getPayees']>(),
  shutdown: vi.fn<ActualSdk['shutdown']>(),
}));
vi.mock('@actual-app/api', () => sdk);

const configPath = fileURLToPath(
  new URL('./test/config-v1.yaml', import.meta.url),
);
const namedConfigPath = fileURLToPath(
  new URL('./test/config-v2.yaml', import.meta.url),
);
const integrationConfigPath = fileURLToPath(
  new URL('./test/config-v3.yaml', import.meta.url),
);
const integrationOnlyConfigPath = fileURLToPath(
  new URL('./test/config-v3-integrations.yaml', import.meta.url),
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
  sdk.getTransactions.mockResolvedValue([]);
  sdk.getPayees.mockResolvedValue([]);
});

function deposit(
  overrides: Partial<
    Awaited<ReturnType<ActualSdk['getTransactions']>>[number]
  > = {},
) {
  const account = 'stripe-account-id';
  return {
    id: 'actual_deposit',
    account,
    date: '2026-01-05',
    amount: 14535,
    imported_payee: 'Direct Credit Trf TESTREF123 Stripe',
    is_parent: true,
    subtransactions: [
      {
        id: 'actual_member',
        account,
        date: '2026-01-05',
        amount: 5000,
        category: 'membership-category-id',
        is_child: true,
        parent_id: 'actual_deposit',
      },
      {
        id: 'actual_conference',
        account,
        date: '2026-01-05',
        amount: 10000,
        category: 'conference-category-id',
        is_child: true,
        parent_id: 'actual_deposit',
      },
      {
        id: 'actual_fee',
        account,
        date: '2026-01-05',
        amount: -465,
        category: 'stripe-fees-category-id',
        is_child: true,
        parent_id: 'actual_deposit',
      },
    ],
    ...overrides,
  };
}

describe('payout validation CLI', () => {
  const payoutArgs = [
    'validate-payouts',
    '--config',
    namedConfigPath,
    '--currency',
    'NZD',
    '--from',
    '2026-01-01',
    '--to',
    '2026-02-01',
  ];

  async function audit(
    options: Parameters<typeof createPayoutFixture>[0] = {},
    extra: string[] = [],
    argv = payoutArgs,
  ) {
    const server = await createPayoutFixture(options);
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      const command = [...argv, ...extra];
      const code = await runCli(command);
      return {
        code,
        report:
          stdout.length && !command.includes('--human-output')
            ? JSON.parse(stdout[0] ?? '')
            : undefined,
        requests: server.requests,
      };
    } finally {
      await server.close();
    }
  }

  describe('human-readable output', () => {
    it('reports a missing deposit with its Stripe payout ID and arrival date', async () => {
      expect((await audit({}, ['--human-output'])).code).toBe(2);
      expect(stdout).toEqual([
        '* Stripe transaction po_first on 2026-01-05 missing in Actual (within the searched date range).',
      ]);
    });

    it.each([false, true])(
      'includes missing integration setup details without customer metadata (human output: %s)',
      async (humanOutput) => {
        sdk.getTransactions.mockResolvedValue([deposit()]);
        const result = await audit(
          {
            noCheckout: true,
            charge: {
              application: 'ca_missing',
              metadata: { plan: 'plan-example', email: 'private-email-value' },
            },
          },
          humanOutput ? ['--human-output'] : [],
          payoutArgs.map((arg) =>
            arg === namedConfigPath ? integrationOnlyConfigPath : arg,
          ),
        );
        expect(result.code).toBe(2);
        const output = humanOutput
          ? stdout.join('\n')
          : result.report.payouts[0].issues.join('\n');
        expect(output).toContain('ca_missing');
        expect(output).toContain('plan-example');
        expect(output).toContain('"eventIdMetadataKey":"plan"');
        expect(output).toContain('Add under stripe.integrations:');
        expect(output).not.toContain('private-email-value');
        expect(output).not.toContain('Actual category totals differ');
      },
    );

    it('reports uncoded deposits without a redundant category mismatch', async () => {
      sdk.getTransactions.mockResolvedValue([
        deposit({ is_parent: false, subtransactions: [] }),
      ]);
      expect((await audit({}, ['--human-output'])).code).toBe(2);
      expect(stdout).toEqual([
        '* Stripe transaction po_first on 2026-01-05 not coded in Actual.',
      ]);
    });

    it('shows expected and actual category names for an unexpected category', async () => {
      sdk.getCategories.mockResolvedValue([
        ...(await sdk.getCategories()),
        {
          id: 'other-category-id',
          name: 'Other',
          group_id: 'income',
          hidden: false,
          is_income: true,
        },
      ]);
      sdk.getTransactions.mockResolvedValue([
        deposit({
          subtransactions: deposit().subtransactions.map((line) =>
            line.category === 'conference-category-id'
              ? { ...line, category: 'other-category-id' }
              : line,
          ),
        }),
      ]);
      expect((await audit({}, ['--human-output'])).code).toBe(2);
      expect(stdout.join('\n')).toContain(
        '* Stripe transaction po_first on 2026-01-05 has an unexpected category in Actual. Expected: Income / Conference, Income / Membership, Bank Charges / Stripe Fees. Actual: Income / Membership, Income / Other, Bank Charges / Stripe Fees.',
      );
    });

    it('formats positive and negative category amounts as currency decimals', async () => {
      sdk.getTransactions.mockResolvedValue([
        deposit({
          subtransactions: deposit().subtransactions.map((line) => ({
            ...line,
            amount:
              line.id === 'actual_fee'
                ? -400
                : line.id === 'actual_conference'
                  ? 9935
                  : line.amount,
          })),
        }),
      ]);
      expect((await audit({}, ['--human-output'])).code).toBe(2);
      expect(stdout).toEqual([
        '* Stripe transaction po_first on 2026-01-05 has unexpected category amount NZD 99.35 for Income / Conference in Actual. Expected: NZD 100.00.\n' +
          '* Stripe transaction po_first on 2026-01-05 has unexpected category amount NZD -4.00 for Bank Charges / Stripe Fees in Actual. Expected: NZD -4.65.',
      ]);
    });

    it('retains other review reasons with payout context', async () => {
      sdk.getTransactions.mockResolvedValue([deposit()]);
      expect(
        (
          await audit({ payouts: [payout({ automatic: false })] }, [
            '--human-output',
          ])
        ).code,
      ).toBe(2);
      expect(stdout).toEqual([
        '* Stripe transaction po_first on 2026-01-05: Manual payouts cannot be itemised by Stripe.',
      ]);
    });

    it('does not hide ID-based mismatches when category display names are identical', async () => {
      const categories = await sdk.getCategories();
      const membership = categories.find(
        (category) => category.id === 'membership-category-id',
      );
      assert.ok(membership);
      sdk.getCategories.mockResolvedValue([
        ...categories,
        { ...membership, id: 'membership-copy-id' },
      ]);
      sdk.getTransactions.mockResolvedValue([
        deposit({
          subtransactions: deposit().subtransactions.map((line) =>
            line.category === 'membership-category-id'
              ? { ...line, category: 'membership-copy-id' }
              : line,
          ),
        }),
      ]);
      const result = await audit(
        {},
        ['--human-output'],
        payoutArgs.map((arg) => (arg === namedConfigPath ? configPath : arg)),
      );
      expect(result.code).toBe(2);
      expect(stdout.join('\n')).toContain(
        '* Stripe transaction po_first on 2026-01-05 has inconsistent category allocations in Actual. Category IDs differ despite matching display names.',
      );
    });

    it('does not claim category errors when Stripe allocation is unresolved', async () => {
      sdk.getTransactions.mockResolvedValue([deposit()]);
      expect((await audit({ noCheckout: true }, ['--human-output'])).code).toBe(
        2,
      );
      expect(stdout.join('\n')).toContain(
        'no unique Checkout Session or invoice product allocation',
      );
      expect(stdout.join('\n')).not.toMatch(
        /unexpected category|not coded|missing in Actual/,
      );
    });

    it('summarises successful validation instead of printing JSON', async () => {
      sdk.getTransactions.mockResolvedValue([deposit()]);
      expect((await audit({}, ['--human-output'])).code).toBe(0);
      expect(stdout).toEqual([
        '1 Stripe payout passed validation against Actual.',
      ]);
      expect(stderr).toEqual([]);
    });

    it('reports an empty selection explicitly', async () => {
      const result = await audit({ payouts: [] }, ['--human-output']);
      expect(result.code, stderr.join('\n')).toBe(0);
      expect(stdout).toEqual([
        'No Stripe payouts found in the selected date range.',
      ]);
    });
  });

  it('resolves version 3 integration payments into the configured Actual category', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({
        subtransactions: [
          {
            id: 'event',
            account: 'stripe-account-id',
            date: '2026-01-05',
            amount: 15000,
            category: 'conference-category-id',
          },
          {
            id: 'fee',
            account: 'stripe-account-id',
            date: '2026-01-05',
            amount: -465,
            category: 'stripe-fees-category-id',
          },
        ],
      }),
    ]);
    const result = await audit(
      {
        noCheckout: true,
        charge: {
          application: 'ca_example',
          metadata: { event_code: 'event-example' },
        },
        intentMetadata: { event_code: 'event-example' },
      },
      [],
      payoutArgs.map((arg) =>
        arg === namedConfigPath ? integrationConfigPath : arg,
      ),
    );
    expect(result.code, stderr.join('\n')).toBe(0);
    expect(result.report.payouts[0]).toMatchObject({
      status: 'valid',
      allocationComplete: true,
      expectedCategories: [
        { categoryGroup: 'Income', categoryName: 'Conference', amount: 15000 },
        {
          categoryGroup: 'Bank Charges',
          categoryName: 'Stripe Fees',
          amount: -465,
        },
      ],
    });
  });

  it('does not need Stripe product read permission for integration-only configurations', async () => {
    const result = await audit(
      { noCheckout: true },
      [],
      payoutArgs.map((arg) =>
        arg === namedConfigPath ? integrationOnlyConfigPath : arg,
      ),
    );
    expect(result.code).toBe(2);
    expect(result.report.payouts[0]).toMatchObject({
      allocationComplete: false,
    });
    expect(result.report.payouts[0].issues.join(' ')).not.toContain(
      'Actual category totals differ',
    );
    expect(result.requests.some((url) => url.pathname === '/v1/products')).toBe(
      false,
    );
  });

  it('validates version 3 integration categories against Actual without Stripe credentials', async () => {
    expect(
      await runCli(['validate-actual', '--config', integrationOnlyConfigPath]),
    ).toBe(0);
    expect(stderr).toEqual([]);
  });

  it('validates an integration-only config offline and reports its event mappings', async () => {
    expect(
      await runCli(['validate', '--config', integrationOnlyConfigPath]),
    ).toBe(0);
    expect(stdout.join(' ')).toContain(
      '0 product mappings, 1 integration event mappings',
    );
    expect(directory).toBeUndefined();
  });

  it('previews integration payments without requiring a Stripe product catalogue', async () => {
    const server = await createPayoutFixture({
      noCheckout: true,
      charge: {
        application: 'ca_example',
        metadata: { event_code: 'event-example' },
      },
    });
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      expect(
        await runCli([
          'preview',
          '--config',
          integrationOnlyConfigPath,
          '--from',
          '2025-12-01',
          '--to',
          '2026-02-01',
        ]),
      ).toBe(0);
      expect(JSON.parse(stdout[0] ?? '')).toMatchObject({
        needsReview: false,
        movements: [
          {
            entries: [
              {
                categoryId: 'conference-category-id',
                productId: null,
                amount: 15000,
                integration: {
                  applicationId: 'ca_example',
                  eventIdMetadataKey: 'event_code',
                  eventId: 'event-example',
                },
              },
              { categoryId: 'stripe-fees-category-id', amount: -465 },
            ],
          },
          {},
        ],
      });
      expect(
        server.requests.some((url) => url.pathname === '/v1/products'),
      ).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('reports the nested config location of a missing integration category', async () => {
    sdk.getCategories.mockResolvedValue([]);
    expect(
      await runCli(['validate-actual', '--config', integrationOnlyConfigPath]),
    ).toBe(1);
    expect(stderr.join(' ')).toContain(
      'stripe.integrations["another-label"].events["event-example"].actual-category-id',
    );
  });

  it('audits payouts against the configured Actual account, including old purchases and paginated Stripe results', async () => {
    sdk.getTransactions.mockResolvedValue([deposit()]);
    const result = await audit();
    expect(result.code, stderr.join('\n')).toBe(0);
    expect(result.report).toMatchObject({
      mode: 'validate-payouts',
      accountId: 'stripe-account-id',
      currency: 'nzd',
      needsReview: false,
      payouts: [
        {
          payoutId: 'po_first',
          status: 'valid',
          matchMethod: 'bank-reference',
          actualTransactionId: 'actual_deposit',
          expectedAmount: 14535,
          actualAmount: 14535,
          issues: [],
        },
      ],
    });
    const categoryTotals = [
      { categoryGroup: 'Income', categoryName: 'Conference', amount: 10000 },
      { categoryGroup: 'Income', categoryName: 'Membership', amount: 5000 },
      {
        categoryGroup: 'Bank Charges',
        categoryName: 'Stripe Fees',
        amount: -465,
      },
    ];
    expect(result.report.payouts[0].expectedCategories).toEqual(categoryTotals);
    expect(result.report.payouts[0].actualCategories).toEqual(categoryTotals);
    expect(
      result.requests
        .find((url) => url.pathname === '/v1/payouts')
        ?.searchParams.get('arrival_date[lt]'),
    ).toBe('1769904000');
    const balanceRequests = result.requests.filter(
      (url) => url.pathname === '/v1/balance_transactions',
    );
    expect(balanceRequests).toHaveLength(2);
    expect(
      balanceRequests.every(
        (url) =>
          url.searchParams.get('payout') === 'po_first' &&
          !url.searchParams.has('created[gte]'),
      ),
    ).toBe(true);
    assert.ok(directory);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts version 1 mappings and exact payout IDs even if the deposit amount is wrong', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({ amount: 14000, notes: 'Payout po_first', imported_payee: '' }),
    ]);
    const result = await audit(
      {},
      [],
      payoutArgs.map((arg) => (arg === namedConfigPath ? configPath : arg)),
    );
    expect(result.code).toBe(2);
    expect(result.report.payouts[0]).toMatchObject({
      matchMethod: 'payout-id',
      actualTransactionId: 'actual_deposit',
      status: 'needs-review',
    });
    expect(result.report.payouts[0].issues.join(' ')).toMatch(/amount/i);
  });

  it('matches Stripe descriptions by amount and date when no reference is available', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({
        imported_payee: 'Direct Credit Trf Example Stripe',
        date: '2026-01-08',
      }),
    ]);
    const result = await audit();
    expect(result.code).toBe(0);
    expect(result.report.payouts[0].matchMethod).toBe('amount-date');
  });

  it.each([
    ['missing', []],
    ['non-Stripe deposit', [deposit({ imported_payee: 'Other donation' })]],
    [
      'out-of-window deposit',
      [deposit({ imported_payee: 'Stripe', date: '2026-01-09' })],
    ],
    [
      'different payout reference',
      [deposit({ imported_payee: 'Stripe payout po_other' })],
    ],
    ['deleted deposit', [deposit({ tombstone: true })]],
    ['duplicate deposits', [deposit(), deposit({ id: 'actual_duplicate' })]],
  ])('does not validate a %s', async (_label, transactions) => {
    sdk.getTransactions.mockResolvedValue(transactions);
    const result = await audit();
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].status).toBe('needs-review');
  });

  it('does not reuse one amount/date deposit for two payouts', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({ imported_payee: 'Stripe' }),
    ]);
    const result = await audit({
      payouts: [payout(), payout({ id: 'po_second', trace_id: null })],
    });
    expect(result.code).toBe(2);
    expect(
      result.report.payouts.every(
        (item: { status: string }) => item.status === 'needs-review',
      ),
    ).toBe(true);
  });

  it('does not let an amount/date candidate steal a reference-confirmed deposit', async () => {
    sdk.getTransactions.mockResolvedValue([deposit()]);
    const result = await audit({
      payouts: [payout({ id: 'po_second', trace_id: null }), payout()],
    });
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].status).toBe('needs-review');
    expect(result.report.payouts[1].status).toBe('valid');
  });

  it('rejects conflicting payout and trace references', async () => {
    sdk.getTransactions.mockResolvedValue([deposit({ notes: 'po_second' })]);
    const result = await audit({
      payouts: [payout(), payout({ id: 'po_second', trace_id: null })],
    });
    expect(result.code).toBe(2);
    expect(
      result.report.payouts.every(
        (item: { status: string }) => item.status === 'needs-review',
      ),
    ).toBe(true);
  });

  it.each([
    [
      'wrong category',
      deposit({
        subtransactions: [
          {
            id: 'wrong',
            account: 'stripe-account-id',
            date: '2026-01-05',
            amount: 14535,
            category: 'membership-category-id',
          },
        ],
      }),
    ],
    ['uncategorised', deposit({ is_parent: false, subtransactions: [] })],
    [
      'broken split total',
      deposit({ subtransactions: deposit().subtransactions.slice(0, 2) }),
    ],
    [
      'wrong fee',
      deposit({
        subtransactions: deposit().subtransactions.map((line) => ({
          ...line,
          amount: line.id === 'actual_fee' ? -400 : line.amount,
        })),
      }),
    ],
  ])('reports %s coding', async (_label, transaction) => {
    sdk.getTransactions.mockResolvedValue([transaction]);
    const result = await audit();
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].actualTransactionId).toBe('actual_deposit');
    expect(result.report.payouts[0].issues.length).toBeGreaterThan(0);
  });

  it('shows group and category names when payout coding differs', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({
        subtransactions: deposit().subtransactions.map((line) =>
          line.category === 'conference-category-id'
            ? { ...line, category: 'membership-category-id' }
            : line,
        ),
      }),
    ]);
    const result = await audit();
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].expectedCategories).toContainEqual({
      categoryGroup: 'Income',
      categoryName: 'Conference',
      amount: 10000,
    });
    expect(result.report.payouts[0].actualCategories).toEqual([
      { categoryGroup: 'Income', categoryName: 'Membership', amount: 15000 },
      {
        categoryGroup: 'Bank Charges',
        categoryName: 'Stripe Fees',
        amount: -465,
      },
    ]);
    expect(result.report.payouts[0].issues).toContain(
      'Actual category totals differ from the expected Stripe allocation.',
    );
  });

  it('still compares category IDs when different categories have identical display names', async () => {
    const categories = await sdk.getCategories();
    const membership = categories.find(
      (category) => category.id === 'membership-category-id',
    );
    assert.ok(membership);
    sdk.getCategories.mockResolvedValue([
      ...categories,
      { ...membership, id: 'membership-copy-id' },
    ]);
    sdk.getTransactions.mockResolvedValue([
      deposit({
        subtransactions: deposit().subtransactions.map((line) =>
          line.category === 'membership-category-id'
            ? { ...line, category: 'membership-copy-id' }
            : line,
        ),
      }),
    ]);
    const result = await audit(
      {},
      [],
      payoutArgs.map((arg) => (arg === namedConfigPath ? configPath : arg)),
    );
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].expectedCategories).toEqual(
      result.report.payouts[0].actualCategories,
    );
    expect(result.report.payouts[0].issues).toContain(
      'Actual category totals differ from the expected Stripe allocation.',
    );
  });

  it('flags missing Actual categories instead of silently inventing display names', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({
        subtransactions: deposit().subtransactions.map((line) =>
          line.category === 'membership-category-id'
            ? { ...line, category: 'missing-category-id' }
            : line,
        ),
      }),
    ]);
    const result = await audit();
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].actualCategories).toContainEqual({
      categoryGroup: null,
      categoryName: null,
      amount: 5000,
    });
    expect(result.report.payouts[0].issues.join(' ')).toMatch(
      /missing-category-id.*not found/i,
    );
  });

  it('loads category groups for version 1 payouts and flags missing groups', async () => {
    sdk.getTransactions.mockResolvedValue([deposit()]);
    sdk.getCategoryGroups.mockResolvedValue([]);
    const result = await audit(
      {},
      [],
      payoutArgs.map((arg) => (arg === namedConfigPath ? configPath : arg)),
    );
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].actualCategories).toContainEqual({
      categoryGroup: null,
      categoryName: 'Membership',
      amount: 5000,
    });
    expect(result.report.payouts[0].issues.join(' ')).toMatch(
      /category group.*income.*not found/i,
    );
    expect(result.report.payouts[0].issues).not.toContain(
      'Actual category totals differ from the expected Stripe allocation.',
    );
  });

  it.each([
    ['manual', { automatic: false }],
    ['pending', { status: 'pending' }],
    ['unreconciled', { reconciliation_status: 'in_progress' }],
    ['different currency', { currency: 'usd' }],
  ])(
    'flags %s payouts as unverifiable without itemising them',
    async (_label, overrides) => {
      sdk.getTransactions.mockResolvedValue([deposit()]);
      const result = await audit({ payouts: [payout(overrides)] });
      expect(result.code).toBe(2);
      expect(result.report.payouts[0].issues.length).toBeGreaterThan(0);
      expect(
        result.requests.some(
          (url) => url.pathname === '/v1/balance_transactions',
        ),
      ).toBe(false);
    },
  );

  it('flags payouts whose itemised net does not equal the paid amount', async () => {
    sdk.getTransactions.mockResolvedValue([deposit()]);
    const result = await audit({
      balances: [balance({ amount: 14900, net: 14435 })],
    });
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].issues.join(' ')).toMatch(/reconcile|net/i);
  });

  it('supports an explicit wider posting-date window', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({ imported_payee: 'Stripe', date: '2026-01-09' }),
    ]);
    const result = await audit({}, ['--date-tolerance-days', '4']);
    expect(result.code).toBe(0);
  });

  it('uses calendar days rather than time-of-day offsets for deposit matching', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({ imported_payee: 'Stripe', date: '2026-01-02' }),
    ]);
    const result = await audit({
      payouts: [payout({ arrival_date: 1767574800 })],
    });
    expect(result.code).toBe(0);
  });

  it('never compares foreign-currency ledger entries as budget-currency amounts', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({
        subtransactions: [
          {
            id: 'foreign_fee',
            account: 'stripe-account-id',
            date: '2026-01-05',
            amount: 14535,
            category: 'stripe-fees-category-id',
          },
        ],
      }),
    ]);
    const result = await audit({
      balances: [
        balance({
          type: 'stripe_fee',
          source: null,
          currency: 'usd',
          amount: 14535,
          fee: 0,
          net: 14535,
        }),
      ],
    });
    expect(result.code).toBe(2);
    expect(result.report.payouts[0].issues.join(' ')).toMatch(/currency/i);
  });

  it('finds Stripe-labelled transactions through the Actual payee name', async () => {
    sdk.getTransactions.mockResolvedValue([
      deposit({ imported_payee: '', payee: 'payee_stripe' }),
    ]);
    sdk.getPayees.mockResolvedValue([{ id: 'payee_stripe', name: 'Stripe' }]);
    expect((await audit()).code).toBe(0);
  });

  it.each([false, true])(
    'prints no partial report when a later Stripe page fails (human output: %s)',
    async (humanOutput) => {
      const result = await audit(
        { laterPageFailure: true },
        humanOutput ? ['--human-output'] : [],
      );
      expect(result.code).toBe(1);
      expect(stdout).toEqual([]);
      expect(stderr.join(' ')).toMatch(/Stripe.*403/);
    },
  );

  it('redacts Actual transaction-read errors and removes the private temporary budget', async () => {
    sdk.getTransactions.mockRejectedValue(new Error('private account details'));
    const result = await audit();
    expect(result.code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join(' ')).not.toContain('private account details');
    assert.ok(directory);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['--currency', 'ZZZ'],
    ['--currency', 'MGA'],
    ['--date-tolerance-days', '-1'],
    ['--date-tolerance-days', '1.5'],
    ['--date-tolerance-days', '9999999999999999999'],
    ['--account', 'Another account'],
  ])(
    'rejects invalid payout arguments %s %s before network calls',
    async (flag, value) => {
      const argv =
        flag === '--currency'
          ? payoutArgs.filter(
              (arg, index) =>
                arg !== '--currency' && payoutArgs[index - 1] !== '--currency',
            )
          : payoutArgs;
      const result = await audit({}, [flag, value], argv);
      expect(result.code).toBe(1);
      expect(result.requests).toEqual([]);
      expect(directory).toBeUndefined();
    },
  );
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
