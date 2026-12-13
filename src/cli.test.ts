import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './cli.js';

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
  });

  it('shows help without configuration or credentials', async () => {
    expect(await runCli(['--help'])).toBe(0);
    expect(stdout.join('\n')).toContain('validate --config');
    expect(stderr).toEqual([]);
  });

  it('validates the example offline and reports that no connection was made', async () => {
    const path = fileURLToPath(
      new URL('../config.example.yaml', import.meta.url),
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
});
