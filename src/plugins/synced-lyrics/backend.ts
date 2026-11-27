import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

import { net } from 'electron';

import { createBackend } from '@/utils';

const handlers = {
  // Note: This will only be used for Forbidden headers, e.g. User-Agent, Authority, Cookie, etc.
  // See: https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header
  async fetch(
    url: string,
    init: RequestInit & { pearBinaryResponse?: boolean },
  ): Promise<[number, string, Record<string, string>]> {
    const res = await net.fetch(url, init);
    const body = init.pearBinaryResponse
      ? Buffer.from(await res.arrayBuffer()).toString('base64')
      : await res.text();
    return [res.status, body, Object.fromEntries(res.headers.entries())];
  },

  // Crypto primitives for providers with encrypted APIs (e.g. NetEase EAPI).
  // Kept in the main process because WebCrypto supports neither AES-ECB nor MD5.
  async crypto(
    op:
      | { type: 'aes-128-ecb-encrypt'; key: string; data: string }
      | { type: 'aes-128-ecb-decrypt'; key: string; dataBase64: string }
      | { type: 'md5'; data: string },
  ): Promise<string> {
    switch (op.type) {
      case 'aes-128-ecb-encrypt': {
        const cipher = createCipheriv('aes-128-ecb', Buffer.from(op.key), null);
        return Buffer.concat([
          cipher.update(op.data, 'utf8'),
          cipher.final(),
        ]).toString('hex');
      }
      case 'aes-128-ecb-decrypt': {
        const decipher = createDecipheriv(
          'aes-128-ecb',
          Buffer.from(op.key),
          null,
        );
        return Buffer.concat([
          decipher.update(Buffer.from(op.dataBase64, 'base64')),
          decipher.final(),
        ]).toString('utf8');
      }
      case 'md5':
        return createHash('md5').update(op.data, 'utf8').digest('hex');
    }
  },
};

export const backend = createBackend({
  start(ctx) {
    ctx.ipc.handle('synced-lyrics:fetch', (url: string, init: RequestInit) =>
      handlers.fetch(url, init),
    );
    ctx.ipc.handle(
      'synced-lyrics:crypto',
      (op: Parameters<typeof handlers.crypto>[0]) => handlers.crypto(op),
    );
  },
  stop(ctx) {
    ctx.ipc.removeHandler('synced-lyrics:fetch');
    ctx.ipc.removeHandler('synced-lyrics:crypto');
  },
});
