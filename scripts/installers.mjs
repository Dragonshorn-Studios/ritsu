// Tells the installer a build has just written apart from the others in the
// bundle folder. An earlier build may have left an installer of another
// version there, and a `--config` handed to the build may have changed the
// version, so neither the first file in the folder nor the version in the
// repository says what was built. The file that was written last does, and its
// name carries the version.

/** `Ritsu_0.1.1_x64-setup.exe`, also with a pre-release and on other architectures. */
export const INSTALLER = /^Ritsu_(.+)_(?:arm64|x64|x86)-setup\.exe$/;

/**
 * The newest installer among `files`, each `{ name, written }` with the time
 * it was written in milliseconds, as `{ name, version, written }`. `null` when
 * there is none.
 */
export function newestInstaller(files) {
  const installers = files
    .map((file) => ({ ...file, version: INSTALLER.exec(file.name)?.[1] }))
    .filter((file) => file.version !== undefined)
    .sort((a, b) => b.written - a.written);
  return installers[0] ?? null;
}
