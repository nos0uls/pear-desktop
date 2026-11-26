import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import type { MusicPlayerAppElement } from '@/types/music-player-app-element';

type MenuRenderer = { items?: unknown[] };

type GuideEntryElement = HTMLElement & {
  data?: {
    menu?: { menuRenderer?: MenuRenderer };
    navigationEndpoint?: {
      browseEndpoint?: { browseId?: string };
    };
  };
  popupPositionTarget?: HTMLElement | null;
};

// Fires the same `yt-action` event the app uses internally to open popups
// (see `ytmusic-responsive-list-item-renderer`'s contextmenu handler in the
// YouTube Music polymer bundle: EM(el, 'yt-open-popup-action', [action, el])).
const fireYtAction = (
  element: HTMLElement,
  actionName: string,
  args: unknown[],
) => {
  element.dispatchEvent(
    new CustomEvent('yt-action', {
      detail: {
        actionName,
        optionalAction: false,
        args,
        returnValue: [],
      },
      bubbles: true,
      composed: true,
    }),
  );
};

// Guide entries may not carry a menu payload — in that case the menu of the
// target page header (the "three-dot" menu of the album/playlist page) is
// fetched via /browse and reused instead.
type HeaderButton = {
  buttonRenderer?: {
    icon?: { iconType?: string };
    navigationEndpoint?: unknown;
    accessibilityData?: { accessibilityData?: { label?: string } };
  };
  musicPlayButtonRenderer?: {
    playNavigationEndpoint?: unknown;
    accessibilityPlayData?: { accessibilityData?: { label?: string } };
  };
};

// Header action buttons (e.g. "Перемешать" on the Liked page) live outside the
// menuRenderer — surface them as menu items so the sidebar menu covers the
// page's whole action row.
const headerButtonItems = (header: Record<string, unknown>): unknown[] => {
  const buttons = header['buttons'];
  if (!Array.isArray(buttons)) return [];
  const items: unknown[] = [];
  for (const button of buttons as HeaderButton[]) {
    const btn = button.buttonRenderer;
    if (btn?.navigationEndpoint) {
      items.push({
        menuNavigationItemRenderer: {
          text: {
            runs: [
              {
                text: btn.accessibilityData?.accessibilityData?.label ?? '',
              },
            ],
          },
          icon: btn.icon,
          navigationEndpoint: btn.navigationEndpoint,
        },
      });
      continue;
    }
    const play = button.musicPlayButtonRenderer;
    if (play?.playNavigationEndpoint) {
      const raw = play.accessibilityPlayData?.accessibilityData?.label ?? '';
      // Labels look like "Плейлист – воспроизвести" — keep just the action.
      // The separator is locale-dependent (en dash, em dash or hyphen), so
      // split on all of them; with none, pop() just yields the whole label
      const text =
        raw
          .split(/[–—-]/)
          .pop()!
          .trim() || raw;
      items.push({
        menuNavigationItemRenderer: {
          text: {
            runs: [{ text: text.charAt(0).toUpperCase() + text.slice(1) }],
          },
          icon: { iconType: 'PLAY_ARROW' },
          navigationEndpoint: play.playNavigationEndpoint,
        },
      });
    }
  }
  return items;
};

// Page headers (musicResponsiveHeaderRenderer, musicDetailHeaderRenderer,
// musicEditablePlaylistDetailHeaderRenderer, ...) keep the "three-dot" menu in
// `menu.menuRenderer` or inside the `buttons` array.
const extractMenu = (
  header: Record<string, unknown>,
): MenuRenderer | undefined => {
  let menu = (header['menu'] as { menuRenderer?: MenuRenderer } | undefined)
    ?.menuRenderer;
  if (!menu && Array.isArray(header['buttons'])) {
    menu = (header['buttons'] as Record<string, unknown>[]).find(
      (b) => (b['menuRenderer'] as MenuRenderer | undefined)?.items?.length,
    )?.['menuRenderer'] as MenuRenderer | undefined;
  }
  const baseItems = menu?.items;
  if (!menu || !baseItems?.length) return undefined;

  const extra = headerButtonItems(header);
  if (!extra.length) return menu;
  const known = new Set(
    baseItems.map((item) =>
      JSON.stringify(
        (item as Record<string, { navigationEndpoint?: unknown }>)[
          'menuNavigationItemRenderer'
        ]?.navigationEndpoint,
      ),
    ),
  );
  const extraItems = extra.filter(
    (item) =>
      !known.has(
        JSON.stringify(
          (item as Record<string, { navigationEndpoint?: unknown }>)[
            'menuNavigationItemRenderer'
          ].navigationEndpoint,
        ),
      ),
  );
  return extraItems.length
    ? { ...menu, items: [...extraItems, ...baseItems] }
    : menu;
};

// Depth-first scan of the /browse response: returns the menu of the FIRST
// `*HeaderRenderer` encountered. That is assumed to be the page's own header
// — nested item renderers (album cards etc.) don't carry *HeaderRenderer
// keys, so the first hit is the page header in practice.
const findHeaderMenu = (node: unknown): MenuRenderer | undefined => {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findHeaderMenu(item);
      if (found) return found;
    }
    return undefined;
  }

  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key.endsWith('HeaderRenderer') && value && typeof value === 'object') {
      const found = extractMenu(value as Record<string, unknown>);
      if (found) return found;
    }
  }
  for (const value of Object.values(record)) {
    const found = findHeaderMenu(value);
    if (found) return found;
  }
  return undefined;
};

const fetchPageMenu = async (
  browseId: string,
): Promise<MenuRenderer | undefined> => {
  const app = document.querySelector<MusicPlayerAppElement>('ytmusic-app');
  if (!app) return undefined;

  try {
    const response = await app.networkManager.fetch<
      Record<string, unknown>,
      { browseId: string }
    >('/browse?prettyPrint=false', { browseId });

    return findHeaderMenu(response);
  } catch (error) {
    console.error('[sidebar-context-menu] failed to fetch menu', error);
    return undefined;
  }
};

export default createPlugin<
  unknown,
  unknown,
  {
    anchor: HTMLDivElement | null;
    listener: (event: MouseEvent) => void;
  }
>({
  name: () => t('plugins.sidebar-context-menu.name'),
  description: () => t('plugins.sidebar-context-menu.description'),
  restartNeeded: false,
  config: {
    enabled: false,
  },
  renderer: {
    anchor: null,
    listener() {},

    start() {
      this.anchor = document.createElement('div');
      this.anchor.style.cssText =
        'position:fixed;width:0;height:0;pointer-events:none;';
      document.body.appendChild(this.anchor);

      this.listener = (event: MouseEvent) => {
        // Shift+right-click keeps the default behavior, same as the native handler
        if (event.shiftKey) return;

        const entry = (event.target as HTMLElement).closest<GuideEntryElement>(
          'ytmusic-guide-entry-renderer',
        );
        if (!entry || !this.anchor) return;

        const menu = entry.data?.menu?.menuRenderer;
        const browseId =
          entry.data?.navigationEndpoint?.browseEndpoint?.browseId;
        // Only hijack the context menu when we can actually show one —
        // either the entry carries a menu or its page has one to fetch
        if (!menu?.items?.length && !browseId) return;

        event.preventDefault();
        event.stopPropagation();

        const openMenu = (menuRenderer: MenuRenderer) => {
          // The popup positions itself against target.popupPositionTarget;
          // a detached anchor (e.g. removed by stop() mid-fetch) would
          // leave the popup orphaned/mispositioned
          if (!this.anchor?.isConnected) return;

          this.anchor.style.left = `${event.clientX}px`;
          this.anchor.style.top = `${event.clientY}px`;
          entry.popupPositionTarget = this.anchor;

          // Close other popups first — fired after the open action it would
          // also close the popup we just created (the open resolves async)
          fireYtAction(entry, 'yt-close-popups-action', [
            [
              'yt-sharing-renderer',
              'ytmusic-add-to-playlist-renderer',
              'ytmusic-settings-menu-renderer',
            ],
          ]);
          fireYtAction(entry, 'yt-open-popup-action', [
            {
              openPopupAction: {
                popupType: 'DROPDOWN',
                popup: { menuPopupRenderer: menuRenderer },
              },
            },
            entry,
          ]);
        };

        if (menu?.items?.length) {
          openMenu(menu);
          return;
        }

        if (!browseId) return;

        fetchPageMenu(browseId)
          .then((pageMenu) => {
            if (pageMenu) openMenu(pageMenu);
          })
          .catch((error: unknown) =>
            console.error('[sidebar-context-menu]', error),
          );
      };

      document.addEventListener('contextmenu', this.listener);
    },

    stop() {
      document.removeEventListener('contextmenu', this.listener);
      this.anchor?.remove();
      this.anchor = null;
    },
  },
});
