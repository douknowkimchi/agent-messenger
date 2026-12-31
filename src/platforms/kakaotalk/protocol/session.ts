import { Binary, Long } from 'bson'

import type { LoginObservation } from '../connect-trace'
import { KAKAO_MESSAGE_TYPE, type KakaoDeviceType } from '../types'
import {
  BOOKING_HOST,
  BOOKING_PORT,
  CHECKIN_HOST,
  CHECKIN_PORT,
  COUNTRY_ISO,
  DTYPE,
  LANG,
  MCCMNC,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  getLocoDeviceConfig,
} from './config'
import { DEFAULT_SEND_TIMEOUT_MS, LocoConnection } from './connection'
import { validateLoginListResponse } from './login-response'
import type { BookingResponse, CheckinResponse, LoginListResponse, LocoPacket, SyncState } from './types'

// LOCO opcode string emitted on the wire for typing indicator pulses.
// Reverse-engineered from KakaoTalk 25.x — see `LocoSession.sendTyping` docs.
export const TYPING_ACTION_METHOD = 'ACTION'

// Builds the BSON body the official KakaoTalk client emits for the typing
// indicator subtype of the `ACTION` opcode. Exported so protocol tests can lock
// the exact field shape.
export function buildTypingActionBody(chatId: Long, linkId?: Long): Record<string, unknown> {
  const body: Record<string, unknown> = { chatId, type: 1 }
  // Must omit the field entirely (not `null`) for normal chats — the official
  // client only populates linkId for OpenChat rooms, and sending null here
  // would change server routing.
  if (linkId !== undefined) body.linkId = linkId
  return body
}

// The one-and-only delegation from `LocoSession.sendTyping` to a `sendPacket`
// implementation. Extracting this makes the wire boundary directly testable
// with a fake connection object — no `LocoSession` instantiation required,
// which side-steps the `mock.module('./session', …)` set up by `client.test.ts`.
// `LocoSession.sendTyping` is a 2-line delegation to this helper, so any test
// that pins this function's behaviour also pins the class method's contract.
export async function sendTypingPacket(
  connection: { sendPacket: (method: string, body: Record<string, unknown>) => Promise<LocoPacket> },
  chatId: Long,
  linkId?: Long,
): Promise<LocoPacket> {
  return connection.sendPacket(TYPING_ACTION_METHOD, buildTypingActionBody(chatId, linkId))
}

// CREATE for one normal 1:1 chat. The current Android donor treats status 0
// as newly created and -310 as an existing room; both responses carry chatId.
// This helper only owns the exact wire packet. Retry policy belongs to the
// public client method, which deliberately dispatches it at most once.
export const CREATE_DIRECT_CHAT_METHOD = 'CREATE'

export function buildCreateDirectChatBody(peerId: Long): Record<string, unknown> {
  return { memberIds: [peerId] }
}

export async function sendCreateDirectChatPacket(
  connection: { sendPacket: (method: string, body: Record<string, unknown>) => Promise<LocoPacket> },
  peerId: Long,
): Promise<LocoPacket> {
  return connection.sendPacket(CREATE_DIRECT_CHAT_METHOD, buildCreateDirectChatBody(peerId))
}

// JOINLINK into one open link with the profile the account joins with.
// Wire shape from node-kakao 8512e469 (MIT, storycraft)
// TalkOpenChannelSession.joinChannel and OpenLinkProfile.serializeLinkProfile:
// `{ li, ref: 'EW:', ptp }` plus `pli` for an open profile (ptp 16); the main
// profile is `{ ptp: 1 }`; a proven nickname resource uses ptp 2, nn, pp.
// No upload or passcode token is built here. This helper only owns the packet; the
// public client method dispatches it at most once.
export const JOIN_OPEN_LINK_METHOD = 'JOINLINK'

export type OpenJoinProfileWire = { ptp: 1 } | { ptp: 16; pli: Long } | { ptp: 2; nn: string; pp: string }

export function buildJoinOpenLinkBody(linkId: Long, profile: OpenJoinProfileWire, token?: string): Record<string, unknown> {
  return { li: linkId, ref: 'EW:', ...profile, ...(token === undefined ? {} : { tk: token }) }
}

// A passcode link (node-kakao 8512e469 TalkOpenChannelSession.joinChannel):
// CHECKJOIN { li, pc } answers the token JOINLINK then carries as tk.
export const OPEN_LINK_PASSCODE_METHOD = 'CHECKJOIN'

// Read-only open link lookups. Wire shapes from node-kakao 8512e469 (MIT,
// storycraft) TalkOpenLinkSession.getJoinInfo `{ lu, ref: 'EW' }` (the link a
// shared invite URL names) and getLatestLinkList `{ ltk }` (the links this
// account owns; ltk 0 asks for all of them). Neither joins or changes a link.
export const OPEN_LINK_JOIN_INFO_METHOD = 'JOININFO'
export const OPEN_LINK_SYNC_METHOD = 'SYNCLINK'

export class LocoSession {
  private connection: LocoConnection | null = null
  private pingGap = 0
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pushHandler: ((packet: LocoPacket) => void) | null = null
  private closeHandler: (() => void) | null = null
  private deviceType: KakaoDeviceType = 'tablet'

  async login(
    oauthToken: string,
    userId: string,
    deviceUuid: string,
    syncState?: SyncState,
    deviceType?: KakaoDeviceType,
    observation?: LoginObservation,
  ): Promise<LoginListResponse> {
    this.deviceType = deviceType ?? 'tablet'
    const deviceConfig = getLocoDeviceConfig(this.deviceType)

    const { host, port } = await this.bookAndCheckin(userId, deviceConfig, observation)

    observation?.enter('session_connect')
    this.connection = new LocoConnection()
    await this.connection.connectSecure(host, port)

    if (this.pushHandler) {
      this.connection.onPush(this.pushHandler)
    }
    if (this.closeHandler) {
      this.connection.onClose(this.closeHandler)
    }

    observation?.enter('login_prepare')
    const chatIds = syncState?.chatIds.map((id) => new Long(id.low, id.high)) ?? []
    const maxIds = syncState?.maxIds.map((id) => new Long(id.low, id.high)) ?? []
    const lastTokenId = syncState ? new Long(syncState.lastTokenId.low, syncState.lastTokenId.high) : Long.fromNumber(0)
    const lbk = syncState?.lbk ?? 0

    try {
      observation?.enter('loginlist_request')
      const response = await this.connection.sendPacket('LOGINLIST', {
        appVer: deviceConfig.appVersion,
        prtVer: PROTOCOL_VERSION,
        os: deviceConfig.os,
        lang: LANG,
        dtype: DTYPE,
        duuid: deviceUuid,
        oauthToken,
        ntype: 0,
        MCCMNC: MCCMNC,
        revision: syncState?.revision ?? 0,
        chatIds,
        maxIds,
        lastTokenId,
        lbk,
        rp: new Binary(Buffer.from([0x00, 0x00, 0xff, 0xff, 0x00, 0x00])),
        bg: false,
      }, observation && (failure => observation.transportFailure('LOGINLIST', failure)))

      observation?.receive('LOGINLIST', response)
      const loginResult = validateLoginListResponse(response)
      this.startPing()
      return loginResult
    } catch (error) {
      observation?.fail(error)
      try {
        this.connection.close()
        this.connection = null
      } catch {
        // Keep the first login error; the owning client still tries to close the session.
      }
      throw error
    }
  }

  private async bookAndCheckin(
    userId: string,
    deviceConfig: { os: string; appVersion: string; useSub: boolean },
    observation?: LoginObservation,
  ): Promise<{ host: string; port: number }> {
    observation?.enter('booking_connect')
    const bookingConn = new LocoConnection()
    await bookingConn.connectTls(BOOKING_HOST, BOOKING_PORT)

    observation?.enter('getconf_request')
    const bookingResponse = await bookingConn.sendPacket('GETCONF', {
      os: deviceConfig.os,
      model: '',
    }, observation && (failure => observation.transportFailure('GETCONF', failure)))
    observation?.receive('GETCONF', bookingResponse)
    bookingConn.close()

    const booking = bookingResponse.body as unknown as BookingResponse
    const bookingBody = bookingResponse.body as Record<string, unknown>
    const hosts = bookingBody.hosts as string[] | undefined
    const checkinHost = hosts?.[0] ?? CHECKIN_HOST
    const checkinPort = booking.wifi?.ports?.[0] ?? CHECKIN_PORT

    observation?.enter('checkin_connect')
    const checkinConn = new LocoConnection()
    await checkinConn.connectSecure(checkinHost, checkinPort)

    observation?.enter('checkin_request')
    const checkinResponse = await checkinConn.sendPacket('CHECKIN', {
      userId: Number(userId),
      os: deviceConfig.os,
      ntype: 0,
      appVer: deviceConfig.appVersion,
      MCCMNC: MCCMNC,
      lang: LANG,
      countryISO: COUNTRY_ISO,
      useSub: deviceConfig.useSub,
    }, observation && (failure => observation.transportFailure('CHECKIN', failure)))
    observation?.receive('CHECKIN', checkinResponse)
    const checkin = checkinResponse.body as unknown as CheckinResponse
    const missingEndpoint = !checkin.host || !checkin.port
      ? new Error('Checkin failed: no host/port in response')
      : undefined
    if (missingEndpoint) observation?.fail(missingEndpoint, 'invalid_response')
    try {
      checkinConn.close()
    } catch (error) {
      if (!missingEndpoint) throw error
    }
    if (missingEndpoint) throw missingEndpoint
    return { host: checkin.host, port: checkin.port }
  }

  async sendMessage(chatId: Long, text: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('WRITE', {
      chatId,
      msg: text,
      type: 1,
      noSeen: false,
    })
  }

  async createDirectChat(peerId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return sendCreateDirectChatPacket(this.connection, peerId)
  }

  async joinOpenLink(linkId: Long, profile: OpenJoinProfileWire, token?: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket(JOIN_OPEN_LINK_METHOD, buildJoinOpenLinkBody(linkId, profile, token))
  }

  async checkOpenLinkPasscode(linkId: Long, passcode: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket(OPEN_LINK_PASSCODE_METHOD, { li: linkId, pc: passcode })
  }

  async getOpenLinkJoinInfo(linkUrl: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket(OPEN_LINK_JOIN_INFO_METHOD, { lu: linkUrl, ref: 'EW' })
  }

  async syncOpenLinks(lastLinkToken: number): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket(OPEN_LINK_SYNC_METHOD, { ltk: lastLinkToken })
  }

  // Quoted reply — a WRITE with message_type 26 (REPLY) whose `extra` JSON
  // carries the source-message reference. The reply semantics ride entirely on
  // `type` + `extra`; no extra top-level WRITE fields are needed.
  async sendReply(chatId: Long, text: string, extra: Record<string, unknown>): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('WRITE', {
      chatId,
      msg: text,
      type: KAKAO_MESSAGE_TYPE.REPLY,
      noSeen: false,
      extra: JSON.stringify(extra),
    })
  }

  // Sends a WRITE with non-text message_type plus the JSON-stringified `extra`
  // payload that KakaoTalk clients render as the attachment (photo, file, etc).
  // See types.ts → KakaoPhotoExtra / KakaoFileExtra for the per-type shape.
  async sendAttachment(chatId: Long, type: number, extra: Record<string, unknown>, caption = ''): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('WRITE', {
      chatId,
      msg: caption,
      type,
      noSeen: false,
      extra: JSON.stringify(extra),
    })
  }

  // SHIP — request a media-upload ticket. Reserves a slot on a media LOCO
  // server and returns the token (k), host (vh), and port (p) the client must
  // connect to next. Sent on the main session.
  async shipMedia(chatId: Long, type: number, size: number, checksum: string, extension: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    const body: Record<string, unknown> = {
      c: chatId,
      t: type,
      s: Long.fromNumber(size),
      cs: checksum,
    }
    if (extension.length > 0) body.e = extension
    return this.connection.sendPacket('SHIP', body)
  }

  // WRITEMEDIA — registers one media message whose bytes went over the HTTP
  // upload a SHIP redirect (`rd: true`) selects, on this same session. The
  // body comes from media-direct's buildDirectWriteBody; this is the only
  // request of that path that creates a message.
  async writeMedia(body: Record<string, unknown>): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('WRITEMEDIA', body)
  }

  // MSHIP — multi-file equivalent of SHIP. Per-file fields become parallel
  // arrays (sl/csl/el) and the response carries kl/vhl/pl arrays the caller
  // must fan out across — one MPOST connection per entry.
  async shipMultiMedia(
    chatId: Long,
    type: number,
    sizes: number[],
    checksums: string[],
    extensions: string[],
  ): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('MSHIP', {
      c: chatId,
      t: type,
      sl: sizes.map((s) => Long.fromNumber(s)),
      csl: checksums,
      el: extensions,
    })
  }

  // FORWARD — used after MPOST: registers a multi-attachment chatlog as one
  // message. Same shape as WRITE but the server routes the attachment to
  // multi-media rendering (galleries, multi-photo posts).
  async forwardChat(chatId: Long, type: number, extra: Record<string, unknown>, caption = ''): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('FORWARD', {
      chatId,
      msg: caption,
      type,
      noSeen: false,
      extra: JSON.stringify(extra),
    })
  }

  getConnection(): LocoConnection | null {
    return this.connection
  }

  /**
   * Synchronize (cursor, maxLogId] declaring how many logs are already held.
   * heldCount is not a response limit; callers without that interval use zero.
   * Even zero can acknowledge reading; it does not establish a read-only call.
   */
  async syncMessages(chatId: Long, heldCount = 0, cursor?: Long, maxLogId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('SYNCMSG', {
      chatId,
      cur: cursor ?? Long.fromNumber(0),
      cnt: heldCount,
      max: maxLogId ?? Long.fromNumber(0),
    })
  }

  async getChatLogs(chatIds: Long[], sinces: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('MCHATLOGS', {
      chatIds,
      sinces,
    })
  }

  /** Explicit room entry. May advance unread state; never used by background reads.
   * node-kakao@8512e469/src/talk/channel/talk-normal-channel-session.ts.
   */
  async enterRoom(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('CHATONROOM', { chatId, token: Long.ZERO, opt: Long.ZERO })
  }

  async getChatInfo(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('CHATONROOM', { chatId })
  }

  /**
   * Fetch detailed channel info (CHATINFO). Unlike CHATONROOM, this returns
   * a `chatInfo` sub-document containing `chatMetas` (room title, notice, etc.)
   * and `displayMembers` (user_id ↔ nickname pairs). Used to resolve the
   * canonical user-set room title.
   */
  async getChannelInfo(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('CHATINFO', { chatId })
  }

  /**
   * Fetch open-link info (INFOLINK) for one or more openchat links. The
   * response body has shape `{ ols: OpenLinkStruct[] }` where each struct's
   * `ln` field carries the open-chat link name — the canonical fallback when
   * an open chat has no user-set TITLE meta.
   */
  async getOpenLinkInfo(linkIds: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('INFOLINK', { lis: linkIds })
  }

  /**
   * Fetch the full member list for a chat (GETMEM). Response body has shape
   * `{ members: NormalMemberStruct[] | OpenMemberStruct[], token: number }`.
   * Use this to resolve nicknames for users not present in the chat list's
   * "display members" cache — necessary for groups with more than ~5 members.
   */
  async getAllMembers(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('GETMEM', { chatId })
  }

  /**
   * Fetch info for a specific subset of members in a chat (MEMBER). Response
   * body has shape `{ chatId, members: NormalMemberStruct[] | OpenMemberStruct[] }`.
   * Useful when you already have user IDs (e.g. from a CHATONROOM `mi` array
   * for >100-member rooms) and only need to resolve a few of them.
   */
  async getMembersByIds(chatId: Long, memberIds: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('MEMBER', { chatId, memberIds })
  }

  async getChatList(lastTokenId?: Long, lastChatId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('LCHATLIST', {
      chatIds: [],
      maxIds: [],
      lastTokenId: lastTokenId ?? Long.fromNumber(0),
      lastChatId: lastChatId ?? Long.fromNumber(0),
    })
  }

  /**
   * Advance the server-side read watermark for a chat (NOTIREAD). Open chats
   * supply `linkId`; normal chats must omit it (the wire `li` key must be
   * absent, not null/0).
   */
  async leaveChat(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('LEAVE', { chatId })
  }

  async markRead(chatId: Long, watermark: Long, linkId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    const body: Record<string, unknown> = { chatId, watermark }
    if (linkId !== undefined) {
      body.li = linkId
    }
    return this.connection.sendPacket('NOTIREAD', body)
  }

  /**
   * Fire a single typing pulse to peers of a chat — this is what triggers the
   * animated "…" dots the recipient sees while somebody is composing.
   *
   * Under the hood this sends the LOCO `ACTION` opcode with `type=1`. The
   * KakaoTalk client-side lifetime is ~5s per pulse, so callers wanting a
   * sustained indicator must re-fire faster than that.
   *
   * Reverse-engineered from KakaoTalk 25.x: the app's LOCO layer emits an
   * `ACTION` packet with a BSON body of `{chatId, type, linkId?}` when the
   * user types in a chat. `type=1` is the value the app uses for the typing
   * indicator; other `type` values may exist for other in-composition states
   * (recording audio, attaching media, etc.) but haven't been verified. The
   * `linkId` field is omitted entirely (not sent as null) for normal chats;
   * it is only populated for OpenChat rooms.
   */
  async sendTyping(chatId: Long, linkId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return sendTypingPacket(this.connection, chatId, linkId)
  }

  onPush(handler: (packet: LocoPacket) => void): void {
    this.pushHandler = handler
    if (this.connection) {
      this.connection.onPush(handler)
    }
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler
    if (this.connection) {
      this.connection.onClose(handler)
    }
  }

  captureReceiveContinuity() {
    const connection = this.connection
    const gap = connection?.receiveGap
    const pingGap = this.pingGap
    const unchanged = () => connection !== null && this.connection === connection &&
      connection.receiveGap === gap && this.pingGap === pingGap
    // Entry replies establish liveness immediately, including after restart.
    // A pending PING remains within the existing heartbeat + request deadline.
    return { unchanged, live: () => connection !== null && unchanged() && connection.lastReceivedAt !== null &&
      performance.now() - connection.lastReceivedAt <= PING_INTERVAL_MS + DEFAULT_SEND_TIMEOUT_MS }
  }

  private startPing(): void {
    this.pingTimer = setInterval(() => {
      const connection = this.connection
      if (!connection) return
      void connection.sendPacket('PING', {}).then(packet => {
        if (this.connection !== connection) return
        if (packet.method !== 'PING' || packet.statusCode !== 0 ||
            (packet.body.status !== undefined && packet.body.status !== 0)) this.pingGap++
      }, () => {
        if (this.connection === connection) {
          this.pingGap++
        }
      })
    }, PING_INTERVAL_MS)
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.connection?.close()
    this.connection = null
  }
}
