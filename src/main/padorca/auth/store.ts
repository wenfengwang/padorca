import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { isUint8Array } from 'node:util/types'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Config } from './config'
import { signedOut, type Grant, type Tokens } from './oauth'

type Login = { state: string; verifier: string }
type Account = { userId: string; tokens: Tokens; grant: Grant | null }
type Contents = { login: Login; account: Account }
type Kind = keyof Contents

const contents: { [K in Kind]: z.ZodType<Contents[K]> } = {
  login: lazyZodSchema(() => z.object({ state: z.string(), verifier: z.string() })),
  account: lazyZodSchema(() =>
    z.object({
      userId: z.string(),
      tokens: z.object({ access: z.string(), refresh: z.string(), expiresAt: z.number() }),
      grant: z.object({ id: z.string(), projectId: z.string() }).nullable()
    })
  )
}

export const randomId = () => randomBytes(32).toString('base64url')
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

export function createSealer(config: Config) {
  const scope = [
    config.publicUrl.origin,
    config.issuer,
    config.clientId,
    config.cloud,
    config.paddock
  ]
  return (kind: string, ...binding: (string | number)[]) => {
    const aad = Buffer.from(JSON.stringify([...scope, kind, ...binding]))
    return {
      seal(value: unknown) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', config.key, iv)
        cipher.setAAD(aad)
        return Buffer.concat([
          iv,
          cipher.update(JSON.stringify(value)),
          cipher.final(),
          cipher.getAuthTag()
        ])
      },
      open(data: unknown): unknown {
        if (!isUint8Array(data)) {
          throw new Error('Invalid sealed data')
        }
        const decipher = createDecipheriv('aes-256-gcm', config.key, data.subarray(0, 12))
        decipher.setAAD(aad)
        decipher.setAuthTag(data.subarray(-16))
        const text = Buffer.concat([
          decipher.update(data.subarray(12, -16)),
          decipher.final()
        ]).toString()
        return JSON.parse(text)
      }
    }
  }
}

export function createStore(db: DatabaseSync, config: Config) {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_auth (
    digest TEXT PRIMARY KEY, expires INTEGER NOT NULL, sealed BLOB NOT NULL
  ) STRICT`)
  const secure = config.publicUrl.protocol === 'https:'
  const name = (kind: Kind) => `${secure ? '__Host-' : ''}padorca_${kind}`
  const sealer = createSealer(config)

  function cookie(res: ServerResponse, kind: Kind, token: string, age: number) {
    res.appendHeader(
      'Set-Cookie',
      `${name(kind)}=${token}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
    )
  }

  function key(req: IncomingMessage, kind: Kind): string {
    const prefix = `${name(kind)}=`
    const values = req.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(prefix))
    const value = values?.length === 1 ? values[0].slice(prefix.length) : ''
    return /^[\w-]{43}$/.test(value) ? digest(value) : ''
  }

  function issue<K extends Kind>(res: ServerResponse, kind: K, value: Contents[K], age: number) {
    const token = randomId()
    const id = digest(token)
    const expires = Date.now() + age * 1000
    db.prepare('DELETE FROM padorca_auth WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT INTO padorca_auth VALUES (?, ?, ?)').run(
      id,
      expires,
      sealer(kind, id, expires).seal(value)
    )
    cookie(res, kind, token, age)
  }

  function read<K extends Kind>(kind: K, id: string) {
    const row = db
      .prepare('SELECT expires, sealed FROM padorca_auth WHERE digest = ? AND expires > ?')
      .get(id, Date.now())
    if (!row) {
      throw signedOut()
    }
    const expires = Number(row.expires)
    try {
      const data = sealer(kind, id, expires).open(row.sealed)
      return { expires, value: contents[kind].parse(data) }
    } catch {
      throw signedOut()
    }
  }

  function renew(id: string, tokens: Tokens) {
    const { value, expires } = read('account', id)
    const data = sealer('account', id, expires).seal({ ...value, tokens })
    if (
      !db
        .prepare('UPDATE padorca_auth SET sealed = ? WHERE digest = ? AND expires > ?')
        .run(data, id, Date.now()).changes
    ) {
      throw signedOut()
    }
  }

  function revoke(id: string) {
    db.prepare('DELETE FROM padorca_auth WHERE digest = ?').run(id)
  }

  return {
    key,
    issue,
    read,
    renew,
    revoke,
    clear: (res: ServerResponse, kind: Kind) => cookie(res, kind, '', 0)
  }
}
