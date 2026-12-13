export type DateRange = {
  from: string;
  to: string;
  gte: number;
  lt: number;
};

function parseDate(value: string): number {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString().slice(0, 10) !== value
  ) {
    throw new Error('Dates must be valid calendar dates in YYYY-MM-DD format.');
  }
  return timestamp / 1000;
}

export function parseDateRange(from: string, to: string): DateRange {
  const gte = parseDate(from);
  const lt = parseDate(to);
  if (gte >= lt) {
    throw new Error(
      'Date range must have --from earlier than --to (exclusive).',
    );
  }
  return { from, to, gte, lt };
}
