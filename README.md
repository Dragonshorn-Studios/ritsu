<p align="center">
  <img src="docs/icon.png" alt="Ritsu" width="112" height="112">
</p>

<h1 align="center">Ritsu</h1>

<p align="center">
  YouTube and SoundCloud links in, a sorted and tagged MP3 library out.<br>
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

Ritsu downloads music from YouTube and SoundCloud and keeps it in order. Paste
a link in the app, or click the Ritsu button in the browser while a track is
open: Ritsu downloads it with [yt-dlp](https://github.com/yt-dlp/yt-dlp),
works out the artist, album and title, writes the tags with the cover, and
files it as `Artist/Album/01 - Title.mp3`.

## ✨ Features

- **Tags are checked before anything is downloaded**, and can be changed
  afterwards for a track or for a whole album.
- **Two sources**, YouTube and SoundCloud: a video, a track, a playlist or an
  album from either, each tagged from what its source says of it.
- **Several artists**, as the song was made: `;` between them in any artist
  field, and each is written to the file as an artist of its own.
- **Tags from MusicBrainz**, the open music database: look the track up by
  its title and artist, pick the match, and the album, the year, the track
  number and the album cover are filled in. A whole album's tracks are filled
  from its release at once.
- **A library that browses by artist and album**, with covers, ready for
  Windows Explorer and players such as MediaMonkey.
- **Playlists and albums.** Queue a whole playlist or a SoundCloud set; each
  track is tagged from its own metadata, and the queue lists them together.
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
the tags, the cover, and the path the file will get. Change whatever is wrong
and press Download. A **Cover** checkbox, ticked already when the title says
the song is someone else's, names the original artist; **Find** asks YouTube
for the song and offers whoever its videos name most often.

**Look up on MusicBrainz…** asks the open music database for the track, by
its title and artist, and offers what it holds: the song's recordings, each
with its album, the year and the track's place on it. Pick one, and the tags
are filled in from it and from its album — the artists, the album, its
artists, the year, the track number and the genre most agreed on — and its
album cover takes the place of the track's own picture, with **Video
thumbnail** (on SoundCloud, **Track artwork**) to go back. The track's length
tells one recording of a song from another: a live video finds the live
album. A channel's name is often not whom the song was released by. The video
"Alohaii - Here We Go (feat. kyOresu)" is released as *Here We Go* by
`Lone Alpha; kyOresu`, on *Virtual Paradise*. Where the search does not
find the song, **Pick from a release…** takes the address of a release's page
on MusicBrainz instead — or the release's id — and lists the release's
tracks; the one picked fills the tags from itself and the release, the same
way and with the cover. The track the video probably is, by its title and its
length, is listed first. The address of a release group's page lists its
editions, one of which is chosen for its tracks.

A link can name a track *and* the list it sits in. YouTube puts a `list` on
most links to videos opened from a playlist, an album or an "up next" mix:
Ritsu reads both and offers either, the track or the whole list. For an album
the album is the main button; for any other list the track is. SoundCloud
names the set after `?in=` when a track is opened from one. There the track
opens as any track does, with **Download the whole set…** beside it, and the
set is read when that is clicked: reading a SoundCloud set costs three
requests a track, and SoundCloud keeps count (see [SoundCloud](#soundcloud)).
The reading can take a while. The form waits for it, but **Cancel** does not:
closed meanwhile, the dialog stays closed whatever the reading finds.

The playlist opens as a review before anything is downloaded: every track's
title and artist, worked out from the video's title or from what SoundCloud
says of the track, and editable; the file each track becomes; and what the
batch shares — album, album artist, year, genre, and whether the tracks are
numbered in order. On SoundCloud, a track that cannot be had, such as one
that needs Go+, is listed with the reason and left out. The tracks are
downloaded with what you see. In the Library, an album's tracks can be put
into a new order by dragging; the numbers follow, and the files are renamed
to match.

**Look up the album on MusicBrainz…** fills the whole review at once, for an
album whose videos are named by number rather than by track. It goes by the
album's name as the review has it, by whom **Album artist** says it is
by, and by how many of its tracks can be had, and offers the releases the
open music database has for them, the likeliest six. The artist matters
where the review names one: 2,872 releases are called *Mirror Mirror*, and
only by Hakos Baelz's name among them are hers the ones offered; where
nothing by that artist is found, the name alone is asked, as a soundtrack's
artist is not who uploaded its videos. Where the release is still not among
them, the box under the button takes the address of its page on MusicBrainz,
or the release's id, and **Use it** fills the review from that release; the
address of a release group's page has its editions offered to choose from.
Pick a release, and each track of the list that the release holds takes the
release's title, artists and place on the release, while the album, its
artist, the year and the genre become the release's, and the tracks are no
longer numbered in order. A video's title names its track — a list's titles
often number them, "01 - Alicia" — and its length tells one recording of a
song from another; as a list keeps its album's order, each track is given to
one video at most, and the most tracks that can be are placed. What the
release does not hold, a bonus video or a remix, keeps its title and its
number, and its artist too unless that is still the channel's name standing
in for one, which becomes the artist the release is by; the **Skip the *n* tracks
not matched by MusicBrainz** option leaves those tracks out of the download,
showing them muted in the list and updating the download count to match. A
release that holds none of the tracks changes nothing, and says so. The review says how many
were filled, and the release's cover takes the place of every video's
thumbnail, with **Video thumbnails** to go back. The soundtrack of *Clair
Obscur: Expedition 33* is 174 videos on YouTube; MusicBrainz's release has
154 tracks, and each of them is placed.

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
by default `{album_artist}/{album}/{track} - {title}`, with the track's own
artist when the album has none, so that an album stays in one folder whoever
of its tracks made which song. Tracks without an album go straight under the
artist, and a field with several artists files under the first of them. A
music folder set up before this default keeps its layout; the earlier default
is carried over to the new one.

### SoundCloud

A SoundCloud track or set goes through the same steps as a YouTube video or
playlist: pasted into the app, opened in the browser, or sent from the link's
context menu, which asks nothing and sends a set as its tracks with the tags
a review would suggest. A short link (`on.soundcloud.com/…`, what **Share**
copies) says nothing of what it leads to, so it is followed when a download is
asked for: it leads to the same track as its full one, or, from the context
menu, to a set, sent as its tracks. A private track keeps its secret link,
which is how it is reached; none of its files says it. A track is known by
the one address SoundCloud gives it, however its link was spelled, from the
moment it is queued, so the app and the extension agree on whether
it is in the library.

The picture of a track is its artwork, square where a video's thumbnail is
wide, and it becomes the file's cover; a track without artwork gets none,
rather than its uploader's picture. The tags come from what SoundCloud holds
for the track — the artists its publisher names, or the uploader; the genre;
the year it was released, or uploaded; a title is read for tags only where
SoundCloud names no artist. A set is read track by track before the review,
so each is there with its name, artist and length, and the set's title and
uploader start out as the album and its artist. SoundCloud says of each set
whether it is an album, an EP or a playlist; the first two are treated as an
album, and a playlist is not.

- Ritsu signs in to nobody. SoundCloud gives a listener who is not signed in
  its AAC streams only, which Ritsu converts to MP3 at the quality set in
  Settings. The file is then no better than the AAC it came from.
- A set is read up to its first 50 tracks. A longer one offers those, as a
  long YouTube playlist does.
- A track that needs SoundCloud Go+ is refused, rather than downloaded as
  the 30-second preview SoundCloud puts in its place. In a set, such tracks
  are listed with the reason and the rest are downloaded; a set none of whose
  tracks can be had is refused as a whole, with the reason.
- SoundCloud keeps count of the requests made from a machine, and refuses
  them all for some minutes after about six hundred in ten. Ritsu then says
  so; a pause is all it needs. Reading a set costs three requests a track,
  which is why a track opened from a set does not read the set until asked.
  An app too old for SoundCloud is told so by the extension rather than
  trusted with a SoundCloud link.

Not supported: a profile's own lists (tracks, likes, reposts), stations,
anything that needs SoundCloud Go+, and a private set. **Find** stays a
YouTube search, which is what "who first did this song" needs.

### The queue

Downloads run one at a time, in order. Each shows its progress, speed and
time left, and can be cancelled. What finished stays in the list, where it
can be played, shown in its folder, or removed with or without its file.

The tracks of one album or playlist, queued together from the window or sent
from the extension as one list, are listed under one name, in the order they
were queued. Sent again while some of its tracks are still waiting, a list
joins them rather than making a second one of the same name. The line under
the name says how many are downloaded, how many are waiting and how many are
to try again — for an album, also who made it and when it came out — with a
bar for how much of it is downloaded. The list stays under **Downloading**
until its last track is through, its downloaded and failed tracks listed with
it, and, left alone, folds to its name once all are downloaded; the arrow
shows and hides its tracks, and your choice is kept while the window is open.
**Try again (n)** queues every track that failed or was cancelled, **Cancel**
stops those still in the queue, and once none is, the bin takes the whole
list off, with its files if you choose so. Each track keeps its own buttons.

Finished downloads stay in the list wherever their files go. When MediaMonkey
files them out of the music folder into its own library, Ritsu asks its
library where each file went, so the download can still be played and shown
in its folder, and the browser extension still knows the track is in your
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
full, when the file is tagged, and goes into it in place of the track's own
picture. When it cannot be had, that picture goes in after all: a download
never fails over a cover.

Each file also records which track it was downloaded from, in a text frame of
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
<summary>Music folder, folder layout, audio quality, covers, notifications, appearance, the engine, YouTube access, the browser extension, updates</summary>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/settings-light.webp">
  <img alt="The Settings page: music folder, folder layout, audio quality, cover files, notifications, theme and accent color" src="docs/settings-dark.webp" width="1180">
</picture>

</details>

### YouTube access (slow mode, cookies and PO tokens)

Everything under **Settings → YouTube** applies only to YouTube and never
affects SoundCloud. Open **Open setup wizard…** for a guided walkthrough with a
live extraction test at the end, or change any option directly in Settings:

- **Slow mode** waits 10–25 seconds between consecutive YouTube tracks in the
  queue (with a live countdown and instant cancel) and spaces out lookups and
  searches, so full albums are less likely to trip YouTube's rate limits.
- **Cookies** lets you pass cookies from a detected Firefox profile (works
  while Firefox is open) or from an exported Netscape `cookies.txt` file. On
  Windows, Chrome 127+ and recent Edge encrypt cookies with App-Bound
  Encryption, so `cookies.txt` is the reliable option there.
- **PO Token generator** integrates `Brainicism/bgutil-ytdlp-pot-provider`:
  Ritsu can download and manage the local Node.js server (bound to `127.0.0.1`,
  started when Ritsu does and whenever the setting is turned on, so that no
  lookup waits for it; stopped when Ritsu exits) and the matching yt-dlp
  plugin, or connect to an external `bgutil` server such as Docker or another
  machine on your LAN. When Deno 2.3+ or Node.js 22+ is installed on your
  `PATH`, Ritsu also passes it to `yt-dlp` automatically on YouTube.

### Updates

A few seconds after it starts, Ritsu looks for a newer version. When there is
one, Settings gets a dot, and its About section offers "Download and
install". Nothing is downloaded before that. The installer that comes down is
checked against a signature first, then replaces the app and starts the new
version; a progress bar shows while it installs. The look can be turned off
in the same place. On the first launch after updating, a **What's new** dialog
summarises what changed since your previous version; you can also open it
anytime from **Settings → About → What's new**.

## 🧩 Browser extension

The extension adds a Ritsu button to the toolbar. On a YouTube video or a
SoundCloud track, its popup shows the tags the app worked out, to change or
to download as they are. It asks the app first what it already has for it:
one that is downloading right now shows its progress, and one that is in the
library says so, with a "Download again" button. What the app answered about
a page is kept for an hour, for the twenty pages seen last, so opening the
popup again on the same page is instant; an app too old for the question
costs only that. A **Single** checkbox files a track under its own title, as
`<Title> (Single)`. A **Cover** checkbox says the song is someone else's; it
is ticked already when the title says so, and **Original artist** names whose
song it is. Both are written to the file when it downloads (the cover genre
keyword, and `TOPE`, the original artist), and win over what the titles say.
**Find** asks YouTube for the song and offers whoever its videos name most
often, to fill the name in with a click. The album artist and the genre have
their fields here too, and **Look up on MusicBrainz** offers the recordings
MusicBrainz holds for the title and the artist; the one picked fills the tags
from itself and its album, cover included, as
[in the app](#adding-a-download). A playlist's review has **Look up the album
on MusicBrainz** too, which fills the list's tracks from the release picked.
The popup goes by the album's name alone; naming a release by its artist or
by the link to its page is in the app. On any link to a YouTube video or playlist,
a SoundCloud track or a set, the context menu has "Download audio with Ritsu":
a track is sent as it is, and a playlist or set is read and sent as its
tracks under the list's name, with the tags a review would suggest.

The extension asks the sites for nothing but the pictures it shows, and reads
nothing of a page but its address. The browser is told it may do that much
on YouTube's and SoundCloud's addresses, which is what shows the popup there
and offers the menu on their links. It talks to the app alone: the app asks
the source for the track, and MusicBrainz for a lookup's title, artist and
length.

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
    engine -- "downloads from" --> sources[(YouTube and SoundCloud)]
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
cargo run -p ritsu-core --example cli -- lookup-album <title> [--artist <name>] [--count <n>]   # the releases MusicBrainz holds for an album, the likeliest first; asked by the artist too where one is named; given a count, nearest to it first
cargo run -p ritsu-core --example cli -- lookup-release <release id> [<release group id>]        # an album's artists, genres and cover; named without its group, it says neither artists nor genres
cargo run -p ritsu-core --example cli -- lookup-release-tracks <release id> [<release group id>]   # a release's tracks, and what the album says of itself; a release named alone is asked for its group
cargo run -p ritsu-core --example cli -- lookup-release-group <release group id>   # the editions MusicBrainz holds of a release group, the likeliest first, each listed once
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

**A YouTube link is refused with "YouTube refuses this network's
address".** YouTube puts that check on an address it does not trust to
answer without a sign-in, and usually lifts it by itself after a while.
Ritsu signs in to nobody and keeps no cookies, so it cannot pass it: try
again later, or from another network. A link pasted into the app has to be
pasted again. A track in the queue has **Try again** on its row, and an
album's or playlist's name has **Try again (n)**, which queues its failed
tracks again.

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
