import { describe, expect, it } from 'vitest';
import {
  MAX_REDACTION_PATTERNS,
  MAX_REDACTION_PATTERN_TOTAL_BYTES,
  collectEnvironmentRedactionPlan,
  collectRedactableEnvironmentValues,
} from '../src/dev/environment.js';

describe('parent-environment redaction collection', () => {
  it('collects unique non-safe values and skips safe keys and short generics', () => {
    const values = collectRedactableEnvironmentValues({
      PATH: '/usr/local/bin',
      STELLAR_NETWORK: 'TESTNET',
      CUSTOM_GENERIC: 'generic-value-123',
      SHORT_GENERIC: 'short',
      CUSTOM_API_TOKEN: 'tiny',
      DUPLICATE_VALUE: 'generic-value-123',
    });

    expect(values).toContain('generic-value-123');
    expect(values).toContain('tiny');
    expect(values).not.toContain('/usr/local/bin');
    expect(values).not.toContain('TESTNET');
    expect(values).not.toContain('short');
    expect(new Set(values).size).toBe(values.length);
  });

  it('prioritizes credential-key values over generic long values', () => {
    const values = collectRedactableEnvironmentValues({
      GENERIC_LONG_VALUE: 'g'.repeat(40),
      API_TOKEN: 'credential-value',
    });

    expect(values[0]).toBe('credential-value');
    expect(values[1]).toBe('g'.repeat(40));
  });

  it('stays within explicit bounds and fails closed on budget overflow', () => {
    const environment: NodeJS.ProcessEnv = {};
    for (let index = 0; index < MAX_REDACTION_PATTERNS + 25; index += 1) {
      environment[`SERVICE_TOKEN_${index}`] =
        `credential-${index}-${'x'.repeat(20)}`;
    }

    const plan = collectEnvironmentRedactionPlan(environment);

    expect(plan.values.length).toBeLessThanOrEqual(MAX_REDACTION_PATTERNS);
    expect(plan.totalBytes).toBeLessThanOrEqual(
      MAX_REDACTION_PATTERN_TOTAL_BYTES,
    );
    expect(plan.failClosed).toBe(true);
    expect(plan.values[0]).toContain('credential-');
  });
});
