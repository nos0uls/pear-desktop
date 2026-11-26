import { createSignal, Show } from 'solid-js';
import { render } from 'solid-js/web';

import { t } from '@/i18n';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

import {
  DislikeButton,
  LikeButton,
  UnDislikeButton,
  UnLikeButton,
} from './templates';

export default createPlugin<
  unknown,
  unknown,
  {
    observer?: MutationObserver;
    loadObserver?: MutationObserver;
    changeObserver?: MutationObserver;
    pageChangeTimeout?: ReturnType<typeof setTimeout>;
    countsUpdateTimeout?: ReturnType<typeof setTimeout>;
    disposeButtons?: () => void;
    updateCounts?: () => void;
    lastPlaylist?: Element | null;
    lastContentKey?: string;
    waiting: boolean;
    onPageChange(): void;
    loadFullList: (event: MouseEvent) => void;
    applyToList(id: string, loader: HTMLElement): void;
    start(): void;
    stop(): void;
  }
>({
  name: () => t('plugins.album-actions.name'),
  description: () => t('plugins.album-actions.description'),
  restartNeeded: false,
  addedVersion: '3.2.X',
  config: {
    enabled: false,
  },
  renderer: {
    waiting: false,
    start() {
      // Waits for pagechange
      this.onPageChange();
      this.observer = new MutationObserver(() => {
        if (
          !location.pathname.startsWith('/browse') &&
          !location.pathname.startsWith('/playlist')
        ) {
          return;
        }
        const contentKey = `${location.pathname}${location.search}`;
        if (
          this.lastContentKey === contentKey &&
          document.querySelector('#ytmd-album-action-buttons')
        ) {
          return;
        }
        // The browse page mutates constantly; coalesce bursts of
        // mutations into a single rebuild
        if (this.pageChangeTimeout) clearTimeout(this.pageChangeTimeout);
        this.pageChangeTimeout = setTimeout(() => {
          this.pageChangeTimeout = undefined;
          this.onPageChange();
        }, 200);
      });
      const browsePage = document.querySelector('#browse-page');
      if (browsePage) {
        this.observer.observe(browsePage, {
          attributes: false,
          childList: true,
          subtree: true,
        });
      }
    },
    async onPageChange() {
      if (this.waiting) {
        return;
      }

      if (
        !location.pathname.startsWith('/browse') &&
        !location.pathname.startsWith('/playlist')
      ) {
        return;
      }

      let menuParent = document.querySelector('#action-buttons')?.parentElement;
      //Finds the playlist
      let playlist =
        document.querySelector('ytmusic-playlist-shelf-renderer') ??
        document.querySelector(':nth-last-child(1 of ytmusic-shelf-renderer)');

      // Nothing to do outside of album pages, or when the buttons are
      // already injected for the current playlist. YTM may reuse the same
      // shelf element across album pages, so the URL is the content key
      let contentKey = `${location.pathname}${location.search}`;
      if (
        !menuParent ||
        !playlist ||
        (playlist === this.lastPlaylist &&
          this.lastContentKey === contentKey &&
          document.querySelector('#ytmd-album-action-buttons'))
      ) {
        return;
      }

      this.waiting = true;
      const continuations = await waitForElement<HTMLElement>(
        '#continuations',
        { maxRetry: 50 },
      );
      this.waiting = false;
      // Stopped while waiting, or the page has no continuations container
      if (!continuations || !this.observer) return;

      // The page may have navigated during the wait — re-resolve the
      // targets instead of injecting into a detached container
      menuParent = document.querySelector('#action-buttons')?.parentElement;
      playlist =
        document.querySelector('ytmusic-playlist-shelf-renderer') ??
        document.querySelector(':nth-last-child(1 of ytmusic-shelf-renderer)');
      if (!menuParent || !playlist) return;
      contentKey = `${location.pathname}${location.search}`;

      const [showUnDislike, setShowUnDislike] = createSignal(true);
      const [showDislike, setShowDislike] = createSignal(true);
      const [showLike, setShowLike] = createSignal(true);
      const [showUnLike, setShowUnLike] = createSignal(true);

      const DEFAULT_MASK_SIZE = '100% 50%';
      const [unDislikeMaskSize, setUnDislikeMaskSize] =
        createSignal(DEFAULT_MASK_SIZE);
      const [dislikeMaskSize, setDislikeMaskSize] =
        createSignal(DEFAULT_MASK_SIZE);
      const [likeMaskSize, setLikeMaskSize] = createSignal(DEFAULT_MASK_SIZE);
      const [unLikeMaskSize, setUnLikeMaskSize] =
        createSignal(DEFAULT_MASK_SIZE);

      const buttonContainer = document.createElement('div');
      buttonContainer.style.display = 'flex';
      buttonContainer.style.flexDirection = 'row';

      // Dispose the previous Solid root before rendering again
      this.disposeButtons?.();
      this.disposeButtons = render(
        () => (
          <>
            <Show when={showUnDislike()}>
              <UnDislikeButton
                maskSize={unDislikeMaskSize()}
                onClick={this.loadFullList}
              />
            </Show>
            <Show when={showDislike()}>
              <DislikeButton
                maskSize={dislikeMaskSize()}
                onClick={this.loadFullList}
              />
            </Show>
            <Show when={showLike()}>
              <LikeButton
                maskSize={likeMaskSize()}
                onClick={this.loadFullList}
              />
            </Show>
            <Show when={showUnLike()}>
              <UnLikeButton
                maskSize={unLikeMaskSize()}
                onClick={this.loadFullList}
              />
            </Show>
          </>
        ),
        buttonContainer,
      );

      const updateCounts = () => {
        const currentPlaylist =
          document.querySelector('ytmusic-playlist-shelf-renderer') ??
          document.querySelector(
            ':nth-last-child(1 of ytmusic-shelf-renderer)',
          );
        const currentContinuations = document.getElementById('continuations');
        if (!currentPlaylist || !currentContinuations) return;

        // Determine if button is needed and colors the percentage
        const listsLength = currentPlaylist.querySelectorAll(
          '#button-shape-dislike > button',
        ).length;
        if (currentContinuations.children.length === 0 && listsLength > 0) {
          const counts = {
            dislike: currentPlaylist.querySelectorAll(
              '#button-shape-dislike > button[aria-pressed=true]',
            ).length,
            undislike: currentPlaylist.querySelectorAll(
              '#button-shape-dislike > button[aria-pressed=false]',
            ).length,
            unlike: currentPlaylist.querySelectorAll(
              '#button-shape-like > button[aria-pressed=false]',
            ).length,
            like: currentPlaylist.querySelectorAll(
              '#button-shape-like > button[aria-pressed=true]',
            ).length,
          };
          for (const [name, size] of Object.entries(counts)) {
            const sizePercent = (size / listsLength) * 100;
            switch (name) {
              case 'dislike':
                if (size > 0) {
                  setShowDislike(true);
                  setDislikeMaskSize(`100% ${100 - sizePercent}%`);
                } else {
                  setShowDislike(false);
                }
                break;
              case 'undislike':
                if (size > 0) {
                  setShowUnDislike(true);
                  setUnDislikeMaskSize(`100% ${100 - sizePercent}%`);
                } else {
                  setShowUnDislike(false);
                }
                break;
              case 'like':
                if (size > 0) {
                  setShowLike(true);
                  setLikeMaskSize(`100% ${100 - sizePercent}%`);
                } else {
                  setShowLike(false);
                }
                break;
              case 'unlike':
                if (size > 0) {
                  setShowUnLike(true);
                  setUnLikeMaskSize(`100% ${100 - sizePercent}%`);
                } else {
                  setShowUnLike(false);
                }
                break;
            }
          }
        }
      };
      this.updateCounts = updateCounts;

      // Update button percentages in-place when any track's like state changes,
      // instead of tearing down and re-rendering the whole Solid root
      this.changeObserver?.disconnect();
      this.changeObserver = new MutationObserver(() => {
        if (this.countsUpdateTimeout) clearTimeout(this.countsUpdateTimeout);
        this.countsUpdateTimeout = setTimeout(() => {
          this.countsUpdateTimeout = undefined;
          this.updateCounts?.();
        }, 50);
      });
      const allButtons = playlist.querySelectorAll(
        'yt-button-shape.ytmusic-like-button-renderer',
      );
      for (const btn of allButtons) {
        this.changeObserver.observe(btn, {
          attributes: true,
          attributeFilter: ['aria-pressed'],
          childList: false,
          subtree: false,
        });
      }
      updateCounts();
      // Remove stale wrappers before inserting so rebuilds never stack up
      for (const staleMenu of document.querySelectorAll(
        '#ytmd-album-action-buttons',
      )) {
        staleMenu.remove();
      }
      const menu = document.createElement('div');
      menu.id = 'ytmd-album-action-buttons';
      menu.className =
        'action-buttons style-scope ytmusic-responsive-header-renderer';

      menuParent.insertBefore(
        menu,
        menuParent.children[menuParent.children.length - 1],
      );
      menu.appendChild(buttonContainer);
      this.lastPlaylist = playlist;
      this.lastContentKey = contentKey;
    },
    loadFullList(event: MouseEvent) {
      if (event.target instanceof Element) {
        event.stopPropagation();
        const button = event.target.closest('button') as HTMLElement;
        if (!button?.id) return;
        const id = button.id;
        const loader = document.getElementById('continuations');
        if (!loader) return;
        this.loadObserver?.disconnect();
        this.loadObserver = new MutationObserver(() => {
          this.applyToList(id, loader);
        });
        this.applyToList(id, loader);
        this.loadObserver.observe(loader, {
          attributes: true,
          childList: true,
          subtree: true,
        });
        loader?.style.setProperty('top', '0');
        loader?.style.setProperty('left', '50%');
        loader?.style.setProperty('position', 'absolute');
      }
    },
    applyToList(id: string, loader: HTMLElement) {
      if (loader.children.length != 0) return;
      this.loadObserver?.disconnect();
      let playlistButtons: NodeListOf<HTMLElement> | undefined;
      const playlist =
        document.querySelector('ytmusic-playlist-shelf-renderer') ??
        document.querySelector(':nth-last-child(1 of ytmusic-shelf-renderer)');
      switch (id) {
        case 'allundislike':
          playlistButtons = playlist?.querySelectorAll(
            '#button-shape-dislike > button[aria-pressed=true]',
          );
          break;
        case 'alldislike':
          playlistButtons = playlist?.querySelectorAll(
            '#button-shape-dislike > button[aria-pressed=false]',
          );
          break;
        case 'alllike':
          playlistButtons = playlist?.querySelectorAll(
            '#button-shape-like > button[aria-pressed=false]',
          );
          break;
        case 'allunlike':
          playlistButtons = playlist?.querySelectorAll(
            '#button-shape-like > button[aria-pressed=true]',
          );
          break;
        default:
      }
      playlistButtons?.forEach((elem) => elem.click());
    },
    stop() {
      this.observer?.disconnect();
      this.observer = undefined;
      this.changeObserver?.disconnect();
      this.changeObserver = undefined;
      this.loadObserver?.disconnect();
      this.loadObserver = undefined;
      if (this.pageChangeTimeout) {
        clearTimeout(this.pageChangeTimeout);
        this.pageChangeTimeout = undefined;
      }
      if (this.countsUpdateTimeout) {
        clearTimeout(this.countsUpdateTimeout);
        this.countsUpdateTimeout = undefined;
      }
      this.updateCounts = undefined;
      this.waiting = false;
      this.lastPlaylist = null;
      this.lastContentKey = undefined;
      this.disposeButtons?.();
      this.disposeButtons = undefined;
      for (const menu of document.querySelectorAll(
        '#ytmd-album-action-buttons',
      )) {
        menu.remove();
      }
      // Leftover buttons from before the wrapper existed
      for (const button of document.querySelectorAll('.like-menu')) {
        button.remove();
      }
    },
  },
});
