import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  createEnvironmentValueRedactor,
  superviseDevProcesses,
  type DevSignalSource,
  type ManagedChildProcess,
} from '../src/dev/orchestrator.js';
import type { DevProcessSpec } from '../src/dev/project.js';
import { SubprocessCliError } from '../src/errors/errors.js';
import { createCapturedTerminalOutput } from './helpers/index.js';

class FakeChild implements ManagedChildProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killedSignals: NodeJS.Signals[] = [];
  #errorListener: ((error: Error) => void) | undefined;
  #exitListener:
    ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;

  once(event: 'error', listener: (error: Error) => void): this;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(
    event: 'error' | 'exit',
    listener:
      | ((error: Error) => void)
      | ((code: number | null, signal: NodeJS.Signals | null) => void),
  ): this {
    if (event === 'error') {
      this.#errorListener = listener as (error: Error) => void;
    } else {
      this.#exitListener = listener as (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => void;
    }

    return this;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killedSignals.push(signal);
    queueMicrotask(() => this.emitExit(null, signal));
    return true;
  }

  emitError(error: Error): void {
    this.#errorListener?.(error);
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    // End both stdio streams so the supervisor observes the full lifecycle.
    this.stdout.end();
    this.stderr.end();
    this.#exitListener?.(code, signal);
  }

  emitExitKeepingStreamsOpen(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.#exitListener?.(code, signal);
  }
}

class FakeSignalSource implements DevSignalSource {
  readonly #listeners = new Map<NodeJS.Signals, () => void>();

  once(signal: NodeJS.Signals, listener: () => void): void {
    this.#listeners.set(signal, listener);
  }

  removeListener(signal: NodeJS.Signals, listener: () => void): void {
    if (this.#listeners.get(signal) === listener) {
      this.#listeners.delete(signal);
    }
  }

  emit(signal: NodeJS.Signals): void {
    const listener = this.#listeners.get(signal);
    this.#listeners.delete(signal);
    listener?.();
  }

  has(signal: NodeJS.Signals): boolean {
    return this.#listeners.has(signal);
  }
}

const SPEC: DevProcessSpec = {
  label: 'api',
  command: 'npm',
  args: ['run', 'start'],
  cwd: '/workspace',
};

describe('development process supervisor', () => {
  it('uses filtered environment values, prefixes output, and resolves on clean exit', async () => {
    const child = new FakeChild();
    const captured = createCapturedTerminalOutput();
    let childEnvironment: NodeJS.ProcessEnv | undefined;

    const running = superviseDevProcesses([SPEC], {
      output: captured.output,
      environment: {
        PATH: '/usr/bin',
        STELLAR_NETWORK: 'TESTNET',
        SECRET_TOKEN: 'must-not-propagate',
        NODE_OPTIONS: '--require malicious.js',
      },
      spawnProcess(_spec, environment) {
        childEnvironment = environment;
        return child;
      },
      signalSource: new FakeSignalSource(),
    });

    child.stdout.write('ready\n');
    child.stderr.write('warning\n');
    child.emitExit(0, null);
    await running;

    expect(childEnvironment?.PATH).toBe('/usr/bin');
    expect(childEnvironment?.STELLAR_NETWORK).toBe('TESTNET');
    expect(childEnvironment?.SECRET_TOKEN).toBeUndefined();
    expect(childEnvironment?.NODE_OPTIONS).toBeUndefined();
    expect(captured.stdoutText()).toContain('[api] ready');
    expect(captured.stderrText()).toContain('[api] warning');
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'terminates children and removes signal handlers after %s',
    async (signal) => {
      const child = new FakeChild();
      const signals = new FakeSignalSource();
      const running = superviseDevProcesses([SPEC], {
        spawnProcess: () => child,
        signalSource: signals,
      });

      signals.emit(signal);
      await running;

      expect(child.killedSignals).toEqual([signal]);
      expect(signals.has('SIGINT')).toBe(false);
      expect(signals.has('SIGTERM')).toBe(false);
    },
  );

  it('fails safely when a child cannot be started', async () => {
    const child = new FakeChild();

    await expect(
      superviseDevProcesses([SPEC], {
        spawnProcess() {
          throw new Error('spawn failed with SECRET_TOKEN=hidden');
        },
        signalSource: new FakeSignalSource(),
      }),
    ).rejects.toBeInstanceOf(SubprocessCliError);

    expect(child.killedSignals).toEqual([]);
  });

  it('terminates sibling processes when one exits unexpectedly', async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const children = [first, second];
    let index = 0;

    const running = superviseDevProcesses(
      [SPEC, { ...SPEC, label: 'worker' }],
      {
        spawnProcess: () => children[index++]!,
        signalSource: new FakeSignalSource(),
      },
    );

    first.emitExit(7, null);

    await expect(running).rejects.toThrow('exited unexpectedly with code 7');
    expect(second.killedSignals).toEqual(['SIGTERM']);
  });

  it('settles when a stream closes without emitting end and flushes once', async () => {
    const child = new FakeChild();
    const captured = createCapturedTerminalOutput();

    const running = superviseDevProcesses([SPEC], {
      output: captured.output,
      spawnProcess: () => child,
      signalSource: new FakeSignalSource(),
    });

    child.stdout.write('final partial');
    child.emitExitKeepingStreamsOpen(0, null);
    child.stdout.destroy();
    child.stderr.destroy();

    await running;

    const occurrences =
      captured.stdoutText().split('[api] final partial').length - 1;
    expect(occurrences).toBe(1);
  });

  it('does not double-flush when close follows end', async () => {
    const child = new FakeChild();
    const captured = createCapturedTerminalOutput();

    const running = superviseDevProcesses([SPEC], {
      output: captured.output,
      spawnProcess: () => child,
      signalSource: new FakeSignalSource(),
    });

    child.stdout.write('done');
    child.stdout.end();
    child.stderr.end();
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.emitExitKeepingStreamsOpen(0, null);

    await running;

    const occurrences = captured.stdoutText().split('[api] done').length - 1;
    expect(occurrences).toBe(1);
  });

  it('does not double-fail or expose raw errors on error followed by close', async () => {
    const child = new FakeChild();
    let rejections = 0;

    const running = superviseDevProcesses([SPEC], {
      output: createCapturedTerminalOutput().output,
      spawnProcess: () => child,
      signalSource: new FakeSignalSource(),
    });
    running.catch(() => {
      rejections += 1;
    });

    child.stdout.destroy(new Error('raw /secret/path failure'));
    await expect(running).rejects.toThrow('stdout stream failed');
    expect(rejections).toBe(1);
  });

  it('settles for a real child that closes a pipe early', async () => {
    const captured = createCapturedTerminalOutput();
    const running = superviseDevProcesses(
      [
        {
          label: 'early-close',
          command: process.execPath,
          args: [
            '-e',
            "try { process.stdout.destroy(); } catch {} process.stderr.write('stderr done\\n'); setTimeout(() => process.exit(0), 20);",
          ],
          cwd: process.cwd(),
        },
      ],
      { output: captured.output, signalSource: new FakeSignalSource() },
    );

    await expect(
      Promise.race([
        running,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('supervisor hung')), 5000),
        ),
      ]),
    ).resolves.toBeUndefined();
  });

  it('redacts parent environment values within the pattern budget', async () => {
    const child = new FakeChild();
    const captured = createCapturedTerminalOutput();
    const running = superviseDevProcesses([SPEC], {
      output: captured.output,
      environment: {
        PATH: '/usr/bin',
        API_TOKEN: 'credential-value-123',
        CUSTOM_GENERIC: 'generic-output-value',
      },
      spawnProcess: () => child,
      signalSource: new FakeSignalSource(),
    });

    child.stdout.write(
      'token=credential-value-123 generic=generic-output-value\n',
    );
    child.emitExit(0, null);
    await running;

    expect(captured.stdoutText()).not.toContain('credential-value-123');
    expect(captured.stdoutText()).not.toContain('generic-output-value');
    expect(captured.stdoutText()).toContain('[REDACTED]');
  });

  it('fails closed on budget overflow and never prints raw environment values', async () => {
    const child = new FakeChild();
    const captured = createCapturedTerminalOutput();
    const environment: NodeJS.ProcessEnv = {};
    for (let index = 0; index < 400; index += 1) {
      environment[`SERVICE_TOKEN_${index}`] =
        `raw-secret-value-${index}-xxxxxxxx`;
    }

    const running = superviseDevProcesses([SPEC], {
      output: captured.output,
      environment,
      spawnProcess: () => child,
      signalSource: new FakeSignalSource(),
    });

    for (let index = 0; index < 200; index += 1) {
      child.stdout.write(`raw-secret-value-${index}-xxxxxxxx\n`);
    }
    child.emitExit(0, null);
    await running;

    const output = captured.stdoutText();
    expect(output).not.toContain('raw-secret-value-');
    expect(output.split('[api] [REDACTED]').length - 1).toBe(200);
  });

  it('matches many environment values without per-pattern full-line scans', () => {
    const values = Array.from(
      { length: 200 },
      (_, index) => `environment-value-${index}-xxxxxxxx`,
    );
    const redactor = createEnvironmentValueRedactor(values);
    const splitSpy = vi.spyOn(String.prototype, 'split');

    try {
      const output = redactor(
        `prefix ${values[150]} middle ${values[20]} suffix`,
      );

      expect(output).not.toContain(values[150]!);
      expect(output).not.toContain(values[20]!);
      expect(output).toContain('[REDACTED]');
      // A consolidated matcher scans the line once, rather than once per
      // pattern through split/join passes.
      expect(splitSpy).not.toHaveBeenCalled();
    } finally {
      splitSpy.mockRestore();
    }
  });
});
