import { describe, expect, it } from 'vitest';

import { newestInstaller } from './installers.mjs';

describe('the installer a build has just written', () => {
  it('is the one written last, whatever else lies around', () => {
    const files = [
      { name: 'Ritsu_0.1.0_x64-setup.exe', written: 1_000 },
      { name: 'Ritsu_0.1.0_x64-setup.exe.sig', written: 1_001 },
      { name: 'Ritsu_0.1.1_x64-setup.exe', written: 2_000 },
    ];

    expect(newestInstaller(files)).toEqual({ name: 'Ritsu_0.1.1_x64-setup.exe', version: '0.1.1', written: 2_000 });
  });

  it('takes its version from its name, not from the repository', () => {
    // A build with `--config` may well have produced a version the repository
    // does not know yet.
    const fresh = { name: 'Ritsu_1.0.0-beta.1_x64-setup.exe', written: 2_000 };
    expect(newestInstaller([fresh]).version).toBe('1.0.0-beta.1');
    expect(newestInstaller([{ name: 'Ritsu_2.0.0_arm64-setup.exe', written: 1 }]).version).toBe('2.0.0');
  });

  it('is nothing when the folder holds no installer', () => {
    expect(newestInstaller([])).toBeNull();
    expect(
      newestInstaller([
        { name: 'Ritsu_0.1.1_x64-setup.exe.sig', written: 3 },
        { name: 'notes.txt', written: 2 },
        { name: 'Other_0.1.1_x64-setup.exe', written: 1 },
      ]),
    ).toBeNull();
  });
});
