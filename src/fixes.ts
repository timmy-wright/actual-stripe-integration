import { isDeepStrictEqual } from 'node:util';
import {
  ActualStateError,
  type ActualConnection,
  type ResolvedActualConfig,
  type ValidActualPayoutData,
  withActualPayoutSession,
} from './actual.js';
import type { IntegrationConfig } from './config.js';
import {
  type FixProposal,
  type FixDecision,
  type FixOutcome,
  type FixSummary,
  type PayoutFixContext,
  planPayoutFixes,
} from './fix-rules.js';
import { payoutSearchRange } from './payouts.js';

function actionKey(proposal: FixProposal) {
  return JSON.stringify([
    proposal.ruleId,
    proposal.payoutId,
    proposal.transactionId,
    proposal.partId,
    proposal.ruleId === 'split-part-category'
      ? proposal.to.categoryId
      : proposal.to.parts.map((part) => [
          part.partId,
          part.categoryId,
          part.amount,
        ]),
  ]);
}

function outcome(
  proposal: FixProposal,
  status: FixOutcome['status'],
): FixOutcome {
  if (proposal.ruleId === 'payout-split-allocation') {
    return {
      ruleId: proposal.ruleId,
      payoutId: proposal.payoutId,
      arrivalDate: proposal.arrivalDate,
      currency: proposal.currency,
      matchMethod: proposal.matchMethod,
      transactionId: proposal.transactionId,
      partId: null,
      amount: proposal.amount,
      from: proposal.from,
      to: {
        parts: proposal.to.parts.map((part) => ({
          partId: part.partId,
          amount: part.amount,
          category: part.category,
          notes: part.notes,
          payee: part.payee,
        })),
      },
      status,
    };
  }
  return {
    ruleId: proposal.ruleId,
    payoutId: proposal.payoutId,
    arrivalDate: proposal.arrivalDate,
    currency: proposal.currency,
    matchMethod: proposal.matchMethod,
    transactionId: proposal.transactionId,
    partId: proposal.partId,
    amount: proposal.amount,
    from: proposal.from,
    to: {
      categoryGroup: proposal.to.categoryGroup,
      categoryName: proposal.to.categoryName,
    },
    status,
  };
}

export async function runPayoutFixes(options: {
  config: IntegrationConfig;
  connection: ActualConnection;
  referenceConfig: ResolvedActualConfig;
  context: PayoutFixContext;
  confirm(proposal: FixProposal): Promise<FixDecision>;
  progress(message: string): void;
}) {
  const fixes: FixSummary = {
    cancelled: false,
    changes: [],
    skippedPayouts: [],
  };
  const decided = new Set<string>();
  let pending: FixProposal | undefined;
  try {
    return await withActualPayoutSession(
      options.config,
      options.connection,
      payoutSearchRange(
        options.context.range,
        options.context.dateToleranceDays,
      ),
      async (session) => {
        async function refresh() {
          await session.sync();
          const actual = await session.read();
          if (
            !actual.valid ||
            !isDeepStrictEqual(actual.config, options.referenceConfig)
          ) {
            throw new ActualStateError(
              'Actual account/category configuration changed during the fix run; stopped without inferring replacement IDs.',
            );
          }
          return actual;
        }
        function plan(actual: ValidActualPayoutData) {
          return planPayoutFixes(options.context, actual);
        }
        while (true) {
          const before = plan(await refresh());
          const proposal = before.proposals.find(
            (proposal) => !decided.has(actionKey(proposal)),
          );
          if (!proposal) break;
          const key = actionKey(proposal);
          const decision = await options.confirm(proposal);
          decided.add(key);
          if (decision === 'quit') {
            fixes.cancelled = true;
            break;
          }
          if (decision === 'no') {
            fixes.changes.push(outcome(proposal, 'declined'));
            continue;
          }
          const current = plan(await refresh()).proposals.find(
            (proposal) => actionKey(proposal) === key,
          );
          if (!current || !isDeepStrictEqual(current, proposal)) {
            fixes.changes.push(outcome(proposal, 'stale'));
            options.progress(
              `Skipped stale proposal for Actual transaction ${JSON.stringify(proposal.transactionId)}.`,
            );
            continue;
          }
          pending = proposal;
          const result =
            proposal.ruleId === 'split-part-category'
              ? await session.applyCategory({
                  expectedTransaction: proposal.snapshot.transaction,
                  partId: proposal.partId,
                  categoryId: proposal.to.categoryId,
                })
              : await session.applySplit({
                  expectedTransaction: proposal.snapshot.transaction,
                  parts: proposal.to.parts.map((part) => ({
                    partId: part.partId,
                    amount: part.amount,
                    categoryId: part.categoryId,
                  })),
                });
          pending = undefined;
          fixes.changes.push(outcome(proposal, result.status));
          options.progress(
            `${result.status === 'applied' ? 'Applied and synced' : 'Skipped stale'} ${proposal.ruleId === 'split-part-category' ? 'category change' : 'split allocation repair'} for Actual transaction ${JSON.stringify(proposal.transactionId)}.`,
          );
        }
        const final = plan(await refresh());
        fixes.skippedPayouts = final.skippedPayouts;
        return { report: final.report, fixes };
      },
    );
  } catch (error) {
    const applied = fixes.changes.filter(
      (change) => change.status === 'applied',
    ).length;
    throw new Error(
      `Fix run stopped after ${applied} verified change(s); verified changes were not rolled back.${pending ? ` The attempted change for Actual transaction ${JSON.stringify(pending.transactionId)} is unverified and may have reached the server.` : ''} ${error instanceof Error ? error.message : 'Unexpected fix failure.'}`,
      { cause: error },
    );
  }
}
