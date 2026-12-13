import type { ActualTransaction, ValidActualPayoutData } from './actual.js';
import type { IdConfig } from './config.js';
import type { DateRange } from './dates.js';
import { analyzePayouts, type PayoutBatch } from './payouts.js';
import { sumAmounts } from './preview.js';

export type PayoutFixContext = {
  batches: PayoutBatch[];
  config: IdConfig;
  range: DateRange;
  currency: string;
  dateToleranceDays: number;
};
export type FixDecision = 'yes' | 'no' | 'quit';
export type CategoryLabel = { categoryGroup: string; categoryName: string };
export type CategoryFixProposal = {
  ruleId: 'split-part-category';
  payoutId: string;
  arrivalDate: string;
  currency: string;
  matchMethod: 'payout-id' | 'bank-reference';
  transactionId: string;
  partId: string;
  amount: number;
  from: CategoryLabel | null;
  to: CategoryLabel & { categoryId: string };
  snapshot: {
    transaction: ActualTransaction;
    categories: ValidActualPayoutData['categories'];
    categoryGroups: ValidActualPayoutData['categoryGroups'];
    payees: ValidActualPayoutData['payees'];
  };
};
export type SplitPart = {
  partId: string | null;
  amount: number;
  category: CategoryLabel | null;
  notes: string | null;
  payee: string | null;
};
export type PlannedSplitPart = Omit<SplitPart, 'category'> & {
  categoryId: string;
  category: CategoryLabel;
};
export type SplitFixProposal = Omit<
  CategoryFixProposal,
  'ruleId' | 'partId' | 'from' | 'to'
> & {
  ruleId: 'payout-split-allocation';
  partId: null;
  from: { isSplit: boolean; parts: SplitPart[] };
  to: { parts: PlannedSplitPart[] };
};
export type FixProposal = CategoryFixProposal | SplitFixProposal;
export type FixOutcome =
  | (Omit<CategoryFixProposal, 'snapshot' | 'to'> & {
      to: CategoryLabel;
      status: 'applied' | 'declined' | 'stale';
    })
  | (Omit<SplitFixProposal, 'snapshot' | 'to'> & {
      to: { parts: SplitPart[] };
      status: 'applied' | 'declined' | 'stale';
    });
export type FixSummary = {
  cancelled: boolean;
  changes: FixOutcome[];
  skippedPayouts: { payoutId: string; reason: string }[];
};
type Analysis = ReturnType<typeof analyzePayouts>['analyses'][number];
type RuleResult = { proposals: FixProposal[]; reason?: string };
type FixRule = (
  analysis: Analysis,
  actual: ValidActualPayoutData,
) => RuleResult;

function fixSnapshot(
  transaction: ActualTransaction,
  lines: ActualTransaction[],
  expected: Analysis['expectedCategories'],
  actual: ValidActualPayoutData,
) {
  const categoryIds = new Set([
    ...lines.flatMap((line) => (line.category ? [line.category] : [])),
    ...expected.map((category) => category.categoryId),
  ]);
  const categories = actual.categories.filter((category) =>
    categoryIds.has(category.id),
  );
  const groupIds = new Set(categories.map((category) => category.group_id));
  const payeeIds = new Set(
    [transaction, ...lines].flatMap((line) => (line.payee ? [line.payee] : [])),
  );
  return structuredClone({
    transaction: transaction.is_parent
      ? { ...transaction, subtransactions: lines }
      : transaction,
    categories,
    categoryGroups: actual.categoryGroups.filter((group) =>
      groupIds.has(group.id),
    ),
    payees: actual.payees.filter((payee) => payeeIds.has(payee.id)),
  });
}

function categoryLabels(actual: ValidActualPayoutData) {
  const categories = new Map(
    actual.categories.map((category) => [category.id, category]),
  );
  const groups = new Map(
    actual.categoryGroups.map((group) => [group.id, group]),
  );
  return (id: string): CategoryLabel | undefined => {
    const category = categories.get(id);
    const group = category && groups.get(category.group_id);
    return category && group
      ? { categoryGroup: group.name, categoryName: category.name }
      : undefined;
  };
}

const splitPartCategories: FixRule = (analysis, actual) => {
  const { transaction, lines, report, blockers, expectedCategories } = analysis;
  const skip = (reason: string): RuleResult => ({ proposals: [], reason });
  if (!report.allocationComplete || blockers.length)
    return skip('Payout has non-coding validation issues.');
  if (
    report.matchMethod !== 'payout-id' &&
    report.matchMethod !== 'bank-reference'
  )
    return skip('Fixes require a payout-ID or bank-reference match.');
  if (!transaction?.is_parent || !lines.length)
    return skip('This rule only changes existing split parts.');
  const ids = new Set(lines.map((line) => line.id));
  if (
    ids.size !== lines.length ||
    lines.some(
      (line) =>
        !line.id ||
        line.id === transaction.id ||
        !line.is_child ||
        line.is_parent ||
        line.parent_id !== transaction.id ||
        line.account !== transaction.account ||
        line.tombstone ||
        line._deleted ||
        line.transfer_id,
    )
  )
    return skip('Split part identities or relationships are invalid.');
  const payeeIds = new Set(
    [transaction, ...lines].flatMap((line) => (line.payee ? [line.payee] : [])),
  );
  const payees = actual.payees.filter((payee) => payeeIds.has(payee.id));
  if (payees.some((payee) => payee.transfer_acct))
    return skip('Transfer payees cannot be changed by category fixes.');
  const label = categoryLabels(actual);
  if (lines.some((line) => line.category && !label(line.category)))
    return skip('A split category reference is unavailable.');
  const replacements = new Map<string, string>();
  for (const line of lines) {
    const matches = expectedCategories.filter(
      (category) => category.amount === line.amount,
    );
    const target = matches.length === 1 ? matches[0] : undefined;
    if (line.amount !== 0 && target && target.categoryId !== line.category)
      replacements.set(line.id, target.categoryId);
  }
  const simulated = new Map<string, number>();
  for (const line of lines) {
    const categoryId = replacements.get(line.id) ?? line.category;
    if (!categoryId || !label(categoryId))
      return skip('Part amounts do not identify unambiguous categories.');
    simulated.set(
      categoryId,
      sumAmounts([simulated.get(categoryId) ?? 0, line.amount]),
    );
  }
  const nonzero = [...simulated].filter(([, amount]) => amount !== 0);
  if (
    !replacements.size ||
    nonzero.length !== expectedCategories.length ||
    expectedCategories.some(
      ({ categoryId, amount }) => simulated.get(categoryId) !== amount,
    )
  )
    return skip(
      'Exact-amount category changes cannot fully reconcile this split.',
    );
  const snapshot = fixSnapshot(transaction, lines, expectedCategories, actual);
  const proposals: CategoryFixProposal[] = [];
  for (const line of lines) {
    const categoryId = replacements.get(line.id);
    if (!categoryId) continue;
    const target = label(categoryId);
    if (!target)
      throw new Error('Fix target category disappeared during planning.');
    proposals.push({
      ruleId: 'split-part-category',
      payoutId: report.payoutId,
      arrivalDate: report.arrivalDate,
      currency: report.currency,
      matchMethod: report.matchMethod,
      transactionId: transaction.id,
      partId: line.id,
      amount: line.amount,
      from: line.category ? (label(line.category) ?? null) : null,
      to: { ...target, categoryId },
      snapshot,
    });
  }
  return { proposals };
};

const payoutSplitAllocation: FixRule = (analysis, actual) => {
  const {
    transaction,
    lines,
    expectedCategories,
    report,
    splitRepairBlockers,
  } = analysis;
  const skip = (reason: string): RuleResult => ({ proposals: [], reason });
  if (!report.allocationComplete || splitRepairBlockers.length)
    return skip(
      'Payout has unresolved allocation, matching, amount, or transfer issues.',
    );
  if (
    report.matchMethod !== 'payout-id' &&
    report.matchMethod !== 'bank-reference'
  )
    return skip('Fixes require a payout-ID or bank-reference match.');
  if (
    !transaction ||
    !expectedCategories.length ||
    sumAmounts(expectedCategories.map((category) => category.amount)) !==
      transaction.amount
  )
    return skip(
      'The expected allocation must reconcile to the unchanged deposit total.',
    );
  if (
    transaction.is_parent &&
    (!lines.length ||
      new Set(lines.map((line) => line.id)).size !== lines.length ||
      lines.some(
        (line) =>
          !line.id ||
          line.id === transaction.id ||
          !line.is_child ||
          line.is_parent ||
          line.parent_id !== transaction.id ||
          line.account !== transaction.account ||
          line._deleted ||
          line.tombstone,
      ))
  )
    return skip('Split part identities or relationships are invalid.');
  const snapshot = fixSnapshot(transaction, lines, expectedCategories, actual);
  if (snapshot.payees.some((payee) => payee.transfer_acct))
    return skip('Transfer payees cannot be changed by allocation fixes.');
  const label = categoryLabels(actual);
  const payees = new Map(actual.payees.map((payee) => [payee.id, payee.name]));
  const available = transaction.is_parent ? [...lines] : [];
  const assigned = new Map<string, ActualTransaction>();
  function assign(categoryId: string, line: ActualTransaction) {
    assigned.set(categoryId, line);
    available.splice(available.indexOf(line), 1);
  }
  for (const target of expectedCategories) {
    const candidates = available.filter(
      (line) => line.category === target.categoryId,
    );
    const selected =
      candidates.find((line) => line.amount === target.amount) ?? candidates[0];
    if (selected) assign(target.categoryId, selected);
  }
  for (const target of expectedCategories.filter(
    (target) => !assigned.has(target.categoryId),
  )) {
    const candidates = available.filter(
      (line) => line.amount === target.amount,
    );
    const targets = expectedCategories.filter(
      (other) =>
        !assigned.has(other.categoryId) && other.amount === target.amount,
    );
    if (candidates.length === 1 && targets.length === 1 && candidates[0])
      assign(target.categoryId, candidates[0]);
  }
  const remaining = expectedCategories.filter(
    (target) => !assigned.has(target.categoryId),
  );
  if (
    remaining.length === 1 &&
    available.length === 1 &&
    remaining[0] &&
    available[0]
  )
    assign(remaining[0].categoryId, available[0]);
  function details(line: ActualTransaction): SplitPart {
    return {
      partId: line.id,
      amount: line.amount,
      category: line.category
        ? (label(line.category) ?? {
            categoryGroup: '(unavailable)',
            categoryName: '(missing category)',
          })
        : null,
      notes: line.notes ?? null,
      payee: line.payee ? (payees.get(line.payee) ?? '(missing payee)') : null,
    };
  }
  const parts: PlannedSplitPart[] = [];
  for (const target of expectedCategories) {
    const category = label(target.categoryId);
    if (!category) return skip('An expected category or group is unavailable.');
    const existing = assigned.get(target.categoryId);
    const payee = existing ? existing.payee : transaction.payee;
    parts.push({
      partId: existing?.id ?? null,
      amount: target.amount,
      categoryId: target.categoryId,
      category,
      notes: existing?.notes ?? null,
      payee: payee ? (payees.get(payee) ?? '(missing payee)') : null,
    });
  }
  const positions = new Map(lines.map((line, index) => [line.id, index]));
  parts.sort(
    (left, right) =>
      (positions.get(left.partId ?? '') ?? lines.length) -
      (positions.get(right.partId ?? '') ?? lines.length),
  );
  return {
    proposals: [
      {
        ruleId: 'payout-split-allocation',
        payoutId: report.payoutId,
        arrivalDate: report.arrivalDate,
        currency: report.currency,
        matchMethod: report.matchMethod,
        transactionId: transaction.id,
        partId: null,
        amount: transaction.amount,
        snapshot,
        from: {
          isSplit: Boolean(transaction.is_parent),
          parts: lines.map(details),
        },
        to: { parts },
      },
    ],
  };
};

const rules: FixRule[] = [splitPartCategories, payoutSplitAllocation];

export function planPayoutFixes(
  context: PayoutFixContext,
  actual: ValidActualPayoutData,
) {
  const { report, analyses } = analyzePayouts(
    context.batches,
    actual,
    context.config,
    context.range,
    context.currency,
    context.dateToleranceDays,
  );
  const proposals: FixProposal[] = [];
  const skippedPayouts: FixSummary['skippedPayouts'] = [];
  for (const analysis of analyses) {
    if (analysis.report.status === 'valid') continue;
    let reason = 'No fix rule applies.';
    let matched = false;
    for (const rule of rules) {
      const result = rule(analysis, actual);
      if (result.proposals.length) {
        proposals.push(...result.proposals);
        matched = true;
        break;
      }
      if (result.reason) reason = result.reason;
    }
    if (!matched)
      skippedPayouts.push({ payoutId: analysis.report.payoutId, reason });
  }
  return { report, proposals, skippedPayouts };
}
