import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { sumAmounts } from './preview.js';
import type {
  APIAccountEntity,
  APICategoryEntity,
  APICategoryGroupEntity,
} from '@actual-app/api/models';
import {
  type CategoryReference,
  type IdConfig,
  type IntegrationConfig,
  type ResolvedConfig,
  type ResolvedIntegrationRules,
} from './config.js';

export type ActualConnection = {
  serverURL: string;
  password: string;
  syncId: string;
  encryptionPassword?: string;
};

export type ActualValidationIssue = {
  path: string;
  kind: 'account' | 'category' | 'category group';
  value: string;
  reason: 'not-found' | 'ambiguous';
};

export type ResolvedNameConfig = {
  version: 2 | 3;
  actual: IdConfig['actual'];
  products: Record<string, string>;
  integrations?: ResolvedIntegrationRules;
};
export type ResolvedActualConfig = ResolvedConfig | ResolvedNameConfig;
export type ActualValidationResult =
  | { valid: true; config: ResolvedActualConfig; issues: [] }
  | { valid: false; issues: ActualValidationIssue[] };

function resolveReferences(
  config: IntegrationConfig,
  accounts: APIAccountEntity[],
  categories: APICategoryEntity[],
  groups: APICategoryGroupEntity[],
): ActualValidationResult {
  const issues: ActualValidationIssue[] = [];
  function unique<T>(
    matches: T[],
    path: string,
    kind: ActualValidationIssue['kind'],
    value: string,
  ): T | undefined {
    if (matches.length !== 1) {
      issues.push({
        path,
        kind,
        value,
        reason: matches.length === 0 ? 'not-found' : 'ambiguous',
      });
      return undefined;
    }
    return matches[0];
  }

  if (config.version === 1) {
    unique(
      accounts.filter((account) => account.id === config.actual.accountId),
      'actual.accountId',
      'account',
      config.actual.accountId,
    );
    const references = [
      { path: 'actual.feesCategoryId', id: config.actual.feesCategoryId },
      ...Object.entries(config.products).map(([product, id]) => ({
        path: `products.${product}`,
        id,
      })),
    ];
    for (const reference of references) {
      unique(
        categories.filter((category) => category.id === reference.id),
        reference.path,
        'category',
        reference.id,
      );
    }
    return issues.length > 0
      ? { valid: false, issues }
      : { valid: true, config, issues: [] };
  }

  const account = unique(
    accounts.filter((entry) => entry.name === config.actual.accountName),
    'actual.accountName',
    'account',
    config.actual.accountName,
  );
  function categoryFor(reference: CategoryReference, path: string) {
    const id = reference['actual-category-id'];
    if (id !== undefined) {
      return unique(
        categories.filter((category) => category.id === id),
        `${path}.actual-category-id`,
        'category',
        id,
      );
    }
    const groupName = reference['actual-group'];
    const categoryName = reference['actual-category-name'];
    if (groupName === undefined || categoryName === undefined) {
      throw new Error(`Missing category selector at ${path}.`);
    }
    const group = unique(
      groups.filter((entry) => entry.name === groupName),
      `${path}.actual-group`,
      'category group',
      groupName,
    );
    if (!group) return undefined;
    return unique(
      categories.filter(
        (entry) => entry.group_id === group.id && entry.name === categoryName,
      ),
      `${path}.actual-category-name`,
      'category',
      categoryName,
    );
  }
  const fees = categoryFor(config.actual.feesCategory, 'actual.feesCategory');
  const products = new Map<string, string>();
  const productReferences =
    config.version === 3 ? (config.stripe.products ?? {}) : config.products;
  for (const [product, reference] of Object.entries(productReferences)) {
    const category = categoryFor(
      reference,
      `${config.version === 3 ? 'stripe.' : ''}products[${JSON.stringify(product)}]`,
    );
    if (category) products.set(product, category.id);
  }
  const integrations = new Map<string, ResolvedIntegrationRules[string]>();
  if (config.version === 3) {
    for (const [label, rule] of Object.entries(
      config.stripe.integrations ?? {},
    )) {
      const events: ResolvedIntegrationRules[string]['events'] = [];
      for (const [index, reference] of rule.events.entries()) {
        const category = categoryFor(
          reference,
          `stripe.integrations[${JSON.stringify(label)}].events[${index}]`,
        );
        if (category)
          events.push({ matchOn: reference.matchOn, categoryId: category.id });
      }
      integrations.set(label, { ...rule, events });
    }
  }
  if (issues.length > 0) return { valid: false, issues };
  if (!account || !fees) {
    throw new Error(
      'Actual resolution did not produce account and fees category IDs.',
    );
  }
  return {
    valid: true,
    config: {
      version: config.version,
      actual: { accountId: account.id, feesCategoryId: fees.id },
      products: Object.fromEntries(products),
      ...(config.version === 3
        ? { integrations: Object.fromEntries(integrations) }
        : {}),
    },
    issues: [],
  };
}

export function readActualConnection(
  env: NodeJS.ProcessEnv = process.env,
): ActualConnection {
  const serverURL = env.ACTUAL_SERVER_URL?.trim();
  const password = env.ACTUAL_PASSWORD;
  const syncId = env.ACTUAL_SYNC_ID?.trim();
  if (!serverURL) {
    throw new Error('Set ACTUAL_SERVER_URL to the Actual server URL.');
  }
  if (!password) {
    throw new Error('Set ACTUAL_PASSWORD to the Actual server password.');
  }
  if (!syncId) {
    throw new Error(
      'Set ACTUAL_SYNC_ID to the budget Sync ID from Actual settings.',
    );
  }
  const url = URL.parse(serverURL);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'ACTUAL_SERVER_URL must be an HTTP(S) URL without embedded credentials, query, or fragment.',
    );
  }
  const encryptionPassword = env.ACTUAL_ENCRYPTION_PASSWORD;
  return {
    serverURL,
    password,
    syncId,
    ...(encryptionPassword ? { encryptionPassword } : {}),
  };
}

const errorHints = new Map([
  ['network-failure', 'Check ACTUAL_SERVER_URL and server connectivity.'],
  ['network', 'Check ACTUAL_SERVER_URL and server connectivity.'],
  ['invalid-password', 'Check ACTUAL_PASSWORD.'],
  ['unauthorized', 'Check ACTUAL_PASSWORD and server access.'],
  ['budget-not-found', 'Check ACTUAL_SYNC_ID and budget access.'],
  ['missing-key', 'Set ACTUAL_ENCRYPTION_PASSWORD for this encrypted budget.'],
  ['decrypt-failure', 'Check ACTUAL_ENCRYPTION_PASSWORD.'],
  ['old-key-style', 'Update the budget encryption in Actual.'],
  ['unsupported-key', 'Check the Actual SDK and server versions.'],
  [
    'out-of-sync-migrations',
    'Check the budget and Actual SDK/server compatibility.',
  ],
]);

function actualError(error: unknown, stage: string): Error {
  const code =
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
      ? error.code
      : undefined;
  const hint = code ? errorHints.get(code) : undefined;
  return new Error(
    `Actual validation failed while ${stage}${hint ? ` (${code}). ${hint}` : '. Check connectivity, credentials, Sync ID, and SDK/server compatibility.'}`,
    { cause: error },
  );
}

type ActualSdk = typeof import('@actual-app/api');
export type ActualTransaction = Awaited<
  ReturnType<ActualSdk['getTransactions']>
>[number];
export type ActualPayoutData =
  | { valid: false; issues: ActualValidationIssue[] }
  | {
      valid: true;
      config: ResolvedActualConfig;
      issues: [];
      transactions: ActualTransaction[];
      payees: Awaited<ReturnType<ActualSdk['getPayees']>>;
      categories: APICategoryEntity[];
      categoryGroups: APICategoryGroupEntity[];
    };
export type ValidActualPayoutData = Extract<ActualPayoutData, { valid: true }>;
export class ActualStateError extends Error {}

export type ActualCategoryChange = {
  expectedTransaction: ActualTransaction;
  partId: string;
  categoryId: string;
};
export type ActualSplitChange = {
  expectedTransaction: ActualTransaction;
  parts: { partId: string | null; amount: number; categoryId: string }[];
};
type ActualFixResult = {
  status: 'applied' | 'stale';
  data: ValidActualPayoutData;
};
export type ActualPayoutSession = {
  read(): Promise<ActualPayoutData>;
  sync(): Promise<void>;
  applyCategory(change: ActualCategoryChange): Promise<ActualFixResult>;
  applySplit(change: ActualSplitChange): Promise<ActualFixResult>;
};

async function readReferences(api: ActualSdk, config: IntegrationConfig) {
  const accounts = await api.getAccounts();
  const categories = await api.getCategories();
  const groups = config.version !== 1 ? await api.getCategoryGroups() : [];
  return {
    result: resolveReferences(config, accounts, categories, groups),
    categories,
    groups,
  };
}

export async function validateActual(
  config: IntegrationConfig,
  connection: ActualConnection,
): Promise<ActualValidationResult> {
  return withActualBudget(
    connection,
    async (api) => (await readReferences(api, config)).result,
  );
}

export async function readActualPayoutData(
  config: IntegrationConfig,
  connection: ActualConnection,
  range: { from: string; to: string },
): Promise<ActualPayoutData> {
  return withActualBudget(connection, (api) =>
    readPayoutData(api, config, range),
  );
}

async function readPayoutData(
  api: ActualSdk,
  config: IntegrationConfig,
  range: { from: string; to: string },
): Promise<ActualPayoutData> {
  const { result, categories, groups } = await readReferences(api, config);
  if (!result.valid) return result;
  const categoryGroups =
    config.version === 1 ? await api.getCategoryGroups() : groups;
  const transactions = await api.getTransactions(
    result.config.actual.accountId,
    range.from,
    range.to,
  );
  const payees = await api.getPayees();
  return { ...result, transactions, payees, categories, categoryGroups };
}

export function actualTransactionFamily(
  data: ValidActualPayoutData,
  id: string,
) {
  const transaction = data.transactions.find(
    (transaction) =>
      transaction.id === id && !transaction._deleted && !transaction.tombstone,
  );
  if (!transaction) return undefined;
  return transaction.is_parent
    ? {
        ...transaction,
        subtransactions:
          transaction.subtransactions ??
          data.transactions.filter(
            (child) =>
              child.parent_id === transaction.id &&
              !child._deleted &&
              !child.tombstone,
          ),
      }
    : transaction;
}

export function withActualPayoutSession<T>(
  config: IntegrationConfig,
  connection: ActualConnection,
  range: { from: string; to: string },
  operation: (session: ActualPayoutSession) => Promise<T>,
): Promise<T> {
  return withActualBudget(connection, async (api, guard) => {
    async function read() {
      guard.stage('reading budget data');
      return readPayoutData(api, config, range);
    }
    async function readValid() {
      const data = await read();
      if (!data.valid)
        throw new ActualStateError(
          'Actual configuration is no longer valid; no replacement category was inferred.',
        );
      return data;
    }
    async function sync() {
      guard.stage('syncing the budget');
      // The SDK may join an older in-flight sync; follow it with a fresh one.
      await api.sync();
      await api.sync();
    }
    async function writeAndVerify(
      write: () => Promise<unknown>,
      valid: (data: ValidActualPayoutData) => boolean,
    ): Promise<ActualFixResult> {
      guard.writing();
      await write();
      async function verify() {
        const data = await readValid();
        guard.stage('verifying the approved transaction change');
        if (!valid(data))
          throw new ActualStateError(
            'Actual transaction update could not be verified without unapproved changes. Stop and review the budget before retrying.',
          );
        return data;
      }
      await verify();
      await sync();
      const data = await verify();
      guard.verified();
      return { status: 'applied', data };
    }
    return operation({
      read,
      sync,
      async applyCategory({ expectedTransaction, partId, categoryId }) {
        const before = await readValid();
        const transaction = actualTransactionFamily(
          before,
          expectedTransaction.id,
        );
        const part = transaction?.subtransactions?.find(
          (part) => part.id === partId,
        );
        const category = before.categories.find(
          (category) => category.id === categoryId,
        );
        if (
          !transaction?.is_parent ||
          !isDeepStrictEqual(transaction, expectedTransaction) ||
          !part?.is_child ||
          part.parent_id !== transaction.id ||
          part.account !== transaction.account ||
          !category ||
          !before.categoryGroups.some((group) => group.id === category.group_id)
        ) {
          return { status: 'stale', data: before };
        }
        const transactionId = transaction.id;
        const expected = structuredClone(transaction);
        const changed = expected.subtransactions?.find(
          (part) => part.id === partId,
        );
        if (!changed)
          throw new ActualStateError(
            'Actual split part disappeared before the category change.',
          );
        changed.category = categoryId;
        return writeAndVerify(
          () => api.updateTransaction(partId, { category: categoryId }),
          (data) =>
            isDeepStrictEqual(
              actualTransactionFamily(data, transactionId),
              expected,
            ),
        );
      },
      async applySplit({ expectedTransaction, parts }) {
        const before = await readValid();
        const transaction = actualTransactionFamily(
          before,
          expectedTransaction.id,
        );
        if (
          !transaction ||
          !isDeepStrictEqual(transaction, expectedTransaction)
        )
          return { status: 'stale', data: before };
        const currentParts = transaction.is_parent
          ? (transaction.subtransactions ?? [])
          : [];
        const payeeIds = new Set(
          [transaction, ...currentParts].flatMap((part) =>
            part.payee ? [part.payee] : [],
          ),
        );
        if (
          transaction.is_child ||
          transaction.parent_id ||
          transaction.transfer_id ||
          currentParts.some((part) => part.transfer_id) ||
          before.payees.some(
            (payee) => payeeIds.has(payee.id) && payee.transfer_acct,
          )
        )
          throw new ActualStateError(
            'Transfer transactions cannot be rebuilt as payout splits.',
          );
        if (
          !parts.length ||
          sumAmounts(parts.map((part) => part.amount)) !== transaction.amount
        )
          throw new ActualStateError(
            'Proposed splits do not reconcile to the unchanged deposit total.',
          );
        const reused = parts.flatMap((part) =>
          part.partId ? [part.partId] : [],
        );
        if (
          new Set(reused).size !== reused.length ||
          reused.some((id) => !currentParts.some((part) => part.id === id))
        )
          throw new ActualStateError(
            'Proposed split part identities are invalid.',
          );
        if (
          parts.some(
            (part) =>
              !before.categories.some(
                (category) =>
                  category.id === part.categoryId &&
                  before.categoryGroups.some(
                    (group) => group.id === category.group_id,
                  ),
              ),
          )
        )
          return { status: 'stale', data: before };
        const next = parts.map((part, index): ActualTransaction => {
          const previous = currentParts.find(
            (current) => current.id === part.partId,
          );
          return {
            ...(previous ?? { payee: transaction.payee ?? null }),
            id: part.partId ?? randomUUID(),
            account: transaction.account,
            date: transaction.date,
            amount: part.amount,
            category: part.categoryId,
            sort_order: -(index + 1),
          };
        });
        const transactionId = transaction.id;
        const parentChanges = [
          'category',
          'subtransactions',
          'is_parent',
          'is_child',
          'parent_id',
          'error',
        ];
        const partChanges = ['amount', 'category', 'sort_order', 'error'];
        function metadata(record: ActualTransaction, allowed: string[]) {
          return Object.fromEntries(
            Object.entries(record).filter(
              ([key, value]) => !allowed.includes(key) && value != null,
            ),
          );
        }
        return writeAndVerify(
          async () => {
            await api.updateTransaction(transactionId, {
              category: '',
              subtransactions: next,
            });
            // Parent updates replace blank child payees with the parent's payee.
            if (transaction.payee) {
              for (const child of next) {
                if (reused.includes(child.id) && child.payee == null)
                  await api.updateTransaction(child.id, { payee: null });
              }
            }
          },
          (data) => {
            const changed = actualTransactionFamily(data, transactionId);
            const children = changed?.subtransactions ?? [];
            if (
              !changed?.is_parent ||
              changed.is_child ||
              changed.parent_id ||
              Boolean(changed.category) ||
              changed.error != null ||
              !isDeepStrictEqual(
                metadata(changed, parentChanges),
                metadata(transaction, parentChanges),
              ) ||
              children.length !== next.length ||
              new Set(children.map((part) => part.id)).size !== next.length
            )
              return false;
            return next.every((expected) => {
              const child = children.find((part) => part.id === expected.id);
              if (
                !child?.is_child ||
                child.is_parent ||
                child.parent_id !== transactionId ||
                child.account !== transaction.account ||
                child.date !== transaction.date ||
                child.amount !== expected.amount ||
                child.category !== expected.category
              )
                return false;
              const previous = currentParts.find(
                (part) => part.id === expected.id,
              );
              return previous
                ? isDeepStrictEqual(
                    metadata(child, partChanges),
                    metadata(previous, partChanges),
                  )
                : (child.payee ?? null) === (transaction.payee ?? null) &&
                    child.notes == null;
            });
          },
        );
      },
    });
  });
}

type BudgetGuard = {
  stage(value: string): void;
  writing(): void;
  verified(): void;
};

async function withActualBudget<T>(
  connection: ActualConnection,
  read: (api: ActualSdk, guard: BudgetGuard) => Promise<T>,
): Promise<T> {
  let api: ActualSdk | undefined;
  let budgetControl: Awaited<ReturnType<ActualSdk['init']>> | undefined;
  let directory: string | undefined;
  let stage = 'loading the SDK';
  const errors: Error[] = [];
  let result: { value: T } | undefined;
  let writeAttempted = false;
  let uncertainWrite = false;
  let shutdownFailed = false;
  try {
    api = await import('@actual-app/api');
    stage = 'creating the temporary budget directory';
    directory = await mkdtemp(join(tmpdir(), 'actual-stripe-validation-'));
    stage = 'connecting to the server';
    budgetControl = await api.init({
      dataDir: directory,
      serverURL: connection.serverURL,
      password: connection.password,
      verbose: false,
    });
    stage = 'downloading the budget';
    await api.downloadBudget(
      connection.syncId,
      connection.encryptionPassword === undefined
        ? {}
        : { password: connection.encryptionPassword },
    );
    stage = 'reading budget data';
    result = {
      value: await read(api, {
        stage(value) {
          stage = value;
        },
        writing() {
          if (!budgetControl)
            throw new ActualStateError(
              'Actual SDK budget control is unavailable; no category update was attempted.',
            );
          stage = 'updating a split category';
          writeAttempted = true;
          uncertainWrite = true;
        },
        verified() {
          uncertainWrite = false;
        },
      }),
    };
  } catch (error) {
    errors.push(
      error instanceof ActualStateError ? error : actualError(error, stage),
    );
  } finally {
    if (api) {
      let safeToShutdown = true;
      if (writeAttempted && budgetControl) {
        try {
          // SDK shutdown syncs implicitly; close first to prevent retrying a write.
          await budgetControl.send('close-budget');
        } catch (error) {
          safeToShutdown = false;
          shutdownFailed = true;
          errors.push(
            actualError(
              error,
              'closing the budget without syncing; automatic SDK shutdown was skipped to prevent an unverified upload',
            ),
          );
        }
      }
      if (safeToShutdown) {
        try {
          await api.shutdown();
        } catch (error) {
          shutdownFailed = true;
          errors.push(actualError(error, 'shutting down the SDK'));
        }
      }
    }
    if (directory && (uncertainWrite || (writeAttempted && shutdownFailed))) {
      errors.push(
        new Error(
          `Private Actual recovery copy retained at ${JSON.stringify(directory)}. The latest write may have reached the server; run read-only validation before retrying. This directory contains sensitive budget data.`,
        ),
      );
    } else if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        errors.push(
          new Error(
            `Cannot remove temporary Actual budget directory ${JSON.stringify(directory)}; remove it manually.`,
            { cause: error },
          ),
        );
      }
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      errors.map((error) => error.message).join(' '),
    );
  }
  if (!result) {
    throw new Error('Actual validation completed without a result.');
  }
  return result.value;
}
