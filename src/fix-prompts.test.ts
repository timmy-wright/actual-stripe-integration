import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { CategoryFixProposal } from './fix-rules.js';
import {
  assertInteractiveTerminal,
  createFixPrompter,
  formatFixProposal,
  formatFixSummary,
} from './fix-prompts.js';

const proposal: CategoryFixProposal = {
  ruleId: 'split-part-category',
  payoutId: 'po_synthetic',
  arrivalDate: '2026-01-05',
  currency: 'nzd',
  matchMethod: 'payout-id',
  transactionId: 'actual_parent',
  partId: 'actual_member',
  amount: 5000,
  from: null,
  to: {
    categoryId: 'membership',
    categoryGroup: 'Income',
    categoryName: 'Membership',
  },
  snapshot: {
    transaction: {
      id: 'actual_parent',
      account: 'stripe',
      date: '2026-01-05',
      amount: 5000,
      is_parent: true,
      subtransactions: [
        {
          id: 'actual_member',
          account: 'stripe',
          date: '2026-01-05',
          amount: 5000,
          is_child: true,
          parent_id: 'actual_parent',
        },
      ],
    },
    categories: [],
    categoryGroups: [],
    payees: [],
  },
};

function terminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  let text = '';
  output.on('data', (data: Buffer) => {
    text += data.toString();
  });
  return { input, output, text: () => text };
}

describe('fix prompts', () => {
  it.each([
    [false, true],
    [true, false],
    [undefined, true],
  ])('requires terminal input and output (%s, %s)', (input, output) => {
    expect(() =>
      assertInteractiveTerminal({ isTTY: input }, { isTTY: output }),
    ).toThrow(/interactive terminal/i);
  });

  it.each([
    ['yes\n', 'yes'],
    ['Y\n', 'yes'],
    ['\n', 'no'],
    ['no\n', 'no'],
    ['quit\n', 'quit'],
    ['q\n', 'quit'],
    ['\u0003', 'quit'],
  ])('interprets %j safely as %s', async (input, decision) => {
    const io = terminal();
    const prompt = createFixPrompter(io.input, io.output);
    try {
      const answer = prompt.confirm(proposal);
      io.input.write(input);
      expect(await answer).toBe(decision);
      expect(io.text()).toContain('NZD 50.00');
    } finally {
      prompt.close();
    }
  });

  it('treats EOF as quit rather than approving or hanging', async () => {
    const io = terminal();
    const prompt = createFixPrompter(io.input, io.output);
    try {
      const answer = prompt.confirm(proposal);
      io.input.end();
      expect(await answer).toBe('quit');
    } finally {
      prompt.close();
    }
  });

  it('re-prompts invalid input without treating it as approval', async () => {
    const io = terminal();
    const prompt = createFixPrompter(io.input, io.output);
    try {
      const answer = prompt.confirm(proposal);
      io.input.write('maybe\n');
      await setImmediate();
      io.input.write('yes\n');
      expect(await answer).toBe('yes');
      expect(io.text()).toMatch(/enter.*yes.*no.*quit/i);
    } finally {
      prompt.close();
    }
  });

  it('shows the specific change and escapes untrusted control characters', () => {
    const text = formatFixProposal({
      ...proposal,
      amount: -465,
      from: { categoryGroup: 'Income', categoryName: 'Old' },
      to: { ...proposal.to, categoryName: 'New\n\u001b[31m' },
    });
    for (const value of [
      'po_synthetic',
      '2026-01-05',
      'payout-id',
      'actual_parent',
      'actual_member',
      'NZD -4.65',
      'Income / Old',
      'Income / New\\u000a\\u001b[31m',
    ]) {
      expect(text).toContain(value);
    }
    expect(text).not.toContain('\u001b');
  });

  it('summarises skipped payouts and cancellation without claiming success', () => {
    const text = formatFixSummary({
      cancelled: true,
      changes: [],
      skippedPayouts: [
        { payoutId: 'po_synthetic', reason: 'Ambiguous\namounts' },
      ],
    });
    expect(text).toMatch(/0 applied/);
    expect(text).toMatch(/cancelled/i);
    expect(text).toContain('Ambiguous\\u000aamounts');
  });

  it('previews the complete structural change and explicitly warns about removed notes', () => {
    const text = formatFixProposal({
      ...proposal,
      ruleId: 'payout-split-allocation',
      partId: null,
      from: {
        isSplit: true,
        parts: [
          {
            partId: 'actual_member',
            amount: 5000,
            category: null,
            notes: null,
            payee: null,
          },
          {
            partId: 'old_extra',
            amount: 0,
            category: null,
            notes: 'Old\nnote',
            payee: 'Old payee',
          },
        ],
      },
      to: {
        parts: [
          {
            partId: 'actual_member',
            amount: 5000,
            categoryId: 'membership',
            category: { categoryGroup: 'Income', categoryName: 'Membership' },
            notes: null,
            payee: null,
          },
        ],
      },
    });
    expect(text).toContain('Before');
    expect(text).toContain('After');
    expect(text).toContain('unchanged');
    expect(text).toContain('Income / Membership');
    expect(text).toContain('old_extra');
    expect(text).toContain('Old\\u000anote');
    expect(text).toMatch(/removed/i);
    expect(text).not.toContain('Old\nnote');
  });
});
