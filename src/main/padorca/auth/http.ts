import type { IncomingMessage, ServerResponse } from 'node:http'
import { PaddockError } from '@paddockai/server'
import { RequestError, signedOut, unavailable } from './oauth'

export const invalid = () => new RequestError(400, 'bad_request', 'Invalid request.')

export function publicError(error: unknown): RequestError {
  if (error instanceof RequestError) {
    return error
  }
  if (PaddockError.is(error)) {
    if (error.status === 401) {
      return signedOut()
    }
    if ([400, 403, 404, 409, 422, 429].includes(error.status)) {
      return new RequestError(error.status, 'paddock_refused', 'Paddock refused the request.')
    }
  }
  return unavailable()
}

export function requestUrl(req: IncomingMessage, origin: URL, upgrade = false) {
  const source = req.headers.origin
  if (
    req.headersDistinct.host?.length !== 1 ||
    req.headers.host?.toLowerCase() !== origin.host ||
    ((upgrade || req.method === 'POST' || source !== undefined) && source !== origin.origin)
  ) {
    throw new RequestError(403, 'forbidden_origin', 'Use the Padorca origin.')
  }
  if (
    req.headers.authorization !== undefined ||
    !req.url?.startsWith('/') ||
    req.url.startsWith('//') ||
    req.url.includes('\\')
  ) {
    throw invalid()
  }
  const url = URL.parse(req.url, origin)
  if (!url || url.origin !== origin.origin || url.hash) {
    throw invalid()
  }
  if (
    url.pathname.startsWith('/api/') &&
    req.headers['sec-fetch-site'] &&
    req.headers['sec-fetch-site'] !== 'same-origin'
  ) {
    throw new RequestError(403, 'forbidden_origin', 'Use the Padorca origin.')
  }
  return url
}

export async function readBody(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    throw invalid()
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > 4096) {
      req.resume()
      throw new RequestError(413, 'too_large', 'Request body is too large.')
    }
    chunks.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw invalid()
  }
}

export function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}
