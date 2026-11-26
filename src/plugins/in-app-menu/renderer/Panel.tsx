import {
  autoUpdate,
  flip,
  offset,
  type OffsetOptions,
  size,
} from '@floating-ui/dom';
import { useFloating } from 'solid-floating-ui';
import {
  createEffect,
  createSignal,
  type JSX,
  Show,
  splitProps,
  mergeProps,
  onMount,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import { css } from 'solid-styled-components';
import { Transition } from 'solid-transition-group';

import { cacheNoArgs } from '@/providers/decorators';

const panelStyle = cacheNoArgs(
  () => css`
    position: fixed;
    top: var(--offset-y, 0);
    left: var(--offset-x, 0);

    max-width: var(--max-width, 100%);
    max-height: var(--max-height, 100%);

    z-index: 10000001;
    width: fit-content;
    height: fit-content;

    padding: 4px;
    box-sizing: border-box;
    border-radius: 8px;
    overflow: auto;
    outline: none;

    background-color: color-mix(
      in srgb,
      var(--titlebar-background-color, #030303) 50%,
      rgba(0, 0, 0, 0.1)
    );
    backdrop-filter: blur(8px);
    box-shadow:
      0 0 0 1px rgba(0, 0, 0, 0.05),
      0 2px 8px rgba(0, 0, 0, 0.2);

    transform-origin: var(--origin-x, 50%) var(--origin-y, 50%);
  `,
);

const animationStyle = cacheNoArgs(() => ({
  enter: css`
    opacity: 0;
    transform: scale(0.9);
  `,
  enterActive: css`
    transition:
      opacity 0.225s cubic-bezier(0.33, 1, 0.68, 1),
      transform 0.225s cubic-bezier(0.33, 1, 0.68, 1);
  `,
  exitTo: css`
    opacity: 0;
    transform: scale(0.9);
  `,
  exitActive: css`
    transition:
      opacity 0.225s cubic-bezier(0.32, 0, 0.67, 0),
      transform 0.225s cubic-bezier(0.32, 0, 0.67, 0);
  `,
}));

export type Placement =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'top-start'
  | 'top-end'
  | 'bottom-start'
  | 'bottom-end'
  | 'right-start'
  | 'right-end'
  | 'left-start'
  | 'left-end';
export type PanelProps = JSX.HTMLAttributes<HTMLUListElement> & {
  open?: boolean;
  anchor?: HTMLElement | null;
  children: JSX.Element;
  onClose?: () => void;

  placement?: Placement;
  offset?: OffsetOptions;
};
export const Panel = (props: PanelProps) => {
  const [elements, local, leftProps] = splitProps(
    mergeProps({ placement: 'bottom' }, props),
    ['anchor', 'children'],
    ['onClose', 'open', 'placement', 'offset'],
  );

  const [panel, setPanel] = createSignal<HTMLElement | null>(null);

  const position = useFloating({
    get elements() {
      return { reference: elements.anchor, floating: panel() };
    },
    whileElementsMounted: autoUpdate,
    placement: local.placement as Placement,
    strategy: 'fixed',
    middleware: [
      offset(local.offset),
      size({
        padding: 8,
        apply({ elements, availableWidth, availableHeight }) {
          elements.floating.style.setProperty(
            '--max-width',
            `${Math.max(200, availableWidth)}px`,
          );
          elements.floating.style.setProperty(
            '--max-height',
            `${Math.max(200, availableHeight)}px`,
          );
        },
      }),
      flip({ fallbackStrategy: 'initialPlacement' }),
    ],
  });

  // grab focus when the panel opens so arrow keys work even when it was
  // opened with the mouse (focus would otherwise stay outside the panel)
  createEffect(() => {
    if (local.open) {
      panel()?.focus({ preventScroll: true });
    }
  });

  const handleKeyDown = (event: KeyboardEvent) => {
    const list = panel();
    if (!list) return;

    // sub-panels are portaled, so direct <li> children are this panel's items
    const items = Array.from(
      list.querySelectorAll<HTMLElement>(':scope > li'),
    ).filter((it) => !it.hasAttribute('data-disabled'));
    if (items.length === 0) return;

    const current = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (index: number) =>
      items[(index + items.length) % items.length]?.focus({
        preventScroll: true,
      });

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusAt(current + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusAt(current === -1 ? items.length - 1 : current - 1);
    } else if (event.key === 'Enter') {
      if (current >= 0) {
        event.preventDefault();
        items[current]?.click();
      }
    } else if (event.key === 'ArrowLeft' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      local.onClose?.();
    }
    // ArrowRight on submenu items is handled by PanelItem itself
  };

  const originX = () => {
    if (position.placement.includes('left')) return '100%';
    if (position.placement.includes('right')) return '0';
    if (
      position.placement.includes('top') ||
      position.placement.includes('bottom')
    ) {
      if (position.placement.includes('start')) return '0';
      if (position.placement.includes('end')) return '100%';
    }

    return '50%';
  };
  const originY = () => {
    if (position.placement.includes('top')) return '100%';
    if (position.placement.includes('bottom')) return '0';
    if (
      position.placement.includes('left') ||
      position.placement.includes('right')
    ) {
      if (position.placement.includes('start')) return '0';
      if (position.placement.includes('end')) return '100%';
    }
    return '50%';
  };

  return (
    <Portal>
      <Transition
        appear
        enterActiveClass={animationStyle().enterActive}
        enterClass={animationStyle().enter}
        exitActiveClass={animationStyle().exitActive}
        exitToClass={animationStyle().exitTo}
      >
        <Show when={local.open}>
          <ul
            {...leftProps}
            class={panelStyle()}
            data-ytmd-sub-panel={true}
            onKeyDown={handleKeyDown}
            ref={(element) => onMount(() => setPanel(element))}
            style={{
              '--offset-x': `${position.x}px`,
              '--offset-y': `${position.y}px`,
              '--origin-x': originX(),
              '--origin-y': originY(),
            }}
            tabIndex={-1}
          >
            {elements.children}
          </ul>
        </Show>
      </Transition>
    </Portal>
  );
};
