import type { DatabaseSync } from 'node:sqlite'
import type { RuntimeContext } from '../context'
import { scope } from './sandbox'

export function initRootUsage(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_root_usage (
    scope TEXT PRIMARY KEY, reason TEXT NOT NULL CHECK(reason IN ('session','explicit'))
  )`)
}

export function setRootUsage(ctx: RuntimeContext, reason: 'session' | 'explicit' | null): boolean {
  const owner = scope(ctx)
  if (reason === null) {
    return Boolean(
      ctx.db.prepare("DELETE FROM padorca_root_usage WHERE scope=? AND reason='session'").run(owner)
        .changes
    )
  }
  return Boolean(
    ctx.db
      .prepare(`INSERT INTO padorca_root_usage(scope,reason) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET reason='explicit' WHERE reason='session' AND excluded.reason='explicit'`)
      .run(owner, reason).changes
  )
}

// The agent's workspace is not another project when it only contains other checkouts.
export function visibleRepos<T extends { cwd: string; kind: string }>(
  ctx: RuntimeContext,
  repos: T[]
): T[] {
  if (
    repos.length <= 1 ||
    ctx.db.prepare('SELECT 1 FROM padorca_root_usage WHERE scope=?').get(scope(ctx))
  ) {
    return repos
  }
  return repos.filter((repo) => repo.cwd !== '.' || repo.kind !== 'folder')
}
