# Album Folder Import for Aurral

Import a whole album from a folder at once instead of importing each missing track by hand.

## How it works

1. Point the plugin at the folder that holds your albums, the **Import folder** setting. It can be one album's folder or a folder of albums up to four levels deep, like `Artist/Album` or `Artist - Album (1998) [FLAC]/CD1`.
2. On an album with missing tracks, choose **Import from folder**. The plugin finds the folder that matches the album by its name, its artist, and the track names in its file names. Then it asks Aurral to fetch the album.

   Choosing **Import from folder** tells the plugin the folder is that album. For the next 30 days, when Aurral fetches the album, the plugin offers that folder first. When the folder holds one FLAC, MP3 or M4A file per track of the release, the copies take the release's tracks in the folder's own order (by disc and track tags, or file names). Each copy is named and tagged with its track's title, disc and track number, composer and recording from Aurral, whatever the file was called or how long it runs. Your files in the import folder are never changed. Aurral still turns an album down when one track's length is more than 2 seconds off the release's, as with a rip of a slightly different edit. It then fetches the tracks one by one, and for each the plugin offers the file at that track's place in your folder, named and tagged with the track's title and artist. Tracks whose lengths fit import; a track whose length is off waits in the review queue for you to approve or deny. Import from folder runs in the background, searches once more for any track Aurral gives up on, and when Aurral is done says how many tracks imported and how many wait for review.
3. The plugin is also a download source, first in line. It hands that folder's audio files to Aurral. Aurral matches each file to the album's tracks, checks it like any download, and files it in the Library. Files that don't match go to the review queue as usual.

Multi-disc albums whose discs landed in separate folders, such as `CD 01` and `CD 03` side by side in a downloads folder, import in one go. From a disc folder that also holds another album's files, the plugin takes only the files named for this album's tracks. A folder named for the performer, like `Daniil Trifonov - Silver Age` for a release credited to Scriabin, is still found when its name matches the album and it holds exactly as many files as the release has tracks; its files are only used when their lengths line up with the release. Track names are compared with and without catalog numbers, so a file named `07 Prometheus.flac` matches `Prometheus, op. 60`.

Folders of slskd downloads often hold a track two or three times, as `Name.flac` next to `Name_639315828204239346.flac`, because each new try of a download gets a numbered copy. The plugin hands Aurral one file of each track, the largest, since an earlier try may have been cut short.

Aurral takes an album download only when every track of its MusicBrainz release pairs with a file, with lengths within 2 seconds. When your rip's lengths differ on some tracks, or the folder holds only some of the album, Aurral goes on to search track by track. The plugin only offers a folder as a whole album when it has at least as many files as the release has tracks, and answers the track searches from the file named for each track. It reads the title, artist, album, track number and length from FLAC, MP3 and M4A tags, so Aurral can tell the right file from another song with the same name. Tracks that match import, and close ones wait in the review queue for you to approve. A file at the track's own place in the album's folder whose length is 10 to 30 seconds off states no length in its search result: Aurral would otherwise drop it before downloading, and this way it measures the file and puts it in the review queue. Aurral's quality profile still applies, so an MP3 is turned down when the profile asks for lossless files. The same files show in **Manual search** on a track.

Classical rips often tag the orchestra or performers as the artist, and Aurral turns down a file whose artist differs from the album's. For a file that sits in the album's folder, at the track's disc and number or under the album's artist, the plugin tags its copy with the album's artist and keeps the file's own artists as performers. This works for FLAC, MP3 (ID3v2) and M4A/MP4 files alike. Such a copy is never hardlinked, and the file in your import folder is not changed.

An album request only queues the tracks the Library lists for the album. **Import from folder** also requests each track of the release the Library doesn't list, as its download button would, so a whole extra disc comes in too. When Aurral rejects files, the plugin's log lists each file's length and tags to compare with the release.

On an artist, **Import albums from folder** does the same for every incomplete album that has a matching folder. It runs in the background.

The import folder is only read. Files are copied, or hardlinked when **Hardlink instead of copying** is on. Turn on **Preview only** to see which folder each menu item would use without importing anything.

## Install

In Aurral, open **Settings > Plugins**, paste `https://github.com/Collin12-bit/Aurral-album-import`, and install **Album Folder Import**. Set the import folder and select **Test**: it names the first album folders it found, so you can check the path points where you meant. Then turn the plugin on. Keep its download source on and first in the download source order, since the menu items rely on it.

The import folder must be mounted in Aurral's container. The album must have a MusicBrainz match for Aurral to request it. For albums without one, use **Settings > Library > Import a folder**.

## Files

- `album-folder-import/manifest.json`
- `album-folder-import/index.js` has no dependencies, so it needs no build step.
- `test/plugin.test.mjs` builds small import folders and calls the plugin the way Aurral does. Run it with `node --test test/`.
