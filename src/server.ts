import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { CompressionQueue } from './engine/queue';
import type {
  AppSettings,
  BatchState,
  CompressionOptions,
  HardwareCapabilities,
  ProgressEvent,
  QueueJob,
} from './shared/types';

const PORT = Number(process.env.PORT ?? 43120);
const HOST = process.env.HOST ?? '127.0.0.1';
const UPLOAD_DIR = join(tmpdir(), 'under20mb-uploads');

const queue = new CompressionQueue({ autoDetect: true });
const sseClients = new Set<ServerResponse>();

function broadcastSse(eventName: string, payload: unknown): void {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

queue.on('job-update', (job: QueueJob) => broadcastSse('job-update', job));
queue.on('progress', (event: ProgressEvent) => broadcastSse('progress', event));
queue.on('batch-state', (state: BatchState) => broadcastSse('batch-state', state));
queue.on('capabilities', (caps: HardwareCapabilities) => broadcastSse('capabilities', caps));

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-File-Name',
  });
  res.end(JSON.stringify(body));
}

async function readRawBody(req: IncomingMessage, maxBytes = 250 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Upload exceeded maximum allowed size (${Math.round(maxBytes / 1_000_000)} MB)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const raw = (await readRawBody(req, 32 * 1024 * 1024)).toString('utf8').trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sanitizeFileName(name: string): string {
  const base = basename(name || 'upload.bin');
  return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'upload.bin';
}

function parseMultipartFile(body: Buffer, contentType: string): { fileName: string; data: Buffer } | null {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) return null;
  const boundary = `--${(boundaryMatch[1] ?? boundaryMatch[2]).trim()}`;
  const headerSep = Buffer.from('\r\n\r\n');
  const boundaryBuf = Buffer.from(boundary);

  let pos = body.indexOf(boundaryBuf);
  while (pos !== -1) {
    const partStart = pos + boundaryBuf.length;
    if (body.subarray(partStart, partStart + 2).toString('ascii') === '--') break;
    const nextPos = body.indexOf(boundaryBuf, partStart);
    if (nextPos === -1) break;
    const part = body.subarray(partStart + 2, nextPos - 2);
    const sepIdx = part.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headers = part.subarray(0, sepIdx).toString('utf8');
      const fileMatch = headers.match(/filename="([^"]+)"/i);
      if (fileMatch?.[1]) {
        const data = part.subarray(sepIdx + headerSep.length);
        return { fileName: sanitizeFileName(fileMatch[1]), data };
      }
    }
    pos = nextPos;
  }
  return null;
}

function openWithOs(targetPath: string, reveal = false): void {
  if (!targetPath) return;
  try {
    if (process.platform === 'win32') {
      const args = reveal ? [`/select,${targetPath}`] : [targetPath];
      spawn(reveal ? 'explorer' : 'cmd', reveal ? args : ['/c', 'start', '', targetPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', reveal ? ['-R', targetPath] : [targetPath], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    } else {
      spawn('xdg-open', [reveal ? targetPath : targetPath], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
  } catch {
    // Non-fatal in browser dev mode
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-File-Name',
    });
    res.end();
    return;
  }

  try {
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, version: '1.0.0' });
      return;
    }

    if (method === 'GET' && pathname === '/api/capabilities') {
      sendJson(res, 200, await queue.getCapabilities());
      return;
    }

    if (method === 'POST' && pathname === '/api/capabilities/redetect') {
      sendJson(res, 200, await queue.redetectHardware());
      return;
    }

    if (method === 'GET' && pathname === '/api/settings') {
      sendJson(res, 200, await queue.getSettings());
      return;
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const patch = await readJsonBody<Partial<AppSettings>>(req);
      sendJson(res, 200, await queue.saveSettings(patch));
      return;
    }

    if (method === 'GET' && pathname === '/api/jobs') {
      sendJson(res, 200, queue.getJobs());
      return;
    }

    if (method === 'POST' && pathname === '/api/jobs/enqueue') {
      const body = await readJsonBody<{ paths?: string[]; options?: Partial<CompressionOptions> }>(req);
      const jobs = await queue.enqueueFiles(Array.isArray(body.paths) ? body.paths : [], body.options);
      sendJson(res, 200, jobs);
      return;
    }

    if (method === 'POST' && (pathname === '/api/jobs/start' || pathname === '/api/start')) {
      const body = await readJsonBody<{ jobIds?: string[]; options?: Partial<CompressionOptions> }>(req);
      void queue.startCompression(body.jobIds, body.options);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && (pathname === '/api/jobs/cancel' || pathname === '/api/cancel')) {
      queue.cancelAll();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/jobs/clear-done') {
      queue.clearDone();
      sendJson(res, 200, { ok: true });
      return;
    }

    const jobActionMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/(cancel|retry|download)$/);
    if (jobActionMatch) {
      const jobId = decodeURIComponent(jobActionMatch[1]);
      const action = jobActionMatch[2];
      if (method === 'POST' && action === 'cancel') {
        queue.cancelJob(jobId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && action === 'retry') {
        const body = await readJsonBody<{ overrides?: Partial<CompressionOptions> }>(req);
        const updated = await queue.retryJob(jobId, body.overrides);
        sendJson(res, updated ? 200 : 404, updated ?? { error: 'Job not found' });
        return;
      }
      if (method === 'GET' && action === 'download') {
        const job = queue.getJob(jobId);
        if (!job?.outputPath) {
          sendJson(res, 404, { error: 'Output file not found' });
          return;
        }
        const info = await stat(job.outputPath);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(info.size),
          'Content-Disposition': `attachment; filename="${sanitizeFileName(basename(job.outputPath))}"`,
        });
        createReadStream(job.outputPath).pipe(res);
        return;
      }
    }

    const deleteJobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (deleteJobMatch && method === 'DELETE') {
      queue.removeJob(decodeURIComponent(deleteJobMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/files/inspect') {
      const body = await readJsonBody<{ paths?: string[] }>(req);
      sendJson(res, 200, await queue.inspectFiles(Array.isArray(body.paths) ? body.paths : []));
      return;
    }

    if (method === 'POST' && pathname === '/api/files/open') {
      const body = await readJsonBody<{ filePath?: string }>(req);
      if (body.filePath) openWithOs(body.filePath, false);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/files/reveal') {
      const body = await readJsonBody<{ filePath?: string }>(req);
      if (body.filePath) openWithOs(body.filePath, true);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/files/open-folder') {
      const body = await readJsonBody<{ folderPath?: string }>(req);
      if (body.folderPath) openWithOs(body.folderPath, false);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/files/upload') {
      await mkdir(UPLOAD_DIR, { recursive: true });
      const contentType = String(req.headers['content-type'] ?? '');
      let fileName = sanitizeFileName(
        String(req.headers['x-file-name'] ?? url.searchParams.get('name') ?? 'upload.bin'),
      );
      let fileData: Buffer;

      if (contentType.includes('application/json')) {
        const body = await readJsonBody<{ name?: string; dataBase64?: string }>(req);
        if (!body.dataBase64) {
          sendJson(res, 400, { error: 'Missing dataBase64 field' });
          return;
        }
        fileName = sanitizeFileName(body.name ?? fileName);
        fileData = Buffer.from(body.dataBase64, 'base64');
      } else if (contentType.includes('multipart/form-data')) {
        const raw = await readRawBody(req);
        const parsed = parseMultipartFile(raw, contentType);
        if (!parsed) {
          sendJson(res, 400, { error: 'Invalid multipart upload' });
          return;
        }
        fileName = parsed.fileName;
        fileData = parsed.data;
      } else {
        fileData = await readRawBody(req);
      }

      const savePath = join(UPLOAD_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${fileName}`);
      await writeFile(savePath, fileData);
      sendJson(res, 200, { path: savePath, fileName, sizeBytes: fileData.byteLength });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(': connected\n\n');
      res.write(`event: batch-state\ndata: ${JSON.stringify(queue.getBatchState())}\n\n`);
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
