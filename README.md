# Album Folder Import for Aurral

Import albums into Aurral from a folder of files you already have, such as your slskd downloads.

## Install

1. In Aurral, open **Settings > Plugins**, paste `https://github.com/Collin12-bit/Aurral-album-import`, and install **Album Folder Import**.
2. Set **Import folder** to the folder that holds your albums. It must be mounted in Aurral's container. It can hold albums up to four levels deep, like `Artist/Album/CD1`.
3. Select **Test** to check it finds your album folders, then turn the plugin on.
4. Keep its download source on and first in the download source order.

## Use

- **Import from folder** (on an album): imports the album from the folder that matches it.
- **Import albums from folder** (on an artist): does the same for every incomplete album with a matching folder.
- **Download source**: when Aurral looks for an album or track, the plugin offers matching files from the import folder before your other sources. They also show in **Manual search**.
- **Manual search with a folder**: when the right file isn't listed, type its folder into the **Folder** field, like `Artist/Album`, relative to the import folder or as a full path inside it. Every file in that folder is listed, the one named or numbered for the track first, and that file is tagged with the album's artist. Needs an Aurral version that includes [lklynet/aurral#2757](https://github.com/lklynet/aurral/pull/2757) (after 3.3.1).

**Preview only** shows which folder would be used without importing anything. Your import folder is only read: files are copied, or hardlinked when **Hardlink instead of copying** is on.

## What it handles

- **Finding the folder.** It matches by folder name, tags, artist and track names, with or without catalog numbers (`07 Prometheus.flac` matches `Prometheus, op. 60`). It also finds folders named for the performer, not the composer.
- **Multi-disc albums** split across folders like `CD 01` and `CD 02`.
- **Duplicate slskd copies** (`Name.flac` next to `Name_639315828204239346.flac`): it takes the largest.
- **Tagging.** When a folder lines up with the MusicBrainz release, the copies are named and tagged with the release's titles, track numbers and credits. Performers listed as the artist, common in classical rips, are kept as performers. This works for FLAC, MP3 and M4A.
- **Tracks the album page doesn't list.** Import from folder requests them too, so a missing disc comes in as well.

## When a track doesn't fit

Aurral rejects a whole album if any track's length is more than 2 seconds off MusicBrainz, then tries each track on its own.

Choosing **Import from folder** tells the plugin that folder *is* the album, and it remembers that for 30 days:
- Its files take the release's tracks in order, whatever their lengths.
- A track Aurral still won't accept waits in the **review queue** for you to approve, and isn't swapped for a download from another source.
- The import runs in the background. When it finishes, it reports how many tracks imported and how many wait for review.

## Limits

- The album needs a MusicBrainz match, and its artist a MusicBrainz ID, for Aurral to request it. For other albums, use **Settings > Library > Import a folder**.
- Your quality profile still applies: MP3s are turned down if it requires lossless.
- A track more than 30 seconds off the release's length is refused, not sent to review.

## Development

`album-folder-import/index.js` has no dependencies and needs no build step. Run the tests with `node --test test/plugin.test.mjs`.
