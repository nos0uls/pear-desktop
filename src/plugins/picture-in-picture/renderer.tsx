import { toKeyEvent } from 'keyboardevent-from-electron-accelerator';
import keyEventAreEqual from 'keyboardevents-areequal';
import { render } from 'solid-js/web';

import { t } from '@/i18n';
import {
  isMusicOrVideoTrack,
  isPlayerMenu,
} from '@/plugins/utils/renderer/check';
import { getSongMenu } from '@/providers/dom-elements';
import { waitForElement } from '@/utils/wait-for-element';

import { PictureInPictureButton } from './templates/picture-in-picture-button';

import type { PictureInPicturePluginConfig } from './index';
import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';
import type { PlayerController, PlayerElement } from '@/types/player-element';

export const onPlayerApiReady = async (
  _: MusicPlayer,
  { ipc, getConfig }: RendererContext<PictureInPicturePluginConfig>,
) => {
  const config = await getConfig();

  // Keyboard events targeting text fields (incl. inside shadow DOM) must not be
  // hijacked — otherwise letters like 'f' can't be typed while in PiP
  const isEditableEvent = (event: KeyboardEvent) => {
    const target = event.composedPath()[0] ?? event.target;
    return (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    );
  };

  // While the whole window is the PiP, 'f' would toggle YTM's fullscreen and
  // Escape is used to leave PiP — handle them on keydown only, in the renderer,
  // where the event target is known
  const pipKeydownListener = (event: KeyboardEvent) => {
    if (isEditableEvent(event)) return;

    const key = event.key.toLowerCase();
    if (key === 'f') {
      event.preventDefault();
      event.stopPropagation();
    } else if (key === 'escape') {
      event.preventDefault();
      event.stopPropagation();
      ipc.send('plugin:toggle-picture-in-picture');
    }
  };

  const togglePictureInPicture = async () => {
    const currentConfig = await getConfig();
    // When the whole window already acts as the PiP, skip the native attempt —
    // a successful requestPictureInPicture() here would stack native PiP on top
    // of the shrunken window instead of restoring it
    if (currentConfig.useNativePiP && !currentConfig.isInPiP) {
      const isInPiP = document.pictureInPictureElement !== null;
      const video = document.querySelector<HTMLVideoElement>('video');
      const togglePiP = () =>
        isInPiP
          ? document.exitPictureInPicture()
          : video?.requestPictureInPicture();

      try {
        await togglePiP();
        document.querySelector<HTMLButtonElement>('#icon')?.click(); // Close the menu
        return true;
      } catch (error) {
        // Failed to leave native PiP — don't shrink the window into the
        // fallback mode on top of the still-active native PiP
        if (isInPiP) {
          console.warn('Failed to exit native picture-in-picture:', error);
          return false;
        }
      }
    }

    ipc.send('plugin:toggle-picture-in-picture');
    return false;
  };

  if (config.hotkey) {
    const hotkeyEvent = toKeyEvent(config.hotkey);
    window.addEventListener('keydown', (event) => {
      if (
        keyEventAreEqual(event, hotkeyEvent) &&
        !isEditableEvent(event) &&
        !document.querySelector<HTMLElement & { opened: boolean }>(
          'ytmusic-search-box',
        )?.opened
      ) {
        togglePictureInPicture();
      }
    });
  }

  const exitFullScreenButton = document.querySelector<HTMLButtonElement>(
    '.exit-fullscreen-button',
  );
  const getPlayMinimizeButton = () =>
    document.querySelector('.player-minimize-button');
  const appLayout = document.querySelector<HTMLElement>('ytmusic-app-layout');
  const expandMenu = document.querySelector<HTMLElement>('#expanding-menu');
  const middleControls =
    document.querySelector<HTMLButtonElement>('.middle-controls');
  const playerPage = document.querySelector<
    HTMLElement & { playerPageOpen: boolean }
  >('ytmusic-player-page');
  const togglePlayerPageButton = document.querySelector<HTMLButtonElement>(
    '.toggle-player-page-button',
  );
  const playerController =
    document.querySelector<PlayerElement>('#player')?.polymerController;
  const player = playerController
    ? (Object.getPrototypeOf(playerController) as PlayerController)
    : null;
  const onPlayerDblClick = player?.onDoubleClick;
  const mouseLeaveEventListener = () => middleControls?.click();

  const titleBar = document.querySelector<HTMLElement>(
    'nav[data-ytmd-main-panel]',
  );

  const pipClickEventListener = async (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
    await togglePictureInPicture();
  };

  ipc.on('peard:pip-toggle', (isPip: boolean) => {
    if (isPip) {
      window.addEventListener('keydown', pipKeydownListener, true);
    } else {
      window.removeEventListener('keydown', pipKeydownListener, true);
    }

    if (exitFullScreenButton && player) {
      if (isPip) {
        exitFullScreenButton?.addEventListener('click', pipClickEventListener);
        getPlayMinimizeButton()?.removeEventListener(
          'click',
          pipClickEventListener,
        );
        player.onDoubleClick = () => {};

        expandMenu?.addEventListener('mouseleave', mouseLeaveEventListener);
        if (!playerPage?.playerPageOpen) {
          togglePlayerPageButton?.click();
        }

        document
          .querySelector<HTMLButtonElement>('.fullscreen-button')
          ?.click();
        appLayout?.classList.add('pip');
        if (titleBar) {
          titleBar.style.display = 'none';
        }
      } else {
        exitFullScreenButton.removeEventListener(
          'click',
          pipClickEventListener,
        );
        getPlayMinimizeButton()?.addEventListener(
          'click',
          pipClickEventListener,
        );
        player.onDoubleClick = onPlayerDblClick;
        expandMenu?.removeEventListener('mouseleave', mouseLeaveEventListener);
        exitFullScreenButton.click();
        for (const bar of document.querySelectorAll<HTMLElement>(
          'ytmusic-nav-bar, ytmusic-player-bar',
        )) {
          bar.style.removeProperty('visibility');
        }
        appLayout?.classList.remove('pip');
        if (titleBar) {
          titleBar.style.display = 'flex';
        }
      }
    }
  });

  getPlayMinimizeButton()?.addEventListener('click', pipClickEventListener);

  const pipButtonContainer = document.createElement('div');
  pipButtonContainer.classList.add(
    'style-scope',
    'menu-item',
    'ytmusic-menu-popup-renderer',
  );
  pipButtonContainer.setAttribute('aria-disabled', 'false');
  pipButtonContainer.setAttribute('aria-selected', 'false');
  pipButtonContainer.setAttribute('role', 'option');
  pipButtonContainer.setAttribute('tabindex', '-1');

  render(
    () => (
      <PictureInPictureButton
        onClick={togglePictureInPicture}
        text={t('plugins.picture-in-picture.templates.button')}
      />
    ),
    pipButtonContainer,
  );

  const observer = new MutationObserver(() => {
    const menu = getSongMenu();

    if (
      menu?.contains(pipButtonContainer) ||
      !isMusicOrVideoTrack() ||
      !isPlayerMenu(menu)
    ) {
      return;
    }

    menu?.prepend(pipButtonContainer);
  });

  // ytmusic-popup-container is a YouTube-internal host that may appear late
  // or be renamed — crashing here would take down the whole plugin init.
  // Fall back to document.body: the observer callback is cheap and returns
  // early unless a player menu actually mutated.
  const popupContainer =
    document.querySelector('ytmusic-popup-container') ??
    (await waitForElement('ytmusic-popup-container', { maxRetry: 50 }));

  if (!popupContainer) {
    console.warn(
      '[YTMusic] [picture-in-picture] ytmusic-popup-container not found, observing document.body as fallback',
    );
  }

  observer.observe(popupContainer ?? document.body, {
    childList: true,
    subtree: true,
  });
};
