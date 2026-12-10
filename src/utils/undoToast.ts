/**
 * A small toast with an Undo button, shown after the playlist manager saves.
 *
 * It lives on document.body rather than inside the modal, because the modal
 * has closed by then. Only one is shown at a time; a new one replaces the old.
 */

export interface UndoItem {
  playlistId: string;
  name: string;
  /** The restore point taken just before the playlist was edited. */
  timestamp: string;
}

interface UndoToastOptions {
  message: string;
  items: UndoItem[];
  restore: (item: UndoItem) => Promise<void>;
  /** Called after an undo attempt with every playlist it touched, so callers can drop stale caches. */
  onRestored?: (playlistIds: string[]) => void;
  durationMs?: number;
}

const STYLE_ID = 'pm-undo-toast-style';
const LINGER_AFTER_HOVER_MS = 3000;
const RESULT_MS = 4500;

let dismissCurrent: (() => void) | null = null;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .pm-undo-toast {
      position: fixed;
      left: 50%;
      bottom: 28px;
      z-index: 100000;
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 10px 12px 10px 18px;
      border-radius: 999px;
      font-size: 13.5px;
      font-weight: 500;
      color: #fff;
      background: rgb(28 28 32 / 78%);
      border: 1px solid rgb(255 255 255 / 14%);
      box-shadow: 0 12px 40px rgb(0 0 0 / 40%), inset 0 1px 0 rgb(255 255 255 / 10%);
      backdrop-filter: blur(32px) saturate(180%);
      opacity: 0;
      transform: translate(-50%, 14px);
      transition: opacity 0.25s ease, transform 0.4s cubic-bezier(0.34, 1.45, 0.64, 1);
    }
    .pm-undo-toast.show {
      opacity: 1;
      transform: translate(-50%, 0);
    }
    body.body--light .pm-undo-toast {
      color: #111;
      background: rgb(255 255 255 / 78%);
      border-color: rgb(0 0 0 / 10%);
    }
    .pm-undo-toast button {
      border: 0;
      border-radius: 999px;
      padding: 6px 14px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      color: #fff;
      background: var(--keyColor, #ff0033);
      transition: opacity 0.2s, transform 0.2s;
    }
    .pm-undo-toast button:hover:not(:disabled) { opacity: 0.88; }
    .pm-undo-toast button:active:not(:disabled) { transform: scale(0.95); }
    .pm-undo-toast button:disabled { opacity: 0.55; cursor: default; }
    @media (prefers-reduced-motion: reduce) {
      .pm-undo-toast { transition: none; }
    }
  `;
  document.head.appendChild(style);
}

export function showUndoToast(options: UndoToastOptions): void {
  dismissCurrent?.();
  ensureStyle();

  const el = document.createElement('div');
  el.className = 'pm-undo-toast';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');

  const text = document.createElement('span');
  text.textContent = options.message;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Undo';
  el.append(text, button);
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;

  const dismiss = () => {
    clearTimeout(timer);
    if (dismissCurrent === dismiss) dismissCurrent = null;
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  };
  dismissCurrent = dismiss;

  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(dismiss, ms);
  };
  arm(options.durationMs ?? 10_000);

  // Hovering keeps it around, so there's time to reach the button
  el.addEventListener('pointerenter', () => {
    if (!busy) clearTimeout(timer);
  });
  el.addEventListener('pointerleave', () => {
    if (!busy) arm(LINGER_AFTER_HOVER_MS);
  });

  button.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    button.disabled = true;
    button.textContent = 'Undoing…';

    const results = await Promise.allSettled(options.items.map((item) => options.restore(item)));
    const failed = options.items.filter((_, i) => results[i].status === 'rejected');
    const restored = options.items.length - failed.length;
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        console.error(`[PlaylistManager] Couldn't restore "${options.items[i].name}":`, result.reason);
      }
    });
    // Even a failed restore may have half-applied, so every playlist gets checked again next time
    options.onRestored?.(options.items.map((item) => item.playlistId));

    if (failed.length === 0) {
      text.textContent =
        options.items.length === 1 ? `Restored "${options.items[0].name}"` : `Restored ${restored} playlists`;
    } else {
      const names = failed
        .slice(0, 3)
        .map((item) => `"${item.name}"`)
        .join(', ');
      text.textContent = `Couldn't restore ${names}${failed.length > 3 ? ', …' : ''}`;
    }
    button.remove();
    arm(RESULT_MS);
  });
}
