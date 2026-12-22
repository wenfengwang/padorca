import { open, realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { contentType } from 'mime-types'
import { RequestError } from './oauth'

const notFound = () => new RequestError(404, 'not_found', 'Not found.')

export function webHeaders(publicUrl: URL) {
  const wsOrigin = `${publicUrl.protocol === 'https:' ? 'wss' : 'ws'}://${publicUrl.host}`
  const csp = [
    "default-src 'self'",
    `connect-src 'self' blob: ${wsOrigin}`,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    "script-src 'self' 'wasm-unsafe-eval'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'"
  ].join('; ')
  return new Headers({
    'Content-Security-Policy': csp,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store'
  })
}

async function asset(web: string, path: string) {
  const relative = path === '/' ? 'web-index.html' : decodeURIComponent(path.slice(1))
  if (relative !== 'web-index.html' && !/^(assets|cmaps|standard_fonts|wasm)\//.test(relative)) {
    throw notFound()
  }
  if (
    relative.includes('\0') ||
    relative.split('/').some((part) => !part || part.startsWith('.') || /[\\:]/.test(part))
  ) {
    throw notFound()
  }
  const target = resolve(await realpath(web), relative)
  if ((await realpath(target)) !== target) {
    throw notFound()
  }
  return { file: await open(target, 'r'), relative }
}

export async function serveWeb(
  web: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse
) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw notFound()
  }
  const { file, relative } = await asset(web, path).catch(() => {
    throw notFound()
  })
  try {
    const info = await file.stat()
    if (!info.isFile()) {
      throw notFound()
    }
    res.setHeader('Content-Type', contentType(basename(relative)) || 'application/octet-stream')
    res.setHeader('Content-Length', info.size)
    if (req.method === 'HEAD') {
      res.end()
    } else {
      await pipeline(file.createReadStream(), res)
    }
  } finally {
    await file.close()
  }
}
