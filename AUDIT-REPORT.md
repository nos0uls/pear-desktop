# Аудит pear-desktop — сводный отчёт

Дата: 2025. Метод: 32 параллельных доменных ревью (16 perf + 16 bugs/arch), read-only.
Покрытие: `src/index.ts`, `src/preload.ts`, `src/renderer.ts`, `src/menu.ts`, `src/tray.ts`,
`src/config/`, `src/loader/`, `src/providers/`, `src/utils/`, `vite-plugins/`, все ~42 плагина.

Статусы находок: **[подтв.]** — прочитано в коде, механизм ясен; **[вероятн.]** — сильная
гипотеза, нужен runtime; **[латентн.]** — баг, который сейчас маскируется (`restartNeeded`,
один вызов и т.п.), но сломается при первом изменении.

---

## 1. Корневые причины (объясняют большинство находок)

| # | Корень | Где | Порождает |
|---|--------|-----|-----------|
| R1 | Инъекция renderer-бандла строкой через `sendSync` + `webFrame.executeJavaScript` + `while(blocked)`, весь бандл статически собран (~56 плагинов, mdui, peerjs) и **вне V8 code cache** | `preload.ts:88-110`, `index.ts:779-795`, `vite-plugins/plugin-importer.mts:62-73` | главный кандидат на ~5s фриз при старте |
| R2 | Второй экземпляр electron-store живёт в preload и пишет в тот же `config.json`; `window.mainConfig` экспонирует write-API странице | `preload.ts:11,54`, `config/store.ts:284-295`, `electron.vite.config.mts` (externalizeDeps:false) | потеря данных `plugins.*` на диске, stale reads, обход watcher'ов |
| R3 | Нет контракта отписки: `ctx.ipc.on` возвращает `void`, `registerCallback` без unregister, `stopPlugin` возвращает `false`/`null` → loader логирует "unloaded" при работающем плагине | `utils/index.ts:131-173`, `loader/renderer.ts:30-38,58` | накопление listeners/обсерверов при каждом toggle, зомби-функционал |
| R4 | `waitForElement` по таймауту очищает interval, но **никогда не settle'ит** промис | `utils/wait-for-element.ts:18-21` | вечные зависания в album-actions, ambient-mode, synced-lyrics, music-together, skip-disliked-songs |
| R5 | Вся per-window подготовка привязана к первому окну: `app.once('browser-window-created')`, `ipcMain.handle` и `config.watch` внутри `createMainWindow`/`initHook` | `index.ts:198-263,404,511-513,556` | каскад падений при recreate окна (macOS activate, destroy) |
| R6 | Нет изоляции ошибок: `onPlayerApiReady` — serial `await` без try/catch на плагин | `renderer.ts:317-325` | один падающий плагин убивает всю аудио-цепочку |
| R7 | Function-form `backend`/`renderer` невозможно выгрузить (`stopPlugin` → `false` сразу) | `utils/index.ts:137` | sponsorblock, shortcuts, in-app-menu, api-server и др. — disable не работает |

---

## 2. CRITICAL

| Файл | Проблема | Фикс |
|------|----------|------|
| `plugins/downloader/main/index.ts:60-148` + `lazy-var` | **lazy-var отравляется навсегда**: при reject `Innertube.create`/`ffmpeg.get()` промис `_value` остаётся rejected, blocker висит в `queue` навсегда → все последующие `get()` висят без reject; `ffmpeg.get()` внутри mutex → mutex заблокирован навсегда. Одна сетевая ошибка кирпичит downloader до рестарта | Заменить `lazyVar` на 5-строчный мемоизатор со сбросом на catch |
| `index.ts:404,201-211` | `ipcMain.handle('peard:get-config'/'set-config')` регистрируется в `initHook` при каждом `createMainWindow` → recreate окна = "second handler" throw → окно не создаётся | Вынести регистрацию в one-time scope; окно получать через `BrowserWindow.fromWebContents` |
| `plugins/api-server/backend/main.ts:197` | `serve()` без `'error'` handler → `EADDRINUSE`/невалидный hostname = uncaughtException → падение main-процесса | `server.on('error', ...)`; валидация hostname/port |
| `plugins/auth-proxy-adapter/backend/index.ts:132-167` | Malformed SOCKS-пакет (≥4 байт) → `RangeError` → падение main-процесса. Любой локальный процесс/LAN роняет приложение | Проверки `data.length`, `data[0]===0x05`, unknown ATYP → `0x05 0x08` + `end()` |
| `plugins/do-not-track` | `WithBlocklists`: URL `organization/tb-list` — placeholder → 404 → `SyntaxError` до try/catch → backend падает целиком; `net.fetch` без таймаута | Реальный URL/листы или удалить режим; timeout на fetch |
| `plugins/music-together` | **Нет аутентификации**: любой знающий PeerJS ID управляет плейбеком через публичный cloud `0.peerjs.com`; `SET_INDEX` обходит permission model | Peer auth (shared secret/handshake), protocol version, zod-валидация payload |

---

## 3. HIGH

### Startup / загрузка
- **`await allPlugins()` до `loadURL`** (`index.ts:199,409`, `loader/main.ts:138`) — все ~56 plugin-чанков dynamic-import'ятся и их top-level код исполняется до навигации. Отложить: запустить параллельно в `whenReady`, handlers — с lazy resolve.
- **`fs.readFileSync` ×2 + HTML-parse внутри sync-IPC handler** (`index.ts:779-795`) — оба процесса стоят. Прекомпьют через `fs.promises` в `whenReady`.
- **`isApiLoaded` не выставляется в `listenForApiLoad`** (`renderer.ts:39-48` vs `525-530`) → `onApiLoaded` выполняется дважды: дубли ~25 IPC-хендлеров + `InvalidStateError` на `createMediaElementSource`. Однострочный фикс.
- **Renderer-лоадер последовательный** (`loader/renderer.ts:124-134`, `renderer.ts:317-325`) → `Promise.allSettled`.
- **`electron-store` в preload**: sync read config.json на document-start + весь write-API странице. Отдать слепок конфига через тот же sendSync-ответ.

### Config (детально — отчёт по R2)
- **`video-toggle/index.tsx:203-205`**: `window.mainConfig.plugins.setOptions` пишет через preload-стор → затирает на диске ВСЕ `plugins.*`-изменения main'а (PiP-позиция, savedVolume, sessionKey, authorizedClients). Вызывается на каждый переключатель трек↔видео. → заменить на `ctx.setConfig`.
- **`store.set` пишет в кэш ДО диска** (`store.ts:353-360`) — при throw в `innerStore.set` кэш дивергирует навсегда. Плюс `setPathValue` без `__proto__`-guard (достижимо через `peard:set-config` с невалидированным `name`).
- **`config.watch` копит watcher'ы** (`index.ts:213-262`, `config/index.ts:89-91` — unsubscribe выброшен) — stale `win.webContents.send` → throw на каждую запись после recreate.

### Плагины
- **album-actions** — композиция 5 багов: observer на весь `#browse-page` (`subtree`) → rebuild на любую мутацию → утечка Solid-roots → `stop()` удаляет `.like-menu`, но не wrapper → накопление пустых `#ytmd-album-action-buttons` → `waitForElement`-hang = вечный deadlock. **Главный подозреваемый на sluggish UI.**
- **shortcuts**: смена кейбиндов не применяется и не просит рестарт; disable не отключает (function-form); re-enable → double-fire; `electron-localshortcut` перехватывает ввод в input'ах.
- **in-app-menu**: hot-load выполняется вопреки `restartNeeded` → дубли `ipcMain.handle` → полурабочий TitleBar; `` ` `` съедает ввод; нет клавиатурной навигации; панель не закрывается после клика.
- **api-server**: `0.0.0.0` + CORS `*` + `Allow-Private-Network: true` по умолчанию → любой сайт в браузере получает токен (`/auth` под CORS) и управляет плеером. WS-клиенты не закрываются при disable → зомби-стрим состояния плеера.
- **auth-proxy**: пароль прокси в логах открытым текстом (`backend/index.ts:94-97`, `index.ts:167`); утечка upstream-сокетов; `http://`/`socks5h://` молча трактуются как SOCKS4.
- **music-together**: broadcast echo отправителю → дубли в очереди; `stateInterval` убивается первым `onStop()` → сессии 2+ без SYNC_PROGRESS; утечка `document` click-listener на каждый popup; ping-pong seek'ов между пирами.
- **mpris**: `player.on('open')` → `loadURL` без валидации URI — любой D-Bus клиент навигирует окно. `canGoNext` сломан приоритетом `??` vs `-` (`mpris.ts:216`).
- **song-info**: `data.microformat` без `?.` внутри mutex → unhandled rejection + залипший songInfo; `app.once('browser-window-created')` → handlers шлют в destroyed webContents на macOS-recreate.
- **protocol-команды**: `seekTo`/`setVolume`/`switchRepeat`/`moveSongInQueue`/`removeSongFromQueue`/`setQueueIndex` молча не работают — строковые аргументы URI отбрасываются парсером (`song-controls.ts`).
- **synced-lyrics**: MusixMatch 401 → `reinit()` no-op → бесконечная рекурсия; `retrySearch` без проверки videoId → лирика чужого трека; cache не обновляется.
- **sponsorblock**: race — сегменты предыдущего трека применяются к текущему; function-form backend не выгружается.
- **audio pipeline**: один падающий `onPlayerApiReady` убивает EQ/compressor/visualizer/skip-silences; equalizer подключён **параллельно** dry path → суммация +6dB/клиппинг; `getUserMedia`-стрим (custom-output-device) никогда не останавливается.
- **crossfade**: `firstVideo` не сбрасывается → главное видео на `volume=0` навсегда; `secondsBeforeEnd` без клэмпа → треки <10с скипаются мгновенно; параллельный muted-декод = 2× decode.
- **PiP**: Escape дважды (keyDown+keyUp); `f` не печатается; failed native PiP → окно сжимается в мини-режим вместо fallback.
- **PanelItem** (`in-app-menu`): document `mousemove` leak на каждый hover submenu.
- **captions-selector**: `ref` на Solid-компоненте не присваивается → кнопка не удаляется, дубли при re-enable.

---

## 4. MEDIUM (выборка — полный список в тредах субагентов)

- `preload.ts:88` `sendSync` маршаллинг мульти-МБ строки + `sendSync` экспонирован в contextBridge (security footgun).
- `index.ts:511-513` `render-process-gone` per-window → N диалогов на один краш.
- `index.ts:229-231` `allPluginStubs[id].config` без `?.` — stale plugin key в config.json убивает весь watcher.
- `index.ts:556` `app.once('browser-window-created')` — все per-window setup теряется на 2+ окне.
- `api-server`: `ipcMain.once` без таймаута → HTTP-запросы висят; общий канал ответа → cross-talk при параллельных `/search`; `iteration` без границ → `for(1e9)` DoS рендерера.
- `auth-proxy`: 60s timeout убивает живые TLS-туннели; невалидный ATYP → прокси подключается сам к себе; фрагментация TCP ломает handshake.
- `downloader`: per-chunk IPC-флуд (`downloader-feedback` на каждый ~64KiB + `setProgressBar`); 3-4× копий файла в памяти (chunks→concat→MEMFS→readFile); `ffmpegMutex` сериализует сеть, а не только транскод; `writeFileSync` блокирует main; `content_length=0` → `Infinity%` прогресс; `new URL(playingUrl)` без проверки → TypeError; continuation-loop вне try → потеря собранных items; `sendError` per-song сносит прогресс плейлиста.
- `music-together`: `_update` hook шлёт P2P на каждый кадр скраба; popup DOM подпирается в `document.body` при disable; 4-level spread fake-context на каждый dispatch очереди.
- `ambient-mode`: `pause`/`play` на div — события не всплывают → canvas-интервал ~30Гц крутится всегда; MutationObserver без `attributeFilter` → rebuild на каждую attr-мутацию; `lastVideoSource` не сбрасывается в `stop()` → после re-enable blur не инжектится до смены трека; `waitForElement`-hang.
- `video-toggle`: «audio-only» не останавливает видеодекод; observers без disconnect; `mainConfig` write → R2.
- `album-color-theme`: ~45 `setProperty('important')` на каждый трек; stale-read `transparent-player.opacity` через `mainConfig`; 7 мёртвых полей в `start()`.
- `menu.ts`: полный rebuild + `loadAllMenuPlugins` (O(42) menu(ctx)) на каждый toggle без debounce; `config.set('url')` на каждый трек = sync write всего файла; `inAppMenuActive` кэшируется навсегда; `menuTemplateMap` не очищается.
- `tray.ts`: `setIgnoreDoubleClickEvents(true)` делает `setTrayOnDoubleClick` мёртвым на macOS; callbacks не unregister'ятся; `removeAllListeners('click')` в notifications затирает дефолтное поведение.
- `search` provider: race на `ipcMain.once` — два запроса получают один ответ.
- `css.ts`: module-global `isLoaded`/`cssToInject` на все webContents → инъекция до `loadURL` на recreate → CSS теряется; cross-window binding.
- `peard:get-queue-response`: 0.5-3МБ сериализации на каждый play/pause.
- `do-not-track`: fetch без timeout; ETP степень не реалистична.

## 5. LOW / гигиена

- `index.ts` — floating promises: `loadURL`, `checkForUpdatesAndNotify`, `dialogPromise.then`, `import('electron-debug')`, `injectCSS` — все без `.catch`; `electron-unhandled` глушит в консоль.
- `index.ts:236,240` `ipcMain.emit('plugin:enable'|'plugin:unload')` — мёртвый код, неверная сигнатура.
- `index.ts:818-820` `decodeURIComponent` на argv второго инстанса — URIError = uncaught.
- `menu.ts:372-382` single-instance checkbox захардкожен `checked:true`.
- `menu.ts:496-515` языки — `checkbox` вместо `radio`.
- `menu.ts:528-531` `item.checked` на `type:'normal'` — мёртвый код.
- `tray.ts:78` macOS double-click мёртв (см. MEDIUM).
- `index.ts:63` `mainWindow` uninitialized vs `=== null` check.
- `index.ts:150-166` недостижимый `else if` + auth-proxy молча игнорируется без `options.proxy`.
- `index.ts:672` `whenReady().then(200-строчный init)` без `.catch` — одна ошибка = приложение без окна.
- `index.ts:685-698` `clearTimeout` внутри собственного callback — мёртвый код.
- `shortcuts/menu.ts:60-69` `setConfig(config)` вместо `newConfig` — работает случайно через shared ref.
- `shortcuts/main.ts:17-19` `globalShortcut.register` возврат игнорируется; нет проверки конфликтов global↔local.
- `mpris.ts:66,76-77` захардкожен 'YouTubeMusic' identity в форке Pear.
- `in-app-menu`: `image-path-to-data-url` — мёртвый handler, читает произвольные пути в dataURL; `background-color:red` на скроллбаре (отладка?); z-index панелей < тайтлбара; `startsWith` коллизия `data-level`; `enabled:false` не рендерится.
- `sidebar-context-menu`: `preventDefault` до проверки наличия меню; `popupPositionTarget` на detached anchor; `findHeaderMenu` берёт первый `*HeaderRenderer` в DFS; локально-зависимый split по '–'.
- `navigation`: `render()` dispose игнорируется → дубли кнопок; одноразовый `querySelector('#right-content')`; тултипы не ретранслируются.
- `blur-nav-bar`: `stop()` оставляет пустой adopted stylesheet.
- `downloader`: `playlistMaxItems` объявлен и не читается нигде; `.normalize('NFC')` no-op; дубли itag в types.ts; `(items.length ?? 1)` мёртвый `??`.
- `pear-desktop.ts:23-31` `declare module '*.png'` как `HTMLImageElement` — неверно для `?asset` импортов.
- `config/plugins.ts:45-49` `setOptions` мутирует аргумент вызывающего (`delete options[key]`).
- `store.ts:382` `as unknown as IStore` — ложь о типе.
- Миграции исполняются дважды (main + preload Conf на одном файле) — гонка.
- `>=1.20.0` миграция — no-op `set` идентичной копии.

## 6. Архитектура (god-files)

- `src/index.ts` (1019 строк): CLI-switches + proxy + protocol + i18n + single-instance + window lifecycle + IPC + CSP + updater + dialogs. `mainWindow` — module-global mutable в замыканиях.
- `src/menu.ts` (758): `mainMenuTemplate` — и template builder, и plugin loader (`loadAllMenuPlugins` внутри, re-invoke `menu(ctx)` на каждый refresh).
- `api-server/backend/routes/control.ts` (~870): 33 роута + дублированный 3× блок `ipcMain.once`-promise.
- `music-together/index.ts` (~950): connection lifecycle + event routing + queue mutation + profile scraping + popup UI.
- `downloader/main/index.ts` (888): session + transcode + tagging + playlist + watcher + shared mutable globals.
- `deepmerge(stub.config…)` — 4 идентичных копии (`index.ts` ×2, `loader/main.ts`, `loader/menu.ts`).
- `refreshMenu` vs `ctx.refresh` — две несогласованные реализации.

## 7. Karpathy-фильтр: что чинить, что нет

**Минимальные точечные фиксы (делать первыми, проверяемо):**
1. `waitForElement` → resolve `null` по таймауту. Один файл, снимает hang в 5 плагинах.
2. `isApiLoaded = true` в `listenForApiLoad`. Одна строка, снимает double-init.
3. `server.on('error')` в api-server; length-checks в auth-proxy SOCKS parser.
4. Заменить `lazyVar` на мемоизатор со сбросом.
5. `video-toggle` → `ctx.setConfig` вместо `mainConfig`.
6. `try/catch` per-plugin в `onPlayerApiReady`.
7. `mpris.ts:216` скобки; `player.on('open')` → whitelist домена.
8. `ambient-mode`: `attributeFilter:['player-ui-state']` + слушать `pause/play` на `video`, сброс `lastVideoSource` в stop.
9. `album-actions`: early-guard `.like-menu` до render + `attributeFilter:['aria-pressed']` + удалять `#ytmd-album-action-buttons` в stop.
10. Вынести `ipcMain.handle`/`config.watch`/`render-process-gone`/`browser-window-created` (→`app.on`) из per-window scope.

**Средние по размеру, доказанная ценность:**
- R2: убрать write-API из `mainConfig` (только `get`/`isEnabled` или вообще snapshot), все записи через `peard:set-config`.
- Lifecycle: `ctx.ipc.on` → возвращать unsubscribe; `registerCallback` → то же; loader требует `stop` для non-restartNeeded.
- api-server: дефолт `127.0.0.1`, убрать CORS с `/auth`, убрать PNA; timeout+request-id для `ipcMain.once`-паттерна.
- shortcuts/in-app-menu/sponsorblock/api-server: перевести на object-form с `stop()`.
- Injection: `<script>`/protocol-URL вместо строковой передачи + разбить бандл на bootstrap + post-paint `import()`. **Сначала замерить** — если eval даёт <1с, отложить.
- music-together: `except`-параметр в broadcast; shared-secret auth; cooldown на seek.
- downloader: throttle progress IPC до 1%/%100ms; mutex только на ffmpeg-стадию.

**Сделано в волне 3 (после замера: eval 3.5с > порога 1с):**
- R1 закрыт: `peard://` scheme + `protocol.handle` в `index.ts`, prod-preload инжектит
  `<script src="peard://app/youtube-music.iife.js">` — нет 6.5МБ sync-IPC, нет eval,
  нет busy-wait; V8 code cache работает (`codeCache: true`). sendSync-путь оставлен
  только для dev (vite hot reload). Механизм проверен изолированным прогоном.
- `peard:search` переведён на request-id (map pending + timeout + reject);
  serialization queue удалён. Бонус: protocol-команды `seekTo`/`setVolume`/
  `switchRepeat` починены — строковые аргументы теперь парсятся.
- in-app-menu: backtick больше не съедает ввод, Escape только при открытой панели;
  стрелочная навигация (Up/Down/Right/Left/Enter/Escape); панель закрывается после
  клика; `enabled:false` рендерится disabled; dead `image-path-to-data-url` удалён;
  `data-level` exact-match; z-index панелей выше тайтлбара; убран debug `red scrollbar`.
- menu.ts: coalesced `refreshMenu` (max 1 in-flight + 1 trailing), `menuTemplateMap`
  чистится, языки — `radio`, single-instance checkbox читает `hasSingleInstanceLock()`,
  `inAppMenuActive` вычисляется на каждый build, guard на destroyed window.
- css.ts: re-inject на каждую навигацию (`did-finish-load` flush + immediate).
- song-info: кэш картинок (50), `config.set('url')` только при `resumeOnStart`.
- tray: destroy старого трея при re-setup, guards на destroyed window,
  единственная регистрация song-info callback.
- mpris: whitelist доменов для `OpenUri`, `canGoNext`/`canGoPrevious` edge-cases,
  identity из `APPLICATION_NAME`.
- shortcuts: проверка `globalShortcut.register` + конфликты global↔local.
- navigation/captions-selector: `render()` dispose в `stop()` — нет дублей кнопок.
- sidebar-context-menu: `preventDefault` после проверки меню, anchor isConnected,
  locale-независимый split.
- index.ts: `decodeURIComponent` try/catch, `whenReady().catch` с fatal-диалогом,
  `mainWindow = null` init, no-useless-assignment.
- pear-desktop.ts: `*.png`/`*.jpg` → `string`. store.ts: честный `StoreFacade` вместо
  `as unknown as IStore`.

**Splash-экран (после волны 3):**
- `assets/splash.html` — тёмный сплеш (лого + спиннер, без текста → i18n не нужен).
- `createMainWindow`: `loadFile(splash)` → `loadURL(YTM)`. Окно видно на первой
  отрисовке сплеша (~1.4с) вместо чёрного кадра до конца навигации (~30-40с без VPN).
  Сплеш-документ остаётся на экране до коммита страницы YTM. `backgroundColor`
  окна `#030303` в тон сплешу.

**Отложить / не делать (vanity без данных):**
- Разбиение god-files (`index.ts`, `control.ts`, `music-together/index.ts`) — оправдано только вместе с конкретным багом внутри, не «для чистоты».
- Общий AudioChain-координатор — реальная проблема (parallel-sum EQ), но правильная форма — разобраться в конфликте EQ↔compressor точечно, а не строить абстракцию.
- WorkerFS/streaming в downloader — сначала замерить реальный peak memory на больших файлах.
- Полный IPC-неймспейсинг `plugin:*` — косметика, делать оппортунистически.

**Нельзя чинить «по наитию» — требует runtime-проверки:**
- Реальный размер `dist/renderer/*.js` и вклад eval vs `loadAllRendererPlugins` в ~5s фриз (см. `cdp-profile.mjs` — уже есть заготовка для CDP-профиля).
- `loopStatus`-семантика `@jellybrick/mpris-service` — возможно repeat по MPRIS вообще не работает.
- Поведение `deepmerge(undefined, {})` для плагинов без `config` (blur-nav-bar).
- `lazy-var` poison — подтвердить юнит-тестом `lazy(()=>Promise.reject()).get()` ×2.
- VPN vs приложение: снять `performance.now()` метки вокруг sendSync/eval/loadURL при запуске с/без VPN.

## 8. Метрики до/после

- `performance.now()` вокруг: sendSync→eval (preload), `allPlugins()`, `loadURL`, `dom-ready`, first `#movie_player`.
- `webContents.getProcessMemoryInfo()` после N треков с visualizer/ambient-mode.
- `listenerCount` на `ipcRenderer`/`document` после 10× toggle top-плагинов.
- Файл `config.json` diff после `video-toggle` toggle при изменённых других плагинах.
