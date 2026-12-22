import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { Identity } from './index'
import { isAgentId, providers, type Hosts } from './agents'
import { grantBody, RequestError, subjectPattern } from './oauth'

const identity = lazyZodSchema(() =>
  z.strictObject({
    userId: z.string().regex(subjectPattern),
    projectId: grantBody.shape.projectId
  })
)
const target = lazyZodSchema(() => identity.extend({ agentId: z.string().refine(isAgentId) }))
const name = lazyZodSchema(() => z.string().trim().min(1).max(64))
const create = lazyZodSchema(() =>
  identity.extend({
    name,
    requestId: z.uuid(),
    sandboxProvider: z.string().min(1).max(128).optional()
  })
)
const rename = lazyZodSchema(() => target.extend({ name }))
const confirm = lazyZodSchema(() => target.extend({ confirm: z.literal(true) }))
const pairing = lazyZodSchema(() =>
  z.union([target, identity.extend({ initial: z.literal(true) })])
)

function input<T extends z.output<typeof identity>>(
  user: Identity,
  schema: z.ZodType<T>,
  body: unknown
): T {
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new RequestError(400, 'bad_request', 'Invalid request.')
  }
  if (user.userId !== parsed.data.userId || user.projectId !== parsed.data.projectId) {
    throw new RequestError(403, 'account_changed', 'The signed-in account or project changed.')
  }
  return parsed.data
}

export function pairingRequest(user: Identity, body: unknown) {
  const data = input(user, pairing, body)
  return 'agentId' in data ? data.agentId : undefined
}

export function hostRoutes(hosts: Hosts, onDelete: (user: Identity, id: string) => void) {
  const routes = new Map<
    string,
    (user: Identity, body: unknown, signal: AbortSignal) => Promise<unknown>
  >([
    ['GET /api/account', (user, _, signal) => hosts.account(user, signal)],
    [
      'GET /api/sandbox-providers',
      async (user, _, signal) => ({ data: await providers(user, signal) })
    ],
    [
      'POST /api/agents',
      (user, body, signal) => hosts.create(user, input(user, create, body), signal)
    ],
    [
      'POST /api/agents/rename',
      (user, body, signal) => {
        const { agentId, name } = input(user, rename, body)
        return hosts.change(user, agentId, { name }, signal)
      }
    ],
    [
      'POST /api/agents/rebuild',
      (user, body, signal) =>
        hosts.change(user, input(user, confirm, body).agentId, 'rebuild', signal)
    ],
    [
      'POST /api/agents/delete',
      async (user, body, signal) => {
        const { agentId } = input(user, confirm, body)
        const result = await hosts.change(user, agentId, 'delete', signal)
        onDelete(user, agentId)
        return result
      }
    ]
  ])
  return routes
}
