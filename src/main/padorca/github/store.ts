import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Identity } from '../auth'
import type { Config } from '../auth/config'
import { createSealer } from '../auth/store'
import type { GitHubConfig } from './config'

const account = lazyZodSchema(() =>
  z.object({
    grant: z.string(),
    id: z.number(),
    login: z.string(),
    tokens: z.object({ access: z.string(), refresh: z.string(), expires: z.number() }),
    disconnecting: z.boolean(),
    lease: z
      .object({
        installationId: z.number(),
        repositoryId: z.number(),
        write: z.boolean(),
        token: z.string(),
        expires: z.number(),
        active: z.boolean()
      })
      .nullable()
  })
)

export type Account = z.infer<typeof account>

export function createStore(db: DatabaseSync, config: Config, app: GitHubConfig) {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_github (
    agent_id TEXT PRIMARY KEY, sealed BLOB NOT NULL
  ) STRICT`)
  const read = db.prepare('SELECT sealed FROM padorca_github WHERE agent_id = ?')
  const remove = db.prepare('DELETE FROM padorca_github WHERE agent_id = ?')
  const write = db.prepare(`INSERT INTO padorca_github VALUES (?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET sealed = excluded.sealed`)
  const seal = createSealer(config)
  const pending = new Map<string, Promise<void>>()
  const deleted = new Set<string>()

  // Serialize token rotation, host writes and disconnects across every tab on this server.
  async function run<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    const result = (pending.get(agentId) ?? Promise.resolve()).then(operation)
    const done = result.then(
      () => {},
      () => {}
    )
    pending.set(agentId, done)
    try {
      return await result
    } finally {
      if (pending.get(agentId) === done) {
        pending.delete(agentId)
      }
    }
  }

  function forHost(user: Identity, agentId: string) {
    const sealer = seal('github', app.appId, app.clientId, user.userId, user.projectId, agentId)
    return {
      read() {
        const row = read.get(agentId)
        return row ? account.parse(sealer.open(row.sealed)) : null
      },
      save(value: Account) {
        if (deleted.has(agentId)) {
          throw new Error('Host deleted.')
        }
        write.run(agentId, sealer.seal(value))
      },
      forget() {
        const queue = pending.get(agentId)
        if (queue) {
          deleted.add(agentId)
          void queue.then(() => deleted.delete(agentId))
        }
        remove.run(agentId)
      },
      remove() {
        remove.run(agentId)
      }
    }
  }

  return { run, forHost }
}
