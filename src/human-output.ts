import { stringify } from 'yaml';
import {
  type buildPayoutReport,
  type PayoutBatch,
  payoutIssueMessages,
} from './payouts.js';
import type { IntegrationConfigHint, Purchase } from './preview.js';

type PayoutReport = ReturnType<typeof buildPayoutReport>;
type Payout = PayoutReport['payouts'][number];
type Category = Payout['expectedCategories'][number];

function categoryKey(category: Category) {
  return JSON.stringify([category.categoryGroup, category.categoryName]);
}

function categoryName(category: Category) {
  return `${category.categoryGroup} / ${category.categoryName}`;
}

export function money(amount: number, currency: string) {
  const digits = Math.abs(amount).toString().padStart(3, '0');
  return `${currency.toUpperCase()} ${amount < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function escapeControlCharacters(text: string) {
  return text.replace(
    /\p{Cc}/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function categoryDifferences(payout: Payout, currency: string): string[] {
  const expected = new Map(
    payout.expectedCategories.map((category) => [
      categoryKey(category),
      category,
    ]),
  );
  const actual = new Map(
    payout.actualCategories.map((category) => [
      categoryKey(category),
      category,
    ]),
  );
  if (
    expected.size !== payout.expectedCategories.length ||
    actual.size !== payout.actualCategories.length ||
    [...payout.expectedCategories, ...payout.actualCategories].some(
      (category) =>
        category.categoryGroup === null || category.categoryName === null,
    )
  ) {
    return [`requires review: ${payoutIssueMessages.categoryMismatch}`];
  }
  const messages: string[] = [];
  if (
    [...expected.keys()].some((key) => !actual.has(key)) ||
    [...actual.keys()].some((key) => !expected.has(key))
  ) {
    const expectedNames =
      payout.expectedCategories.map(categoryName).join(', ') || '(none)';
    const actualNames =
      payout.actualCategories.map(categoryName).join(', ') || '(none)';
    messages.push(
      `has an unexpected category in Actual. Expected: ${expectedNames}. Actual: ${actualNames}.`,
    );
  }
  for (const [key, category] of actual) {
    const expectedCategory = expected.get(key);
    if (expectedCategory && expectedCategory.amount !== category.amount) {
      messages.push(
        `has unexpected category amount ${money(category.amount, currency)} for ${categoryName(category)} in Actual. Expected: ${money(expectedCategory.amount, currency)}.`,
      );
    }
  }
  return messages.length > 0
    ? messages
    : [
        'has inconsistent category allocations in Actual. Category IDs differ despite matching display names.',
      ];
}

function integrationConfigLines(hint: IntegrationConfigHint): string[] {
  const yaml = stringify(
    {
      'new-integration': {
        ...hint.rule,
        events: hint.rule.events.map((event) => ({
          ...event,
          'actual-group': 'Income',
          'actual-category-name': 'Event Income',
        })),
      },
    },
    { lineWidth: 0 },
  );
  return [
    `Payment ${hint.paymentIntentId} ${hint.reason === 'missing-integration' ? 'has no integration section' : 'has no matching event'} in the config.`,
    'Add this under stripe.integrations (replace the label and sample Actual names):',
    ...(hint.needsMetadataSelection
      ? [
          'Choose the metadata key and event pattern explicitly; they could not be determined unambiguously.',
        ]
      : []),
    '',
    ...yaml
      .trimEnd()
      .split('\n')
      .map((line) => `    ${line}`),
    '',
  ];
}

export function formatHumanPayoutReport(
  report: PayoutReport,
  batches: PayoutBatch[],
): string {
  if (report.payouts.length === 0) {
    return 'No Stripe payouts found in the selected date range.';
  }
  if (!report.needsReview) {
    const count = report.payouts.length;
    return `${count} Stripe payout${count === 1 ? '' : 's'} passed validation against Actual.`;
  }
  const lines = report.payouts.flatMap((payout) => {
    const prefix = `* Stripe transaction ${payout.payoutId} on ${payout.arrivalDate}`;
    const purchases = new Map<string, Purchase>();
    const batch = batches.find(
      (candidate) => candidate.payout.id === payout.payoutId,
    );
    for (const movement of batch?.movements ?? []) {
      if (movement.purchase?.integrationConfigHint) {
        purchases.set(
          `${movement.id}: ${movement.purchase.issues.join('; ')}`,
          movement.purchase,
        );
      }
    }
    return payout.issues.flatMap((issue) => {
      const purchase = purchases.get(issue);
      const hint = purchase?.integrationConfigHint;
      if (hint) {
        return purchase.issues.flatMap((paymentIssue) =>
          paymentIssue === hint.issue
            ? integrationConfigLines(hint)
            : [`${prefix}: ${paymentIssue}`],
        );
      }
      if (issue === payoutIssueMessages.missingActual) {
        return [
          `${prefix} missing in Actual (within the searched date range).`,
        ];
      }
      if (issue === payoutIssueMessages.uncodedActual) {
        return [`${prefix} not coded in Actual.`];
      }
      if (issue === payoutIssueMessages.categoryMismatch) {
        if (
          payout.actualCategories.length === 0 &&
          payout.issues.includes(payoutIssueMessages.uncodedActual)
        ) {
          return [];
        }
        return categoryDifferences(payout, report.currency).map(
          (message) => `${prefix} ${message}`,
        );
      }
      return [`${prefix}: ${issue}`];
    });
  });
  return lines.map(escapeControlCharacters).join('\n');
}
