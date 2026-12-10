import { defineCustomElement } from "vue";
import type { App } from "vue";
import { createPinia } from "pinia";
import {
  definePluginContext,
  addMediaItemContextMenuEntry,
  DialogAPI,
  createModal,
} from "@ciderapp/pluginkit";
import PlaylistManagerModal from "./components/PlaylistManagerModal.vue";
import SettingsModal from "./components/SettingsModal.vue";
import PluginConfig from "./plugin.config";
import { getApiSettings, hasScope } from "./utils/apiConfig";
import { getCurrentQueueTrack } from "./utils/ciderApi";
import { scheduleCacheWarm } from "./utils/warmCache";

/**
 * Initializing a Vue app instance so we can use things like Pinia.
 */
const pinia = createPinia();

/**
 * Function that configures the app instances of the custom elements
 */
function configureApp(app: App) {
  app.use(pinia);
}

/**
 * Custom Elements that will be registered in the app
 */
export const CustomElements = {
  "playlist-manager-modal": defineCustomElement(PlaylistManagerModal, {
    /**
     * Disabling the shadow root DOM so that we can inject styles from the DOM
     */
    shadowRoot: false,
    configureApp,
  }),
  "settings-modal": defineCustomElement(SettingsModal, {
    shadowRoot: false,
    configureApp,
  }),
};

// ── Global init guard ────────────────────────────────────────────────────────
// Prevents duplicate setup if Cider calls setup() more than once (e.g. on
// hot-reload or plugin panel refresh). Without this, each call registers a new
// context menu entry, creates new MutationObservers, and Cider counts each
// as a separate running instance.
const PLUGIN_INIT_GUARD = '__brendeni1_pm_initialized__';

/**
 * Defining the plugin context
 */
const { plugin, customElementName } = definePluginContext({
  ...PluginConfig,
  CustomElements,
  setup() {
    if ((window as any)[PLUGIN_INIT_GUARD]) {
      console.warn('[PlaylistManager] Already initialized — skipping duplicate setup()');
      return;
    }
    (window as any)[PLUGIN_INIT_GUARD] = true;

    /**
     * Registering the custom elements in the app
     */
    for (const [key, value] of Object.entries(CustomElements)) {
      const _key = key as keyof typeof CustomElements;
      // customElements.define throws if the name is already registered, so guard it
      if (!customElements.get(customElementName(_key))) {
        customElements.define(customElementName(_key), value);
      }
    }

    /**
     * Defining our custom settings element — must be set before observers start
     * so Cider picks it up when building the settings page.
     */
    this.SettingsElement = customElementName("settings-modal");

    // Flip to true to trace song detection in the console
    const DEBUG = false;
    const log = (...args: unknown[]) => {
      if (DEBUG) console.log('[PlaylistManager]', ...args);
    };

    // Anything that looks like a song row in one of Cider's views
    const TRACK_ROW_SELECTOR = '.ri-list-item, .library-song-item, [data-item-id]';

    // Row types the context menu can start from, most specific first
    const MEDIA_ROW_SELECTORS = [
      '.ri-list-item',         // Playlist/Library list view
      '.library-song-item',    // Library browser
      '[data-item-id]',        // Any item with data attributes
      '.c-listitem-short',     // Search and Artist page
      '.track-item',
      '.song-item',
      '[data-media-item]',
      '.media-item',
      '.album-track',          // Album view tracks
    ];

    /**
     * Helper function to parse album names that may contain " - EP", " - Single", etc.
     * Takes everything except the last segment after " - " if it's a known suffix
     */
    function parseAlbumName(fullText: string): string {
      if (!fullText) return '';

      const text = fullText.trim();
      const knownSuffixes = ['EP', 'Single', 'Album', 'Deluxe', 'Remastered', 'Live', 'Acoustic'];

      // Check if it contains " - "
      if (text.includes(' - ')) {
        const parts = text.split(' - ');
        const lastPart = parts[parts.length - 1].trim();

        // If the last part is a known suffix, use everything before it
        if (knownSuffixes.includes(lastPart)) {
          return parts.slice(0, -1).join(' - ').trim();
        }
      }

      // Otherwise return as-is (it might be "Artist - Album" format)
      return text;
    }

    // ── Reading song details out of Cider's DOM ──────────────────────────────

    const textOf = (el: Element | null | undefined): string => el?.textContent?.trim() ?? '';

    /** Text of the first selector (in priority order) that has any. */
    function queryText(root: ParentNode | null | undefined, selectors: string[]): string {
      if (!root) return '';
      for (const selector of selectors) {
        const text = textOf(root.querySelector(selector));
        if (text) return text;
      }
      return '';
    }

    /** First element matched, trying the selectors in priority order. */
    function queryFirst<T extends Element>(root: ParentNode, selectors: string[]): T | null {
      for (const selector of selectors) {
        const el = root.querySelector<T>(selector);
        if (el) return el;
      }
      return null;
    }

    const isRealImage = (src: string | null | undefined): src is string =>
      !!src && !src.includes('data:image/svg');

    /** Artwork for a track row, falling back to the album header in album view. */
    function extractArtworkUrl(row: HTMLElement): string {
      const rowSrc = row.querySelector<HTMLImageElement>('.track-artwork--image img')?.src;
      if (isRealImage(rowSrc)) return rowSrc;

      const albumView = row.closest('.album-view');
      if (albumView) {
        // The <source> has the higher quality URLs
        const srcset = queryFirst<HTMLSourceElement>(albumView, [
          '.album-artwork picture source',
          '.album-header picture source',
          '.album-details picture source',
        ])?.srcset;
        if (isRealImage(srcset)) return srcset.split(' ')[0].split(',')[0];

        const imgSrc = queryFirst<HTMLImageElement>(albumView, [
          '.album-artwork img',
          '.album-header .artwork img',
          '.album-details .artwork img',
        ])?.src;
        if (isRealImage(imgSrc)) return imgSrc;
      }

      const fallbackSrc = queryFirst<HTMLImageElement>(row, ['.artwork img', '.track-artwork img'])?.src;
      return isRealImage(fallbackSrc) ? fallbackSrc : '';
    }

    /**
     * Title, artist, album and artwork for a track row. In album view the artist
     * and album live in the page header, and in search results in a description
     * block, so each field walks through the places it can be.
     */
    function extractTrackMeta(row: HTMLElement) {
      const albumView = row.closest('.album-view');
      const description = row.closest('.description');

      const title = queryText(row, [
        '.title-section .title-text',
        '.title-section',
        '.content-title .title-text',
        '.track-title',
        '.song-title',
      ]);

      let artist = queryText(row, [
        '.artist-section .title-text',
        '.artist-section',
        '.content-artist',
        '.track-artist',
        '.song-artist',
      ]);
      if (!artist) {
        artist = queryText(albumView, [
          '.album-details .artist-chips .chip-name',
          '.album-details .artist',
          '.album-header .artist-chips .chip-name',
          '.album-header .artist',
          '.artist-chips .chip-name',
          '.album-artist',
        ]);
      }
      if (!artist && description) {
        // Usually the last artistLink is the artist name
        const links = description.querySelectorAll('.artistLink.subtitle');
        if (links.length > 0) artist = textOf(links[links.length - 1]);
      }
      if (!artist) {
        artist = queryText(document.querySelector('.artist-view, [data-page-type="artist"]'), [
          '.artist-header .artist-name',
          '.artist-details .name',
          '.page-title',
          'h1',
        ]);
      }

      let album = queryText(row, [
        '.album-section .title-text',
        '.album-section',
        '.content-album',
      ]);
      if (!album) {
        album = queryText(albumView, [
          '.album-details .album-title',
          '.album-header .album-title',
          '.album-details .title .title-text',
          '.album-details .title',
          '.album-name',
        ]);
      }
      if (!album && description) {
        // The first subtitle is usually the album name
        const subtitles = description.querySelectorAll('.subtitle');
        if (subtitles.length > 0) album = textOf(subtitles[0]);
      }

      return {
        title,
        artist,
        album: parseAlbumName(album),
        artwork: extractArtworkUrl(row),
      };
    }

    /** The song ID of a row, looking inside Cider's Vue data when there is no data-item-id. */
    function resolveRowSongId(element: HTMLElement): string {
      if (element.dataset.itemId) return element.dataset.itemId;
      log('No data-item-id found, checking alternative sources...');

      const vueData =
        (element as any).__vueParentComponent?.ctx ||
        (element as any).__vue__ ||
        (element as any)._vnode?.component?.ctx;
      if (vueData?.item) {
        const id =
          vueData.item.id ||
          vueData.item.attributes?.playParams?.catalogId ||
          vueData.item.attributes?.playParams?.id;
        if (id) return String(id);
      }

      // Album view: look the track up by its position in the album
      const albumView = element.closest('.album-view');
      if (albumView) {
        const trackIndex = Array.from(albumView.querySelectorAll('.ri-list-item')).indexOf(element);
        const albumData =
          (albumView as any).__vueParentComponent?.ctx ||
          (albumView as any).__vue__ ||
          (albumView as any)._vnode?.component?.ctx;
        const track = albumData?.album?.relationships?.tracks?.data?.[trackIndex];
        const id = track?.id || track?.attributes?.playParams?.catalogId || track?.attributes?.playParams?.id;
        if (id) return String(id);
      }

      return '';
    }

    function findMediaRow(from: HTMLElement): HTMLElement | null {
      for (const selector of MEDIA_ROW_SELECTORS) {
        const row = from.closest<HTMLElement>(selector);
        if (row) return row;
      }
      return null;
    }

    /** Song data for a row, in the shape openPlaylistManager reads. */
    function songDataFromRow(element: HTMLElement): any {
      let songData: any = null;
      const itemId = element.dataset.itemId;

      if (itemId) {
        const itemType = element.dataset.itemType || 'library-songs';

        if (element.classList.contains('library-song-item')) {
          // Library browser has a different DOM structure
          const artworkImg = element.querySelector<HTMLImageElement>('.fcol[fcol-type="artwork"] img');
          songData = {
            id: itemId,
            type: itemType,
            attributes: {
              name: queryText(element, ['.content-title .title-text']) || 'Unknown Song',
              artistName: queryText(element, ['.content-artist']) || 'Unknown Artist',
              albumName: queryText(element, ['.albumLink']),
              artwork: artworkImg ? { url: artworkImg.src } : undefined,
            },
          };
        } else {
          const meta = extractTrackMeta(element);
          songData = {
            id: itemId,
            type: itemType,
            attributes: {
              name: meta.title || 'Unknown Song',
              artistName: meta.artist || 'Unknown Artist',
              albumName: meta.album,
              artwork: meta.artwork ? { url: meta.artwork } : undefined,
            },
          };
        }
        log('Extracted song data from DOM:', songData);
      } else {
        // Search/artist view items without data-item-id: build it from what is there
        const titleEl = element.querySelector('.content-title .title-text');
        const possibleId =
          element.getAttribute('data-song-id') ||
          element.getAttribute('data-track-id') ||
          element.id;

        if (titleEl && possibleId) {
          const artworkUrl = element.querySelector<HTMLImageElement>('.artwork img')?.src || '';
          songData = {
            id: possibleId,
            type: 'songs',
            attributes: {
              name: textOf(titleEl) || 'Unknown Song',
              artistName: queryText(element, ['.content-artist']) || 'Unknown Artist',
              albumName: parseAlbumName(queryText(element, ['.content-album'])),
              artwork: artworkUrl ? { url: artworkUrl } : undefined,
            },
          };
          log('Extracted song data from search/artist view:', songData);
        }
      }

      // Album view tracks: try the track list on the album container
      if (!songData && element.closest('.album-view')) {
        const trackIndex: any =
          element.dataset.trackIndex ||
          element.dataset.index ||
          Array.from(element.parentElement?.children || []).indexOf(element);

        const albumContainer = element.closest('.album-view');
        if (albumContainer) {
          const albumData =
            (albumContainer as any).__vue__ ||
            (albumContainer as any).__vueParentComponent?.data ||
            (albumContainer as any)._data;
          if (albumData?.tracks?.[trackIndex]) {
            songData = albumData.tracks[trackIndex];
            log('Extracted song from album tracks:', songData);
          }
        }
      }

      if (!songData) {
        songData =
          (element as any).__data__ ||
          (element as any)._data ||
          (element as any).__vue__ ||
          (element as any).__vueParentComponent?.data;
      }

      if (!songData && element.dataset.mediaItem) {
        try {
          songData = JSON.parse(element.dataset.mediaItem);
        } catch {
          log('Could not parse dataset.mediaItem');
        }
      }

      return songData;
    }

    // ── Opening the modals ───────────────────────────────────────────────────

    /**
     * Function to open the modal with song data
     */
    function openPlaylistManagerModal(songId: string | number, songTitle: string, songArtist: string, songAlbum?: string, songArtwork?: string) {
      // Convert songId to string immediately
      const songIdStr = String(songId);

      log('Opening modal:', songIdStr);

      if (!songIdStr || songIdStr === 'undefined' || songIdStr === 'null') {
        DialogAPI.createAlert("Invalid song ID provided.");
        return;
      }

      // Use createModal
      const { openDialog, closeDialog, dialogElement } = createModal({
        escClose: true,
      });

      // Create the custom element with a unique timestamp to force remount
      const content = document.createElement(
        customElementName("playlist-manager-modal")
      ) as any;

      // Set props on the custom element
      content._props = {
        songId: songIdStr,
        songTitle: songTitle,
        songArtist: songArtist,
        songAlbum: songAlbum || '',
        songArtwork: songArtwork || '',
        onClose: () => {
          // Remove the element to ensure fresh mount next time
          if (content.parentNode) {
            content.parentNode.removeChild(content);
          }
          closeDialog();
        },
      };

      // Append to dialog
      dialogElement.appendChild(content);

      // Open the dialog
      openDialog();
    }

    /**
     * Function to open the playlist manager from context menu
     */
    function openPlaylistManager(item: any) {
      log('Full item object:', item);

      // Try multiple ways to get the song ID
      let songId = item?.id;

      // Check playParams first (most reliable for catalog songs)
      if (!songId && item?.attributes?.playParams) {
        songId = item.attributes.playParams.catalogId ||
                 item.attributes.playParams.id ||
                 item.attributes.playParams.reportingId;
      }

      // For library songs, try different paths
      if (!songId) {
        songId = item?.playParams?.catalogId ||
                 item?.playParams?.id ||
                 item?.catalogId;
      }

      // Try getting from container
      if (!songId && item?.container) {
        songId = item.container.id ||
                 item.container.catalogId ||
                 item.container.playParams?.catalogId;
      }

      // Check if item itself has a songId property
      if (!songId) {
        songId = item?.songId || item?.trackId;
      }

      // Try getting from mediaItem (Cider often wraps in this)
      if (!songId && item?.mediaItem) {
        songId = item.mediaItem.id ||
                 item.mediaItem.attributes?.playParams?.catalogId ||
                 item.mediaItem.attributes?.playParams?.id;
      }

      // Check the _data property that Cider sometimes uses
      if (!songId && item?._data) {
        songId = item._data.id ||
                 item._data.attributes?.playParams?.catalogId;
      }

      // Last resort - check rawItem
      if (!songId && item?.rawItem) {
        songId = item.rawItem.id ||
                 item.rawItem.catalogId ||
                 item.rawItem.attributes?.playParams?.catalogId;
      }

      const songTitle = item?.attributes?.name ||
                        item?.mediaItem?.attributes?.name ||
                        item?._data?.attributes?.name ||
                        item?.name ||
                        item?.title ||
                        "Unknown Song";
      const songArtist = item?.attributes?.artistName ||
                         item?.mediaItem?.attributes?.artistName ||
                         item?._data?.attributes?.artistName ||
                         item?.artistName ||
                         item?.artist ||
                         "Unknown Artist";
      const songAlbum = item?.attributes?.albumName ||
                        item?.mediaItem?.attributes?.albumName ||
                        item?._data?.attributes?.albumName ||
                        item?.albumName ||
                        item?.album ||
                        "";
      const songArtwork = item?.attributes?.artwork?.url ||
                          item?.mediaItem?.attributes?.artwork?.url ||
                          item?._data?.attributes?.artwork?.url ||
                          item?.artwork?.url ||
                          "";

      // If we have artwork URL template, replace dimensions
      let artworkUrl = "";
      if (songArtwork) {
        artworkUrl = songArtwork
          .replace('{w}', '80')
          .replace('{h}', '80')
          .replace('{f}', 'jpg');
      }

      log('Context menu - extracted:', { songId, songTitle, songArtist, songAlbum, artworkUrl });

      if (!songId) {
        console.error("[PlaylistManager] Could not find song ID in any known location", {
          hasId: !!item?.id,
          hasAttributes: !!item?.attributes,
          hasPlayParams: !!item?.playParams,
          hasContainer: !!item?.container,
          hasMediaItem: !!item?.mediaItem,
          has_data: !!item?._data,
          hasRawItem: !!item?.rawItem,
        });
        DialogAPI.createAlert("Unable to identify the song. Please try again or use window.openPlaylistManager('songId', 'title', 'artist') in console.");
        return;
      }

      openPlaylistManagerModal(String(songId), songTitle, songArtist, songAlbum, artworkUrl);
    }

    /**
     * Store the last right-clicked element to get song data from it
     */
    let lastRightClickedElement: HTMLElement | null = null;

    // Add global right-click listener to capture the target element
    document.addEventListener('contextmenu', (e) => {
      lastRightClickedElement = e.target as HTMLElement;
    }, true);

    // Also capture clicks on menu buttons (the "..." button)
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      // Check if we clicked on a menu button or its children
      const menuBtn = target.closest('.menu-btn');
      if (menuBtn) {
        // Find the parent song item
        const songItem = menuBtn.closest(TRACK_ROW_SELECTOR);
        if (songItem) {
          lastRightClickedElement = songItem as HTMLElement;
          log('Menu button clicked, storing song element:', lastRightClickedElement);
        }
      }
    }, true);

    /**
     * Add "Manage Playlists" to the context menu for media items
     */
    addMediaItemContextMenuEntry({
      label: "Add to Playlist",
      onClick(item: any) {
        log('Context menu click, item:', item, 'element:', lastRightClickedElement);

        // The actual song data might be in the event or we need to get it from the current track
        // Try to get from MusicKit's current queue or nowPlayingItem
        const musicKit = (window as any).MusicKit?.getInstance();

        // Option 1: Try to get from the last right-clicked element
        let songData: any = null;
        const row = lastRightClickedElement ? findMediaRow(lastRightClickedElement) : null;
        if (row) {
          log('Found media item element:', row);
          songData = songDataFromRow(row);
        }

        // Option 2: If item is the actual song data (not a proxy with label/onClick)
        if (!songData && item && typeof item === 'object' && !('label' in item && 'onClick' in item)) {
          songData = item;
          log('Using item directly as song data');
        }

        // Option 3: Try to get from app state
        if (!songData) {
          const app = (window as any).app;
          if (app?.chrome?.store?.state?.mediaItem) {
            songData = app.chrome.store.state.mediaItem;
            log('Got song from app state:', songData);
          }
        }

        // Option 4: Try MusicKit's nowPlayingItem
        if (!songData && musicKit?.nowPlayingItem) {
          songData = musicKit.nowPlayingItem;
          log('Got song from nowPlayingItem:', songData);
        }

        // Option 5: Try to get from Cider's internal queue/playlist state
        if (!songData) {
          const cider = (window as any).Cider;
          if (cider?.playback?.currentTrack) {
            songData = cider.playback.currentTrack;
            log('Got song from Cider playback:', songData);
          }
        }

        if (songData) {
          log('Final song data:', songData);
          openPlaylistManager(songData);
        } else {
          console.error("[PlaylistManager] Could not find song data from context menu", {
            hasMusicKit: !!(window as any).MusicKit,
            hasApp: !!(window as any).app,
            hasCider: !!(window as any).Cider,
          });
          DialogAPI.createAlert(
            "Unable to identify the song. This feature only works when right-clicking on a song in your library or playlist. " +
            "You can also use window.openPlaylistManager('songId', 'title', 'artist') in the console."
          );
        }
      },
    });

    /**
     * Function to open the settings modal
     */
    function openSettingsModal() {
      const { openDialog, closeDialog, dialogElement } = createModal({
        escClose: true,
      });

      const content = document.createElement(
        customElementName("settings-modal")
      ) as any;

      content._props = {
        standalone: true,
        onClose: () => {
          if (content.parentNode) {
            content.parentNode.removeChild(content);
          }
          closeDialog();
        },
      };

      dialogElement.appendChild(content);
      openDialog();
    }

    // Expose for testing
    (window as any).openPlaylistManager = openPlaylistManagerModal;
    (window as any).openPlaylistSettings = openSettingsModal;

    console.log('[PlaylistManager] Loaded');

    // Fill the cache quietly in the background so the first open is quick
    scheduleCacheWarm();

    // ── Inline buttons on track rows ─────────────────────────────────────────
    // This will attempt to inject a button next to the "..." menu on each track
    function addInlineButtons() {
      // Find all track items that don't already have our button
      // Only add to PlaylistTrack and AlbumTrack views
      const tracks = document.querySelectorAll('.ri-list-item:not([data-playlist-btn])');

      tracks.forEach((track) => {
        const element = track as HTMLElement;

        // Different views have different structures
        let menuSection = null;

        // For playlist/album views (.ri-list-item)
        menuSection = element.querySelector('.menu-section');

        // For album view, look for the container with the menu button
        if (!menuSection) {
          const menuBtn = element.querySelector('.menu-btn');
          if (menuBtn?.parentElement) {
            menuSection = menuBtn.parentElement;
          }
        }

        if (menuSection) {
          // Mark this track as processed
          element.dataset.playlistBtn = 'true';

          // Create our button
          const btn = document.createElement('button');
          btn.className = 'menu-btn passive-button playlist-mgr-btn';
          btn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15V6"></path>
              <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"></path>
              <path d="M12 12H3"></path>
              <path d="M16 6H3"></path>
              <path d="M12 18H3"></path>
            </svg>
          `;
          btn.title = 'Add to Playlist';

          btn.onclick = (e) => {
            e.stopPropagation();

            const songId = resolveRowSongId(element);
            log('Inline button song ID:', songId);

            if (!songId) {
              console.error('[PlaylistManager] Could not extract song ID from track element', element);
              DialogAPI.createAlert('Unable to identify song. Please use the context menu instead.');
              return;
            }

            const meta = extractTrackMeta(element);
            openPlaylistManagerModal(
              songId,
              meta.title || 'Unknown Song',
              meta.artist || 'Unknown Artist',
              meta.album,
              meta.artwork
            );
          };

          // Insert before the menu button
          menuSection.insertBefore(btn, menuSection.firstChild);
        }
      });
    }

    // Run on load and when DOM changes. Throttled rather than debounced, so
    // constant DOM churn can't keep postponing the scan, and a burst of
    // mutations (e.g. Cider rendering a list) triggers one scan instead of one
    // per element — this was the primary cause of the plugin appearing as 8
    // running instances.
    let scanQueued = false;
    addInlineButtons();
    new MutationObserver(() => {
      if (scanQueued) return;
      scanQueued = true;
      setTimeout(() => {
        scanQueued = false;
        addInlineButtons();
      }, 200);
    }).observe(document.body, { childList: true, subtree: true });

    // ── Now-playing "Add to Playlist" button ─────────────────────────────────
    // Cider 4.1+ renders it as a ContextMenuIconButton with a title attribute,
    // while Cider < 4.1 uses a positional button inside #lcdplayer-controls-listen.
    // Rather than sniffing the app version (no stable API for it), we feature-detect:
    // the new selector only exists on 4.1+, so it is tried first and the legacy
    // selector only applies when no new-style button exists at all.
    const ADD_BTN_SELECTOR_NEW =
      'button[sfc-name="ContextMenuIconButton"][title="Add to Playlist"]';
    const ADD_BTN_SELECTOR_LEGACY =
      '#lcdplayer-controls-listen > div.item-actions.item-actions-glass > button:nth-child(3)';

    /** True when this Cider renders its now-playing button in the 4.1+ style. Row-level matches don't count. */
    function hasModernNowPlayingButton(): boolean {
      return Array.from(document.querySelectorAll(ADD_BTN_SELECTOR_NEW)).some(
        (el) => !el.closest(TRACK_ROW_SELECTOR)
      );
    }

    function matchNowPlayingAddButton(target: EventTarget | null): HTMLElement | null {
      if (!(target instanceof Element)) return null;

      const modern = target.closest<HTMLElement>(ADD_BTN_SELECTOR_NEW);
      // Same title also appears on track rows; only the now-playing bar is ours to take over
      if (modern) return modern.closest(TRACK_ROW_SELECTOR) ? null : modern;

      // Cider < 4.1: the legacy positional button, used only when no 4.1-style
      // now-playing button exists, so it can't grab the wrong button on 4.1
      const legacy = target.closest<HTMLElement>(ADD_BTN_SELECTOR_LEGACY);
      return legacy && !hasModernNowPlayingButton() ? legacy : null;
    }

    /**
     * The playing track through Cider's API (the current queue item), or null
     * when the API isn't set up, lacks the queue permission, or can't answer.
     */
    async function nowPlayingFromApi() {
      const settings = getApiSettings();
      if (!settings.enabled || !settings.token || !hasScope(settings, 'queue')) return null;

      try {
        const track = await getCurrentQueueTrack();
        if (!track) return null;

        const attrs = track.attributes ?? {};
        const songId = attrs.playParams?.id || attrs.playParams?.catalogId || track.id || '';
        if (!songId) return null;

        const artworkTemplate: string | undefined = attrs.artwork?.url;
        return {
          songId: String(songId),
          songTitle: String(attrs.name || ''),
          artist: String(attrs.artistName || ''),
          album: String(attrs.albumName || ''),
          artworkUrl: artworkTemplate
            ? artworkTemplate.replace('{w}', '300').replace('{h}', '300').replace('{f}', 'jpg').replace('.{f}', '.jpg')
            : '',
        };
      } catch (error) {
        log('Cider API now-playing lookup failed, using Cider internals:', error);
        return null;
      }
    }

    /** Open the manager for whatever is playing right now. */
    async function openForNowPlaying() {
      log('Add to Playlist button clicked, getting current track...');

      // ── Primary: Cider's API (queue item at the current position) ───────
      const fromApi = await nowPlayingFromApi();
      if (fromApi) {
        log('Got track from Cider API:', fromApi);
        openPlaylistManagerModal(
          fromApi.songId,
          fromApi.songTitle,
          fromApi.artist,
          fromApi.album,
          fromApi.artworkUrl
        );
        return;
      }

      // ── Fallback: CiderApp.RPC.nowPlayingAttributes ─────────────────────
      // Cider runs in MKLite-only mode — MusicKit.js is skipped entirely.
      // The musicKitStore is a playlist/library-management store and has
      // no now-playing data. The actual playback state is exposed through
      // CiderApp.RPC.nowPlayingAttributes (confirmed from Socket.IO log).
      const rpcAttrs = (window as any).CiderApp?.RPC?.nowPlayingAttributes;

      let songId = '';
      let songTitle = '';
      let artist = '';
      let album = '';
      let artworkUrl = '';

      if (rpcAttrs) {
        songId    = rpcAttrs.playParams?.id ||
                    rpcAttrs.playParams?.catalogId ||
                    rpcAttrs.id || '';
        songTitle = rpcAttrs.name || '';
        artist    = rpcAttrs.artistName || '';
        album     = rpcAttrs.albumName  || '';
        const artworkTemplate = rpcAttrs.artwork?.url;
        if (artworkTemplate) {
          artworkUrl = artworkTemplate
            .replace('{w}', '300').replace('{h}', '300')
            .replace('{f}', 'jpg').replace('.{f}', '.jpg');
        }
      }

      // ── Fallback: other RPC / store paths ────────────────────────────────
      if (!songId) {
        const rpc = (window as any).CiderApp?.RPC;
        // Try other RPC properties that might hold the current item
        const fallbackItem =
          rpc?.nowPlayingItem ||
          rpc?.currentTrack ||
          rpc?.mediaItem;
        if (fallbackItem) {
          songId    = fallbackItem.id ||
                      fallbackItem.attributes?.playParams?.id ||
                      fallbackItem.attributes?.playParams?.catalogId || '';
          songTitle = fallbackItem.attributes?.name || fallbackItem.name || '';
          artist    = fallbackItem.attributes?.artistName || fallbackItem.artistName || '';
          album     = fallbackItem.attributes?.albumName  || fallbackItem.albumName  || '';
          const t = fallbackItem.attributes?.artwork?.url || fallbackItem.artwork?.url;
          if (t) artworkUrl = t.replace('{w}','300').replace('{h}','300').replace('{f}','jpg').replace('.{f}','.jpg');
          if (songId) log('Got track from RPC fallback:', { songId, songTitle });
        }
      }

      // ── Fallback: musicKitStore (older Cider 4.x, as 2.0.3 shipped against) ──
      // There the current item is exposed on the store rather than through RPC.
      if (!songId) {
        const store = (window as any).CiderApp?.musicKitStore;
        const player = store?.player;
        const storeItem =
          store?.nowPlayingItemMediaItem ||
          player?.nowPlayingItem ||
          player?.currentItem ||
          player?._nowPlayingItem;
        if (storeItem) {
          songId    = storeItem.id ||
                      storeItem.attributes?.playParams?.catalogId ||
                      storeItem.attributes?.playParams?.id || '';
          songTitle = songTitle || storeItem.attributes?.name || '';
          artist    = artist    || storeItem.attributes?.artistName || '';
          album     = album     || storeItem.attributes?.albumName  || '';
          const t = storeItem.attributes?.artwork?.url;
          if (t && !artworkUrl) artworkUrl = t.replace('{w}','300').replace('{h}','300').replace('{f}','jpg').replace('.{f}','.jpg');
          if (songId) log('Got track from musicKitStore fallback:', { songId, songTitle });
        }
      }

      // ── Fallback: DOM scrape (AMPMetadataMojave layout) ────────────────
      // Gets title/artist/album from the player UI when the store is empty.
      // Span order in .release-info: span[0] = album, span[1] = artist.
      // (Confirmed from "Ribs" log: Pure Heroine=album, Lorde=artist)
      if (!songTitle) {
        console.warn('[PlaylistManager] Store/Vue empty, falling back to DOM scrape');
        const metadataEl =
          document.querySelector('[sfc-name="AMPMetadataMojave"] .metadata-text') ||
          document.querySelector('.c-metadata .metadata-text') ||
          document.querySelector('.lcdplayer-info');

        if (metadataEl) {
          const songNameEl   = metadataEl.querySelector('.song-name');
          const releaseSpans = metadataEl.querySelectorAll('.release-info .link');
          songTitle = songNameEl?.textContent?.trim() || '';
          // span[0] = album, span[1] = artist  (verified against live data)
          album  = releaseSpans[0]?.textContent?.trim() || '';
          artist = releaseSpans[releaseSpans.length - 1]?.textContent?.trim() || '';
        }
      }

      // Artwork from the player img (blob URL Cider already has loaded)
      if (!artworkUrl) {
        const artworkImg = document.querySelector(
          '[sfc-name="AMPLCDGlass"] .player-artwork img, .player-artwork img, .lcdplayer-info .artwork img'
        ) as HTMLImageElement | null;
        if (artworkImg?.src && !artworkImg.src.includes('data:image/svg')) {
          artworkUrl = artworkImg.src;
        }
      }

      log('Final track data:', { songId, songTitle, artist, album, artworkUrl });

      if (!songId) {
        console.error('[PlaylistManager] Could not extract song ID');
        DialogAPI.createAlert(
          'Unable to identify the currently playing song. ' +
          'Please try the context menu on the track row instead.'
        );
        return;
      }

      openPlaylistManagerModal(songId, songTitle, artist, album, artworkUrl);
    }

    // One delegated listener instead of replacing Cider's button: the capture
    // phase reaches us before the button's own handler, and nothing in Cider's
    // DOM is touched, so its re-renders can't undo the takeover. Only
    // stopPropagation (not stopImmediatePropagation), so other capture
    // listeners such as UI sounds still run.
    document.addEventListener('click', (e) => {
      if (!matchNowPlayingAddButton(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      void openForNowPlaying();
    }, true);

    // Add CSS for inline buttons
    const style = document.createElement('style');
    style.textContent = `
      /* Position the track relatively so we can position button absolutely */
      .ri-list-item {
        position: relative;
      }

      .playlist-mgr-btn {
        opacity: 0;
        transition: opacity 0.2s;
        position: absolute;
        padding: 4px !important;
        width: 32px;
        height: 32px;
        min-width: 32px;
        min-height: 32px;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        border-radius: 4px;
        pointer-events: none;
        top: 50%;
        transform: translateY(-50%);
      }

      /* For playlist view - time-section is before menu-section */
      [sfc-name="PlaylistTrack"] .playlist-mgr-btn {
        right: 52px;
      }

      /* For album view - time is a direct child before the menu wrapper */
      [sfc-name="AlbumTrack"] .playlist-mgr-btn {
        right: 52px;
      }

      /* Show button when hovering the track */
      .ri-list-item:hover .playlist-mgr-btn {
        opacity: 1;
        pointer-events: auto;
      }

      .playlist-mgr-btn:hover {
        background: rgba(255, 255, 255, 0.15);
      }

      /* Ensure the ... button stays visible on hover */
      .ri-list-item:hover .menu-section .menu-btn:not(.playlist-mgr-btn),
      .ri-list-item:hover > div > .menu-btn:not(.playlist-mgr-btn) {
        opacity: 1;
      }

      /* Hide time when hovering over the track (so button is visible) */
      .ri-list-item:hover .time,
      .ri-list-item:hover .time-section {
        opacity: 0 !important;
      }

      /* Keep time visible by default when just hovering the row */
      .ri-list-item .time,
      .ri-list-item .time-section {
        transition: opacity 0.2s;
        text-align: center;
      }

      /* Hide button in very small viewports to prevent overlap */
      @media (max-width: 768px) {
        .playlist-mgr-btn {
          display: none !important;
        }
      }

      /* Adjust positioning for medium viewports */
      @media (min-width: 769px) and (max-width: 1024px) {
        .playlist-mgr-btn {
          width: 28px;
          height: 28px;
          min-width: 28px;
          min-height: 28px;
        }
        .playlist-mgr-btn svg {
          width: 14px;
          height: 14px;
        }
      }

      /* ── Strip the grey shell Cider wraps around our modal ──
       * The real host is <dialog class="plugin-base-modal">.
       * We also zero out the inner .modal-content / .plugin-base div
       * just in case Cider's theme adds paint there too.
       */
      dialog.plugin-base-modal:has(.playlist-manager-modal),
      dialog.plugin-base-modal:has(.settings-modal) {
        background: transparent !important;
        box-shadow: none !important;
        border: none !important;
        border-radius: 0 !important;
        padding: 0 !important;
        overflow: visible !important;
      }

      /* Belt-and-suspenders: inner wrapper that Vue mounts onto */
      .modal-content.plugin-base:has(.playlist-manager-modal),
      .modal-content.plugin-base:has(.settings-modal) {
        background: transparent !important;
        box-shadow: none !important;
        border: none !important;
        border-radius: 0 !important;
        padding: 0 !important;
        overflow: visible !important;
      }
    `;
    document.head.appendChild(style);
  },
});

/**
 * Exporting the plugin, Cider will use this to load the plugin
 */
export default plugin;
