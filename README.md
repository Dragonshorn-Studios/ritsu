<p align="center">
  <img src="docs/icon.png" alt="Ritsu" width="112" height="112">
</p>

<h1 align="center">Ritsu</h1>

<p align="center">
  YouTube links in, a sorted and tagged MP3 library out.<br>
  A Windows app, with a browser extension for Chrome and Firefox.
</p>

<p align="center">
  <a href="https://github.com/Dragonshorn-Studios/ritsu/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Dragonshorn-Studios/ritsu/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/Dragonshorn-Studios/ritsu/releases"><img alt="App release" src="https://img.shields.io/github/v/release/Dragonshorn-Studios/ritsu?filter=app-v*&amp;label=app&amp;style=flat-square"></a>
  <a href="https://github.com/Dragonshorn-Studios/ritsu/releases"><img alt="Extension release" src="https://img.shields.io/github/v/release/Dragonshorn-Studios/ritsu?filter=ext-v*&amp;label=extension&amp;style=flat-square&amp;color=orange"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/Dragonshorn-Studios/ritsu?style=flat-square"></a>
  <img alt="Windows 11" src="https://img.shields.io/badge/Windows-11-0078D4?style=flat-square">
</p>

<p align="center">
  <a href="#-install">Install</a> ·
  <a href="#-usage">Usage</a> ·
  <a href="#-browser-extension">Extension</a> ·
  <a href="#-how-it-works">How it works</a> ·
  <a href="#-development">Development</a> ·
  <a href="docs/releasing.md">Releasing</a> ·
  <a href="#-troubleshooting">Troubleshooting</a> ·
  <a href="#-license">License</a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/library-light.webp">
  <img alt="The Ritsu window, with the Library showing Rick Astley's albums and one of them open with its cover and tracks" src="docs/library-dark.webp" width="1180">
</picture>

Ritsu downloads music from YouTube and keeps it in order. Paste a link in the
app, or click the Ritsu button in the browser while a video is open: Ritsu
downloads it with [yt-dlp](https://github.com/yt-dlp/yt-dlp), works out the
artist, album and title, writes the tags with the cover, and files it as
`Artist/Album/01 - Title.mp3`.

## ✨ Features

- **Tags are checked before anything is downloaded**, and can be changed
  afterwards for a track or for a whole album.
- **Several artists**, as the song was made: `;` between them in any artist
  field, and each is written to the file as an artist of its own.
- **Tags from MusicBrainz**, the open music database: look the track up by
  its title and artist, pick the match, and the album, the year, the track
  number and the album cover are filled in.
- **A library that browses by artist and album**, with covers, ready for
  Windows Explorer and players such as MediaMonkey.
- **Playlists.** Queue a whole playlist; each video is tagged from its own
  metadata.
- **Looks like Windows 11.** Fluent UI, the light or dark theme of the
  system, its accent color, and the Mica material behind the window.
- **Covers from an image file, the clipboard or a link**, for a track or for
  every track of an album.
- **Updates itself.** Updates are signed and checked before they are applied.
- **Nothing bundled.** The engine (yt-dlp and ffmpeg) is fetched on first run
  from the projects' own releases, with the checksums verified.

## 📦 Install

1. Download the installer, `Ritsu_<version>_x64-setup.exe`, from the
   [latest release](https://github.com/Dragonshorn-Studios/ritsu/releases/latest).
2. Run it. It is not code-signed, so Windows SmartScreen asks for
   confirmation the first time ("More info" → "Run anyway"). It installs for
   the current user only, into `%LOCALAPPDATA%\Ritsu`, without asking for an
   administrator.
3. On first start, choose a music folder and let Ritsu fetch its engine:
   yt-dlp (about 23 MB) and ffmpeg (about 80 MB). Neither is bundled with the
   installer. Copies already on the `PATH` are used as well.
4. For the button in the browser, add the [extension](#-browser-extension).

Windows 10 or 11. The translucent Mica material is Windows 11 only; on
Windows 10 the window gets acrylic blur instead. The engine and the logs live
in `%LOCALAPPDATA%\Ritsu`, the settings and the queue in `%APPDATA%\Ritsu`.
Uninstalling removes the first, not the second.

## 🚀 Usage

### Adding a download

Paste a link at the top of the Queue and press Enter, or send the page from
the browser. Before anything is downloaded, Ritsu shows what it worked out:
the tags, the cover from the video, and the path the file will get. Change
whatever is wrong and press Download. A **Cover** checkbox, ticked already
when the video's title says the song is someone else's, names the original
artist; **Find** asks YouTube for the song and offers whoever its videos
name most often.

**Look up on MusicBrainz…** asks the open music database for the track, by
its title and artist, and offers what it holds: the song's recordings, each
with its album, the year and the track's place on it. Pick one, and the tags
are filled in from it and from its album — the artists, the album, its
artists, the year, the track number and the genre most agreed on — and its
album cover takes the place of the video's thumbnail, with **Video
thumbnail** to go back. The video's length tells one recording of a song
from another: a live video finds the live album. A channel's name is often
not whom the song was released by. The video "Alohaii - Here We Go (feat.
kyOresu)" is released as *Here We Go* by `Lone Alpha; kyOresu`, on *Virtual
Paradise*.

A link can name a video *and* the playlist it sits in: YouTube puts a `list`
on most links to videos opened from a playlist, an album or an "up next"
mix. Ritsu reads both and offers either, the video or the whole playlist. For
an album the album is the main button; for any other list the video is.

The playlist opens as a review before anything is downloaded: every track's
title and artist, worked out from the video's title and editable, the file
each track becomes, and what the batch shares — album, album artist, year,
genre, and whether the tracks are numbered in order. The tracks are
downloaded with what you see. In the Library, an album's tracks can be put
into a new order by dragging; the numbers follow, and the files are renamed
to match.

Finished files land under the album's artist by default
(`{album_artist}/{album}/{track} - {title}`), with the track's own artist
when the album has none, so that an album stays in one folder whoever of its
tracks made which song. A music folder set up before this default keeps its
layout; the earlier default is carried over to the new one.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/add-light.webp">
  <img alt="The download dialog: the video's title and thumbnail, its tags filled in, and the path the file will be saved to" src="docs/add-dark.webp" width="1180">
</picture>

Titles lose their decorations, such as "(Official Video)", "[Cover]",
"「Cover」" or "[4K Remaster]". A version that names a different recording
stays: "(Live at Wembley)", "(Acoustic)", "(Karaoke)".

Whoever a title features joins the artists: "Alohaii - Here We Go (feat.
kyOresu)" is tagged with the artists `Alohaii; kyOresu` and the title `Here
We Go`. In the same way, several artists go into one field separated by `;`,
as MediaMonkey has them: type `Linkin Park; Jay-Z`, and the file says both.

Finished files land in the music folder according to the layout in Settings,
by default `{album_artist}/{album}/{track} - {title}`. Tracks without an
album go straight under the artist, and a field with several artists files
under the first of them.

### The queue

Downloads run one at a time, in order. Each shows its progress, speed and
time left, and can be cancelled. What finished stays in the list, where it
can be played, shown in its folder, or removed with or without its file.

Finished downloads stay in the list wherever their files go. When MediaMonkey
files them out of the music folder into its own library, Ritsu asks its
library where each file went, so the download can still be played and shown
in its folder, and the browser extension still knows the video is in your
library. A file that was deleted says so instead.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/queue-light.webp">
  <img alt="The Queue: one download in progress with a bar and a speed, three waiting behind it, and a list of finished downloads" src="docs/queue-dark.webp" width="1180">
</picture>

### The library

The Library reads the music folder, not a database of its own: artists on the
left, their albums in the middle, and the tracks of the open album on the
right, with its cover. Play a track, show it in its folder, or edit its tags;
edits to the album apply to every track in it. "Rescan" picks up files that
were added or changed outside Ritsu.

### Tags, covers and MediaMonkey

In the Library, opening an album shows its cover with buttons under it:

- **Image…**, **Paste** and **Link…** set a cover for *every track in the
  album*. **Remove** takes it away again. Each track's row has its own cover
  button for a cover that differs from the album's.
- **Edit album…** changes the album's name, album artist, year and genre for
  all of its tracks, and moves them to where the folder layout puts them now.

Whatever the image comes in as, it is embedded in each file as a JPEG front
cover. The tags are ID3v2.3, which media players read most reliably and so
does Windows itself, with the album artist filled in from the artists when an
album has none of its own, so that the album shows as one album. One file is
the exception: one that names several artists gets an ID3v2.4 tag, because
ID3v2.3 has no way to say that a field holds several values and ID3v2.4 has,
the names in one frame. MediaMonkey reads that as the track's artists, lists
the track under each of them and shows them as `Linkin Park; Jay-Z`.
MediaMonkey reads embedded covers on its own; it picks up changed files on
its next library scan.

The album cover a lookup found is fetched from the Cover Art Archive, in
full, when the file is tagged, and goes into it in place of the video's
thumbnail. When it cannot be had, the thumbnail goes in after all: a
download never fails over a cover.

Each file also records which video it was downloaded from, in a text frame of
Ritsu's own (`RITSU_URL`). MediaMonkey keeps such frames in its library, and
that is how Ritsu tells a download again after MediaMonkey has moved it and
changed its tags. When a file leaves the music folder, Ritsu reads
MediaMonkey's library (`%APPDATA%\MediaMonkey5\MM5.DB`, from a copy, without
touching the original) to learn where it went. Downloads from before Ritsu
recorded this are recognised by their title, with their artist or album, and
their length. On its next start Ritsu records it in those still in the music
folder, and MediaMonkey picks that up on its next scan, so that they are
recognised exactly from then on. Settings → Music folder says whether
MediaMonkey's library was found. Without it, nothing changes: a file that
leaves the music folder is gone as far as Ritsu knows.

Windows folder pictures and some players look for a file instead. Settings →
Music folder → "Cover files" makes Ritsu also keep each album's cover as
`cover.jpg` in its folder.

### Settings

<details>
<summary>Music folder, folder layout, audio quality, covers, notifications, appearance, the engine, the browser extension, updates</summary>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/settings-light.webp">
  <img alt="The Settings page: music folder, folder layout, audio quality, cover files, notifications, theme and accent color" src="docs/settings-dark.webp" width="1180">
</picture>

</details>

### Updates

A few seconds after it starts, Ritsu looks for a newer version. When there is
one, Settings gets a dot, and its About section offers "Download and
install". Nothing is downloaded before that. The installer that comes down is
checked against a signature first, then replaces the app and starts the new
version; a progress bar shows while it installs. The look can be turned off
in the same place.

## 🧩 Browser extension

The extension adds a Ritsu button to the toolbar. On a YouTube video, its
popup shows the tags the app worked out, to change or to download as they
are. It asks the app first what it already has for the video: one that is
downloading right now shows its progress, and one that is in the library says
so, with a "Download again" button. What the app answered about a page is
kept for an hour, for the twenty pages seen last, so opening the popup again
on the same page is instant; an app too old for the question costs only
that. A **Single** checkbox files a track under its own title, as
`<Title> (Single)`. A **Cover** checkbox says the song is someone else's; it
is ticked already when the video's title says so, and **Original artist**
names whose song it is. Both are written to the file when it downloads (the
cover genre keyword, and `TOPE`, the original artist), and win over what the
titles say. **Find** asks YouTube for the song and offers whoever its videos
name most often, to fill the name in with a click. The album artist and the
genre have their fields here too, and **Look up on MusicBrainz** offers the
recordings MusicBrainz holds for the title and the artist; the one picked
fills the tags from itself and its album, cover included, as
[in the app](#adding-a-download). On any link to a YouTube video, the
context menu has "Download audio with Ritsu".

The extension makes no request of its own. It talks to the app, and the app
asks MusicBrainz for a lookup's title, artist and video length, and for
nothing else.

<table>
  <tr>
    <th>A video, looked up</th>
    <th>A video that is in the library already</th>
  </tr>
  <tr>
    <td>
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/popup-form-light.webp">
        <img alt="The extension's popup with a video's thumbnail, title and tags, and a Download MP3 button" src="docs/popup-form-dark.webp" width="376">
      </picture>
    </td>
    <td>
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/popup-saved-light.webp">
        <img alt="The extension's popup saying the video is already in the library, with Edit and Download again buttons" src="docs/popup-saved-dark.webp" width="376">
      </picture>
    </td>
  </tr>
</table>

### Installing it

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

The app registers itself with both browsers on every start (the registry
entries under `HKEY_CURRENT_USER` only; no administrator rights needed), so
the extension works after the app has run once. If the app is not running
when the extension needs it, the browser-launched host starts it.

### Updates

The browser updates an extension on its own; Ritsu has no hand in it. A copy
installed from the Chrome Web Store follows the store. A copy of the Firefox
build installed from the signed `.xpi` keeps itself up to date through an
update manifest that every signed release publishes: the add-on says where,
and Firefox looks there about once a day. A copy loaded unpacked never
updates; build it again. The Chrome build reaches people only through the
Web Store, and uploading there is not part of the release yet (issue #6).

## 🧠 How it works

```mermaid
flowchart LR
    extension[Browser extension] -- "native messaging" --> host[ritsu.exe as host]
    host -- "named pipe" --> app[Ritsu app]
    app -- "Tauri commands" --- window[Window]
    app --> worker[Queue worker] --> engine[yt-dlp and ffmpeg] --> folder[(Music folder)]
    app -- "a lookup" --> musicbrainz[(MusicBrainz)]
```

The browser starts `ritsu.exe` as a native messaging host, which relays to
the running app over a named pipe (`\\.\pipe\info.dragonshorn.ritsu`), and
starts the app when it is not running. A web page cannot reach that pipe, so
nothing running in a tab can talk to the app; and the browsers only start
the host for the extensions whose ids the app has allowed.

| Folder | What it is |
|---|---|
| `crates/ritsu-core` | Everything except the window: queue, downloads, tags, library, the lookup in MusicBrainz, the pipe server, the native host, the browser registration |
| `apps/desktop` | The window (React, Fluent UI) and the thin Tauri layer that connects it to the core |
| `apps/extension` | The browser extension: popup, context menu, and the per-browser build |
| `packages/protocol` | The messages and shapes both sides share, with fixtures that tests in Rust and TypeScript both check |
| `packages/ui-theme` | The Fluent themes, colored by the Windows accent color |

## 🔧 Development

Needs Node 22 or later, Rust (stable, MSVC) and the Visual Studio "Desktop
development with C++" workload.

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
cargo run -p ritsu-core --example cli -- find-original <title>   # whom YouTube says a song was originally by
cargo run -p ritsu-core --example cli -- lookup <title> [--artist <name>] [--duration <sec>]   # what MusicBrainz holds for a track, the best matches first
cargo run -p ritsu-core --example cli -- lookup-release <release id> <release group id>        # an album's artists, genres and cover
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

### Releasing

The release process, the updater's signatures and Firefox signing are in
[docs/releasing.md](docs/releasing.md).

## 🧪 Troubleshooting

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

## 🤝 Contributing

Issues and pull requests are welcome. Every change goes through a pull
request that CI checks: formatting, clippy and the tests for Rust; typecheck,
tests and the extension build for TypeScript. The installer is built on every
push to `main`, not on pull requests.

## 📄 License

Ritsu is released under the MIT license; the text is in [LICENSE](LICENSE).

It is built with [Tauri](https://tauri.app) and [Fluent UI](https://fluent2.net).
At run time it downloads yt-dlp (The Unlicense) and a shared build of ffmpeg
(LGPL) from their own release pages; the engine is not part of Ritsu, keeps
the licenses named here, and can be deleted from `%LOCALAPPDATA%\Ritsu\engine`
at any time.
