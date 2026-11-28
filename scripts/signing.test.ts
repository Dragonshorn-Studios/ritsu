import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { signerArguments, signerEnvironment } from './signing.mjs';

describe('what the signer is given', () => {
  it('names the key by its file, the version to bind, and the installer', () => {
    expect(
      signerArguments({ keyPath: 'E:\\ritsu\\.secrets\\updater.key', version: '0.1.1', installerPath: 'E:\\ritsu\\setup.exe' }),
    ).toEqual([
      'signer',
      'sign',
      '--private-key-path',
      'E:\\ritsu\\.secrets\\updater.key',
      '--app-version',
      '0.1.1',
      'E:\\ritsu\\setup.exe',
    ]);
  });

  it('gets the password through the environment, and nothing else is changed', () => {
    const environment = signerEnvironment('a password', { PATH: 'somewhere', CI: 'true' });

    expect(environment).toEqual({ PATH: 'somewhere', CI: 'true', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'a password' });
  });

  it('never sees the key as a variable next to the file, which the signer would refuse', () => {
    // The first rehearsal on GitHub failed on exactly this clash.
    const environment = signerEnvironment('a password', {
      PATH: 'somewhere',
      TAURI_SIGNING_PRIVATE_KEY: 'the key itself',
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'an old one',
    });

    expect(environment).not.toHaveProperty('TAURI_SIGNING_PRIVATE_KEY');
    expect(environment.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe('a password');
  });
});

describe('the one place that signs', () => {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), 'sign-installer.mjs');

  /** Runs the signing script; stops before the signer when its checks fail. */
  function sign(args: string[], env: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}`.trim() };
  }

  it('refuses to sign an installer for a version that is not the one in its name', () => {
    // The signature is bound to the version. Signed for the wrong one, the
    // app would refuse the update later; better to stop here.
    const dir = mkdtempSync(join(tmpdir(), 'ritsu-sign-'));
    try {
      const key = join(dir, 'updater.key');
      const installer = join(dir, 'Ritsu_0.1.1_x64-setup.exe');
      writeFileSync(key, 'a key');
      writeFileSync(installer, 'an installer');

      const wrong = sign(['--key-file', key, '--version', '0.1.0', '--installer', installer], { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'a password' });
      expect(wrong.status).toBe(1);
      expect(wrong.output).toMatch(/is not an installer of version 0\.1\.0/);
      expect(existsSync(`${installer}.sig`)).toBe(false);

      // Right version, but no password to open the key with.
      const unopened = sign(['--key-file', key, '--version', '0.1.1', '--installer', installer], { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' });
      expect(unopened.status).toBe(1);
      expect(unopened.output).toMatch(/password of the key is missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a key or an installer that is not there, and missing arguments', () => {
    const key = join(tmpdir(), 'ritsu-nowhere', 'updater.key');
    expect(sign(['--key-file', key, '--version', '0.1.1', '--installer', 'x']).output).toMatch(/There is no key at/);
    expect(sign(['--key-file', key]).status).toBe(2);
  });
});
