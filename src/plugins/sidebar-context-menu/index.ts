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
  const menu = record['menuRenderer'] as MenuRenderer | undefined;
  if (menu && Array.isArray(menu.items) && menu.items.length > 0) {
    return menu;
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
      { header?: Record<string, unknown> },
      { browseId: string }
    >('/browse?prettyPrint=false', { browseId });

    return findHeaderMenu(response?.header);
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

        event.preventDefault();
        event.stopPropagation();

        const openMenu = (menuRenderer: MenuRenderer) => {
          // The popup positions itself against target.popupPositionTarget
          this.anchor!.style.left = `${event.clientX}px`;
          this.anchor!.style.top = `${event.clientY}px`;
          entry.popupPositionTarget = this.anchor;

          fireYtAction(entry, 'yt-open-popup-action', [
            {
              openPopupAction: {
                popupType: 'DROPDOWN',
                popup: { menuPopupRenderer: menuRenderer },
              },
            },
            entry,
          ]);
          fireYtAction(entry, 'yt-close-popups-action', [
            [
              'yt-sharing-renderer',
              'ytmusic-add-to-playlist-renderer',
              'ytmusic-settings-menu-renderer',
            ],
          ]);
        };

        const menu = entry.data?.menu?.menuRenderer;
        if (menu?.items?.length) {
          openMenu(menu);
          return;
        }

        const browseId =
          entry.data?.navigationEndpoint?.browseEndpoint?.browseId;
        if (!browseId) return;

        void fetchPageMenu(browseId).then((pageMenu) => {
          if (pageMenu) openMenu(pageMenu);
        });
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
