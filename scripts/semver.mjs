// What Ritsu accepts as a version, and how two of them compare.
//
// One pattern serves the script that sets a version and the one that names a
// release by it, so that a version one accepts, the other accepts too. Build
// metadata after a plus is left out on purpose: the Tauri config takes it, but
// the tag of a release cannot carry it.
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** Whether something may be passed around as a version. */
export function isVersion(version) {
  return typeof version === 'string' && SEMVER.test(version);
}

/** How the tag of a release names the part that was released. */
const TAG_PREFIX = { app: 'app', extension: 'ext' };

/** The tag that releases `version` of the app or of the extension. */
export function tagFor(part, version) {
  const prefix = TAG_PREFIX[part];
  if (!prefix) {
    throw new Error(`Say what to version: "app" or "extension", not "${part}".`);
  }
  if (!isVersion(version)) {
    throw new Error(
      `"${version}" is not a version such as 0.1.1 or 1.2.0-beta.1. Build metadata after a plus is not accepted: a release tag cannot carry it.`,
    );
  }
  return `${prefix}-v${version}`;
}

/** The version a release tag names, or an error when the tag names none. */
export function versionOfTag(part, tag) {
  const prefix = TAG_PREFIX[part] ? `${TAG_PREFIX[part]}-v` : null;
  const version = prefix && typeof tag === 'string' && tag.startsWith(prefix) ? tag.slice(prefix.length) : '';
  if (!isVersion(version)) {
    throw new Error(`"${tag}" is not the tag of ${part === 'extension' ? 'an extension' : 'an app'} release, such as ${TAG_PREFIX[part] ?? 'app'}-v0.1.1.`);
  }
  return version;
}

function parse(version) {
  const match = SEMVER.exec(version);
  if (!match) {
    throw new Error(`"${version}" is not a version such as 0.1.1 or 1.2.0-beta.1.`);
  }
  const [, major, minor, patch, prerelease = ''] = match;
  return {
    numbers: [Number(major), Number(minor), Number(patch)],
    prerelease: prerelease === '' ? [] : prerelease.split('.'),
  };
}

/** A pre-release part is a number or a word; numbers come before words. */
function compareParts(a, b) {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) {
    return Math.sign(Number(a) - Number(b));
  }
  if (numeric.test(a)) {
    return -1;
  }
  if (numeric.test(b)) {
    return 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * `-1`, `0` or `1`: whether `a` is older than, the same as, or newer than
 * `b`, by the rules of semantic versioning. A pre-release comes before the
 * release it leads up to: `1.0.0-beta.1` is older than `1.0.0`.
 */
export function compareVersions(a, b) {
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index++) {
    if (left.numbers[index] !== right.numbers[index]) {
      return Math.sign(left.numbers[index] - right.numbers[index]);
    }
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }
  const length = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index++) {
    const order = compareParts(left.prerelease[index], right.prerelease[index]);
    if (order !== 0) {
      return order;
    }
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}
