import * as net from 'node:net';

import is from 'electron-is';
import { SocksClient, type SocksClientOptions } from 'socks';

import * as config from '@/config';
import { createBackend, LoggerPrefix } from '@/utils';

import { type AuthProxyConfig, defaultAuthProxyConfig } from '../config';

import type { BackendType } from './types';
import type { BackendContext } from '@/types/contexts';

// Parsing the upstream authentication SOCK proxy URL
const parseSocksUrl = (socksUrl: string) => {
  // Format: socks5://username:password@your_server_ip:port

  const url = URL.parse(socksUrl);
  if (!url) return null;
  return {
    host: url.hostname,
    port: parseInt(url.port, 10),
    type: url.protocol === 'socks5:' ? 5 : 4,
    username: url.username,
    password: url.password,
  };
};

// Mask credentials before writing the upstream proxy URL to logs
const maskSocksUrl = (socksUrl: string) => {
  const url = URL.parse(socksUrl);
  if (!url) return socksUrl;
  if (url.password) url.password = '****';
  return url.toString();
};

export const backend = createBackend<BackendType, AuthProxyConfig>({
  async start(ctx: BackendContext<AuthProxyConfig>) {
    const pluginConfig = await ctx.getConfig();
    this.startServer(pluginConfig);
    this.oldConfig = pluginConfig;
  },
  stop() {
    this.stopServer();
  },
  onConfigChange(config: AuthProxyConfig) {
    if (
      this.oldConfig?.hostname === config.hostname &&
      this.oldConfig?.port === config.port
    ) {
      this.oldConfig = config;
      return;
    }

    this.oldConfig = config;
    // server.close() is async — rebind only after the port is freed
    this.stopServer(() => this.startServer(config));
  },

  // Custom
  // Start proxy server - SOCKS5
  startServer(serverConfig: AuthProxyConfig) {
    if (this.server) {
      this.stopServer();
    }

    const { port, hostname } = serverConfig;
    // Upstream proxy from system settings
    const upstreamProxyUrl = config.get('options.proxy');
    // Track client connections so stopServer() can tear them down instead
    // of leaving established relays running after the plugin is disabled
    const activeSockets = (this.activeSockets = new Set());
    // Create SOCKS proxy server
    const socksServer = net.createServer((socket) => {
      activeSockets.add(socket);
      socket.once('close', () => activeSockets.delete(socket));

      // Prevent dead sockets from hanging forever — all browser traffic
      // goes through this relay
      socket.setTimeout(60_000, () => socket.destroy());
      socket.setKeepAlive(true, 30_000);

      socket.once('data', (chunk) => {
        try {
          if (Buffer.isBuffer(chunk) && chunk[0] === 0x05) {
            // SOCKS5
            this.handleSocks5(socket, chunk, upstreamProxyUrl);
          } else {
            socket.end();
          }
        } catch (err) {
          // Malformed packet: drop the socket, never the process
          console.error(LoggerPrefix, '[SOCKS] Failed to parse greeting:', err);
          socket.destroy();
        }
      });

      socket.on('error', (err) => {
        console.error(LoggerPrefix, '[SOCKS] Socket error:', err.message);
      });
    });

    // Listen for errors
    socksServer.on('error', (err) => {
      console.error(LoggerPrefix, '[SOCKS Server Error]', err.message);
    });

    // Start server
    socksServer.listen(port, hostname, () => {
      console.log(LoggerPrefix, '===========================================');
      console.log(
        LoggerPrefix,
        `[Auth-Proxy-Adapter] Enable SOCKS proxy at socks5://${hostname}:${port}`,
      );
      console.log(
        LoggerPrefix,
        `[Auth-Proxy-Adapter] Using upstream proxy: ${maskSocksUrl(upstreamProxyUrl)}`,
      );
      console.log(LoggerPrefix, '===========================================');
    });

    this.server = socksServer;
  },

  // Handle SOCKS5 request
  handleSocks5(
    clientSocket: net.Socket,
    chunk: Buffer,
    upstreamProxyUrl: string,
  ) {
    // Greeting must contain VER, NMETHODS and all advertised methods
    if (chunk.length < 2 || chunk.length < 2 + chunk[1]) {
      clientSocket.destroy();
      return;
    }

    // Handshake phase
    const numMethods = chunk[1];
    const methods = chunk.subarray(2, 2 + numMethods);

    // Check if client supports no authentication method (0x00)
    if (methods.includes(0x00)) {
      // Reply to client, choose no authentication method
      clientSocket.write(Buffer.from([0x05, 0x00]));

      const processRequest = (data: Buffer) => {
        try {
          this.processSocks5Request(clientSocket, data, upstreamProxyUrl);
        } catch (err) {
          // Malformed request: drop the socket, never the process
          console.error(LoggerPrefix, '[SOCKS5] Failed to parse request:', err);
          clientSocket.destroy();
        }
      };

      // The request may have arrived in the same TCP segment as the
      // greeting (pipelining) — consume the remainder instead of waiting
      // for a 'data' event that will never fire
      const remainder = chunk.subarray(2 + numMethods);
      if (remainder.length > 0) {
        processRequest(remainder);
        return;
      }

      // Wait for client's connection request
      clientSocket.once('data', (data) => {
        if (!Buffer.isBuffer(data)) return;
        processRequest(data);
      });
    } else {
      // Authentication methods not supported by the client
      clientSocket.write(Buffer.from([0x05, 0xff]));
      clientSocket.end();
    }
  },

  // Handle SOCKS5 connection request
  processSocks5Request(
    clientSocket: net.Socket,
    data: Buffer,
    upstreamProxyUrl: string,
  ) {
    // Request layout: VER CMD RSV ATYP DST.ADDR DST.PORT — at least 6 bytes
    if (data.length < 6 || data[0] !== 0x05) {
      clientSocket.destroy();
      return;
    }

    // Parse target address and port
    let targetHost: string | undefined;
    let targetPort: number | undefined;
    const cmd = data[1]; // Command: 0x01=CONNECT, 0x02=BIND, 0x03=UDP
    const atyp = data[3]; // Address type: 0x01=IPv4, 0x03=Domain, 0x04=IPv6

    if (cmd !== 0x01) {
      // Currently only support CONNECT command
      clientSocket.write(
        Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
      );
      clientSocket.end();
      return;
    }

    if (atyp === 0x01) {
      // IPv4: 4 octets + 2 bytes port
      if (data.length < 10) {
        clientSocket.destroy();
        return;
      }
      targetHost = `${data[4]}.${data[5]}.${data[6]}.${data[7]}`;
      targetPort = data.readUInt16BE(8);
    } else if (atyp === 0x03) {
      // Domain: 1 byte length + hostname + 2 bytes port
      const hostLen = data[4];
      if (data.length < 5 + hostLen + 2) {
        clientSocket.destroy();
        return;
      }
      targetHost = data.subarray(5, 5 + hostLen).toString();
      targetPort = data.readUInt16BE(5 + hostLen);
    } else if (atyp === 0x04) {
      // IPv6: 16 octets + 2 bytes port
      if (data.length < 22) {
        clientSocket.destroy();
        return;
      }
      const ipv6Buffer = data.subarray(4, 20);
      targetHost = Array.from(new Array(8), (_, i) =>
        ipv6Buffer.readUInt16BE(i * 2).toString(16),
      ).join(':');
      targetPort = data.readUInt16BE(20);
    } else {
      // Address type not supported
      clientSocket.write(
        Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
      );
      clientSocket.end();
      return;
    }
    if (is.dev()) {
      console.debug(
        LoggerPrefix,
        `[SOCKS5] Request to connect to ${targetHost}:${targetPort}`,
      );
    }

    const socksProxy = parseSocksUrl(upstreamProxyUrl);

    if (!socksProxy) {
      // Failed to parse proxy URL
      clientSocket.write(
        Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
      );
      clientSocket.end();
      return;
    }

    const options: SocksClientOptions = {
      proxy: {
        host: socksProxy.host,
        port: socksProxy.port,
        type: socksProxy.type as 4 | 5,
        userId: socksProxy.username,
        password: socksProxy.password,
      },
      command: 'connect',
      destination: {
        host: targetHost || defaultAuthProxyConfig.hostname,
        port: targetPort || defaultAuthProxyConfig.port,
      },
    };
    SocksClient.createConnection(options)
      .then((info) => {
        const { socket: proxySocket } = info;

        if (clientSocket.destroyed) {
          // Client went away while the upstream connection was being set up
          proxySocket.destroy();
          return;
        }

        // Connection successful, send success response to client
        const responseBuffer = Buffer.from([
          0x05, // VER: SOCKS5
          0x00, // REP: Success
          0x00, // RSV: Reserved field
          0x01, // ATYP: IPv4
          0,
          0,
          0,
          0, // BND.ADDR: 0.0.0.0 (Bound address, usually not important)
          0,
          0, // BND.PORT: 0 (Bound port, usually not important)
        ]);
        clientSocket.write(responseBuffer);

        // Establish bidirectional data stream
        proxySocket.pipe(clientSocket);
        clientSocket.pipe(proxySocket);

        // Tear down the peer socket whenever either side goes away so
        // neither connection is left half-open (timeout, abort, FIN)
        clientSocket.on('close', () => proxySocket.destroy());
        proxySocket.on('close', () => clientSocket.destroy());

        proxySocket.on('error', (error) => {
          console.error(LoggerPrefix, '[SOCKS5] Proxy socket error:', error);
          if (clientSocket.writable) clientSocket.end();
        });

        clientSocket.on('error', () => {
          // Already logged by the connection-level 'error' handler
          if (proxySocket.writable) proxySocket.end();
        });
      })
      .catch((error) => {
        // Log only the message: SocksClientError carries the options object
        // which contains the upstream proxy credentials
        console.error(
          LoggerPrefix,
          '[SOCKS5] Connection error:',
          error instanceof Error ? error.message : error,
        );
        // Send failure response to client
        if (!clientSocket.destroyed) {
          clientSocket.write(
            Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
          );
          clientSocket.end();
        }
      });
  },

  // Stop proxy server
  stopServer(onClosed?: () => void) {
    if (this.server) {
      this.server.close(() => onClosed?.());
      this.server = undefined;
    } else {
      onClosed?.();
    }

    // Destroy still-open client connections; their 'close' handlers take
    // care of the linked upstream sockets
    this.activeSockets?.forEach((socket) => socket.destroy());
    this.activeSockets?.clear();
    this.activeSockets = undefined;
  },
});
