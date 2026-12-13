import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './cli.js';
import { parseConfig } from './config.js';
import * as stripeAdapter from './stripe.js';
import { balance, createStripeFixture, page } from './test/stripe-fixture.js';

const configPath = fileURLToPath(
  new URL('./test/config-v1.yaml', import.meta.url),
);
const previewArgs = [
  'preview',
  '--config',
  configPath,
  '--from',
  '2026-01-01',
  '--to',
  '2026-02-01',
];

describe('CLI', () => {
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    stdout = [];
    stderr = [];
    vi.spyOn(console, 'log').mockImplementation((message: string) => {
      stdout.push(message);
    });
    vi.spyOn(console, 'error').mockImplementation((message: string) => {
      stderr.push(message);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('shows help without configuration or credentials', async () => {
    expect(await runCli(['--help'])).toBe(0);
    expect(stdout.join('\n')).toContain('validate --config');
    expect(stderr).toEqual([]);
  });

  it.each(['validate', 'validate-actual', 'preview', 'prepare-config'])(
    'rejects --fix for %s',
    async (command) => {
      expect(await runCli([command, '--fix'])).toBe(1);
      expect(stderr.join(' ')).toContain(
        '--fix is only supported by validate-payouts.',
      );
      expect(stdout).toEqual([]);
    },
  );

  it('rejects repeated --fix before making connections', async () => {
    expect(await runCli(['validate-payouts', '--fix', '--fix'])).toBe(1);
    expect(stderr.join(' ')).toMatch(/not be repeated/);
  });

  it.each(['validate', 'validate-actual', 'preview', 'prepare-config'])(
    'rejects --human-output for %s',
    async (command) => {
      expect(await runCli([command, '--human-output'])).toBe(1);
      expect(stderr.join(' ')).toContain(
        '--human-output is only supported by validate-payouts.',
      );
      expect(stdout).toEqual([]);
    },
  );

  it('validates the example offline and reports that no connection was made', async () => {
    const path = fileURLToPath(
      new URL('./test/config-v1.yaml', import.meta.url),
    );
    expect(await runCli(['validate', '--config', path])).toBe(0);
    expect(stdout.join('\n')).toMatch(/2 product mappings/);
    expect(stdout.join('\n')).toMatch(/no connections|offline/i);
    expect(stderr).toEqual([]);
  });

  it.each([
    ['unknown command', ['sync']],
    ['unknown option', ['validate', '--typo']],
    ['missing config option', ['validate']],
    ['missing config value', ['validate', '--config']],
    ['empty config path', ['validate', '--config', '']],
    [
      'extra positional argument',
      ['validate', 'extra', '--config', 'file.yaml'],
    ],
    ['conflicting help arguments', ['sync', '--help']],
    ['help with config', ['--help', '--config', 'file.yaml']],
    ['no arguments', []],
  ])('reports %s as an error', async (_name, args) => {
    expect(await runCli(args)).toBe(1);
    expect(stderr.join('\n')).toMatch(/error/i);
    expect(stdout).toEqual([]);
  });

  it('reports an unreadable configuration as a failure', async () => {
    expect(
      await runCli([
        'validate',
        '--config',
        'missing-config-for-cli-test.yaml',
      ]),
    ).toBe(1);
    expect(stderr.join('\n')).toContain('missing-config-for-cli-test.yaml');
    expect(stdout).toEqual([]);
  });

  it.each([
    ['missing dates', ['preview', '--config', configPath]],
    [
      'invalid calendar date',
      [
        ...previewArgs.slice(0, 3),
        '--from',
        '2026-02-30',
        '--to',
        '2026-03-01',
      ],
    ],
    [
      'reversed dates',
      [
        ...previewArgs.slice(0, 3),
        '--from',
        '2026-03-01',
        '--to',
        '2026-01-01',
      ],
    ],
    [
      'validate with dates',
      ['validate', '--config', configPath, '--from', '2026-01-01'],
    ],
    ['help with dates', ['--help', '--from', '2026-01-01']],
  ])(
    'rejects %s before attempting a Stripe connection',
    async (_name, args) => {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_not_used');
      const client = vi.spyOn(stripeAdapter, 'createStripeClient');
      expect(await runCli(args)).toBe(1);
      expect(stderr.join(' ')).toMatch(/error/i);
      expect(client).not.toHaveBeenCalled();
      expect(stdout).toEqual([]);
    },
  );

  it.each(['', '   '])(
    'requires a nonblank Stripe key before connecting',
    async (key) => {
      vi.stubEnv('STRIPE_SECRET_KEY', key);
      const client = vi.spyOn(stripeAdapter, 'createStripeClient');
      expect(await runCli(previewArgs)).toBe(1);
      expect(stderr.join(' ')).toContain('STRIPE_SECRET_KEY');
      expect(client).not.toHaveBeenCalled();
    },
  );

  it('prints one JSON report and exits 0 for fully resolved activity', async () => {
    const server = await createStripeFixture((url) => ({
      body: page(
        [
          balance({
            type: 'stripe_fee',
            source: null,
            amount: -50,
            fee: 0,
            net: -50,
          }),
        ],
        url.pathname,
      ),
    }));
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      expect(await runCli(previewArgs)).toBe(0);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0] ?? '')).toMatchObject({
        mode: 'preview',
        needsReview: false,
        totals: [
          { currency: 'nzd', ledgerNet: -50, proposedNet: -50, difference: 0 },
        ],
      });
      expect(stderr).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('prints the unresolved report but returns review exit code 2', async () => {
    const server = await createStripeFixture((url) => ({
      body: page([balance({ type: 'adjustment', source: null })], url.pathname),
    }));
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      expect(await runCli(previewArgs)).toBe(2);
      expect(JSON.parse(stdout[0] ?? '')).toMatchObject({ needsReview: true });
    } finally {
      await server.close();
    }
  });

  it.each([previewArgs, ['prepare-config']])(
    'returns an operational error without sensitive upstream messages for %j',
    async (...args) => {
      const server = await createStripeFixture(() => ({
        status: 401,
        body: {
          error: {
            type: 'invalid_request_error',
            message: 'Key sk_test_do_not_print is invalid',
          },
        },
      }));
      try {
        vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
        vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
          server.stripe,
        );
        expect(await runCli(args)).toBe(1);
        expect(stdout).toEqual([]);
        expect(stderr.join(' ')).toMatch(/Stripe.*401/);
        expect(stderr.join(' ')).not.toContain('sk_test_');
      } finally {
        await server.close();
      }
    },
  );

  it('creates a config from Stripe products without needing an existing config file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actual-stripe-cli-'));
    const output = join(directory, 'generated.yaml');
    const server = await createStripeFixture((url) => ({
      body: page(
        [
          {
            id: 'prod_member',
            object: 'product',
            active: true,
            name: 'Membership',
          },
        ],
        url.pathname,
      ),
    }));
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      expect(await runCli(['prepare-config', '--output', output])).toBe(0);
      expect(parseConfig(await readFile(output, 'utf8'))).toMatchObject({
        version: 3,
        stripe: {
          products: {
            Membership: {
              'actual-group': 'replace-with-actual-group-name',
              'actual-category-name': 'replace-with-actual-category-name',
            },
          },
        },
      });
      expect(stdout.join(' ')).toContain(output);
      expect(stdout.join(' ')).toMatch(/replace.*placeholder/i);
      expect(stderr).toEqual([]);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires a Stripe key for prepare-config', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    expect(await runCli(['prepare-config'])).toBe(1);
    expect(stderr.join(' ')).toContain('STRIPE_SECRET_KEY');
    expect(stdout).toEqual([]);
  });

  it('reports output-file creation errors without claiming success', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actual-stripe-cli-'));
    const output = join(directory, 'missing-directory', 'config.yaml');
    const server = await createStripeFixture((url) => ({
      body: page(
        [
          {
            id: 'prod_member',
            object: 'product',
            active: true,
            name: 'Membership',
          },
        ],
        url.pathname,
      ),
    }));
    try {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture_only');
      vi.spyOn(stripeAdapter, 'createStripeClient').mockReturnValue(
        server.stripe,
      );
      expect(await runCli(['prepare-config', '--output', output])).toBe(1);
      expect(stderr.join(' ')).toContain(output);
      expect(stdout).toEqual([]);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['prepare-config', '--output', ''],
    ['prepare-config', '--config', configPath],
    ['prepare-config', '--from', '2026-01-01'],
    ['prepare-config', '--to', '2026-02-01'],
    ['prepare-config', '--output', 'first.yaml', '--output', 'second.yaml'],
    ['validate', '--config', configPath, '--output', 'unused.yaml'],
    [...previewArgs, '--output', 'unused.yaml'],
    ['--help', '--output', 'unused.yaml'],
  ])(
    'rejects command-inappropriate arguments %j before network activity',
    async (...args) => {
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_not_used');
      const client = vi.spyOn(stripeAdapter, 'createStripeClient');
      expect(await runCli(args)).toBe(1);
      expect(client).not.toHaveBeenCalled();
      expect(stdout).toEqual([]);
    },
  );
});
