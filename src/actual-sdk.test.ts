import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';
import { expect, it, vi } from 'vitest';
import {
  readActualPayoutData,
  validateActual,
  withActualPayoutSession,
} from './actual.js';
import { type IntegrationConfig } from './config.js';
import { parseDateRange } from './dates.js';
import { buildPayoutReport, collectPayouts } from './payouts.js';
import { createPayoutFixture } from './test/payout-fixture.js';

const fixture = vi.hoisted(
  (): {
    budget: Uint8Array;
    directories: Set<string>;
    observeShutdown: boolean;
    shutdownBudgetOpen: boolean;
    shutdownSyncs: number;
    restoreShutdownTransport: (() => void) | undefined;
  } => ({
    budget: new Uint8Array(),
    directories: new Set<string>(),
    observeShutdown: false,
    shutdownBudgetOpen: false,
    shutdownSyncs: 0,
    restoreShutdownTransport: undefined,
  }),
);

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return {
    ...actual,
    init: async (options: Parameters<typeof actual.init>[0]) => {
      assert.ok(options?.dataDir);
      fixture.directories.add(options.dataDir);
      const library = await actual.init({
        dataDir: options.dataDir,
        verbose: false,
      });
      if (fixture.observeShutdown) {
        fixture.shutdownBudgetOpen = true;
        const send = library.send;
        const transport = vi
          .spyOn(library, 'send')
          .mockImplementation(async (name, args) => {
            if (name === 'close-budget') fixture.shutdownBudgetOpen = false;
            if (name === 'sync' && fixture.shutdownBudgetOpen)
              fixture.shutdownSyncs++;
            return send(name, args);
          });
        fixture.restoreShutdownTransport = () => transport.mockRestore();
      }
      return library;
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

it('closes an uncertain write before the genuine SDK shutdown can upload it again', async () => {
  const seedDirectory = await mkdtemp(
    join(tmpdir(), 'actual-stripe-recovery-test-'),
  );
  const directories = new Set([seedDirectory]);
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('SDK fixture must not make network requests'));
  let restoreSync: (() => void) | undefined;
  try {
    await api.init({ dataDir: seedDirectory, verbose: false });
    let accountId = '';
    let categoryId = '';
    await api.runImport('Synthetic recovery budget', async () => {
      accountId = await api.createAccount({ name: 'Stripe' }, 0);
      const group = await api.createCategoryGroup({
        name: 'Synthetic recovery categories',
      });
      categoryId = await api.createCategory({
        name: 'Membership',
        group_id: group,
      });
      await api.addTransactions(
        accountId,
        [
          {
            date: '2026-01-05',
            amount: 9500,
            notes: 'po_synthetic',
            subtransactions: [
              { amount: 10000 },
              { amount: -500, category: categoryId },
            ],
          },
        ],
        { runTransfers: false, learnCategories: false },
      );
    });
    fixture.budget = await api.exportBudget();
    await api.shutdown();
    const previousDirectories = new Set(fixture.directories);
    fixture.observeShutdown = true;
    fixture.shutdownSyncs = 0;
    const sync = vi
      .spyOn(api, 'sync')
      .mockRejectedValue(new Error('synthetic uncertain sync'));
    restoreSync = () => sync.mockRestore();
    await expect(
      withActualPayoutSession(
        {
          version: 1,
          actual: { accountId, feesCategoryId: categoryId },
          products: { prod_membership: categoryId },
        },
        {
          serverURL: 'https://unused.example.test',
          password: 'synthetic-password',
          syncId: 'synthetic-budget-sync-id',
        },
        { from: '2026-01-05', to: '2026-01-05' },
        async (session) => {
          const data = await session.read();
          assert.ok(data.valid);
          const transaction = data.transactions[0];
          const part = transaction?.subtransactions?.[0];
          assert.ok(transaction && part);
          return session.applyCategory({
            expectedTransaction: transaction,
            partId: part.id,
            categoryId,
          });
        },
      ),
    ).rejects.toThrow(/sync/);
    for (const directory of fixture.directories) {
      if (!previousDirectories.has(directory)) {
        directories.add(directory);
        await expect(access(directory)).resolves.toBeUndefined();
      }
    }
    expect(fixture.shutdownSyncs).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fixture.observeShutdown = false;
    fixture.restoreShutdownTransport?.();
    fixture.restoreShutdownTransport = undefined;
    restoreSync?.();
    try {
      await api.shutdown();
    } finally {
      fetch.mockRestore();
      await Promise.all(
        [...directories].map((directory) =>
          rm(directory, { recursive: true, force: true }),
        ),
      );
    }
  }
}, 30_000);

it('persists a category-only split-child update without changing its parent or siblings', async () => {
  const seedDirectory = await mkdtemp(
    join(tmpdir(), 'actual-stripe-write-test-'),
  );
  const reopenDirectory = await mkdtemp(
    join(tmpdir(), 'actual-stripe-reopen-test-'),
  );
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('SDK fixture must not make network requests'));
  try {
    await api.init({ dataDir: seedDirectory, verbose: false });
    let accountId = '';
    let categoryId = '';
    await api.runImport('Synthetic category-write budget', async () => {
      accountId = await api.createAccount({ name: 'Stripe' }, 0);
      const group = await api.createCategoryGroup({
        name: 'Synthetic write categories',
      });
      categoryId = await api.createCategory({
        name: 'Membership',
        group_id: group,
      });
      await api.addTransactions(
        accountId,
        [
          {
            date: '2026-01-05',
            amount: 9500,
            notes: 'po_synthetic',
            subtransactions: [
              { amount: 10000, notes: 'Uncategorised income' },
              {
                amount: -500,
                category: categoryId,
                notes: 'Preserved sibling',
              },
            ],
          },
        ],
        { runTransfers: false, learnCategories: false },
      );
    });
    const before = (
      await api.getTransactions(accountId, '2026-01-05', '2026-01-05')
    )[0];
    assert.ok(before);
    const part = before.subtransactions?.[0];
    assert.ok(part);
    await api.updateTransaction(part.id, { category: categoryId });
    const expected = structuredClone(before);
    const expectedPart = expected.subtransactions?.[0];
    assert.ok(expectedPart);
    expectedPart.category = categoryId;
    expect(
      (await api.getTransactions(accountId, '2026-01-05', '2026-01-05'))[0],
    ).toEqual(expected);
    const exported = await api.exportBudget();
    await api.shutdown();
    await api.init({ dataDir: reopenDirectory, verbose: false });
    await api.importBudget(exported);
    expect(
      (await api.getTransactions(accountId, '2026-01-05', '2026-01-05'))[0],
    ).toEqual(expected);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    try {
      await api.shutdown();
    } finally {
      fetch.mockRestore();
      await Promise.all(
        [seedDirectory, reopenDirectory].map((directory) =>
          rm(directory, { recursive: true, force: true }),
        ),
      );
    }
  }
}, 30_000);

it.each(['resize', 'add-remove', 'unsplit', 'blank-child-payee'])(
  'repairs real SDK split structure and preserves the bank total through reopen: %s',
  async (scenario) => {
    const seedDirectory = await mkdtemp(
      join(tmpdir(), 'actual-stripe-structure-test-'),
    );
    const reopenDirectory = await mkdtemp(
      join(tmpdir(), 'actual-stripe-structure-reopen-'),
    );
    const directories = new Set([seedDirectory, reopenDirectory]);
    const knownDirectories = new Set(fixture.directories);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(
        new Error('SDK fixture must not make network requests'),
      );
    let restoreSync: (() => void) | undefined;
    try {
      await api.init({ dataDir: seedDirectory, verbose: false });
      let accountId = '';
      let membership = '';
      let fees = '';
      let bankPayee = '';
      await api.runImport('Synthetic structure budget', async () => {
        accountId = await api.createAccount({ name: 'Stripe' }, 0);
        const group = await api.createCategoryGroup({
          name: 'Synthetic structure categories',
        });
        membership = await api.createCategory({
          name: 'Membership',
          group_id: group,
        });
        fees = await api.createCategory({ name: 'Fees', group_id: group });
        bankPayee = await api.createPayee({ name: 'Synthetic Stripe' });
        await api.addTransactions(
          accountId,
          [
            {
              date: '2026-01-05',
              amount: 9500,
              notes: 'Keep parent note',
              imported_id: 'synthetic-bank-reference',
              payee: bankPayee,
              cleared: true,
              ...(scenario === 'unsplit'
                ? { category: membership }
                : {
                    subtransactions:
                      scenario === 'resize'
                        ? [
                            {
                              amount: 9000,
                              category: membership,
                              notes: 'Keep child note',
                            },
                            { amount: 500, category: fees },
                          ]
                        : [
                            {
                              amount: 5000,
                              category: membership,
                              notes: 'Keep child note',
                            },
                            {
                              amount: 4500,
                              category: membership,
                              notes: 'Remove child note',
                            },
                          ],
                  }),
            },
          ],
          { runTransfers: false, learnCategories: false },
        );
        const transaction = (
          await api.getTransactions(accountId, '2026-01-05', '2026-01-05')
        )[0];
        assert.ok(transaction);
        await api.updateTransaction(transaction.id, { reconciled: true });
        if (scenario === 'blank-child-payee') {
          const member = transaction.subtransactions?.[0];
          assert.ok(member);
          await api.updateTransaction(member.id, { payee: null });
        }
      });
      fixture.budget = await api.exportBudget();
      await api.shutdown();
      const sync = vi.spyOn(api, 'sync').mockResolvedValue(undefined);
      restoreSync = () => sync.mockRestore();
      let changedBudget: Uint8Array = new Uint8Array();
      const result = await withActualPayoutSession(
        {
          version: 1,
          actual: { accountId, feesCategoryId: fees },
          products: { prod_membership: membership },
        },
        {
          serverURL: 'https://unused.example.test',
          password: 'synthetic-password',
          syncId: 'synthetic-budget-sync-id',
        },
        { from: '2026-01-05', to: '2026-01-05' },
        async (session) => {
          const data = await session.read();
          assert.ok(data.valid);
          const transaction = data.transactions[0];
          assert.ok(transaction);
          if (scenario === 'blank-child-payee')
            expect(transaction.subtransactions?.[0]?.payee).toBeNull();
          const result = await session.applySplit({
            expectedTransaction: transaction,
            parts: [
              {
                partId: transaction.subtransactions?.[0]?.id ?? null,
                amount: 10000,
                categoryId: membership,
              },
              {
                partId:
                  scenario === 'resize'
                    ? (transaction.subtransactions?.[1]?.id ?? null)
                    : null,
                amount: -500,
                categoryId: fees,
              },
            ],
          });
          changedBudget = await api.exportBudget();
          return result;
        },
      );
      expect(result.status).toBe('applied');
      const transaction = result.data.transactions[0];
      expect(transaction).toMatchObject({
        amount: 9500,
        notes: 'Keep parent note',
        imported_id: 'synthetic-bank-reference',
        payee: bankPayee,
        cleared: true,
        reconciled: true,
        is_parent: true,
      });
      expect(
        transaction?.subtransactions
          ?.map((part) => [part.category, part.amount])
          .sort(),
      ).toEqual(
        [
          [membership, 10000],
          [fees, -500],
        ].sort(),
      );
      if (scenario !== 'unsplit')
        expect(
          transaction?.subtransactions?.find(
            (part) => part.category === membership,
          )?.notes,
        ).toBe('Keep child note');
      if (scenario === 'blank-child-payee')
        expect(
          transaction?.subtransactions?.find(
            (part) => part.category === membership,
          )?.payee,
        ).toBeNull();
      await api.init({ dataDir: reopenDirectory, verbose: false });
      await api.importBudget(changedBudget);
      expect(
        (await api.getTransactions(accountId, '2026-01-05', '2026-01-05'))[0],
      ).toEqual(transaction);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      for (const directory of fixture.directories)
        if (!knownDirectories.has(directory)) directories.add(directory);
      restoreSync?.();
      try {
        await api.shutdown();
      } finally {
        fetch.mockRestore();
        await Promise.all(
          [...directories].map((directory) =>
            rm(directory, { recursive: true, force: true }),
          ),
        );
      }
    }
  },
  30_000,
);
