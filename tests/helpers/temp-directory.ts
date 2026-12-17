import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GENERATED_WASM_ARTIFACT_PATH } from '../../src/deployment/project.js';

export interface TempDirectoryFixture {
  readonly path: string;
  cleanup(): void;
}

export function writeGeneratedWasmArtifact(root: string): void {
  const artifactPath = join(root, ...GENERATED_WASM_ARTIFACT_PATH.split('/'));
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
}

export function createTempDirectoryFixture(
  prefix = 'stellarforge-test-',
): TempDirectoryFixture {
  const path = mkdtempSync(join(tmpdir(), prefix));
  let cleaned = false;

  return {
    path,
    cleanup() {
      if (cleaned) {
        return;
      }

      // Windows can briefly hold generated project files after a child
      // process exits (EBUSY/EPERM/EACCES/ENOTEMPTY). Retry instead of leaking
      // the fixture during parallel test runs.
      const transientCleanupCodes = new Set([
        'EBUSY',
        'EPERM',
        'EACCES',
        'ENOTEMPTY',
      ]);
      for (let attempt = 0; ; attempt += 1) {
        try {
          rmSync(path, { recursive: true, force: true });
          break;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (
            code === undefined ||
            !transientCleanupCodes.has(code) ||
            attempt >= 99
          ) {
            throw error;
          }
          const waiter = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(waiter, 0, 0, 100);
        }
      }
      cleaned = true;
    },
  };
}

export async function withTempDirectory<T>(
  action: (path: string) => T | Promise<T>,
): Promise<T> {
  const fixture = createTempDirectoryFixture();

  try {
    return await action(fixture.path);
  } finally {
    fixture.cleanup();
  }
}
