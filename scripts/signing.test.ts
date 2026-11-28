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
