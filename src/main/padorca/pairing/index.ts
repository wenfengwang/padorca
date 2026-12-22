import type { DatabaseSync } from 'node:sqlite'
import nacl from 'tweetnacl'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { PAIRING_OFFER_VERSION } from '../../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import { encodePairingOffer } from '../../../shared/remote-runtime/pairing/pairing'
import type { E2EEChannelOptions } from '../../runtime/rpc/mobile/e2ee/e2ee-channel'
import type { E2EEAuthenticatedDevice } from '../../runtime/rpc/server/mobile-e2ee-authenticated-device'
import { mintTokenDevice } from '../../runtime/rpc/server/pairing/device-credential'
import { findPrincipalDevice, findTokenDevice } from '../../runtime/rpc/server/pairing/device-entry'
import { normalizeLoadedDeviceRow } from '../../runtime/rpc/server/pairing/device-registry-row-validation'
import { toAuthenticatedDevice } from '../../runtime/rpc/server/pairing/device-principal'
import { withDeviceSighting } from '../../runtime/rpc/server/pairing/device-sighting'
import {
  hashPairingToken,
  stripPlaintextTokensForDisk
} from '../../runtime/rpc/server/pairing/device-token-hash'
import type { Identity } from '../auth'
import { assertAgent, createInitialHosts, isAgentId } from '../auth/agents'
import type { Config } from '../auth/config'
import { grantBody, RequestError, subjectPattern } from '../auth/oauth'
import { createSealer } from '../auth/store'

export type RuntimePairing = Pick<
  E2EEChannelOptions,
  'serverSecretKey' | 'resolveAuthenticatedDevice' | 'resolveAuthenticatedDeviceKey'
> & { assertPaired(): void }

const pairingInput = lazyZodSchema(() =>
  z.union([
    z.strictObject({ agentId: z.string().refine(isAgentId) }),
    z.strictObject({
      initial: z.literal(true),
      userId: z.string().regex(subjectPattern),
      projectId: grantBody.shape.projectId
    })
  ])
)
const OFFER_TTL_MS = 10 * 60_000
const unpaired = () => new RequestError(403, 'unpaired', 'Runtime pairing required.')
export const runtimePath = (agentId: string) =>
  `/api/runtime?agentId=${encodeURIComponent(agentId)}`

export function createPairings(db: DatabaseSync, config: Config) {
  db.exec(`CREATE TABLE IF NOT EXISTS padorca_pairing_hosts (
    id TEXT PRIMARY KEY, sealed BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS padorca_pairing_devices (
    digest TEXT PRIMARY KEY, grant_key TEXT NOT NULL, agent_id TEXT NOT NULL,
    expires INTEGER, sealed BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS padorca_pairing_owner ON padorca_pairing_devices (grant_key, agent_id)`)
  const initialHost = createInitialHosts(db, config)
  const sealer = createSealer(config)
  const readHost = db.prepare('SELECT sealed FROM padorca_pairing_hosts WHERE id = ?')
  const readDevice = db.prepare(`SELECT sealed FROM padorca_pairing_devices
    WHERE digest = ? AND grant_key = ? AND agent_id = ? AND (expires IS NULL OR expires > ?)`)

  function hostKey(user: Identity, agentId: string, create: boolean) {
    const id = JSON.stringify([config.issuer, user.projectId, agentId])
    const storage = sealer('pairing-host', id)
    let row = readHost.get(id)
    if (!row && create) {
      const pair = nacl.box.keyPair()
      const sealed = storage.seal(Buffer.from(pair.secretKey).toString('base64'))
      const inserted = db
        .prepare('INSERT INTO padorca_pairing_hosts VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
        .run(id, sealed)
      if (inserted.changes) {
        return pair
      }
      row = readHost.get(id)
    }
    if (!row) {
      throw unpaired()
    }
    const secret = storage.open(row.sealed)
    if (typeof secret !== 'string') {
      throw unpaired()
    }
    return nacl.box.keyPair.fromSecretKey(Buffer.from(secret, 'base64'))
  }

  async function issue(user: Identity, body: unknown, signal: AbortSignal) {
    const input = pairingInput.safeParse(body)
    if (!input.success) {
      throw new RequestError(400, 'bad_request', 'Invalid request.')
    }
    if ('agentId' in input.data) {
      await assertAgent(user, input.data.agentId, signal)
      signal.throwIfAborted()
      return offer(user, input.data.agentId)
    }
    if (user.userId !== input.data.userId || user.projectId !== input.data.projectId) {
      throw new RequestError(403, 'account_changed', 'The signed-in account or project changed.')
    }
    const agentId = await initialHost(user, signal)
    signal.throwIfAborted()
    user.assertLive()
    return { ...offer(user, agentId), agentId }
  }

  function offer(user: Identity, agentId: string) {
    const { publicKey } = hostKey(user, agentId, true)
    const device = mintTokenDevice('Web browser', 'runtime', 'network', [], {
      offerTtlMs: OFFER_TTL_MS
    })
    const endpoint = new URL(runtimePath(agentId), config.publicUrl)
    endpoint.protocol = config.publicUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    const pairingUrl = encodePairingOffer({
      v: PAIRING_OFFER_VERSION,
      endpoint: endpoint.href,
      deviceToken: device.token,
      pairedDeviceId: device.deviceId,
      publicKeyB64: Buffer.from(publicKey).toString('base64'),
      scope: device.scope
    })
    const digest = hashPairingToken(device.token)
    const storage = sealer('pairing-device', user.grantKey, agentId, digest)
    db.prepare('DELETE FROM padorca_pairing_devices WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT INTO padorca_pairing_devices VALUES (?, ?, ?, ?, ?)').run(
      digest,
      user.grantKey,
      agentId,
      device.offerExpiresAt!,
      storage.seal(stripPlaintextTokensForDisk(device))
    )
    return { pairingUrl }
  }

  function connection(user: Identity, agentId: string): RuntimePairing {
    const { grantKey } = user
    const available = db.prepare(`SELECT 1 FROM padorca_pairing_devices
      WHERE grant_key = ? AND agent_id = ? AND (expires IS NULL OR expires > ?) LIMIT 1`)
    if (!available.get(grantKey, agentId, Date.now())) {
      throw unpaired()
    }
    const { secretKey } = hostKey(user, agentId, false)
    let attempted = false
    let principal: E2EEAuthenticatedDevice | null = null

    function read(digest: string) {
      const row = readDevice.get(digest, grantKey, agentId, Date.now())
      if (!row) {
        return null
      }
      const storage = sealer('pairing-device', grantKey, agentId, digest)
      const device = normalizeLoadedDeviceRow(storage.open(row.sealed))
      return device ? { device, storage } : null
    }

    return {
      serverSecretKey: secretKey,
      resolveAuthenticatedDevice(token) {
        if (attempted) {
          return null
        }
        attempted = true
        try {
          user.assertLive()
          const digest = hashPairingToken(token)
          const row = read(digest)
          if (!row) {
            return null
          }
          const device = findTokenDevice([row.device], token)
          if (!device) {
            return null
          }
          if (device.lastSeenAt === 0) {
            const seen = stripPlaintextTokensForDisk(withDeviceSighting(device, Date.now()))
            const updated = db
              .prepare(`UPDATE padorca_pairing_devices SET expires = NULL, sealed = ?
                WHERE digest = ? AND grant_key = ? AND agent_id = ?`)
              .run(row.storage.seal(seen), digest, grantKey, agentId)
            if (!updated.changes) {
              return null
            }
          }
          principal = toAuthenticatedDevice(device, token)
          return principal
        } catch {
          return null
        }
      },
      assertPaired() {
        if (!principal?.deviceToken) {
          throw unpaired()
        }
        user.assertLive()
        const row = read(hashPairingToken(principal.deviceToken))
        if (!row || !findPrincipalDevice([row.device], principal)) {
          throw unpaired()
        }
      }
    }
  }

  function revokeGrant(grantKey: string) {
    db.prepare('DELETE FROM padorca_pairing_devices WHERE grant_key = ?').run(grantKey)
  }

  return { issue, connection, revokeGrant }
}
