import type Stripe from 'stripe';
import type { ActualPayoutData, ActualTransaction } from './actual.js';
import type { IdConfig, ResolvedIntegrationRules } from './config.js';
import { type DateRange, parseDateRange } from './dates.js';
import { buildPreview, type Movement, sumAmounts } from './preview.js';
import { collectMovements } from './stripe.js';

export type PayoutBatch = {
  payout: Stripe.Payout;
  movements: Movement[];
  issues: string[];
};
type CategoryTotal = { categoryId: string; amount: number };
export const payoutIssueMessages = {
  missingActual: 'No matching Actual deposit found in the searched date range.',
  uncodedActual:
    'Actual deposit contains uncategorised or invalid split lines.',
  categoryMismatch:
    'Actual category totals differ from the expected Stripe allocation.',
} as const;
type MatchMethod = 'payout-id' | 'bank-reference' | 'amount-date';
type Candidate = {
  transaction: ActualTransaction;
  references: Set<string>;
  payoutIds: Set<string>;
  text: string;
};
const day = 86400;

export function readPayoutOptions(
  currency: string | undefined,
  tolerance: string | undefined,
) {
  const code = currency?.trim().toUpperCase();
  if (!code || !Intl.supportedValuesOf('currency').includes(code)) {
    throw new Error(
      'Specify --currency using the Actual budget currency, for example NZD.',
    );
  }
  if (
    new Intl.NumberFormat('en', {
      style: 'currency',
      currency: code,
    }).resolvedOptions().maximumFractionDigits !== 2
  ) {
    throw new Error(
      'Payout validation currently requires a two-decimal budget currency, for example NZD.',
    );
  }
  const dateToleranceDays = tolerance === undefined ? 3 : Number(tolerance);
  if (
    (tolerance !== undefined && !/^\d+$/.test(tolerance)) ||
    !Number.isSafeInteger(dateToleranceDays) ||
    dateToleranceDays < 0
  ) {
    throw new Error(
      '--date-tolerance-days must be a nonnegative safe integer.',
    );
  }
  return { currency: code.toLowerCase(), dateToleranceDays };
}

export function payoutSearchRange(range: DateRange, tolerance: number) {
  function date(timestamp: number) {
    const value = new Date(timestamp * 1000);
    if (!Number.isFinite(value.getTime()))
      throw new Error(
        'Payout date search window is outside the supported calendar range.',
      );
    const result = value.toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(result))
      throw new Error('Payout date search window must use four-digit years.');
    return result;
  }
  return {
    from: date(range.gte - tolerance * day),
    // Actual's transaction query includes its end date.
    to: date(range.lt - day + tolerance * day),
  };
}

export async function collectPayouts(
  stripe: Stripe,
  range: DateRange,
  currency: string,
  integrations?: ResolvedIntegrationRules,
): Promise<PayoutBatch[]> {
  const result: PayoutBatch[] = [];
  const ids = new Set<string>();
  for await (const payout of stripe.payouts.list({
    arrival_date: { gte: range.gte, lt: range.lt },
    limit: 100,
  })) {
    if (ids.has(payout.id))
      throw new Error('Stripe returned a duplicate payout ID.');
    ids.add(payout.id);
    sumAmounts([payout.amount]);
    const issues: string[] = [];
    if (payout.amount <= 0)
      issues.push('Nonpositive payout amount requires review.');
    if (payout.status !== 'paid')
      issues.push(`Payout is ${payout.status}, not paid.`);
    if (!payout.automatic)
      issues.push('Manual payouts cannot be itemised by Stripe.');
    if (payout.reconciliation_status !== 'completed')
      issues.push('Payout reconciliation is not completed.');
    if (payout.currency !== currency)
      issues.push(
        `Payout currency ${payout.currency} differs from budget currency ${currency}; no FX conversion inferred.`,
      );
    const movements =
      issues.length === 0
        ? (
            await collectMovements(stripe, { payout: payout.id }, integrations)
          ).filter(
            (movement) =>
              !(
                movement.type === 'payout' &&
                (movement.sourceId === payout.id ||
                  movement.id === payout.balance_transaction)
              ),
          )
        : [];
    result.push({ payout, movements, issues });
  }
  return result;
}

function containsReference(text: string, value: string) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'i').test(
    text,
  );
}

function categoryTotals(
  lines: { categoryId: string | null | undefined; amount: number }[],
): CategoryTotal[] {
  const totals = new Map<string, number>();
  for (const line of lines) {
    if (line.categoryId)
      totals.set(
        line.categoryId,
        sumAmounts([totals.get(line.categoryId) ?? 0, line.amount]),
      );
  }
  return [...totals]
    .filter(([, amount]) => amount !== 0)
    .map(([categoryId, amount]) => ({ categoryId, amount }))
    .sort((left, right) => left.categoryId.localeCompare(right.categoryId));
}

function movementRange(movements: Movement[], range: DateRange): DateRange {
  const first = movements.reduce(
    (minimum, movement) => Math.min(minimum, movement.created),
    range.gte,
  );
  const last = movements.reduce(
    (maximum, movement) => Math.max(maximum, movement.created),
    range.lt - 1,
  );
  return parseDateRange(
    new Date(first * 1000).toISOString().slice(0, 10),
    new Date((last + day) * 1000).toISOString().slice(0, 10),
  );
}

function candidatesFor(
  batch: PayoutBatch,
  candidates: Candidate[],
  currency: string,
  tolerance: number,
): { candidate: Candidate; method: MatchMethod }[] {
  if (batch.payout.currency !== currency) return [];
  // Payout IDs and bank-trace references share priority. Do not hide reference
  // conflicts or amount mismatches by falling back to an amount/date match.
  const references = candidates.filter((candidate) =>
    candidate.references.has(batch.payout.id),
  );
  if (references.length > 0) {
    return references.map((candidate) => ({
      candidate,
      method: candidate.payoutIds.has(batch.payout.id)
        ? 'payout-id'
        : 'bank-reference',
    }));
  }
  // Fallback requires an unreferenced Stripe deposit, the exact amount, and a
  // date within tolerance of the payout's UTC arrival day.
  return candidates
    .filter(
      ({ transaction, references, text }) =>
        references.size === 0 &&
        /\bstripe\b/i.test(text) &&
        transaction.amount === batch.payout.amount &&
        Math.abs(
          Date.parse(`${transaction.date}T00:00:00Z`) / 1000 -
            Math.floor(batch.payout.arrival_date / day) * day,
        ) <=
          tolerance * day,
    )
    .map((candidate) => ({ candidate, method: 'amount-date' }));
}

// Match bank deposits independently of category allocation, checking all payouts
// together so shared deposits and conflicting references require review.
function matchPayouts(
  batches: PayoutBatch[],
  actual: Pick<
    Extract<ActualPayoutData, { valid: true }>,
    'transactions' | 'payees'
  >,
  accountId: string,
  currency: string,
  dateToleranceDays: number,
) {
  const payees = new Map(actual.payees.map((payee) => [payee.id, payee.name]));
  const candidates: Candidate[] = actual.transactions
    .filter(
      (transaction) =>
        transaction.account === accountId &&
        !transaction.is_child &&
        !transaction.parent_id &&
        !transaction.tombstone &&
        !transaction._deleted &&
        !transaction.starting_balance_flag,
    )
    .map((transaction) => {
      const text = [
        transaction.imported_id,
        transaction.imported_payee,
        transaction.notes,
        transaction.payee ? payees.get(transaction.payee) : undefined,
      ]
        .filter(Boolean)
        .join('\n');
      // Retain IDs outside this batch too, so fallback cannot claim a deposit
      // that explicitly belongs to another payout.
      const payoutIds = new Set(text.match(/\bpo_[a-zA-Z0-9_]+\b/g) ?? []);
      const references = new Set(payoutIds);
      for (const { payout } of batches) {
        if (
          payout.trace_id?.status === 'supported' &&
          payout.trace_id.value &&
          containsReference(text, payout.trace_id.value)
        )
          references.add(payout.id);
      }
      return { transaction, text, payoutIds, references };
    });
  const matches = batches.map((batch) => ({
    batch,
    choices: candidatesFor(batch, candidates, currency, dateToleranceDays),
  }));
  // Count every candidate, including ambiguous choices, before selecting any
  // deposit. Greedy selection would make the result depend on payout order.
  const uses = new Map<string, number>();
  for (const { choices } of matches) {
    for (const { candidate } of choices)
      uses.set(
        candidate.transaction.id,
        (uses.get(candidate.transaction.id) ?? 0) + 1,
      );
  }
  return matches.map(({ batch, choices }) => {
    const selected = choices.length === 1 ? choices[0] : undefined;
    const transaction = selected?.candidate.transaction;
    const issues: string[] = [];
    if (!transaction) {
      issues.push(
        choices.length === 0
          ? payoutIssueMessages.missingActual
          : 'Multiple Actual deposits match this payout.',
      );
    } else {
      if (
        selected.candidate.references.size > 1 ||
        uses.get(transaction.id) !== 1
      )
        issues.push(
          'Conflicting or ambiguous payout references; an Actual deposit cannot satisfy multiple payouts.',
        );
      if (transaction.amount !== batch.payout.amount)
        issues.push(
          `Deposit amount differs: expected ${batch.payout.amount}, actual ${transaction.amount}.`,
        );
    }
    return {
      batch,
      transaction,
      matchMethod: selected?.method ?? null,
      candidateTransactionIds: choices.map(
        ({ candidate }) => candidate.transaction.id,
      ),
      issues,
    };
  });
}

export function analyzePayouts(
  batches: PayoutBatch[],
  actual: Extract<ActualPayoutData, { valid: true }>,
  config: IdConfig,
  range: DateRange,
  currency: string,
  dateToleranceDays: number,
) {
  const categories = new Map(
    actual.categories.map((category) => [category.id, category]),
  );
  const groups = new Map(
    actual.categoryGroups.map((group) => [group.id, group]),
  );
  function displayCategories(
    totals: CategoryTotal[],
    issues: string[],
    block: (issue: string) => void,
  ) {
    return totals.map(({ categoryId, amount }) => {
      const category = categories.get(categoryId);
      const group = category ? groups.get(category.group_id) : undefined;
      let issue: string | undefined;
      if (!category) {
        issue = `Actual category ${JSON.stringify(categoryId)} not found; group and name are unavailable.`;
      } else if (!group) {
        issue = `Actual category group ${JSON.stringify(category.group_id)} not found for category ${JSON.stringify(category.name)}.`;
      }
      if (issue && !issues.includes(issue)) {
        block(issue);
      }
      return {
        categoryGroup: group?.name ?? null,
        categoryName: category?.name ?? null,
        amount,
      };
    });
  }
  const matches = matchPayouts(
    batches,
    actual,
    config.actual.accountId,
    currency,
    dateToleranceDays,
  );
  const analyses = matches.map((match) => {
    const { batch, transaction } = match;
    const issues = [...batch.issues];
    const blockers = [...batch.issues];
    const splitRepairBlockers = [...batch.issues];
    function block(issue: string, repairable = false) {
      issues.push(issue);
      blockers.push(issue);
      if (!repairable) splitRepairBlockers.push(issue);
    }
    let expectedCategories: CategoryTotal[] = [];
    let allocationComplete = false;
    const foreignMovements = batch.movements.some(
      (movement) => movement.currency !== currency,
    );
    if (foreignMovements)
      block(
        'Payout contains ledger entries in a different currency; no FX conversion inferred.',
      );
    const canAllocate = batch.issues.length === 0 && !foreignMovements;
    if (canAllocate) {
      const allocation = buildPreview(
        batch.movements,
        config,
        movementRange(batch.movements, range),
      );
      for (const movement of allocation.movements)
        movement.issues.forEach((issue) => block(`${movement.id}: ${issue}`));
      if (allocation.needsReview && issues.length === 0)
        block('Stripe allocation requires review.');
      if (
        sumAmounts(batch.movements.map((movement) => movement.net)) !==
        batch.payout.amount
      )
        block('Itemised Stripe net does not reconcile to the payout amount.');
      const entries = allocation.movements.flatMap(
        (movement) => movement.entries,
      );
      if (entries.some((entry) => !entry.categoryId))
        block('Stripe contains activity without a verifiable category.');
      expectedCategories = categoryTotals(entries);
      allocationComplete = issues.length === 0;
    }
    // Allocation completeness describes Stripe data alone; deposit-matching
    // failures still block validation and repairs without changing that flag.
    for (const issue of match.issues) block(issue);
    let actualCategories: CategoryTotal[] = [];
    let lines: ActualTransaction[] = [];
    if (transaction) {
      lines = transaction.is_parent
        ? (transaction.subtransactions ??
          actual.transactions.filter(
            (child) =>
              child.parent_id === transaction.id &&
              !child.tombstone &&
              !child._deleted,
          ))
        : [transaction];
      if (sumAmounts(lines.map((line) => line.amount)) !== transaction.amount)
        block('Actual split total does not equal the deposit amount.', true);
      if (transaction.transfer_id || lines.some((line) => line.transfer_id))
        block(
          'Deposit is coded as a transfer rather than categorised income and fees.',
        );
      if (lines.some((line) => !line.category || line.is_parent))
        issues.push(payoutIssueMessages.uncodedActual);
      actualCategories = categoryTotals(
        lines.map((line) => ({
          categoryId: line.category,
          amount: line.amount,
        })),
      );
      if (
        allocationComplete &&
        JSON.stringify(expectedCategories) !== JSON.stringify(actualCategories)
      )
        issues.push(payoutIssueMessages.categoryMismatch);
    }
    const displayedExpectedCategories = displayCategories(
      expectedCategories,
      issues,
      block,
    );
    const displayedActualCategories = displayCategories(
      actualCategories,
      issues,
      (issue) => block(issue, true),
    );
    const report = {
      payoutId: batch.payout.id,
      arrivalDate: new Date(batch.payout.arrival_date * 1000)
        .toISOString()
        .slice(0, 10),
      currency: batch.payout.currency,
      payoutStatus: batch.payout.status,
      status: issues.length === 0 ? 'valid' : 'needs-review',
      matchMethod: match.matchMethod,
      candidateTransactionIds: match.candidateTransactionIds,
      actualTransactionId: transaction?.id ?? null,
      expectedAmount: batch.payout.amount,
      actualAmount: transaction?.amount ?? null,
      expectedCategories: displayedExpectedCategories,
      allocationComplete,
      actualCategories: displayedActualCategories,
      issues,
    };
    return {
      report,
      transaction,
      lines,
      expectedCategories,
      blockers,
      splitRepairBlockers,
    };
  });
  const payouts = analyses.map((analysis) => analysis.report);
  const report = {
    mode: 'validate-payouts',
    accountId: config.actual.accountId,
    currency,
    range: {
      from: range.from,
      to: range.to,
      timeZone: 'UTC',
      endExclusive: true,
    },
    actualSearchRange: {
      ...payoutSearchRange(range, dateToleranceDays),
      endInclusive: true,
    },
    dateToleranceDays,
    needsReview: payouts.some((payout) => payout.status !== 'valid'),
    payouts,
  };
  return { report, analyses };
}

export function buildPayoutReport(...args: Parameters<typeof analyzePayouts>) {
  return analyzePayouts(...args).report;
}

export type PayoutReport = ReturnType<typeof buildPayoutReport>;
