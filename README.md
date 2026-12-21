# Cider Playlist Manager

A powerful Cider plugin that makes managing your Apple Music playlists effortless with an intuitive inline interface and batch playlist operations.

### This plugin has been updated for ***Cider 4.X!*** Using Cider 3.X? Use a plugin release older than 3.0.0!!

## Features

### 🎯 Inline "Add to Playlist" Button and Replaces Native Cider Button For Now Playing Songs

Hover over any track to reveal a quick-access button that lets you add songs to multiple playlists instantly. You can also add to a playlist by using the native "Add to Playlist" button in Cider on a now playing song.

![Inline Add to Playlist Button](images/inline-button.png)

### 📋 Batch Playlist Management

Add or remove songs from multiple playlists at once with a clean, checkbox-based interface. See which playlists already contain your song at a glance.

![Playlist Management Modal](images/playlist-modal.png)

### 💿 Add a Whole Album

Right-click an album, or use the "..." button on an album page or card, and choose **Add to Playlist** to add every song in it to the playlists you tick. A playlist that already has the whole album is marked **Has every song**. One that has only some of it shows how many (for example **Has 11 of 21 songs**), so you can fill in the rest. Albums only ever add songs; nothing is removed.

![Add Album Modal](images/album-modal.png)

### Duplicate Warning

If a playlist already has the song, or has it from another release (the single and the album, say), you're asked before a second copy is added. **Skip duplicates** is the default choice; **Add anyway** adds another copy, and **Cancel** adds nothing. For an album each song is checked, so skipping adds only the songs a playlist is missing.

![Duplicate Warning](images/duplicate-dialog.png)

### 🔍 Smart Playlist Search

Quickly find the playlists you're looking for with built-in search functionality.

![Search Playlists](images/playlist-search.png)

### 🎨 Clean, Modern UI

Seamlessly integrates with Cider's design language with smooth transitions and hover effects.

![UI Integration](images/ui-integration.png)

### ⚡ Context Menu Integration

Right-click on any song to access the playlist manager directly from the context menu.

![Context Menu](images/context-menu.png)

### 🎵 Track Detection

Works across common views - playlists, albums, artist pages and search results.

![Multi-View Support](images/multi-view.png)

> Note: The hover "+" button appears on playlist and album rows. On artist pages and in search results, use the right-click menu (or a song's "..." button) and choose **Add to Playlist**. On an album page, right-click the header (or use its "..." button) to add the whole album.

### 🔎 Songs from Artist Pages and Search Results

Artist pages and album page headers don't tell the plugin which song or album they show. When Cider's own data has no ID, the plugin finds it in the Apple Music catalog by its title, album and artist (for an album, its title, artist and track count). A match is only accepted when the release or artist agrees too, so a different song that happens to share the title is never picked. If nothing matches you're told so, and nothing is added.

![Artist Page](images/artist-page.png)

### 🔌 Cider API Connection

Connect once from the plugin's settings to have playlist edits go through Cider's local API, which snapshots a playlist before changing it. You can approve a request in Cider or paste a token, and the server address can be overridden. Without a token, or if the API can't be reached, the plugin falls back to its built-in method automatically.

Playlists are read directly from Apple Music (long ones in parallel), and cached results are reused only while Apple's modified date still matches, so edits made on other devices are picked up. Shortly after Cider starts, playlists are quietly cached in the background (API connection needed) so the first open is quick; this can be turned off in settings. See the [cache guide](CACHE_GUIDE.md) for details.

![Settings](images/settings.png)

## Installation

1. Download the latest release from the [Releases page](https://github.com/brendeni1/cider-song-playlist-manager/releases)
2. Open Cider and navigate to ... (top-left of window) → Settings → Extensions → Plugins
3. Click the "Maintenance" dropdown and select "Open AppData Folder"
4. In the opened folder, navigate to `plugins`
5. Drop the `brendeni1.song-playlist-manager` folder (extracted from the `.zip` you downloaded from the [Releases page](https://github.com/brendeni1/cider-song-playlist-manager/releases)) into the `plugins` directory
6. Back in Cider, click the "..." again, go back to `Extensions → Plugins → Maintenance`, select "Refresh extensions", and then enable the plugin when it pops up.
7. Enjoy your enhanced playlist management! You may need to restart Cider if there are any bugs.

## Known Issues

### Search Results, Artist Pages & Album Pages
- **Adding tracks from search results and artist pages**: These work through the right-click menu (or a song's "..." button), not the hover "+" button. If Cider changes its page layout the plugin may not recognise a song there; if so, please open an issue. Anyone with more knowhow (I made this with Sonnet 4.5 and didn't feel like learning the languages sorry 😜) can feel free to make a PR.
- **Album view limitations**: While the button appears on album pages, track identification may occasionally fail for certain albums. If you encounter issues, try adding the song from a playlist view instead.
- **Songs and albums found by name**: Where a page gives no ID (artist pages, album page headers), the plugin searches the Apple Music catalog. A very new release or a heavily renamed edition may not match. You'll see a message and nothing is added, so add it from its album or a playlist instead.

## Disclaimer

⚠️ **Important**: This plugin modifies your Apple Music library playlists. While it has been tested, I am not responsible for any damaged, corrupted, or lost playlists that may occur from using this plugin.

**Strongly recommended**: 
- Use [Hezel](https://apps.apple.com/us/app/hezel-for-apple-music/id6472612361) or similar tools to regularly backup your Apple Music library and playlists
- Test the plugin with non-critical playlists first
- Always verify changes after batch operations

By using this plugin, you acknowledge that you do so at your own risk. Always maintain regular backups of your music library.

## Usage

### Quick Add via Inline Button

1. Hover over any track in your library, playlists, or albums
2. Move your cursor to where the duration time is displayed
3. The "**+**" button will appear
4. Click to open the playlist manager

### Managing Playlists

1. In the playlist manager modal, check or uncheck playlists
2. Playlists where the song already exists are pre-checked
3. Modified playlists are highlighted
4. Click "Done" to apply your changes

### Context Menu

1. Right-click on any track
2. Select "Add to Playlist" from the context menu
3. The playlist manager will open for that song

### Adding an Album

1. Right-click an album (a card, or the header of an album page), or use its "..." button
2. Select "Add to Playlist"
3. Tick the playlists you want. Ones marked "Has every song" are already complete
4. Click "Done". If a playlist already has some of the songs you'll be asked about duplicates, and **Skip duplicates** adds only the missing ones

## Features in Detail

- **Smart Filtering**: Automatically filters out Apple Music system playlists (Favorites, Rotations, etc.) to show only your editable playlists
- **Real-time Status**: See which playlists already contain your song with instant visual feedback
- **Batch Operations**: Make multiple playlist additions/removals in a single operation
- **Change Tracking**: Visual indicators show which playlists you've modified before saving
- **Whole-Album Adds**: Add every song of an album in one go, with a clear marker on playlists that already have all or some of it
- **Duplicate Protection**: Exact copies and the same song from another release are caught before they're added, with the safe option as the default
- **Optimized Performance**: Efficient API calls with smart batching for large playlist collections
- **Responsive Design**: Works seamlessly on different screen sizes

## Keyboard Shortcuts

- `ESC` - Close the playlist manager modal
- `Ctrl`/`Cmd` + `Enter` - Apply your changes (same as **Done**)
- `Tab` / `Space` - Move between playlists and tick or untick the focused one
- Click outside modal - Close without saving changes

## Compatibility

- **Cider Version**: 4.X.X
- **Apple Music**: Requires an active Apple Music subscription
- **Platforms**: Windows, macOS, Linux

## Development

### Building from Source

```bash
# Install dependencies
pnpm install

# Build the plugin
pnpm build

# Development mode with watch
pnpm dev
```

### Project Structure

```
cider-playlist-manager/
├── src/
│   ├── components/
│   │   ├── PlaylistManagerModal.vue   # Main modal component
│   │   └── SettingsModal.vue          # Cider API and cache settings
│   ├── utils/
│   │   ├── lookup.ts                  # Finds songs and albums by name when a page gives no ID
│   │   ├── dialogs.ts                 # Dialogs and toasts
│   │   ├── backend.ts                 # Playlist access: Cider API (apiBackend.ts) or built-in (legacyBackend.ts)
│   │   └── cache.ts, warmCache.ts     # Playlist cache and background warm-up
│   ├── main.ts                         # Plugin entry point
│   └── plugin.config.ts                # Plugin configuration
├── dist/                               # Built plugin files
└── README.md
```

## Technical Details

- Built with Vue 3 Composition API
- Uses Cider PluginKit API for seamless integration
- TypeScript for type safety
- Integrates with Apple Music API via Cider's authenticated endpoints

## Troubleshooting

**Button not appearing:**
- Make sure you're hovering over a track in your library or playlists
- Check that the plugin is enabled in Cider settings

**"Couldn't identify this song" or "this album":**
- The page gave no ID and the catalog search found no match. Add it from its album or a playlist instead, or open an issue with what you were clicking on

**Can't add to certain playlists:**
- Apple Music system playlists (like Favorites) are read-only and filtered out
- Make sure you have edit permissions for the playlist

**Changes not saving:**
- Ensure you have an active internet connection
- Check that you're signed in to Apple Music
- Verify the playlist isn't corrupted

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Acknowledgments

- Built for [Cider](https://cider.sh) - An open-source Apple Music client
- Uses the Cider PluginKit API
- Inspired by the need for better playlist management in music players

## Support

If you encounter any issues or have feature requests, please [open an issue](https://github.com/yourusername/cider-playlist-manager/issues).

---

Made with ❤️ for the Cider community
