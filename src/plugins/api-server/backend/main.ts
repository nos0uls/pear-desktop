import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

import { serve, upgradeWebSocket } from '@hono/node-server';
import { swaggerUI } from '@hono/swagger-ui';
import { OpenAPIHono as Hono } from '@hono/zod-openapi';
import { dialog } from 'electron';
import { cors } from 'hono/cors';
import { jwt } from 'hono/jwt';
import { WebSocketServer } from 'ws';

import { APPLICATION_NAME } from '@/i18n';
import { registerCallback } from '@/providers/song-info';
import { createBackend, LoggerPrefix } from '@/utils';

import { API_VERSION } from './api-version';
import { registerAuth, registerControl, registerWebsocket } from './routes';
import { JWTPayloadSchema } from './scheme';

import { type APIServerConfig, AuthStrategy } from '../config';

import type { BackendType } from './types';
import type {
  LikeType,
  RepeatMode,
  VolumeState,
} from '@/types/datahost-get-state';
import type { MiddlewareHandler } from 'hono';

// Hostnames that only accept connections from the local machine
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// Origins that are served from the local machine itself
const LOOPBACK_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/;

export const backend = createBackend<BackendType, APIServerConfig>({
  async start(ctx) {
    const config = await ctx.getConfig();
    this.cachedConfig = config;

    this.init(ctx);
    this.unregisterSongInfo = registerCallback((songInfo) => {
      this.songInfo = songInfo;
    });

    ctx.ipc.on('peard:player-api-loaded', () => {
      ctx.ipc.send('peard:setup-seeked-listener');
      ctx.ipc.send('peard:setup-time-changed-listener');
      ctx.ipc.send('peard:setup-repeat-changed-listener');
      ctx.ipc.send('peard:setup-like-changed-listener');
      ctx.ipc.send('peard:setup-volume-changed-listener');
      ctx.ipc.send('peard:setup-shuffle-changed-listener');
    });

    ctx.ipc.on(
      'peard:repeat-changed',
      (mode: RepeatMode) => (this.currentRepeatMode = mode),
    );

    ctx.ipc.on(
      'peard:volume-changed',
      (newVolumeState: VolumeState) => (this.volumeState = newVolumeState),
    );

    this.run(config);
    this.oldConfig = config;
  },
  stop() {
    this.unregisterSongInfo?.();
    this.unregisterSongInfo = undefined;
    this.cleanupWebsocket?.();
    this.cleanupWebsocket = undefined;
    this.end();
  },
  onConfigChange(config) {
    this.cachedConfig = config;
    const old = this.oldConfig;
    if (
      old?.hostname === config.hostname &&
      old?.port === config.port &&
      old?.useHttps === config.useHttps &&
      old?.certPath === config.certPath &&
      old?.keyPath === config.keyPath
    ) {
      this.oldConfig = config;
      return;
    }

    this.oldConfig = config;
    // server.close() is async — rebind only after the port is actually freed,
    // otherwise the new listen() races it into EADDRINUSE
    this.end(() => this.run(config));
  },

  // Custom
  init(backendCtx) {
    this.app = new Hono();

    // Config is cached on the backend object and refreshed in
    // onConfigChange — awaiting getConfig() per request would re-merge
    // plugin defaults with the store on every API call
    const getCachedConfig = async () =>
      this.cachedConfig ?? (await backendCtx.getConfig());

    // Permissive CORS and Private Network Access are only needed by
    // companion apps when the server is explicitly bound to a non-loopback
    // address. On a loopback bind, requests carrying a foreign Origin are
    // rejected so arbitrary websites cannot drive the player.
    this.app.use('*', async (ctx, next) => {
      const config = await getCachedConfig();
      if (!LOOPBACK_HOSTS.has(config.hostname)) {
        // for web remote control
        ctx.header('Access-Control-Allow-Private-Network', 'true');
        return await next();
      }

      const origin = ctx.req.header('origin');
      if (origin && !LOOPBACK_ORIGIN.test(origin)) {
        ctx.status(403);
        return ctx.body('Forbidden');
      }

      return await next();
    });

    this.app.use(
      '*',
      cors({
        origin: async (requestOrigin) => {
          const config = await getCachedConfig();
          if (!LOOPBACK_HOSTS.has(config.hostname)) return '*';
          return LOOPBACK_ORIGIN.test(requestOrigin) ? requestOrigin : null;
        },
      }),
    );

    // middlewares
    const jwtGuard: MiddlewareHandler = async (ctx, next) => {
      if (ctx.req.path.endsWith(`${API_VERSION}/ws`)) {
        return await next();
      }

      const config = await getCachedConfig();

      if (config.authStrategy !== AuthStrategy.NONE) {
        return await jwt({
          secret: config.secret,
          alg: 'HS256',
        })(ctx, next);
      }
      return await next();
    };
    this.app.use('/api/*', jwtGuard);
    this.app.use('/api/*', async (ctx, next) => {
      if (ctx.req.path.endsWith(`${API_VERSION}/ws`)) {
        return await next();
      }

      const result = await JWTPayloadSchema.spa(await ctx.get('jwtPayload'));
      const config = await getCachedConfig();

      const isAuthorized =
        config.authStrategy === AuthStrategy.NONE ||
        (result.success && config.authorizedClients.includes(result.data.id));
      if (!isAuthorized) {
        ctx.status(401);
        return ctx.body('Unauthorized');
      }

      return await next();
    });

    // routes
    registerControl(
      this.app,
      backendCtx,
      () => this.songInfo,
      () => this.currentRepeatMode,
      () =>
        backendCtx.window.webContents.executeJavaScript(
          'document.querySelector("#like-button-renderer")?.likeStatus',
        ) as Promise<LikeType>,
      () => this.volumeState,
    );
    registerAuth(this.app, backendCtx);
    this.cleanupWebsocket = registerWebsocket(
      this.app,
      backendCtx,
      upgradeWebSocket,
    );

    // swagger
    this.app.openAPIRegistry.registerComponent(
      'securitySchemes',
      'bearerAuth',
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    );
    this.app.doc('/doc', {
      openapi: '3.1.0',
      info: {
        version: '1.0.0',
        title: `${APPLICATION_NAME} API Server`,
        description:
          'Note: You need to get an access token using the `/auth/{id}` endpoint first to call any API endpoints under `/api`.',
      },
      security: [
        {
          bearerAuth: [],
        },
      ],
    });

    this.app.get('/swagger', swaggerUI({ url: '/doc' }));
  },
  run(config) {
    if (!this.app) return;

    try {
      const wss = new WebSocketServer({ noServer: true });
      this.wss = wss;
      const serveOptions =
        config.useHttps && config.certPath && config.keyPath
          ? {
              fetch: this.app.fetch.bind(this.app),
              port: config.port,
              hostname: config.hostname,
              createServer: createHttpsServer,
              serverOptions: {
                key: readFileSync(config.keyPath),
                cert: readFileSync(config.certPath),
              },
              websocket: { server: wss },
            }
          : {
              fetch: this.app.fetch.bind(this.app),
              port: config.port,
              hostname: config.hostname,
              createServer: createHttpServer,
              websocket: { server: wss },
            };

      this.server = serve(serveOptions);
      this.server.on('error', (err: Error) => {
        const { code } = err as NodeJS.ErrnoException;
        const message =
          code === 'EADDRINUSE'
            ? `Failed to bind ${config.hostname}:${config.port} - address already in use`
            : err.message;
        console.error(LoggerPrefix, '[API Server]', message);
        dialog.showErrorBox(`${APPLICATION_NAME} API Server`, message);
      });
    } catch (err) {
      console.error(LoggerPrefix, '[API Server]', err);
      dialog.showErrorBox(
        `${APPLICATION_NAME} API Server`,
        err instanceof Error ? err.message : String(err),
      );
    }
  },
  end(onClosed?: () => void) {
    // Upgraded WebSocket connections are not tracked by server.close();
    // terminate them so clients stop receiving a dead server's state
    this.wss?.clients.forEach((client) => client.terminate());
    this.wss?.close();
    this.wss = undefined;

    const server = this.server;
    if (server) {
      // Force-close lingering keep-alive connections so the port is freed
      if ('closeAllConnections' in server) {
        server.closeAllConnections();
      }
      server.close(() => onClosed?.());
      this.server = undefined;
    } else {
      onClosed?.();
    }
  },
});
