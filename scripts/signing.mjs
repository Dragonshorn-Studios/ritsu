// What the Tauri signer is given to sign an installer for the updater: on its
// command line the key by file, the version to bind the signature to, and the
// installer; in its environment the password of the key. Used by
// `npm run build:signed`; the release workflow does the same in its own step.

/** The arguments for the Tauri command line tool. */
export function signerArguments({ keyPath, version, installerPath }) {
  return ['signer', 'sign', '--private-key-path', keyPath, '--app-version', version, installerPath];
}

/**
 * The environment to run it in. The password goes through the environment,
 * not the command line, where other processes could read it.
 *
 * `TAURI_SIGNING_PRIVATE_KEY` is taken out if it is there: the signer reads
 * that variable as its `--private-key` argument, which cannot be combined
 * with `--private-key-path`.
 */
export function signerEnvironment(password, base = process.env) {
  const { TAURI_SIGNING_PRIVATE_KEY: _unused, ...environment } = base;
  return { ...environment, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
}
