import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  createEmptyHardwareCapabilities,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type HardwareCapabilities,
  type QueueJob,
} from './shared/types';

const PORT = Number(process.env.PORT ?? 43120);
const HOST = process.env.HOST ?? '127.0.0.1';

let settings: AppSettings = {
  ...DEFAULT_APP_SETTINGS,
  advancedOptions: { ...DEFAULT_APP_SETTINGS.advancedOptions },
};
const capabilities: HardwareCapabilities = createEmptyHardwareCapabilities();
const jobs: QueueJob[] = [];
const sseClients = new Set<ServerResponse>();

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const { pathname } = url;
  const method = req.method ?? 'GET';

  try {
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, version: '1.0.0' });
      return;
    }

    if (method === 'GET' && pathname === '/api/capabilities') {
      sendJson(res, 200, capabilities);
      return;
    }

    if (method === 'POST' && pathname === '/api/capabilities/redetect') {
      sendJson(res, 200, capabilities);
      return;
    }

    if (method === 'GET' && pathname === '/api/jobs') {
      sendJson(res, 200, jobs);
      return;
    }

    if (method === 'GET' && pathname === '/api/settings') {
      sendJson(res, 200, settings);
      return;
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const patch = (await readJsonBody(req)) as Partial<AppSettings>;
      settings = {
        ...settings,
        ...patch,
        advancedOptions: {
          ...settings.advancedOptions,
          ...(patch.advancedOptions ?? {}),
        },
      };
      sendJson(res, 200, settings);
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[under20MB] HTTP/SSE bridge listening on http://${HOST}:${PORT}`);
});
