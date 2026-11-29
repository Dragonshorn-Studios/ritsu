# Ritsu

Ritsu turns YouTube links into a sorted, tagged MP3 library. Paste a link in
the app, or click the Ritsu button in Chrome or Firefox while a video is open;
Ritsu downloads it, works out the artist, album and title, writes the tags
with the cover, and files it as `Artist/Album/01 - Title.mp3`.

![The library, with an album open](docs/library.png)

- A Windows 11 app: Fluent UI, follows the system light or dark theme and
  accent color, with the Windows material behind it.
- Downloads through [yt-dlp](https://github.com/yt-dlp/yt-dlp), so playlists
  and everything else yt-dlp understands work too.
- Tags are checked and edited before anything is downloaded, and can be
  changed afterwards for a track or for a whole album.
- Covers for a track or an album, from an image file, the clipboard or a link.

## How it fits together

```
Browser extension (popup, context menu)
   │ native messaging: the browser starts ritsu.exe and talks to it over stdio
   ▼
ritsu.exe in "host" mode
   │ named pipe  \\.\pipe\info.dragonshorn.ritsu   (starts the app if it is not running)
   ▼
Ritsu app
   ├── queue worker ── yt-dlp ── ffmpeg ──► MP3 ──► tags + cover ──► Artist/Album/
   └── window (React), talking to the same core over Tauri commands
```

A web page cannot reach the app: it listens on a named pipe, which only
local programs can open. The browsers only start the host for extensions
whose ids the app has allowed.

| Folder | What it is |
|---|---|
| `crates/ritsu-core` | Everything except the window: queue, downloads, tags, library, the pipe server, the native host, the browser registration |
| `apps/desktop` | The window (React, Fluent UI) and the thin Tauri layer that connects it to the core |
| `apps/extension` | The browser extension: popup, context menu, and the per-browser build |
| `packages/protocol` | The messages and shapes both sides share, with fixtures that tests in Rust and TypeScript both check |
| `packages/ui-theme` | The Fluent themes, colored by the Windows accent color |

## Using it

### The app

Run the installer from the releases. It is not code-signed, so Windows
SmartScreen asks for confirmation the first time. It installs for the current
user only, into `%LOCALAPPDATA%\Ritsu`, without asking for an administrator.
The engine Ritsu downloads and its logs live in that folder too; the settings
and the queue are in `%APPDATA%\Ritsu`. Uninstalling removes the first, not
the second.

On first start, choose a music folder and let Ritsu fetch its engine: yt-dlp
(about 23 MB) and ffmpeg (about 80 MB), from their official releases, with
the checksums checked. Neither is bundled with the installer. Copies already
on the `PATH` are used as well.

Finished files land in the music folder according to the layout in Settings,
by default `{artist}/{album}/{track} - {title}`. Tracks without an album go
straight under the artist.

### Updates

A few seconds after it starts, Ritsu looks for a newer version. When there is
one, Settings gets a dot, and its About section offers "Download and install".
Nothing is downloaded before that. The installer that comes down is checked
against a signature first, then replaces the app and starts the new version;
a progress bar shows while it installs. The look can be turned off in the
same place.

### The extension

- **Chrome, for development**: `chrome://extensions` → Developer mode →
  "Load unpacked" → the `apps/extension/dist/chrome-dev` folder. This build
  has a fixed id (`pmjjiiomgboaakoalafabipmcolapjjb`), which the app allows
  through by default.
- **Chrome Web Store**: the `ritsu-<version>-chrome.zip` from a release. The
  Web Store assigns its own id; enter it once in the app under Settings →
  Browser extension.
- **Firefox**: the signed `.xpi` from a release. While developing:
  `about:debugging` → This Firefox → "Load Temporary Add-on" → any file in
  `apps/extension/dist/firefox`.

The popup asks the app first what it already has for the video in the tab. One
that is downloading right now shows its progress; one that is in the library
says so, with a "Download again" button. Only otherwise does it look the video
up, and what the app answered is kept for an hour, for the twenty pages seen
last, so opening the popup again on the same page is instant. An app too old
to know the question costs only that. A **Single** checkbox files a
track under its own title, as `<Title> (Single)`. Titles lose decorations such
as "(Official Video)", "[Cover]" or "「Cover」", in the popup as in the app.

The app registers itself with both browsers on every start (the registry
entries under `HKEY_CURRENT_USER` only; no administrator rights needed), so
the extension works after the app has run once. If the app is not running
when the extension needs it, the browser-launched host starts it.

**Updates.** The browser updates an extension on its own; Ritsu has no hand
in it. A copy installed from the Chrome Web Store follows the store. A copy
of the Firefox build installed from the signed `.xpi` keeps itself up to
date through an update manifest that every signed release publishes: the
add-on says where, and Firefox looks there about once a day. A copy loaded
unpacked never updates; build it again. The Chrome build reaches people only
through the Web Store, and uploading there is not part of the release yet
(issue #6).

### Covers and MediaMonkey

In the Library, opening an album shows its cover with buttons under it:

- **Image…**, **Paste** and **Link…** set a cover for *every track in the
  album*. **Remove** takes it away again. Each track's row has its own cover
  button for a cover that differs from the album's.
- **Edit album…** changes the album's name, album artist, year and genre for
  all of its tracks, and moves them to where the folder layout puts them now.

Whatever the image comes in as, it is embedded in each file as a JPEG front
cover. The tags are ID3v2.3 (the version MediaMonkey writes itself), with the
album artist filled in from the artist when an album has none of its own, so
that the album shows as one album. MediaMonkey reads embedded covers on its
own; it picks up changed files on its next library scan.

Windows folder pictures and some players look for a file instead. Settings →
Music folder → "Cover files" makes Ritsu also keep each album's cover as
`cover.jpg` in its folder.

## Development

Needs Node 22 or later, Rust (stable, MSVC) and the Visual Studio "Desktop
development with C++" workload. Windows 11 for the Mica material; on Windows
10 the window gets acrylic blur instead.

```sh
npm install
npm run dev              # the app, with hot reload of the window
npm run typecheck        # TypeScript, for the app and the extension
npm test                 # TypeScript tests
npm run test:rust        # Rust tests
npm run build:extension  # apps/extension/dist/{chrome,chrome-dev,firefox} + zips
npm run build:app        # the installer, under target/release/bundle/nsis
npm run build:signed     # the same, signed for the updater; needs npm run gen:updater-key once
```

Two other things come in handy:

```sh
cargo run -p ritsu-core --example cli -- engine-setup    # fetch yt-dlp and ffmpeg without the window
cargo run -p ritsu-core --example cli -- probe <url>     # what yt-dlp reports about a link
node scripts/nmh-smoke.mjs                               # pretend to be the browser, against the running app
```

`tauri dev` and installed builds keep their data apart: the dev build uses
`%APPDATA%\Ritsu-dev`, an installed one `%APPDATA%\Ritsu`.

### Extending the protocol

A message between the extension and the app is defined in
`packages/protocol/src/index.ts` (the schema, checked in TypeScript) and
again in `crates/ritsu-core/src/model.rs`. When changing one, change the
other and add the case to the fixtures in `packages/protocol/fixtures`: the
Rust and TypeScript tests both decode them, so the two sides cannot drift
apart unnoticed.

## Releasing

The app and the extension have versions of their own and are released on
their own. Both are released the same way: set the version, get it onto
`main`, then make the release on GitHub. No tag is pushed by hand: making the
release makes the tag, and making the tag starts the workflow, which builds
that commit and adds its files to the release.

### The app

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

### The extension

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

### How the updater finds a release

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

### Signing for Firefox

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

## Troubleshooting

**`LNK1104: cannot open file 'msvcrt.lib'` when building.** More than one
Visual Studio installation is on the machine and Rust picked an incomplete
one. The `npm run dev`, `build:app` and `test:rust` scripts get around this
with `scripts/msvc.mjs`, which runs them inside the environment of a complete
installation; use it for other `cargo` commands too (`npm run msvc -- cargo
clippy ...`). Repairing or removing the incomplete installation fixes it for
good.

**Moving the window.** The app draws its own title bar. Drag anywhere on it
except the buttons on the right; a double-click maximizes.

**The extension says there is no Ritsu to talk to.** Run the app once so
that it registers itself, then reopen the popup. If it still fails, this
copy of the extension has an id the app does not know: its id is shown in
the message, and belongs in Settings → Browser extension.

**An update is not found, or stops with "Could not update Ritsu".** Settings →
About says what went wrong. Most often the manifest could not be fetched:
there is no connection, or the release `app-latest` is missing (the next
release of the app brings it back). A development build is never updated;
those have to be installed from a release by hand.

## License

Ritsu is released under the MIT license; the text is in [LICENSE](LICENSE).
The engine it downloads at run time is not part of Ritsu, and keeps the
licenses named below.

## Third-party software

Ritsu is built with [Tauri](https://tauri.app) and
[Fluent UI](https://fluent2.net). At run time it downloads yt-dlp (The
Unlicense) and a shared build of ffmpeg (LGPL) from their own release pages;
they are kept in `%LOCALAPPDATA%\Ritsu\engine` and can be deleted there at
any time.
