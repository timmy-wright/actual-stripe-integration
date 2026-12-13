import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import type {
  FixProposal,
  CategoryLabel,
  FixDecision,
  FixSummary,
  SplitPart,
} from './fix-rules.js';
import { escapeControlCharacters, money } from './human-output.js';

type TerminalState = { isTTY?: boolean | undefined };

export function assertInteractiveTerminal(
  input: TerminalState = process.stdin,
  output: TerminalState = process.stderr,
) {
  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      '--fix requires an interactive terminal on stdin and stderr.',
    );
  }
}

function category(label: CategoryLabel | null) {
  return label
    ? `${label.categoryGroup} / ${label.categoryName}`
    : '(uncategorised)';
}

export function formatFixProposal(proposal: FixProposal) {
  if (proposal.ruleId === 'payout-split-allocation') {
    function part(line: SplitPart) {
      return `  ${line.partId ?? '(new part)'}: ${money(line.amount, proposal.currency)}; ${category(line.category)}${line.payee ? `; payee: ${line.payee}` : ''}${line.notes !== null ? `; notes: ${line.notes}` : ''}`;
    }
    const retained = new Set(proposal.to.parts.map((part) => part.partId));
    const removed = proposal.from.isSplit
      ? proposal.from.parts.filter((part) => !retained.has(part.partId))
      : [];
    return [
      `Stripe payout ${proposal.payoutId} on ${proposal.arrivalDate} (${proposal.matchMethod}).`,
      `Actual transaction ${proposal.transactionId}. Deposit total ${money(proposal.amount, proposal.currency)} unchanged; bank metadata preserved.`,
      `Before (${proposal.from.isSplit ? 'split' : 'unsplit'}):`,
      ...proposal.from.parts.map(part),
      'After:',
      ...proposal.to.parts.map(part),
      ...(removed.length
        ? [
            `Removed parts (including their notes and payees): ${removed.map((part) => part.partId).join(', ')}.`,
          ]
        : []),
    ]
      .map(escapeControlCharacters)
      .join('\n');
  }
  return [
    `Stripe payout ${proposal.payoutId} on ${proposal.arrivalDate} (${proposal.matchMethod}).`,
    `Actual transaction ${proposal.transactionId}, part ${proposal.partId}: ${money(proposal.amount, proposal.currency)}.`,
    `Category: ${category(proposal.from)} -> ${category(proposal.to)}.`,
  ]
    .map(escapeControlCharacters)
    .join('\n');
}

export function formatFixSummary(summary: FixSummary) {
  const count = (status: 'applied' | 'declined' | 'stale') =>
    summary.changes.filter((change) => change.status === status).length;
  return [
    `Fixes: ${count('applied')} applied, ${count('declined')} declined, ${count('stale')} stale${summary.cancelled ? '; cancelled' : ''}.`,
    ...summary.skippedPayouts.map(
      (payout) => `* Payout ${payout.payoutId} not fixed: ${payout.reason}`,
    ),
  ]
    .map(escapeControlCharacters)
    .join('\n');
}

export function createFixPrompter(
  input: Readable & TerminalState = process.stdin,
  output: Writable & TerminalState = process.stderr,
) {
  assertInteractiveTerminal(input, output);
  const reader = createInterface({ input, output, terminal: true });
  let closed = false;
  reader.on('close', () => {
    closed = true;
  });
  reader.on('SIGINT', () => reader.close());
  return {
    async confirm(proposal: FixProposal): Promise<FixDecision> {
      if (closed) return 'quit';
      output.write(`${formatFixProposal(proposal)}\n`);
      while (!closed) {
        const abort = new AbortController();
        const onClose = () => abort.abort();
        reader.once('close', onClose);
        let answer: string;
        try {
          answer = await reader.question(
            proposal.ruleId === 'split-part-category'
              ? 'Apply this category change? [y/N/q] '
              : 'Apply this complete split repair? [y/N/q] ',
            { signal: abort.signal },
          );
        } catch (error) {
          if (
            abort.signal.aborted &&
            error instanceof Error &&
            error.name === 'AbortError'
          )
            return 'quit';
          throw error;
        } finally {
          reader.removeListener('close', onClose);
        }
        switch (answer.trim().toLowerCase()) {
          case 'y':
          case 'yes':
            return 'yes';
          case '':
          case 'n':
          case 'no':
            return 'no';
          case 'q':
          case 'quit':
            return 'quit';
          default:
            output.write('Please enter yes, no, or quit.\n');
        }
      }
      return 'quit';
    },
    progress(message: string) {
      output.write(`${escapeControlCharacters(message)}\n`);
    },
    close() {
      reader.close();
    },
  };
}
