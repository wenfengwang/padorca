import type { Item, Session, TurnHead, TurnPage } from '@paddockai/server'
import { botSession } from '../bots/store'
import type { RuntimeContext } from '../context'
import { projectItem, projectTurn, type Projected } from './projection'

// Opaque positions sort within a session. A turn's index anchors that order across independent pages.
const TURN_RANGE = 1_000_000

type Entry = Projected & { position: string; turnId?: string; index?: number }

function compare(a: Entry, b: Entry): number {
  if (a.position !== b.position) {
    return a.position < b.position ? -1 : 1
  }
  return a.row.itemId < b.row.itemId ? -1 : a.row.itemId > b.row.itemId ? 1 : 0
}

// One reader's render window, discarded on resync. Only the SDK can provide another page.
export class Timeline {
  private readonly entries = new Map<string, Entry>()
  private latest = 0
  private head = 0

  private readonly kickoffId?: string

  constructor(
    private readonly ctx: RuntimeContext,
    private readonly nativeId: string,
    session: Session
  ) {
    const home = botSession(ctx, session)
    if (home && home.nativeId === nativeId) {
      this.kickoffId = home.kickoffId
    }
  }

  get sequence(): number {
    return this.head
  }

  load(page: TurnPage, queue: Item[] = []): Projected[] {
    this.entries.clear()
    this.latest = 0
    this.head = 0
    for (const turn of page.turns) {
      this.putTurn(turn)
      for (const item of turn.items) {
        this.putItem(item)
      }
    }
    for (const item of [...page.items, ...queue]) {
      this.putItem(item)
    }
    return this.order()
  }

  update(source: TurnHead | Item): { rows: Projected[]; removedItemIds: string[] } {
    const previous = this.entries.get(source.id)
    const next = 'turnId' in source ? this.putItem(source) : this.putTurn(source)
    const cut = 'turnId' in source ? [] : this.cutTexts(source)
    if (!next && !previous) {
      return { rows: [], removedItemIds: [] }
    }
    if (
      next &&
      previous &&
      previous.position === next.position &&
      previous.turnId === next.turnId &&
      previous.index === next.index
    ) {
      return { rows: [next, ...cut], removedItemIds: [] }
    }
    return {
      rows: [...new Set([...this.order(next), ...cut])],
      removedItemIds: !next && previous ? [previous.row.itemId] : []
    }
  }

  private putTurn(turn: TurnHead): Entry {
    const prior = this.entries.get(turn.id)?.row
    const opener = prior?.body.kind === 'turn' ? prior.body.userItemId : undefined
    const row = projectTurn(turn, prior?.sequence ?? 0, (prior?.revision ?? 0) + 1, opener)
    const entry = { position: turn.position, index: turn.index, row }
    this.entries.set(turn.id, entry)
    this.latest = Math.max(turn.index, this.latest)
    return entry
  }

  // Paddock records no end for a text whose daemon was gone when its turn ended.
  private cutTexts(turn: TurnHead): Entry[] {
    const cut: Entry[] = []
    for (const entry of turn.endedAt ? this.entries.values() : []) {
      const { body, revision } = entry.row
      if (entry.turnId === turn.id && body.kind === 'message' && body.state === 'running') {
        entry.row = { ...entry.row, revision: revision + 1, body: { ...body, state: undefined } }
        cut.push(entry)
      }
    }
    return cut
  }

  private putItem(item: Item): Entry | undefined {
    const prior = this.entries.get(item.id)?.row
    const projected = projectItem(
      this.ctx,
      this.nativeId,
      item,
      prior?.sequence ?? 0,
      (prior?.revision ?? 0) + 1,
      this.kickoffId
    )
    if (!projected) {
      this.entries.delete(item.id)
      return undefined
    }
    const entry = { ...projected, position: item.position, turnId: item.turnId ?? undefined }
    this.entries.set(item.id, entry)
    return entry
  }

  private order(changed?: Entry): Projected[] {
    const rows: Projected[] = []
    const openers = new Map<string, string>()
    const ordered = [...this.entries.values()].sort(compare)
    for (const entry of ordered) {
      if (entry.submission && entry.turnId && !openers.has(entry.turnId)) {
        openers.set(entry.turnId, entry.row.itemId)
      }
    }
    let sequence = 0
    for (const entry of ordered) {
      const index =
        entry.index ?? (entry.turnId ? this.entries.get(entry.turnId)?.index : undefined)
      if (index) {
        sequence = Math.max(sequence, (index - 1) * TURN_RANGE)
      }
      sequence++
      const old = entry.row
      const opener = openers.get(old.itemId)
      if (
        entry !== changed &&
        old.sequence === sequence &&
        !(old.body.kind === 'turn' && old.body.userItemId !== opener)
      ) {
        continue
      }
      const body = old.body.kind === 'turn' ? { ...old.body, userItemId: opener } : old.body
      entry.row = { ...old, sequence, body }
      if (entry.submission) {
        entry.submission = { ...entry.submission, submittedSequence: sequence }
      }
      rows.push(entry)
    }
    this.head = Math.max(this.head, sequence)
    if (changed?.index && this.latest > 20) {
      for (const [id, entry] of this.entries) {
        if (
          entry.row.sequence <= (this.latest - 20) * TURN_RANGE &&
          entry.submission?.dispatchState !== 'pending'
        ) {
          this.entries.delete(id)
        }
      }
    }
    return rows
  }
}
