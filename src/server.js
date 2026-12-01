// The web process (design v2 §2): an HTTP server with Node's built-in http module.
// Routes so far:
//   POST /webhooks/salesforce   inbound webhook (subtask 4)
// The portal save API is added in subtask 5.

import http from 'node:http';
import { handleWebhook } from './inbound/webhookHandler.js';
import { SIGNATURE_HEADER } from './inbound/signature.js';

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * @param {{ db: import('./db/index.js').Db, webhookSecret: string, logger?: Pick<Console, 'error'> }} options
 */
export function createWebServer({ db, webhookSecret, logger = console }) {
  if (!webhookSecret) throw new Error('webhookSecret is required');

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/webhooks/salesforce') return send(res, 404, { error: 'Not found' });
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' }, { allow: 'POST' });

      const rawBody = await readBody(req, MAX_BODY_BYTES);
      if (rawBody === null) return send(res, 413, { error: 'Body too large' });

      const { status, body } = await handleWebhook(
        db,
        { rawBody, signature: req.headers[SIGNATURE_HEADER] },
        { secret: webhookSecret, logger },
      );
      send(res, status, body);
    } catch (error) {
      logger.error('request failed:', error);
      if (!res.headersSent) send(res, 500, { error: 'Internal error' });
    }
  });
}

/**
 * Start listening. Port 0 picks a free port (used by tests).
 * @param {Parameters<typeof createWebServer>[0] & { port?: number }} options
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startWebServer({ port = 0, ...options }) {
  const server = createWebServer(options);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/**
 * Read the raw body as text (the signature is over these exact bytes).
 * Returns null if it is larger than the limit.
 * @param {http.IncomingMessage} req
 * @param {number} limit
 */
async function readBody(req, limit) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Keep reading (so the client gets our 413 cleanly) but stop storing.
    if (size <= limit) chunks.push(chunk);
  }
  return size > limit ? null : Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {object} body
 * @param {Record<string, string>} [headers]
 */
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
