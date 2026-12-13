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
export type FixOutcome = Omit<CategoryFixProposal, 'snapshot' | 'to'> & {
  to: CategoryLabel;
  status: 'applied' | 'declined' | 'stale';
};
export type FixSummary = {
  cancelled: boolean;
  changes: FixOutcome[];
  skippedPayouts: { payoutId: string; reason: string }[];
};
type Analysis = ReturnType<typeof analyzePayouts>['analyses'][number];
type RuleResult = { proposals: CategoryFixProposal[]; reason?: string };
type FixRule = (
  analysis: Analysis,
  actual: ValidActualPayoutData,
) => RuleResult;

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
  const categories = new Map(
    actual.categories.map((category) => [category.id, category]),
  );
  const groups = new Map(
    actual.categoryGroups.map((group) => [group.id, group]),
  );
  function label(id: string): CategoryLabel | undefined {
    const category = categories.get(id);
    const group = category && groups.get(category.group_id);
    return category && group
      ? { categoryGroup: group.name, categoryName: category.name }
      : undefined;
  }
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
  const relevantCategoryIds = new Set([
    ...lines.flatMap((line) => (line.category ? [line.category] : [])),
    ...expectedCategories.map((category) => category.categoryId),
  ]);
  const relevantCategories = actual.categories.filter((category) =>
    relevantCategoryIds.has(category.id),
  );
  const groupIds = new Set(
    relevantCategories.map((category) => category.group_id),
  );
  const snapshot = structuredClone({
    transaction: { ...transaction, subtransactions: lines },
    categories: relevantCategories,
    categoryGroups: actual.categoryGroups.filter((group) =>
      groupIds.has(group.id),
    ),
    payees,
  });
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

const rules: FixRule[] = [splitPartCategories];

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
  const proposals: CategoryFixProposal[] = [];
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
