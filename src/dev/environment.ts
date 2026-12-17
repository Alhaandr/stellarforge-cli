export const SAFE_ENVIRONMENT_KEYS = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'ComSpec',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'CARGO_TARGET_DIR',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NODE_ENV',
  'PORT',
  'API_HOST',
  'API_PORT',
  'BACKEND_PORT',
  'STELLAR_NETWORK',
  'STELLAR_HORIZON_URL',
  'STELLAR_RPC_URL',
] as const;

export const DETERMINISTIC_LOCALE_ENVIRONMENT = {
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  LANGUAGE: 'C',
} as const;

const CREDENTIAL_KEY_PATTERN =
  /(?:SECRET|TOKEN|PASSWORD|PASSPHRASE|CREDENTIAL|PRIVATE[_-]?KEY|API[_-]?KEY|ACCESS[_-]?KEY|AUTH)/i;

function normalizeEnvironmentKey(key: string): string {
  return key.toLowerCase();
}

function copySafeValue(
  source: NodeJS.ProcessEnv,
  target: NodeJS.ProcessEnv,
  canonicalKey: string,
): void {
  const normalized = normalizeEnvironmentKey(canonicalKey);
  let match: string | undefined;

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || normalizeEnvironmentKey(key) !== normalized) {
      continue;
    }

    if (key === canonicalKey) {
      match = value;
      break;
    }

    if (match === undefined) {
      match = value;
    }
  }

  if (match !== undefined) {
    target[canonicalKey] = match;
  }
}

export function isSafeEnvironmentKey(key: string): boolean {
  const normalized = normalizeEnvironmentKey(key);
  return SAFE_ENVIRONMENT_KEYS.some(
    (safeKey) => normalizeEnvironmentKey(safeKey) === normalized,
  );
}

export function isCredentialEnvironmentKey(key: string): boolean {
  return CREDENTIAL_KEY_PATTERN.test(key);
}

export function buildSafeChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};

  for (const key of SAFE_ENVIRONMENT_KEYS) {
    copySafeValue(source, environment, key);
  }

  for (const [key, value] of Object.entries(DETERMINISTIC_LOCALE_ENVIRONMENT)) {
    environment[key] = value;
  }

  return environment;
}

// Explicit resource budget for parent-environment value redaction. The
// credential-key values are collected first, then generic long values, so a
// large environment cannot starve a credential-named secret out of the
// matcher. Exceeding either bound switches the redactor to fail-closed mode
// (whole-line placeholder), which never prints an unbudgeted raw value.
// Platform bounds: Windows caps a process environment block at about 32 KiB of
// entries and values; POSIX allows more entries up to ARG_MAX (commonly
// 128 KiB to 2 MiB). Capping at 256 patterns and 64 KiB of pattern bytes keeps
// trie construction and memory bounded on every supported platform.
export const MAX_REDACTION_PATTERNS = 256;
export const MAX_REDACTION_PATTERN_TOTAL_BYTES = 64 * 1024;
export const MIN_GENERIC_REDACTION_VALUE_LENGTH = 8;

export interface EnvironmentRedactionPlan {
  readonly values: readonly string[];
  readonly totalBytes: number;
  readonly failClosed: boolean;
}

interface RedactionCandidate {
  readonly value: string;
  readonly credential: boolean;
  readonly bytes: number;
}

/**
 * Builds the bounded set of parent-environment values that must be redacted
 * from child output. Credential-named variables take priority over generic
 * long values. When the explicit pattern count or byte budget is exceeded,
 * `failClosed` is set so callers withhold all output instead of risking a raw
 * value that did not fit in the matcher.
 */
export function collectEnvironmentRedactionPlan(
  source: NodeJS.ProcessEnv = process.env,
): EnvironmentRedactionPlan {
  const byValue = new Map<string, RedactionCandidate>();

  for (const [key, value] of Object.entries(source)) {
    if (
      value === undefined ||
      value.length === 0 ||
      isSafeEnvironmentKey(key)
    ) {
      continue;
    }

    const credential = isCredentialEnvironmentKey(key);
    if (
      !credential &&
      value.length < MIN_GENERIC_REDACTION_VALUE_LENGTH
    ) {
      continue;
    }

    const existing = byValue.get(value);
    if (existing !== undefined && existing.credential) {
      continue;
    }

    byValue.set(value, {
      value,
      credential,
      bytes: Buffer.byteLength(value, 'utf8'),
    });
  }

  const candidates = [...byValue.values()].sort((left, right) => {
    if (left.credential !== right.credential) {
      return left.credential ? -1 : 1;
    }

    return right.value.length - left.value.length;
  });

  const values: string[] = [];
  let totalBytes = 0;
  let failClosed = false;

  for (const candidate of candidates) {
    const withinCount = values.length < MAX_REDACTION_PATTERNS;
    const withinBytes =
      totalBytes + candidate.bytes <= MAX_REDACTION_PATTERN_TOTAL_BYTES;

    if (!withinCount || !withinBytes) {
      failClosed = true;
      continue;
    }

    values.push(candidate.value);
    totalBytes += candidate.bytes;
  }

  return { values, totalBytes, failClosed };
}

/**
 * Returns the unique parent-environment values to redact, credential-key
 * values first and then longest-first. The result is bounded by
 * MAX_REDACTION_PATTERNS and MAX_REDACTION_PATTERN_TOTAL_BYTES.
 */
export function collectRedactableEnvironmentValues(
  source: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return collectEnvironmentRedactionPlan(source).values;
}
