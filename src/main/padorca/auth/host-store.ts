import type { DatabaseSync } from 'node:sqlite'
import type { Config } from './config'
import type { Identity } from './index'

export function hostStore(db: DatabaseSync, config: Config) {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_hosts (
    owner TEXT NOT NULL, agent_id TEXT PRIMARY KEY, provider TEXT, request_id TEXT NOT NULL,
    requested_name TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('pending','ready','deleted')),
    UNIQUE(owner,request_id)
  ) STRICT`)
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='padorca_initial_hosts'")
      .get()
  ) {
    db.exec(`INSERT INTO padorca_hosts(owner,agent_id,provider,request_id,requested_name,phase)
      SELECT owner,agent_id,provider,'initial','Orca Server',CASE ready WHEN 1 THEN 'ready' ELSE 'pending' END
      FROM padorca_initial_hosts WHERE 1 ON CONFLICT(agent_id) DO NOTHING`)
  }
  const ownerOf = (user: Pick<Identity, 'userId' | 'projectId'>) =>
    JSON.stringify([config.issuer, user.userId, user.projectId])
  const preview = config.hostBinding
  if (preview) {
    db.prepare(`INSERT INTO padorca_hosts VALUES (?,?,NULL,'preview','','ready')
      ON CONFLICT(agent_id) DO NOTHING`).run(ownerOf(preview), preview.agentId)
  }
  const read = db.prepare('SELECT * FROM padorca_hosts WHERE owner=? AND agent_id=?')
  const byRequest = db.prepare('SELECT * FROM padorca_hosts WHERE owner=? AND request_id=?')
  const history = db.prepare('SELECT 1 FROM padorca_hosts WHERE owner=? LIMIT 1')
  const reserve = db.prepare(`INSERT INTO padorca_hosts VALUES (?,?,?,?,?,'pending')`)
  const confirm = db.prepare(
    `UPDATE padorca_hosts SET phase='ready' WHERE owner=? AND agent_id=? AND phase='pending'`
  )
  const forget = db.prepare(`UPDATE padorca_hosts SET phase='deleted' WHERE owner=? AND agent_id=?`)
  function binding(user: Identity, id: string) {
    const row = read.get(ownerOf(user), id)
    if (!row || row.phase === 'deleted') {
      return null
    }
    if ((row.request_id === 'preview' || preview?.agentId === id) && user.boundAgentId !== id) {
      return null
    }
    return row
  }

  return { ownerOf, binding, history, byRequest, reserve, confirm, forget }
}
