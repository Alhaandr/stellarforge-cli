import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createNewCommand } from '../src/commands/new.js';
import { createNpmInvocation } from '../src/process/npm.js';
import {
  createCapturedTerminalOutput,
  withTempDirectory,
} from './helpers/index.js';
import {
  assertNoArbitraryProcessKilling,
  assertNoAutomaticPortHopping,
} from './helpers/port-collision.js';

function runNpmScript(projectRoot: string, script: string) {
  const npm = createNpmInvocation(['run', script]);

  return spawnSync(npm.command, [...npm.args], {
    cwd: projectRoot,
    encoding: 'utf8',
    shell: false,
    timeout: 30_000,
  });
}

describe('Basic App template', () => {
  it(
    'generates through the default new command and passes its documented smoke checks',
    () =>
      withTempDirectory((root) => {
        const captured = createCapturedTerminalOutput();
        const command = createNewCommand({
          cwd: () => root,
          output: captured.output,
        });

        command.parse(['node', 'new', 'demo-app']);

        const projectRoot = join(root, 'demo-app');
        const packageJson = JSON.parse(
          readFileSync(join(projectRoot, 'package.json'), 'utf8'),
        ) as {
          name: string;
          dependencies?: unknown;
          devDependencies?: unknown;
        };

        expect(packageJson.name).toBe('demo-app');
        expect(packageJson.dependencies).toBeUndefined();
        expect(packageJson.devDependencies).toBeUndefined();
        expect(captured.stdoutText()).toContain(
          'Created demo-app from basic-app',
        );

        const check = runNpmScript(projectRoot, 'check');
        expect(check.status, check.stderr || check.stdout).toBe(0);

        const test = runNpmScript(projectRoot, 'test');
        expect(test.status, test.stderr || test.stdout).toBe(0);

        const generatedReadme = readFileSync(
          join(projectRoot, 'README.md'),
          'utf8',
        );
        expect(generatedReadme).toContain('# demo-app');
        expect(generatedReadme).toContain(
          'does not require or generate wallet secret keys',
        );
        // Port-collision guidance: this template opens no listening socket.
        expect(generatedReadme).toContain('no listening socket');
        expect(generatedReadme).toContain('EADDRINUSE');
        expect(generatedReadme).toContain('STELLAR_HORIZON_URL');
        expect(generatedReadme).toContain('STELLAR_RPC_URL');
        expect(generatedReadme).toContain('STELLAR_NETWORK_PASSPHRASE');
        expect(generatedReadme).not.toContain('API_PORT');
        expect(generatedReadme).not.toContain('BACKEND_PORT');
        expect(generatedReadme).not.toContain('FRONTEND_PORT');
        assertNoArbitraryProcessKilling(generatedReadme);
        assertNoAutomaticPortHopping(generatedReadme);
      }),
    45_000,
  );
});
