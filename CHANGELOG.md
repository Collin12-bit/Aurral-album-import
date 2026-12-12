# Changelog

## 1.1.0 (2026-12-12)

- Manual Search shows a **Folder** field for the download source. Type a folder inside the import folder, like Artist/Album, and the plugin lists every audio file in it and its disc folders, with files that match the track's title or place first. Without the field, it searches the whole import folder as before.
- A folder outside the import folder is refused.
- Needs an Aurral version that includes lklynet/aurral#2757 (nightlies after 3.3.1-nightly.20261211.1404). Older versions don't show the field, and the plugin works as before.

## 1.0.0

- First release: import whole albums from a folder of files you already have, from an album or artist menu or as a download source.
