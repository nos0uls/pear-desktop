import type { AuthProxyConfig } from '../config';
import type { Server } from 'http';
import type { Server as NodeServer, Socket as NodeSocket } from 'node:net';

export type BackendType = {
  server?: Server | NodeServer;
  activeSockets?: Set<NodeSocket>;
  oldConfig?: AuthProxyConfig;
  startServer: (serverConfig: AuthProxyConfig) => void;
  stopServer: (onClosed?: () => void) => void;
  handleSocks5: (
    clientSocket: NodeSocket,
    chunk: Buffer,
    upstreamProxyUrl: string,
  ) => void;
  processSocks5Request: (
    clientSocket: NodeSocket,
    data: Buffer,
    upstreamProxyUrl: string,
  ) => void;
};
