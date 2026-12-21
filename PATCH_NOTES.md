# Patch Notes

## 3.2.0

### New

- **Add a whole album.** Right-click an album, or use the "..." button on an album page or card, and choose **Add to Playlist** to add every song in it to the playlists you tick. A playlist that has the whole album is marked **Has every song** and can't be ticked. One that has some of it shows how many (for example **Has 11 of 21 songs**), and you can still tick it to fill in the rest. Albums only ever add songs; nothing is removed.
- **Duplicate warning.** If a playlist you tick already has the song, or has it from another release (the single and the album, say), you're asked before a second copy is added. **Skip duplicates** is the highlighted choice and the one selected when the dialog opens. **Add anyway** puts in another copy, and **Cancel** goes back with nothing added. Closing the dialog counts as Cancel. For an album each song is checked, so skipping adds only the ones a playlist is missing, and the rest of your playlists are still saved.
- **Songs from artist pages and search results.** Right-click a song (or use its "..." button) on an artist page or in search results and choose **Add to Playlist**. The song's details are read from the row itself and from Cider's own data. When a row carries no ID, the plugin finds the song in the Apple Music catalog by its title, album and artist. A song is only matched when its release or artist agrees too, so a different song that happens to share the title is never picked.
- **Albums from an album page's header.** The header has no ID either, so the album is found by its title, artist and track count. The track count tells a standard edition from a deluxe one.

### Improved

- **Tidier "Has every song" state.** Playlists that already have a whole album now show a round tick badge instead of a dimmed, disabled checkbox, and no longer react to hovering or clicking.
- **Lookups say so.** If finding a song or album takes a moment, a short "Finding this song…" or "Finding this album…" message appears. If nothing matches, you're told so instead of the plugin guessing from whatever is playing.
- **New dialogs and toasts.** Errors now appear in the plugin's glass style instead of Cider's plain alert box, tinted to match the song's artwork when opened from the playlist manager, and shown above the manager while it is open.
- **Clearer error messages.** A failed save now says how many playlists failed and lists them, each with its reason where Cider gave one (read-only, smart playlist, timed out, and so on), and confirms everything else was saved. Load failures, unrecognised songs and the now-playing button have their own titled messages.
- Help text no longer says the plugin only works in your library and playlists.

### Also in this release (since 3.0.0)

- **Cider API connection.** Connect once from the plugin's settings to use Cider's local API for playlist edits (which Cider snapshots first), with a paste-a-token option and a server address override. Without a token, or if the API can't be reached, the plugin falls back to its built-in method automatically.
- **Faster opening.** Playlists are read directly from Apple Music with the API handling edits, long playlists and libraries are read in parallel, and cached playlists are reused only while Apple's modified date still matches, so edits made on other devices are picked up.
- **Background cache warm-up.** Shortly after Cider starts (API connection needed), playlists are quietly cached so the first open is quick. It pauses while the manager is open and can be turned off in settings.
- The now-playing "Add to Playlist" button reads the current track through the API when it is connected.

### Versioning

- Plugin and package version bumped to 3.2.0. `package.json`, `src/plugin.config.ts` and the built `plugin.yml` all report 3.2.0.
