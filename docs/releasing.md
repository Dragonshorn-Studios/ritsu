# Releasing

The app and the extension have versions of their own and are released on
their own. Both are released the same way: set the version, get it onto
`main`, then make the release on GitHub. No tag is pushed by hand: making the
release makes the tag, and making the tag starts the workflow, which builds
that commit and adds its files to the release.

## The app

1. Set the version. One command changes every file that holds it:

   ```sh
   npm run bump -- app 0.1.1
   ```

   It prints the tag that belongs to the version. A version is three numbers
   with an optional pre-release, such as `1.0.0-beta.1`. Build metadata after
   a plus is refused, because a release tag cannot carry it.
2. Commit, open a pull request, and wait until it is merged and CI is green.
3. On GitHub, under Releases, choose "Draft a new release". Pick the tag
   `app-v0.1.1`: GitHub offers to create it. Write the title and the notes,
   and publish the release.

"Release app" starts as soon as the tag exists. It builds the installer on
Windows, signs it, writes the update manifest, and adds all three to that
release. The title and the notes stay as they were written. Every installed
copy of Ritsu finds the release the next time it starts.

If the tag does not match the version, the run stops with a message and the
release stays empty. Delete that release and its tag, then make one with the
right name. A draft makes no tag, so nothing runs until the draft is
published. Pushing the tag from the command line works just as well
(`git tag app-v0.1.1 && git push origin app-v0.1.1`): a run that finds the
release there already adds to it.

GitHub makes a new release the "Latest" one by default. Only the app's newest
plain release is meant to be that. So each workflow's first step takes the
mark off the release and puts it straight back on the app's newest plain
release; at the end of an app release it moves the mark to that release if it
is the newest now. A pre-release made on GitHub without being ticked as one
is marked as a pre-release the same way.

The same workflow can be run by hand from the Actions tab. It builds whatever
is picked under "Use workflow from", a branch or a tag. Without "Publish"
checked, it only attaches the installer, its signature and the manifest to
the run: a way to try a release without publishing one. A by-hand run that
publishes makes the tag if it is not there yet, on the commit it built.

## The extension

1. Set the version: `npm run bump -- extension 0.1.1`
2. Commit, open a pull request, and wait until it is merged.
3. Make the release on GitHub as above, with the tag `ext-v0.1.1`.

"Release extension" builds the three zips, has the Firefox build signed by
Mozilla, and adds all of them to the release. A signed release also gets an
update manifest, `updates.json`, which the workflow publishes in a release
of its own as well, named `ext-latest`: that is the address the add-on
carries, where Firefox looks for a newer version. Do not delete it. As with
the app, only a newer version moves it. An extension release is never
"Latest"; the workflow takes that mark off as above.

Mozilla signs each version of an add-on exactly once. A release made this way
signs without asking. A run started by hand from the Actions tab signs only
when "sign" is checked, and publishes the zips to the release named after the
version either way. When signing fails because that version exists already,
Ritsu needs the next version number: a signed version cannot be signed again,
even if its release here was deleted.

## How the updater finds a release

Installed copies of Ritsu read one address: the `latest.json` of the release
tagged `app-latest`. Every release of the app puts its manifest there as well
as into its own release, so that releasing the extension in between never
hides it. That is all the release `app-latest` is for. Do not delete it; the
next release would bring it back.

Only a newer release moves it. Running the workflow again for an older release
replaces that release's own files and stops there, so repairing an old release
never turns the shared manifest back. A pre-release, such as `1.0.0-beta.1`,
is published as a pre-release and offered to nobody: installed copies are
shown plain releases only, so a pre-release is for those who get it by hand.

Each installer is signed with a key of Ritsu's own. The private key and its
password are the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the public key is in
`apps/desktop/src-tauri/tauri.conf.json`. An update is accepted only when that
public key verifies the signature, and the signature carries the version the
manifest announces. So nobody who could tamper with the manifest can push an
update that was not built from a release here, nor an older one.

**Keep a backup of `.secrets/updater.key` and `.secrets/updater.key.password`
outside this machine.** Without them, no later version can be made that
existing installs accept; each would have to be updated by running its
installer. `npm run gen:updater-key` makes a new pair, and refuses to replace
one that exists. `npm run build:signed` builds a signed installer by hand.

These signatures are for the updater only. The installer itself is not
code-signed for Windows, so SmartScreen still asks the first time it runs.

## Signing for Firefox

Signing needs the credentials from
[addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key).
The workflow reads them as `FIREFOX_JWT_ISSUER` and `FIREFOX_JWT_SECRET`. They
are secrets of the Dragonshorn-Studios organization, set once under its
Settings > Secrets and variables > Actions, so that every repository in the
organization signs with the same keys. A repository outside the organization
needs two secrets with these names of its own.

The job runs in the `amo-signing` environment. That environment holds no
secrets. It gives the signings a record of their own under Deployments, and it
is where to require a reviewer's approval before one (Settings > Environments).

`web-ext`, the tool that signs, is a dev dependency fixed by the lockfile, and
the workflows call it with `npx --no-install`: the keys only ever reach that
build of the tool, never a copy fetched from npm on the spot.
