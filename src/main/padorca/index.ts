import { resolve } from 'node:path'
import { readConfig } from './auth/config'
import { openDatabase } from './auth/database'
import { initBootstrap, serveRuntime } from './runtime'
import { createPadorcaServer } from './server'
import { initSessions } from './sessions'
import { initWorkspace } from './workspace'

const config = readConfig(process.env)
const web = resolve(import.meta.dirname, '../web')
const db = await openDatabase(config.dbPath, web)
initBootstrap(db)
initSessions(db)
initWorkspace(db)
const server = createPadorcaServer(config, db, web, serveRuntime)
server.listen(config.port, config.host, () =>
  console.log(`Padorca listening on port ${config.port}`)
)
