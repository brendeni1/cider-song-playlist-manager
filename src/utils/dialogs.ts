/**
 * Dialogs and toasts in the plugin's glass style, used instead of Cider's plain
 * alert box.
 *
 * Like the undo toast they are plain DOM, so any code can call them (main.ts,
 * the modals, background work). They are drawn in the browser's top layer (a
 * modal <dialog> for dialogs, a popover for toasts), which is what lets them
 * appear above the playlist manager while it is open. A z-index can't do that.
 */

export type Tone = 'info' | 'success' | 'warning' | 'error';

/** The tones, plus icons that suit one tone but say something more specific. */
export type IconName = Tone | 'duplicate';

export interface DialogChoice<T extends string = string> {
  id: T;
  label: string;
  /** The filled, highlighted button. It is also the one focused when the dialog opens. */
  primary?: boolean;
  /** A quiet button with no fill. When there is one it sits apart from the others (Cancel, say). */
  ghost?: boolean;
}

/** Colours taken from the artwork, so a dialog opened from a modal matches that modal. */
export interface DialogTheme {
  accent?: string;
  tint?: string;
  onAccent?: string;
}

/** A line with artwork: the song being added, say. */
export interface DialogSubject {
  title: string;
  subtitle?: string;
  artwork?: string;
}

/** A row in a dialog's list, such as a playlist. */
export interface DialogEntry {
  title: string;
  subtitle?: string;
  artwork?: string;
}

export interface DialogOptions<T extends string> {
  title: string;
  message?: string;
  /** Short lines listed under the message, such as song or playlist names. */
  items?: string[];
  /** What the dialog is about, shown first in a card under the message. */
  subject?: DialogSubject;
  /** Rows shown in that card, each with a name, a second line and artwork. */
  entries?: DialogEntry[];
  /** A small heading over the entries. */
  entriesLabel?: string;
  tone?: Tone;
  /** Replaces the tone's icon. The tone still sets the colour. */
  icon?: IconName;
  choices: DialogChoice<T>[];
  theme?: DialogTheme;
}

export interface ToastHandle {
  dismiss(): void;
}

const STYLE_ID = 'pm-dialog-style';
const CLOSE_MS = 180;

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

// Fixed markup, never built from user text
const ICONS: Record<IconName, string> = {
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.6v.01"/>'),
  success: svg('<circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.8 2.8 5.2-5.6"/>'),
  warning: svg('<path d="M12 4.2 2.9 19.5h18.2z"/><path d="M12 10v4.4"/><path d="M12 17.1v.01"/>'),
  error: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.4"/><path d="M12 16.4v.01"/>'),
  duplicate: svg('<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M9 15H5.5A2.5 2.5 0 0 1 3 12.5v-7A2.5 2.5 0 0 1 5.5 3h7A2.5 2.5 0 0 1 15 5.5V9"/>'),
};

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  // These use their own --pmd-* properties rather than the modal's --pm-* ones:
  // the modal registers those with @property, which would stop a fallback value
  // here from ever applying.
  style.textContent = `
    @keyframes pm-dlg-pop { from { transform: translateY(16px) scale(0.94); } to { transform: none; } }
    @keyframes pm-dlg-out { from { transform: none; } to { transform: translateY(10px) scale(0.96); } }
    @keyframes pm-dlg-in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes pm-dlg-fade-out { from { opacity: 1; } to { opacity: 0; } }

    .pm-tone-info { --pmd-tone: var(--pmd-accent); }
    .pm-tone-success { --pmd-tone: #30d158; }
    .pm-tone-warning { --pmd-tone: #ffd60a; }
    .pm-tone-error { --pmd-tone: #ff453a; }

    /* ── Dialog ── */
    dialog.pm-dialog {
      --pmd-accent: var(--keyColor, #ff0033);
      --pmd-tint: rgb(40 28 30);
      --pmd-on-accent: #fff;
      width: 420px;
      max-width: calc(100vw - 48px);
      padding: 0;
      border: 0;
      background: transparent;
      color: #fff;
      overflow: visible;
    }
    body.body--light dialog.pm-dialog { color: #111; }
    dialog.pm-dialog::backdrop {
      background: rgb(0 0 0 / 38%);
      animation: pm-dlg-in 0.25s ease-out both;
    }
    dialog.pm-dialog.closing::backdrop { animation: pm-dlg-fade-out 0.18s ease-in both; }

    /* The card only animates transform: opacity or filter here would stop the
       glass layers from blurring what is behind the dialog */
    .pm-dialog-card {
      position: relative;
      isolation: isolate;
      border-radius: 24px;
      box-shadow: 0 32px 80px rgb(0 0 0 / 50%), 0 8px 24px rgb(0 0 0 / 30%);
      animation: pm-dlg-pop 0.5s var(--ease_appleSpring, cubic-bezier(0.34, 1.45, 0.64, 1)) both;
    }
    .pm-dialog.closing .pm-dialog-card {
      animation: pm-dlg-out 0.18s ease-in both;
      pointer-events: none;
    }

    /* Glass rim: bright specular edge top-left, accent glint bottom-right */
    .pm-dialog-card::after {
      content: "";
      position: absolute;
      inset: 0;
      border: 1px solid transparent;
      border-radius: inherit;
      background: linear-gradient(
          135deg,
          rgb(255 255 255 / 55%),
          rgb(255 255 255 / 8%) 30%,
          rgb(255 255 255 / 2%) 60%,
          color-mix(in srgb, var(--pmd-accent) 55%, white 10%) 100%
        )
        border-box;
      -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
      pointer-events: none;
      opacity: 0.75;
      z-index: 10;
    }

    .pm-dialog-layer {
      position: absolute;
      inset: 0;
      border-radius: inherit;
      pointer-events: none;
      animation: pm-dlg-in 0.35s ease-out both;
    }
    .pm-dialog.closing .pm-dialog-layer { animation: pm-dlg-fade-out 0.18s ease-in both; }

    .pm-dialog-blur {
      z-index: -3;
      background: rgb(10 10 12 / 55%);
      backdrop-filter: blur(48px) saturate(220%) brightness(75%);
    }
    body.body--light .pm-dialog-blur {
      background: rgb(255 255 255 / 45%);
      backdrop-filter: blur(48px) saturate(200%) brightness(105%);
    }
    .pm-dialog-tint {
      z-index: -2;
      background: linear-gradient(
        165deg,
        color-mix(in srgb, var(--pmd-tint) 70%, transparent) 0%,
        color-mix(in srgb, var(--pmd-tint) 32%, transparent) 55%,
        color-mix(in srgb, var(--pmd-tint) 12%, rgb(0 0 0 / 40%)) 100%
      );
    }
    body.body--light .pm-dialog-tint {
      background: linear-gradient(
        165deg,
        color-mix(in srgb, var(--pmd-tint) 30%, rgb(255 255 255 / 65%)) 0%,
        rgb(255 255 255 / 55%) 100%
      );
    }
    .pm-dialog-sheen {
      z-index: -1;
      background:
        radial-gradient(120% 70% at 0% 0%, rgb(255 255 255 / 15%), transparent 55%),
        radial-gradient(90% 60% at 100% 100%, color-mix(in srgb, var(--pmd-accent) 22%, transparent), transparent 65%);
    }

    .pm-dialog-body {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      padding: 26px 24px 20px;
      text-align: center;
      animation: pm-dlg-in 0.35s ease-out 0.05s both;
    }
    .pm-dialog.closing .pm-dialog-body { animation: pm-dlg-fade-out 0.14s ease-in both; }

    .pm-dialog-icon {
      display: grid;
      place-items: center;
      width: 46px;
      height: 46px;
      margin-bottom: 2px;
      border-radius: 50%;
      color: var(--pmd-tone);
      background: color-mix(in srgb, var(--pmd-tone) 18%, transparent);
      box-shadow:
        inset 0 0 0 1px color-mix(in srgb, var(--pmd-tone) 35%, transparent),
        0 0 24px color-mix(in srgb, var(--pmd-tone) 25%, transparent);
    }
    .pm-dialog-icon svg { width: 24px; height: 24px; }

    .pm-dialog-title {
      margin: 0;
      font-size: 17px;
      font-weight: 700;
      letter-spacing: -0.01em;
      line-height: 1.25;
    }
    .pm-dialog-message {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.45;
      opacity: 0.75;
    }

    .pm-dialog-items {
      width: 100%;
      max-height: 150px;
      margin: 4px 0 0;
      padding: 8px 12px;
      overflow-y: auto;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 4px;
      text-align: left;
      font-size: 12.5px;
      border-radius: 12px;
      background: rgb(255 255 255 / 6%);
      box-shadow: inset 0 0 0 1px rgb(255 255 255 / 8%);
    }
    body.body--light .pm-dialog-items {
      background: rgb(0 0 0 / 5%);
      box-shadow: inset 0 0 0 1px rgb(0 0 0 / 7%);
    }
    .pm-dialog-items li {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .pm-dialog-title,
    .pm-dialog-message { text-wrap: balance; }

    /* The song being added and the playlists it clashes with, in one card */
    .pm-dialog-summary {
      width: 100%;
      margin-top: 6px;
      overflow: hidden;
      text-align: left;
      border-radius: 14px;
      background: rgb(255 255 255 / 6%);
      box-shadow:
        inset 0 0 0 1px rgb(255 255 255 / 9%),
        inset 0 1px 0 rgb(255 255 255 / 6%);
    }
    body.body--light .pm-dialog-summary {
      background: rgb(0 0 0 / 5%);
      box-shadow: inset 0 0 0 1px rgb(0 0 0 / 8%);
    }

    .pm-dialog-subject,
    .pm-dialog-entry {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .pm-dialog-subject { gap: 12px; padding: 12px 14px; }

    .pm-dialog-art {
      flex: none;
      display: grid;
      place-items: center;
      width: 32px;
      height: 32px;
      overflow: hidden;
      border-radius: 7px;
      font-size: 16px;
      color: rgb(255 255 255 / 45%);
      background: rgb(255 255 255 / 10%);
      box-shadow: 0 2px 8px rgb(0 0 0 / 30%);
    }
    body.body--light .pm-dialog-art {
      color: rgb(0 0 0 / 40%);
      background: rgb(0 0 0 / 8%);
    }
    .pm-dialog-subject .pm-dialog-art {
      width: 44px;
      height: 44px;
      border-radius: 9px;
      font-size: 20px;
      box-shadow:
        0 6px 18px color-mix(in srgb, var(--pmd-accent) 30%, rgb(0 0 0 / 40%)),
        0 0 0 1px rgb(255 255 255 / 10%);
    }
    .pm-dialog-art img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    .pm-dialog-text {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .pm-dialog-text-title,
    .pm-dialog-text-sub {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .pm-dialog-text-title { font-size: 13px; font-weight: 600; line-height: 1.3; }
    .pm-dialog-text-sub { font-size: 12px; line-height: 1.3; opacity: 0.6; }
    .pm-dialog-subject .pm-dialog-text-title { font-size: 14.5px; font-weight: 700; letter-spacing: -0.01em; }
    .pm-dialog-subject .pm-dialog-text-sub { font-size: 12.5px; }

    .pm-dialog-entries {
      padding: 10px 14px 6px;
      border-top: 1px solid rgb(255 255 255 / 9%);
    }
    body.body--light .pm-dialog-entries { border-top-color: rgb(0 0 0 / 8%); }
    .pm-dialog-entries:first-child { border-top: 0; }
    .pm-dialog-label {
      margin-bottom: 2px;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      opacity: 0.5;
    }
    .pm-dialog-entry-list {
      max-height: 172px;
      margin: 0;
      padding: 0;
      overflow-y: auto;
      list-style: none;
      scrollbar-width: thin;
      scrollbar-color: rgb(255 255 255 / 25%) transparent;
    }
    .pm-dialog-entry { padding: 6px 0; }

    .pm-dialog-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px;
      width: 100%;
      margin-top: 10px;
    }
    /* With a ghost button (Cancel), it goes left and the real choices go right */
    .pm-dialog-actions.split { justify-content: flex-end; }
    .pm-dialog-actions.split .pm-btn.ghost { margin-right: auto; }

    /* Pill glass buttons, like the modal's */
    .pm-btn {
      padding: 8px 20px;
      border-radius: 999px;
      border: 1px solid rgb(255 255 255 / 12%);
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      color: inherit;
      cursor: pointer;
      background: rgb(255 255 255 / 9%);
      box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
      transition:
        background 0.25s,
        border-color 0.25s,
        box-shadow 0.25s,
        transform 0.35s var(--ease_appleSpring, cubic-bezier(0.34, 1.45, 0.64, 1));
    }
    .pm-btn:hover {
      background: rgb(255 255 255 / 15%);
      border-color: rgb(255 255 255 / 20%);
    }
    .pm-btn:active {
      transform: scale(0.95);
      transition-duration: 0.12s;
    }
    .pm-btn:focus-visible {
      outline: 2px solid color-mix(in srgb, var(--pmd-accent) 80%, white 20%);
      outline-offset: 2px;
    }
    .pm-btn.primary {
      background: var(--pmd-accent);
      border-color: color-mix(in srgb, var(--pmd-accent) 65%, white 35%);
      color: var(--pmd-on-accent);
      font-weight: 600;
      box-shadow:
        inset 0 1px 0 rgb(255 255 255 / 35%),
        0 4px 16px color-mix(in srgb, var(--pmd-accent) 35%, transparent);
    }
    .pm-btn.primary:hover {
      background: color-mix(in srgb, var(--pmd-accent) 88%, white 12%);
      transform: translateY(-1px);
    }
    .pm-btn.primary:active { transform: scale(0.95); }
    body.body--light .pm-btn:not(.primary) {
      background: rgb(0 0 0 / 6%);
      border-color: rgb(0 0 0 / 12%);
      box-shadow: none;
    }
    .pm-btn.ghost {
      padding-left: 14px;
      padding-right: 14px;
      background: transparent;
      border-color: transparent;
      box-shadow: none;
      opacity: 0.8;
    }
    .pm-btn.ghost:hover { background: rgb(255 255 255 / 9%); border-color: transparent; opacity: 1; }
    body.body--light .pm-btn.ghost { background: transparent; border-color: transparent; }
    body.body--light .pm-btn.ghost:hover { background: rgb(0 0 0 / 6%); }

    /* ── Toast ── */
    .pm-toast {
      --pmd-accent: var(--keyColor, #ff0033);
      position: fixed;
      inset: auto;
      left: 50%;
      bottom: 28px;
      margin: 0;
      width: max-content;
      max-width: min(520px, calc(100vw - 48px));
      padding: 10px 18px 10px 14px;
      display: flex;
      align-items: center;
      gap: 10px;
      overflow: visible;
      border-radius: 999px;
      border: 1px solid rgb(255 255 255 / 14%);
      font-size: 13.5px;
      font-weight: 500;
      color: #fff;
      background: rgb(28 28 32 / 78%);
      box-shadow: 0 12px 40px rgb(0 0 0 / 40%), inset 0 1px 0 rgb(255 255 255 / 10%);
      backdrop-filter: blur(32px) saturate(180%);
      opacity: 0;
      transform: translate(-50%, 14px);
      transition: opacity 0.25s ease, transform 0.4s cubic-bezier(0.34, 1.45, 0.64, 1);
    }
    .pm-toast.show {
      opacity: 1;
      transform: translate(-50%, 0);
    }
    body.body--light .pm-toast {
      color: #111;
      background: rgb(255 255 255 / 78%);
      border-color: rgb(0 0 0 / 10%);
    }
    .pm-toast-icon {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      color: var(--pmd-tone);
    }
    .pm-toast-icon svg { width: 18px; height: 18px; }

    @media (prefers-reduced-motion: reduce) {
      .pm-dialog-card, .pm-dialog-layer, .pm-dialog-body, .pm-toast {
        animation-duration: 0.01ms !important;
        transition-duration: 0.01ms !important;
      }
    }
  `;
  document.head.appendChild(style);
}

/** Artwork in a small rounded box, with a note glyph when there is none or it won't load. */
function artBox(url: string | undefined): HTMLElement {
  const box = document.createElement('div');
  box.className = 'pm-dialog-art';
  box.setAttribute('aria-hidden', 'true');
  if (url) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.addEventListener('error', () => { box.textContent = '\u266a'; }, { once: true });
    img.src = url;
    box.appendChild(img);
  } else {
    box.textContent = '\u266a';
  }
  return box;
}

/** A name with a quieter line under it. Long text is cut short, and shown in full on hover. */
function textBlock(title: string, subtitle?: string): HTMLElement {
  const block = document.createElement('div');
  block.className = 'pm-dialog-text';

  const top = document.createElement('div');
  top.className = 'pm-dialog-text-title';
  top.textContent = title;
  top.title = title;
  block.appendChild(top);

  if (subtitle) {
    const sub = document.createElement('div');
    sub.className = 'pm-dialog-text-sub';
    sub.textContent = subtitle;
    sub.title = subtitle;
    block.appendChild(sub);
  }
  return block;
}

/** The card under a dialog's message: the subject on top, then a list of entries. */
function buildSummary(subject: DialogSubject | undefined, entries: DialogEntry[], label?: string): HTMLElement {
  const summary = document.createElement('div');
  summary.className = 'pm-dialog-summary';

  if (subject) {
    const row = document.createElement('div');
    row.className = 'pm-dialog-subject';
    row.append(artBox(subject.artwork), textBlock(subject.title, subject.subtitle));
    summary.appendChild(row);
  }

  if (entries.length) {
    const section = document.createElement('div');
    section.className = 'pm-dialog-entries';

    if (label) {
      const heading = document.createElement('div');
      heading.className = 'pm-dialog-label';
      heading.textContent = label;
      section.appendChild(heading);
    }

    const list = document.createElement('ul');
    list.className = 'pm-dialog-entry-list';
    for (const entry of entries) {
      const item = document.createElement('li');
      item.className = 'pm-dialog-entry';
      item.append(artBox(entry.artwork), textBlock(entry.title, entry.subtitle));
      list.appendChild(item);
    }
    section.appendChild(list);
    summary.appendChild(section);
  }
  return summary;
}

let dialogCount = 0;

/**
 * Shows a dialog and resolves with the id of the button pressed, or null if it
 * was dismissed (Esc, or a click outside). Several can be open at once; the
 * newest is on top.
 */
export function showDialog<T extends string>(options: DialogOptions<T>): Promise<T | null> {
  ensureStyle();

  return new Promise<T | null>((resolve) => {
    const id = `pm-dialog-${++dialogCount}`;
    const tone = options.tone ?? 'info';

    const dialog = document.createElement('dialog');
    dialog.className = `pm-dialog pm-tone-${tone}`;
    dialog.setAttribute('aria-labelledby', `${id}-title`);
    if (options.message) dialog.setAttribute('aria-describedby', `${id}-message`);
    if (options.theme?.accent) dialog.style.setProperty('--pmd-accent', options.theme.accent);
    if (options.theme?.tint) dialog.style.setProperty('--pmd-tint', options.theme.tint);
    if (options.theme?.onAccent) dialog.style.setProperty('--pmd-on-accent', options.theme.onAccent);

    const card = document.createElement('div');
    card.className = 'pm-dialog-card';
    for (const layer of ['blur', 'tint', 'sheen']) {
      const el = document.createElement('div');
      el.className = `pm-dialog-layer pm-dialog-${layer}`;
      el.setAttribute('aria-hidden', 'true');
      card.appendChild(el);
    }

    const body = document.createElement('div');
    body.className = 'pm-dialog-body';

    const icon = document.createElement('div');
    icon.className = 'pm-dialog-icon';
    icon.innerHTML = ICONS[options.icon ?? tone];
    body.appendChild(icon);

    const title = document.createElement('h2');
    title.className = 'pm-dialog-title';
    title.id = `${id}-title`;
    title.textContent = options.title;
    body.appendChild(title);

    if (options.message) {
      const message = document.createElement('p');
      message.className = 'pm-dialog-message';
      message.id = `${id}-message`;
      message.textContent = options.message;
      body.appendChild(message);
    }

    if (options.items?.length) {
      const list = document.createElement('ul');
      list.className = 'pm-dialog-items';
      for (const text of options.items) {
        const li = document.createElement('li');
        li.textContent = text;
        li.title = text;
        list.appendChild(li);
      }
      body.appendChild(list);
    }

    if (options.subject || options.entries?.length) {
      body.appendChild(buildSummary(options.subject, options.entries ?? [], options.entriesLabel));
    }

    let done = false;
    const finish = (value: T | null) => {
      if (done) return;
      done = true;
      dialog.classList.add('closing');
      resolve(value);
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      setTimeout(() => {
        dialog.close();
        dialog.remove();
      }, reduceMotion ? 0 : CLOSE_MS);
    };

    const actions = document.createElement('div');
    actions.className = 'pm-dialog-actions';
    if (options.choices.some((choice) => choice.ghost)) actions.classList.add('split');
    for (const choice of options.choices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = choice.primary ? 'pm-btn primary' : choice.ghost ? 'pm-btn ghost' : 'pm-btn';
      button.textContent = choice.label;
      if (choice.primary) button.autofocus = true;
      button.addEventListener('click', () => finish(choice.id));
      actions.appendChild(button);
    }
    body.appendChild(actions);
    card.appendChild(body);
    dialog.appendChild(card);

    // Esc, and a click on the backdrop (which lands on the <dialog> itself)
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) finish(null);
    });

    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/** A message with one OK button, in the plugin's style. */
export async function showError(
  title: string,
  message?: string,
  items?: string[],
  theme?: DialogTheme
): Promise<void> {
  await showDialog<'ok'>({
    title,
    message,
    items,
    theme,
    tone: 'error',
    choices: [{ id: 'ok', label: 'OK', primary: true }],
  });
}

export type DuplicateChoice = 'add' | 'skip' | 'cancel';

export interface DuplicateEntry {
  playlist: string;
  /** What is already there, such as "3 of 12 songs" or the release it is from. */
  detail?: string;
  /** The playlist's artwork, if known. */
  artwork?: string;
}

export interface DuplicateDialogOptions {
  /** The song or album being added. */
  subject: string;
  kind: 'song' | 'album';
  /** Shown under the subject's name, such as the artist and the release. */
  subjectDetail?: string;
  subjectArtwork?: string;
  entries: DuplicateEntry[];
  theme?: DialogTheme;
}

const toEntries = (entries: DuplicateEntry[]): DialogEntry[] =>
  entries.map((entry) => ({ title: entry.playlist, subtitle: entry.detail, artwork: entry.artwork }));

const toSubject = (options: DuplicateDialogOptions): DialogSubject => ({
  title: options.subject,
  subtitle: options.subjectDetail,
  artwork: options.subjectArtwork,
});

const playlistsPhrase = (count: number) => (count === 1 ? 'a playlist' : 'playlists');

/**
 * Exact copies: the song (or songs of the album) are already in playlists they
 * are about to be added to. Closing the dialog any other way counts as
 * cancelling, so nothing is added by accident.
 */
export async function showDuplicatesDialog(options: DuplicateDialogOptions): Promise<DuplicateChoice> {
  const count = options.entries.length;
  const album = options.kind === 'album';
  const choice = await showDialog<DuplicateChoice>({
    title: album ? 'Some songs are already there' : count === 1 ? 'Already in this playlist' : `Already in ${count} playlists`,
    message: album
      ? `Songs from this album are already in ${playlistsPhrase(count)} you ticked. Skip them, or add them again?`
      : `This song is already in ${playlistsPhrase(count)} you ticked. Add another copy?`,
    subject: toSubject(options),
    entries: toEntries(options.entries),
    entriesLabel: 'Already in',
    tone: 'warning',
    icon: 'duplicate',
    theme: options.theme,
    choices: [
      { id: 'cancel', label: 'Cancel', ghost: true },
      { id: 'add', label: 'Add anyway' },
      { id: 'skip', label: 'Skip duplicates', primary: true },
    ],
  });
  return choice ?? 'cancel';
}

/**
 * Same song, different release: the playlists hold the song from another release
 * (the single instead of the album, say), so its ID differs and it isn't ticked.
 */
export async function showOtherReleaseDialog(options: DuplicateDialogOptions): Promise<DuplicateChoice> {
  const count = options.entries.length;
  const album = options.kind === 'album';
  const holders = count === 1 ? 'A playlist you ticked already has' : 'Playlists you ticked already have';
  const choice = await showDialog<DuplicateChoice>({
    title: album ? 'Other releases are already there' : 'A different release is already there',
    message: album
      ? `${holders} some of these songs as a different release. Add this version too?`
      : `${holders} this song as a different release. Add this version too?`,
    subject: toSubject(options),
    entries: toEntries(options.entries),
    entriesLabel: 'Already in',
    tone: 'warning',
    icon: 'duplicate',
    theme: options.theme,
    choices: [
      { id: 'cancel', label: 'Cancel', ghost: true },
      { id: 'add', label: 'Add anyway' },
      { id: 'skip', label: album ? 'Skip those songs' : count === 1 ? 'Skip it' : 'Skip those', primary: true },
    ],
  });
  return choice ?? 'cancel';
}

let currentToast: ToastHandle | null = null;

/**
 * A short message at the bottom of the window. Only one is shown at a time; a
 * new one replaces the old. Pass `persist` to keep it until `dismiss()` is called.
 */
export function showToast(
  message: string,
  tone: Tone = 'info',
  options: { persist?: boolean; durationMs?: number } = {}
): ToastHandle {
  currentToast?.dismiss();
  ensureStyle();

  const el = document.createElement('div');
  el.className = `pm-toast pm-tone-${tone}`;
  el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  el.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  // A manual popover goes in the top layer, so it shows above an open modal
  el.setAttribute('popover', 'manual');

  const icon = document.createElement('span');
  icon.className = 'pm-toast-icon';
  icon.innerHTML = ICONS[tone];
  const text = document.createElement('span');
  text.textContent = message;
  el.append(icon, text);

  document.body.appendChild(el);
  try {
    (el as any).showPopover?.();
  } catch {
    // Shown as an ordinary fixed element instead
  }
  void el.offsetWidth; // flush styles so the transition runs
  el.classList.add('show');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const handle: ToastHandle = {
    dismiss() {
      clearTimeout(timer);
      if (currentToast === handle) currentToast = null;
      el.classList.remove('show');
      setTimeout(() => {
        try {
          (el as any).hidePopover?.();
        } catch {
          // already hidden
        }
        el.remove();
      }, 300);
    },
  };
  currentToast = handle;
  if (!options.persist) timer = setTimeout(() => handle.dismiss(), options.durationMs ?? 4500);
  return handle;
}
