import type { LocoPacket } from './protocol/types'

// Fence entry-bound media against membership changes on the captured session.
// A quiet room needs no historical join/leave event. Every new event changes
// its receipt; eviction or an ambiguous packet retires all captured receipts.
export class MembershipPushEvidence {
  private session: object | undefined
  private gap = 0
  private rooms = new Map<string, object>()

  observe(session: object, packet: LocoPacket, exact: (value: unknown) => string | null): void {
    if (session !== this.session) {
      this.gap++
      this.rooms.clear()
      this.session = session
    }
    if (!['NEWMEM', 'DELMEM', 'LEFT'].includes(packet.method)) return
    const log = packet.body.chatLog as Record<string, unknown> | undefined
    const ids = [packet.body.chatId, log?.chatId].filter(value => value != null)
    const room = ids.length ? exact(ids[0]) : null
    if (!room || ids.some(id => exact(id) !== room)) {
      this.gap++
      this.rooms.clear()
      return
    }
    if (packet.method === 'LEFT') {
      this.rooms.delete(room)
      this.gap++
      return
    }
    this.retire(session, room)
  }

  // A negative same-room observation retires prior receipts on that session only.
  retire(session: object, room: string): void {
    if (session !== this.session) return
    this.rooms.delete(room)
    this.rooms.set(room, {})
    if (this.rooms.size > 1024) {
      this.gap++
      this.rooms.delete(this.rooms.keys().next().value!)
    }
  }

  capture(session: object, room: string) {
    if (session !== this.session) {
      this.gap++
      this.rooms.clear()
      this.session = session
    }
    const original = this.rooms.get(room)
    const gap = this.gap
    const unchanged = () => this.session === session && this.gap === gap && this.rooms.get(room) === original
    return { unchanged }
  }
}
