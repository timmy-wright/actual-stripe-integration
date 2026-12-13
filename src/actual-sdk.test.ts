import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';
import { expect, it, vi } from 'vitest';
import { readActualPayoutData, validateActual } from './actual.js';
import { type IntegrationConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { buildPayoutReport, collectPayouts } from './payouts.js';
import { createPayoutFixture } from './test/payout-fixture.js';

const fixture = vi.hoisted(
  (): {
    budget: Uint8Array;
    directories: Set<string>;
  } => ({
    budget: new Uint8Array(),
    directories: new Set<string>(),
  }),
);

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return {
    ...actual,
    init: async (options: Parameters<typeof actual.init>[0]) => {
      assert.ok(options?.dataDir);
      fixture.directories.add(options.dataDir);
      return actual.init({ dataDir: options.dataDir, verbose: false });
    },
    downloadBudget: async (syncId: string) => {
      expect(syncId).toBe('synthetic-budget-sync-id');
      await actual.importBudget(fixture.budget);
    },
  };
});

it('validates a real SDK budget, including hidden/closed entities and deleted references', async () => {
  const seedDirectory = await mkdtemp(
    join(tmpdir(), 'actual-stripe-sdk-test-'),
  );
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('SDK fixture must not make network requests'));
  try {
    await api.init({ dataDir: seedDirectory, verbose: false });
    let accountId = '';
    let deletedAccountId = '';
    let feesCategoryId = '';
    let hiddenCategoryId = '';
    let deletedCategoryId = '';
    await api.runImport('Synthetic validation budget', async () => {
      accountId = await api.createAccount({ name: 'Stripe', closed: true }, 0);
      deletedAccountId = await api.createAccount(
        { name: 'Deleted account' },
        0,
      );
      const group = await api.createCategoryGroup({
        name: 'Synthetic categories',
      });
      feesCategoryId = await api.createCategory({
        name: 'Fees',
        group_id: group,
      });
      hiddenCategoryId = await api.createCategory({
        name: 'Hidden membership',
        group_id: group,
        hidden: true,
      });
      const otherGroup = await api.createCategoryGroup({
        name: 'Other categories',
      });
      await api.createCategory({
        name: 'Hidden membership',
        group_id: otherGroup,
      });
      deletedCategoryId = await api.createCategory({
        name: 'Deleted category',
        group_id: group,
      });
      await api.deleteAccount(deletedAccountId);
      await api.deleteCategory(deletedCategoryId);
      await api.addTransactions(
        accountId,
        [
          {
            date: '2026-01-05',
            amount: 14535,
            imported_payee: 'Direct Credit Stripe',
            notes: 'po_first',
            subtransactions: [
              { amount: 15000, category: hiddenCategoryId },
              { amount: -465, category: feesCategoryId },
            ],
          },
          { date: '2026-01-08', amount: 100, notes: 'Inclusive boundary' },
          { date: '2026-01-09', amount: 200, notes: 'Outside query' },
        ],
        { learnCategories: false, runTransfers: false },
      );
    });
    fixture.budget = await api.exportBudget();
    await api.shutdown();

    const config: IntegrationConfig = {
      version: 1,
      actual: { accountId, feesCategoryId },
      products: {
        prod_membership: hiddenCategoryId,
        prod_deleted: deletedCategoryId,
      },
    };
    const connection = {
      serverURL: 'https://unused.example.test',
      password: 'synthetic-password',
      syncId: 'synthetic-budget-sync-id',
    };
    expect((await validateActual(config, connection)).issues).toEqual([
      {
        path: 'products.prod_deleted',
        kind: 'category',
        value: deletedCategoryId,
        reason: 'not-found',
      },
    ]);
    expect(
      (
        await validateActual(
          {
            ...config,
            actual: { accountId: deletedAccountId, feesCategoryId },
          },
          connection,
        )
      ).issues,
    ).toEqual([
      {
        path: 'actual.accountId',
        kind: 'account',
        value: deletedAccountId,
        reason: 'not-found',
      },
      {
        path: 'products.prod_deleted',
        kind: 'category',
        value: deletedCategoryId,
        reason: 'not-found',
      },
    ]);
    expect(
      await validateActual(
        {
          version: 2,
          actual: {
            accountName: 'Stripe',
            feesCategory: {
              'actual-group': 'Synthetic categories',
              'actual-category-name': 'Fees',
            },
          },
          products: {
            Membership: {
              'actual-group': 'Synthetic categories',
              'actual-category-name': 'Hidden membership',
            },
          },
        },
        connection,
      ),
    ).toEqual({
      valid: true,
      config: {
        version: 2,
        actual: { accountId, feesCategoryId },
        products: { Membership: hiddenCategoryId },
      },
      issues: [],
    });
    const payoutConfig = {
      ...config,
      products: {
        prod_membership: hiddenCategoryId,
        prod_conference: hiddenCategoryId,
      },
    };
    const data = await readActualPayoutData(payoutConfig, connection, {
      from: '2026-01-02',
      to: '2026-01-08',
    });
    assert.ok(data.valid);
    expect(data.transactions.map((transaction) => transaction.date)).toEqual([
      '2026-01-08',
      '2026-01-05',
    ]);
    const stripe = await createPayoutFixture();
    try {
      const range = parseDateRange('2026-01-01', '2026-02-01');
      const batches = await collectPayouts(stripe.stripe, range, 'nzd');
      const report = buildPayoutReport(
        batches,
        data,
        payoutConfig,
        range,
        'nzd',
        3,
      );
      expect(report.needsReview).toBe(false);
      expect(report.payouts[0]).toMatchObject({
        status: 'valid',
        matchMethod: 'payout-id',
        actualAmount: 14535,
        actualCategories: expect.arrayContaining([
          {
            categoryGroup: 'Synthetic categories',
            categoryName: 'Fees',
            amount: -465,
          },
          {
            categoryGroup: 'Synthetic categories',
            categoryName: 'Hidden membership',
            amount: 15000,
          },
        ]),
      });
    } finally {
      await stripe.close();
    }
    for (const directory of fixture.directories) {
      if (directory !== seedDirectory) {
        await expect(access(directory)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    try {
      await api.shutdown();
    } finally {
      fetch.mockRestore();
      await Promise.all(
        [...new Set([...fixture.directories, seedDirectory])].map((directory) =>
          rm(directory, { recursive: true, force: true }),
        ),
      );
    }
  }
}, 30_000);
