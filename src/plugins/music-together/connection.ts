import {
  type BaseConnectionErrorType,
  type DataConnection,
  type DataConnectionErrorType,
  Peer,
  type PeerError,
  PeerErrorType,
} from 'peerjs';

import type { Permission, Profile, VideoData } from './types';

export type ConnectionEventMap = {
  CLEAR_QUEUE: null;
  ADD_SONGS: { videoList: VideoData[]; index?: number };
  REMOVE_SONG: { index: number };
  MOVE_SONG: { fromIndex: number; toIndex: number };
  SET_INDEX: { index: number };
  WELCOME: null;
  IDENTIFY: { profile: Profile } | undefined;
  SYNC_PROFILE: { profiles: Record<string, Profile> } | undefined;
  SYNC_QUEUE: { videoList: VideoData[] } | undefined;
  SYNC_PROGRESS:
    | { progress?: number; state?: number; index?: number }
    | undefined;
  PERMISSION: Permission | undefined;
  CONNECTION_CLOSED: null;
};
export type ConnectionEventUnion = {
  [Event in keyof ConnectionEventMap]: {
    type: Event;
    payload: ConnectionEventMap[Event];
    after?: ConnectionEventUnion[];
  };
}[keyof ConnectionEventMap];

type PromiseUtil<T> = {
  promise: Promise<T>;
  resolve: (id: T) => void;
  reject: (err: unknown) => void;
};

export type ConnectionListener = (
  event: ConnectionEventUnion,
  conn: DataConnection | null,
) => void;
export type ConnectionMode = 'host' | 'guest' | 'disconnected';

const RECOVERABLE_PEER_ERRORS = new Set([
  PeerErrorType.Network,
  PeerErrorType.ServerError,
  PeerErrorType.SocketError,
  PeerErrorType.SocketClosed,
]);

export class Connection {
  private peer: Peer;
  private _mode: ConnectionMode = 'disconnected';
  private connections: Record<string, DataConnection> = {};

  private isDestroyed = false;
  private isReconnecting = false;

  private waitOpen: PromiseUtil<string> = {} as PromiseUtil<string>;
  private listeners: ConnectionListener[] = [];
  private connectionListeners: ((connection?: DataConnection) => void)[] = [];
  private approvalHandler?: (conn: DataConnection) => Promise<boolean>;

  constructor() {
    this.peer = new Peer({
      debug: 0,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          {
            urls: [
              'turn:eu-0.turn.peerjs.com:3478',
              'turn:us-0.turn.peerjs.com:3478',
            ],
            username: 'peerjs',
            credential: 'peerjsp',
          },
          {
            urls: 'stun:freestun.net:3478',
          },
          {
            urls: 'turn:freestun.net:3478',
            username: 'free',
            credential: 'free',
          },
        ],
        sdpSemantics: 'unified-plan',
      },
    });

    this.waitOpen.promise = new Promise<string>((resolve, reject) => {
      this.waitOpen.resolve = resolve;
      this.waitOpen.reject = reject;
    });

    this.peer.on('open', (id) => {
      if (this._mode === 'disconnected') this._mode = 'host';
      this.waitOpen.resolve(id);
    });

    this.peer.on('connection', async (conn) => {
      // Only actual hosts accept guests — a stray inbound connection on a
      // guest's Peer must not flip it into host mode
      if (this.approvalHandler) this._mode = 'host';
      try {
        // incoming connections are activated only after the host approves them
        await this.registerConnection(conn, true);
      } catch {
        // ignore
      }
    });

    this.peer.on('disconnected', async () => {
      if (this.isDestroyed) return;
      console.warn('Music Together: lost server connection, reconnecting...');
      await this.reconnectLoop();
    });

    this.peer.on('close', () => this.cleanup());

    this.peer.on('error', async (err) => {
      if (!this.isDestroyed && RECOVERABLE_PEER_ERRORS.has(err.type)) {
        console.warn('Music Together: recoverable peer error', err.type);
        await this.reconnectLoop();
        return;
      }
      if (err.type === 'peer-unavailable') return;
      if (err.type === 'unavailable-id') {
        console.warn(
          'Music Together: id no longer available, staying on existing connections.',
        );
        this.isReconnecting = false;
        return;
      }

      console.error('Music Together: fatal peer error', err);
      this.waitOpen.reject(err);
      this.disconnect();
    });
  }

  /* public */
  async waitForReady() {
    return this.waitOpen.promise;
  }

  async connect(id: string, metadata?: unknown) {
    this._mode = 'guest';
    const conn = this.peer.connect(id, {
      reliable: true,
      metadata,
    });

    const unavailable = new Promise<never>((_, reject) => {
      const onError = (err: PeerError<`${PeerErrorType}`>) => {
        if (err.type === 'peer-unavailable') {
          this.peer.off('error', onError);
          reject(err);
        }
      };
      this.peer.on('error', onError);
      conn.once('open', () => this.peer.off('error', onError));
      conn.once('close', () => this.peer.off('error', onError));
    });

    try {
      await Promise.race([this.registerConnection(conn), unavailable]);
      return conn;
    } catch (err) {
      // A dead session must not leave the UI stuck in guest mode
      this._mode = 'disconnected';
      throw err;
    }
  }

  disconnect() {
    if (this.isDestroyed) return;

    this.isDestroyed = true;
    this.isReconnecting = false;
    this._mode = 'disconnected';

    this.getConnections().forEach((conn) =>
      conn.close({
        flush: true,
      }),
    );

    if (!this.peer.destroyed) this.peer.destroy();
    else this.cleanup();
  }

  /* utils */
  public get id() {
    return this.peer.id;
  }

  public get mode() {
    return this._mode;
  }

  public getConnections() {
    return Object.values(this.connections);
  }

  public async broadcast<Event extends keyof ConnectionEventMap>(
    type: Event,
    payload: ConnectionEventMap[Event],
    after?: ConnectionEventUnion[],
    exclude?: DataConnection | null,
  ) {
    await Promise.all(
      this.getConnections()
        .filter((conn) => conn !== exclude)
        .map(async (conn) => {
          try {
            await (conn.send({ type, payload, after }) ?? Promise.resolve());
          } catch (err) {
            // a single broken connection must not fail the whole broadcast
            console.warn(
              'Music Together: failed to send event',
              type,
              'to',
              conn.peer,
              err,
            );
          }
        }),
    );
  }

  public on(listener: ConnectionListener) {
    if (!this.listeners.includes(listener)) {
      this.listeners.push(listener);
    }
  }

  public onConnections(listener: (connections?: DataConnection) => void) {
    this.connectionListeners.push(listener);
  }

  public onConnectionRequest(
    handler: (conn: DataConnection) => Promise<boolean>,
  ) {
    this.approvalHandler = handler;
  }

  /* privates */
  private async reconnectLoop() {
    if (this.isDestroyed || this.isReconnecting || this.peer.destroyed) return;
    this.isReconnecting = true;

    let attempt = 0;
    while (
      !this.isDestroyed &&
      this.peer.disconnected &&
      !this.peer.destroyed
    ) {
      attempt += 1;
      const factor = 2 ** (attempt - 1);
      const backoff = Math.min(30_000, 1_000 * factor);
      console.warn(`Music Together: reconnect attempt ${attempt}...`);
      try {
        this.peer.reconnect();
      } catch (err) {
        console.error('Music Together: reconnect() threw', err);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, backoff));
    }

    this.isReconnecting = false;
  }

  private cleanup() {
    this._mode = 'disconnected';
    this.connections = {};

    for (const listener of this.listeners) {
      listener({ type: 'CONNECTION_CLOSED', payload: null }, null);
    }
    this.listeners = [];

    this.connectionListeners.forEach((listener) => listener());
    this.connectionListeners = [];
  }

  private async registerConnection(
    conn: DataConnection,
    requireApproval = false,
  ) {
    return new Promise<DataConnection>((resolve, reject) => {
      let welcomeTimer: ReturnType<typeof setTimeout> | undefined;
      let approvalTimer: ReturnType<typeof setTimeout> | undefined;
      const clearTimers = () => {
        clearTimeout(welcomeTimer);
        clearTimeout(approvalTimer);
      };

      conn.on('open', () => {
        let approved = false;
        const buffered: unknown[] = [];

        const handleData = (data: unknown) => {
          if (
            !data ||
            typeof data !== 'object' ||
            !('type' in data) ||
            !('payload' in data) ||
            !data.type
          ) {
            console.warn('Music Together: Invalid data', data);
            return;
          }

          for (const listener of this.listeners) {
            listener(data as ConnectionEventUnion, conn);
          }
        };

        const activate = () => {
          approved = true;
          clearTimers();
          this.connections[conn.connectionId] = conn;
          resolve(conn);
          this.connectionListeners.forEach((listener) => listener(conn));
          for (const data of buffered.splice(0)) {
            handleData(data);
          }
        };

        // events from a not-yet-approved peer are buffered, never processed
        conn.on('data', (data: unknown) => {
          if (!approved) {
            if (
              !requireApproval &&
              data !== null &&
              typeof data === 'object' &&
              (data as { type?: unknown }).type === 'WELCOME'
            ) {
              // The host's admission ack — release the buffer
              activate();
              return;
            }
            buffered.push(data);
            return;
          }
          handleData(data);
        });

        if (requireApproval) {
          // An unanswered prompt must not buffer events forever
          approvalTimer = setTimeout(() => {
            conn.close();
            reject(new Error('Music Together: approval timed out'));
          }, 30_000);

          Promise.resolve(this.approvalHandler?.(conn) ?? false)
            .then((allowed) => {
              clearTimeout(approvalTimer);
              if (allowed && conn.open) {
                activate();
                // Guests buffer every event until this ack — without it
                // they would consider themselves joined before approval
                conn.send({ type: 'WELCOME', payload: null });
              } else {
                conn.close();
                reject(
                  new Error('Music Together: connection rejected by host'),
                );
              }
            })
            .catch((err: unknown) => {
              conn.close();
              reject(err instanceof Error ? err : new Error(String(err)));
            });
        } else {
          // Guest side: hosts with an approval flow ack with WELCOME;
          // older hosts don't — treat a still-open connection as accepted
          // after a grace period so backwards compat isn't broken
          welcomeTimer = setTimeout(() => {
            if (!approved) activate();
          }, 10_000);
        }
      });

      const onClose = (
        err?: PeerError<`${DataConnectionErrorType | BaseConnectionErrorType}`>,
      ) => {
        clearTimers();
        if (conn.open) {
          conn.close();
        }

        const wasRegistered = conn.connectionId in this.connections;
        delete this.connections[conn.connectionId];

        if (err) {
          if (err.type === 'connection-closed' && wasRegistered) {
            // isolate the failure to this connection only
            this.connectionListeners.forEach((listener) => listener(conn));
          }
          reject(err);
        } else if (wasRegistered) {
          this.connectionListeners.forEach((listener) => listener(conn));
        } else {
          reject(
            new Error('Music Together: connection closed before activation'),
          );
        }
      };
      conn.on('error', onClose);
      conn.on('close', onClose);
    });
  }
}
