import type { BunFile } from 'bun';
import { resolve, sep } from 'node:path';

process.env.NODE_ENV ??= 'production';

const errorHeaders = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

/** Serve a resolved static asset from dist/client, including single-byte ranges for media. */
function staticFileResponse(request: Request, file: BunFile, cacheControl: string) {
  const size = file.size;
  const headers = new Headers({
    'Content-Type': file.type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(size),
  });
  const range =
    request.method === 'GET' && !request.headers.has('if-range')
      ? request.headers.get('range')
      : null;
  if (!range) return new Response(request.method === 'HEAD' ? null : file, { headers });
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  let start = NaN;
  let end = NaN;
  if (match && (match[1] || match[2])) {
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last)) {
      if (!match[1] && last > 0) {
        start = Math.max(0, size - last);
        end = size - 1;
      } else if (match[1]) {
        start = first;
        end = match[2] ? Math.min(last, size - 1) : size - 1;
      }
    }
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start > end ||
    start >= size
  ) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(file.slice(start, end + 1), { status: 206, headers });
}

const staticRoot = resolve(import.meta.dir, 'dist/client');
const entryPath = resolve(import.meta.dir, 'dist/server/server.js');
const { default: app } = (await import(entryPath)) as {
  default: { fetch(request: Request): Promise<Response> };
};

const server = Bun.serve({
  development: false,
  idleTimeout: 60,
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3000),
  async fetch(request) {
    const url = new URL(request.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Invalid path', { status: 400, headers: errorHeaders });
    }
    if (path.includes('\0')) {
      return new Response('Invalid path', { status: 400, headers: errorHeaders });
    }
    const filePath = resolve(staticRoot, `.${path}`);
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      filePath.startsWith(staticRoot + sep)
    ) {
      const file = Bun.file(filePath);
      if (await file.exists()) {
        return staticFileResponse(
          request,
          file,
          path.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=300',
        );
      }
    }
    const response = await app.fetch(request);
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    return response;
  },
  error() {
    return new Response('Internal server error', { status: 500, headers: errorHeaders });
  },
});

console.log(`napplet.soy stateless web server listening on ${server.url}`);
