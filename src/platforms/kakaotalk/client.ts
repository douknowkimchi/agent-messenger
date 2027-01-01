import { MembershipPushEvidence } from './membership-push-evidence'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { Long } from 'bson'

import { getConfigDir } from '@/shared/utils/config-dir'
import { warn } from '@/shared/utils/stderr'

import { type AttachmentInput, type ResolvedAttachment, planAttachments } from './attachment-router'
import { isExplicitNonGroupKakaoChatType, isOpenKakaoChatType } from './chat-classifier'
import {
  CONNECT_FAILURE_CODES,
  type KakaoTalkConnectTrace,
  getErrorProperty,
  observeConnect,
} from './connect-trace'
import { detectImageDimensions } from './image-meta'
import {
  type MediaIo,
  type MediaSendAttempt,
  type MediaSendContext,
  type MediaSendOutcome,
  sendMultiPhotoMedia,
  sendSingleMedia,
} from './media-send'
import { sha1Hex } from './media-upload'
import {
  type BubbleReactionKind,
  type BubbleReactionMembers,
  type BubbleReactionOutcome,
  getBubbleReactionMembers,
  setBubbleReactionOnce,
} from './protocol/bubble-reactions'
import { getTeamChatInfoOnce, type TeamChatInfo } from './protocol/team-chat-info'
import { LANG, PC_OS_NAME, getLocoDeviceConfig } from './protocol/config'
import { isSyntheticConnectionClose } from './protocol/login-response'
import { directHeaders } from './protocol/media-direct'
import { type MediaSendPhase, MediaStepError } from './protocol/media-outcome'
import { LocoSession } from './protocol/session'
import type { ChatListResponse, LocoPacket, LoginListResponse, SyncState } from './protocol/types'
import { extractReadWatermarks } from './read-status'
import {
  KAKAO_MESSAGE_TYPE,
  type KakaoChat,
  type KakaoChatReadState,
  type KakaoCreateDirectChatResult,
  type KakaoDeviceType,
  type KakaoJoinOpenDirectResult,
  type KakaoLeaveChatResult,
  type KakaoLeaveChatOnceResult,
  type KakaoMarkReadResult,
  type KakaoSyncReadResult,
  type KakaoMember,
  type KakaoConfirmedMemberNames,
  type KakaoMemberSnapshot,
  type KakaoMessage,
  type KakaoMessagePage,
  type KakaoOpenJoinProfile,
  type KakaoOpenLink,
  type KakaoOpenLinkJoinInfo,
  type KakaoOpenLinkPasscodeCheck,
  type KakaoOwnOpenProfile,
  type KakaoOpenSelfProfile,
  type KakaoProfile,
  type KakaoReadWatermarks,
  type KakaoReplyExtra,
  type KakaoReplyTarget,
  type KakaoSendResult,
  type KakaoTypingResult,
} from './types'

type ConnectionAdmissionFailureCode = 'connection_admission_denied' | 'connection_admission_failed'

export interface KakaoConnectionAdmissionContext {
  readonly attemptSequence: number
  readonly signal: AbortSignal
}

/** Reserve permission only; never await this client's own acquisition from the callback. */
export type KakaoConnectionAdmission = (context: KakaoConnectionAdmissionContext) => boolean | Promise<boolean>

export interface KakaoTalkClientOptions {
  /** Opt-in pre-connect reservation. A sequence is client-local, not a durable/global budget. */
  readonly connectionAdmission?: KakaoConnectionAdmission
}

export type KakaoSessionEvent =
  | { type: 'connected'; userId: string }
  | { type: 'disconnected' }
  | { type: 'kicked'; reason: string }
  | { type: 'connection_blocked'; code: ConnectionAdmissionFailureCode }

export type KakaoPushHandler = (packet: LocoPacket) => void
export type KakaoSessionEventHandler = (event: KakaoSessionEvent) => void

export type { KakaoTalkConnectTrace } from './connect-trace'

/** Only the failed connect step and a recognized system code. Never copy an error message. */
export type KakaoTalkConnectFailure = Readonly<{
  stage: 'sync_read' | 'session_login' | 'sync_merge' | 'sync_save' | 'name_cache'
  reason: (typeof CONNECT_FAILURE_CODES)[number] | 'unknown'
}>

export type KakaoTalkResponseFailureKind = 'provider_rejection' | 'transient_or_unknown'
export type KakaoTalkResponseStatusSource = 'packet' | 'body'
/** The step a failed media send had reached. A fixed diagnostic, never provider or user data. */
export type KakaoMediaSendPhase = MediaSendPhase

type BoundMediaSession = { state: SessionState; current: () => boolean }

export interface KakaoMediaSendOptions {
  /** Cancels the upload. A send cancelled after its registration request stays outcome-unknown. */
  readonly signal?: AbortSignal
}
export type KakaoTalkGetChatFailureReason =
  | 'provider_rejection'
  | 'synthetic_connection_close'
  | 'chat_info_absent'
  | 'chat_info_not_current'
  | 'transport_or_unknown'

/** Counts and comparisons only; never member identities, names or packet bodies. */
export interface KakaoTalkMemberSnapshotFailure {
  firstActiveCount: number
  firstMemberCount: number
  secondActiveCount: number
  secondMemberCount: number
  displayIdsStable: boolean
  memberIdsStable: boolean
  displayMembersContained: boolean
}

/** Aggregate entry shape only; no identities, labels, tokens or response references. */
export interface KakaoTalkMemberEntryFailure {
  activeCount: number
  idsKind: 'absent' | 'null' | 'array' | 'other'
  idCount: number | null
  recordsKind: 'absent' | 'null' | 'array' | 'other'
  recordCount: number | null
  validatedIdCount: number | null
  containsSelf: boolean | null
}

/**
 * Why an exact member list (CHATINFO display members, GETMEM, CHATONROOM or
 * MEMBER records) was refused: the first rule that failed and counts of the
 * user-ID shapes over the whole list. Counts only; no identities or fields.
 */
export interface KakaoTalkMemberRecordFailure {
  source: 'CHATINFO' | 'GETMEM' | 'CHATONROOM' | 'MEMBER'
  rule: 'not_array' | 'not_object' | 'id_invalid' | 'duplicate' | 'exceeds_active'
  recordCount: number | null
  activeCount: number | null
  /** Positive and within Number.MAX_SAFE_INTEGER. */
  safeIds: number
  /**
   * Positive integer above Number.MAX_SAFE_INTEGER: an unsigned Long is an exact
   * member ID (open-chat members use them); a JS number this large is not.
   */
  overSafeIds: number
  nonPositiveIds: number
  missingIds: number
  otherIds: number
  nonObjects: number
  duplicates: number
}

/**
 * Why an explicit entry's list did not hold against the second CHATINFO:
 * counts, the CHATONROOM answer shape and how the open-chat self record
 * (`olu`) was used. No identities.
 */
export interface KakaoTalkMemberEntryConsistency {
  entryShape: 'records' | 'ids' | 'resumed'
  firstActive: number
  secondActive: number
  recordCount: number
  firstDisplayCount: number
  secondDisplayCount: number
  displayIdsStable: boolean
  displayContainedCount: number
  /** absent: no olu; added: olu (this account) filled its missing slot; present: already listed; foreign: another ID, never added. */
  openSelfRecord: 'absent' | 'added' | 'present' | 'foreign'
  accountInRecords: boolean
}

/**
 * What an explicit entry that stopped after CHATONROOM had already read: the
 * room's whole ID list and the MEMBER rows received so far. The visible part
 * is counts only; the IDs and rows stay inside this client. It continues once,
 * on the same session, and only while CHATINFO still shows the same count and
 * displayed members.
 */
export interface KakaoMemberEntryProgress {
  readonly chat_id: string
  readonly active_members: number
  readonly received: number
}

export class KakaoTalkError extends Error {
  code: string
  readonly serverStatus?: number
  readonly responseFailureKind?: KakaoTalkResponseFailureKind
  readonly responseStatusSource?: KakaoTalkResponseStatusSource
  declare readonly connectFailure?: KakaoTalkConnectFailure
  declare readonly connectTrace?: KakaoTalkConnectTrace
  readonly getChatFailureReason?: KakaoTalkGetChatFailureReason
  readonly memberSnapshotFailure?: Readonly<KakaoTalkMemberSnapshotFailure>
  readonly memberEntryFailure?: Readonly<KakaoTalkMemberEntryFailure>
  readonly memberRecordFailure?: Readonly<KakaoTalkMemberRecordFailure>
  readonly memberEntryConsistency?: Readonly<KakaoTalkMemberEntryConsistency>
  /** Set only on an explicit entry failure that kept its ID list and session. */
  memberEntryProgress?: KakaoMemberEntryProgress
  /** Media sends only: the step that failed. */
  readonly phase?: KakaoMediaSendPhase
  /** Media sends only: the provider's status when one was read, else null. */
  readonly providerStatus?: number | null

  constructor(
    message: string,
    code: string,
    options?: {
      cause?: unknown
      serverStatus?: number
      responseFailureKind?: KakaoTalkResponseFailureKind
      responseStatusSource?: KakaoTalkResponseStatusSource
      connectFailure?: KakaoTalkConnectFailure
      connectTrace?: KakaoTalkConnectTrace
      getChatFailureReason?: KakaoTalkGetChatFailureReason
      memberSnapshotFailure?: Readonly<KakaoTalkMemberSnapshotFailure>
      memberEntryFailure?: Readonly<KakaoTalkMemberEntryFailure>
      memberRecordFailure?: Readonly<KakaoTalkMemberRecordFailure>
      memberEntryConsistency?: Readonly<KakaoTalkMemberEntryConsistency>
      phase?: KakaoMediaSendPhase
      providerStatus?: number | null
    },
  ) {
    super(message, options)
    this.name = 'KakaoTalkError'
    this.code = code
    this.serverStatus = options?.serverStatus
    this.responseFailureKind = options?.responseFailureKind
    this.responseStatusSource = options?.responseStatusSource
    if (code === 'login_failed' && options?.connectFailure) this.connectFailure = options.connectFailure
    if (options?.connectTrace) this.connectTrace = options.connectTrace
    this.getChatFailureReason = options?.getChatFailureReason
    this.memberSnapshotFailure = options?.memberSnapshotFailure
    this.memberEntryFailure = options?.memberEntryFailure
    this.memberRecordFailure = options?.memberRecordFailure
    this.memberEntryConsistency = options?.memberEntryConsistency
    this.phase = options?.phase
    this.providerStatus = options?.providerStatus
  }
}

// Keep parsing failures distinct from a failed INFOLINK call, without
// deriving diagnostics from an exception message or carrying a response row.
class OpenLinkResponseError extends KakaoTalkError {
  constructor(
    readonly openLinkFailureReason: 'response_invalid' | 'link_id_invalid' | 'link_id_mismatch' | 'link_type_invalid' | 'activation_invalid' | 'owner_invalid',
    message: string,
  ) {
    super(message, 'get_open_link_failed', { responseFailureKind: 'transient_or_unknown' })
  }
}

/** An exact member list refused with its aggregate record shape. */
class MemberRecordError extends Error {
  constructor(
    message: string,
    readonly memberRecordFailure: Readonly<KakaoTalkMemberRecordFailure>,
  ) {
    super(message)
  }
}

/** An explicit entry whose list did not hold, with its aggregate shape. */
class MemberEntryConsistencyError extends Error {
  constructor(readonly memberEntryConsistency: Readonly<KakaoTalkMemberEntryConsistency>) {
    super('member_entry_changed_or_incomplete')
  }
}

class LocoResponseError extends Error {
  readonly serverStatus?: number
  readonly responseFailureKind: KakaoTalkResponseFailureKind
  readonly responseStatusSource?: KakaoTalkResponseStatusSource

  constructor(
    message: string,
    responseFailureKind: KakaoTalkResponseFailureKind,
    options?: { serverStatus?: number; responseStatusSource?: KakaoTalkResponseStatusSource },
  ) {
    super(message)
    this.name = 'LocoResponseError'
    this.serverStatus = options?.serverStatus
    this.responseFailureKind = responseFailureKind
    this.responseStatusSource = options?.responseStatusSource
  }
}

type ChatData = Record<string, unknown>

// The ID list and rows of an entry that stopped after CHATONROOM; bound to
// the session state it was read on.
interface MemberEntryProgressState {
  state: SessionState
  chatId: string
  activeMembers: number
  displayIds: Set<string>
  ids: string[]
  rows: Map<string, Record<string, unknown>>
  /** The account's own olu profile from the CHATONROOM that read the ID list. */
  selfProfile?: KakaoOpenSelfProfile
}

interface SessionState {
  session: LocoSession
  loginResult: LoginListResponse
}

class MemberNameCache {
  private byChatId = new Map<string, Map<number, string>>()

  ingest(chatDatas: readonly ChatData[]): void {
    for (const chat of chatDatas) {
      const ids = chat.i as Array<{ low: number; high: number } | number> | undefined
      const names = chat.k as string[] | undefined
      if (!Array.isArray(ids) || !Array.isArray(names)) continue

      const chatId = longToString(chat.c)
      let map = this.byChatId.get(chatId)
      if (!map) {
        map = new Map()
        this.byChatId.set(chatId, map)
      }

      const len = Math.min(ids.length, names.length)
      for (let i = 0; i < len; i++) {
        const numericId = toNumericUserId(ids[i])
        if (numericId === null) continue
        const name = names[i]
        if (typeof name === 'string' && name.length > 0) {
          map.set(numericId, name)
        }
      }
    }
  }

  lookup(chatId: string, userId: number): string | null {
    return this.byChatId.get(chatId)?.get(userId) ?? null
  }

  forget(chatId: string): void {
    this.byChatId.delete(chatId)
  }

  clear(): void {
    this.byChatId.clear()
  }
}

function toNumericUserId(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    // chatDatas[].i entries are member user IDs. KakaoTalk user IDs fit in
    // 53 bits — safe to flatten the BSON Long pair to a JS number for keying.
    return (high >>> 0) * 0x100000000 + (low >>> 0)
  }
  return null
}

function bsonToLong(v: unknown): Long | undefined {
  if (v && typeof v === 'object' && 'high' in v && 'low' in v) {
    const { high, low } = v as { high: number; low: number }
    return new Long(low, high)
  }
  return undefined
}

function longToString(v: unknown): string {
  if (v && typeof v === 'object' && 'high' in v && 'low' in v) {
    const { high, low } = v as { high: number; low: number }
    return ((BigInt(high >>> 0) << 32n) | BigInt(low >>> 0)).toString()
  }
  return String(v ?? 0)
}

// A reply's src_logId is a 64-bit log id the upstream JSON writes as a bare
// number; JSON.parse rounds it beyond 2^53, so the original could never be
// named. Its exact digits are taken from the raw text when that text holds
// exactly one such member and it rounds to the parsed value; otherwise the
// rounded number stays and consumers treat it as inexact.
const REPLY_SOURCE_LOG_ID = /"src_logId"\s*:\s*(\d{1,20})(?=\s*[,}])/g

export function parseAttachmentJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const attachment = parsed as Record<string, unknown>
    const rounded = attachment.src_logId
    if (typeof rounded === 'number' && Number.isInteger(rounded) && !Number.isSafeInteger(rounded)) {
      const written = [...raw.matchAll(REPLY_SOURCE_LOG_ID)]
      const digits = written.length === 1 ? written[0][1] : null
      if (digits !== null && BigInt(digits) <= 18446744073709551615n && Number(digits) === rounded) {
        attachment.src_logId = digits
      }
    }
    return Object.keys(attachment).length > 0 ? attachment : null
  } catch {
    return null
  }
}

function parseLong(s: string): Long {
  const big = BigInt(s)
  const low = Number(big & 0xffffffffn)
  const high = Number((big >> 32n) & 0xffffffffn)
  return new Long(low, high)
}

// Match longToString's unsigned interpretation of the existing BSON 64-bit
// high/low owner. Validate before parseLong, which otherwise truncates overflow.
function readStateId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
  } else if (typeof value === 'string' || typeof value === 'bigint') {
    if (!/^(0|[1-9]\d*)$/.test(String(value))) return null
  } else if (value && typeof value === 'object' && 'high' in value && 'low' in value) {
    if (
      ![value.high, value.low].every(
        (part) => typeof part === 'number' && Number.isInteger(part) && part >= -2147483648 && part <= 4294967295,
      )
    ) {
      return null
    }
  } else {
    return null
  }
  const id = longToString(value)
  return BigInt(id) <= 18446744073709551615n ? id : null
}

const MAX_SIGNED_INT64 = 9223372036854775807n

// An exact shared open chat invite: https://open.kakao.com/o/<code>, with no
// query, fragment, port or further path. Only such a URL is sent as JOININFO lu.
const OPEN_INVITE_URL = /^https:\/\/open\.kakao\.com\/o\/[A-Za-z0-9]{4,32}$/
const OPEN_LINK_TEXT_MAX = 4000
const OWN_OPEN_LINKS_MAX = 500

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function positiveSignedInt64String(value: unknown): string | null {
  const normalized = readStateId(value)
  if (normalized === null) return null
  const id = BigInt(normalized)
  return id > 0n && id <= MAX_SIGNED_INT64 ? normalized : null
}

function parsePositiveSignedInt64(value: string, field: 'peer' | 'chat' | 'link' | 'user'): Long {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new KakaoTalkError(`Invalid ${field}Id: expected canonical positive int64`, `invalid_${field}_id`)
  }
  const id = BigInt(value)
  if (id > MAX_SIGNED_INT64) {
    throw new KakaoTalkError(`Invalid ${field}Id: expected canonical positive int64`, `invalid_${field}_id`)
  }
  return parseLong(value)
}

function parseReadStateInput(value: string, field: 'chat' | 'log' | 'link'): Long {
  if (typeof value !== 'string' || readStateId(value) === null || value === '0') {
    throw new KakaoTalkError(`Invalid ${field}Id: expected canonical positive uint64`, `invalid_${field}_id`)
  }
  return parseLong(value)
}

function parseChatId(chatId: string): Long {
  try {
    return parseLong(chatId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid chatId: ${chatId}`, 'invalid_chat_id', { cause })
  }
}

function parseUserId(userId: string): Long {
  try {
    return parseLong(userId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid userId: ${userId}`, 'invalid_user_id', { cause })
  }
}

function parseLogId(logId: string): Long {
  try {
    return parseLong(logId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid logId: ${logId}`, 'invalid_log_id', { cause })
  }
}

function parseLinkId(linkId: string): Long {
  try {
    return parseLong(linkId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid linkId: ${linkId}`, 'invalid_link_id', { cause })
  }
}

function displayMemberIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids: string[] = []
  for (const item of value) {
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item) || item < 0) return null
    } else if (typeof item === 'string' || typeof item === 'bigint') {
      if (!/^(0|[1-9]\d*)$/.test(String(item))) return null
    } else if (item && typeof item === 'object' && 'high' in item && 'low' in item) {
      if (![item.high, item.low].every((part) => Number.isInteger(part) && part >= -2147483648 && part <= 4294967295)) return null
    } else {
      return null
    }
    const id = longToString(item)
    if (BigInt(id) > 18446744073709551615n) return null
    ids.push(id)
  }
  return ids
}

function formatChat(chat: ChatData, title: string | null, nameCache: MemberNameCache, team?: boolean): KakaoChat {
  const memberNames = (chat.k ?? []) as string[]
  const lastLog = chat.l as Record<string, unknown> | null
  const displayName = memberNames.join(', ') || null
  const chatId = longToString(chat.c)
  const type = requiredChatType(chat.t)

  return {
    chat_id: chatId,
    type,
    display_name: displayName,
    display_member_ids: displayMemberIds(chat.i),
    title,
    active_members: chat.a as number,
    unread_count: chat.n === null ? null : (chat.n as number),
    last_message: lastLog
      ? {
          author_id: lastLog.authorId as number,
          author_name: nameCache.lookup(chatId, lastLog.authorId as number),
          message: lastLog.message as string,
          sent_at: lastLog.sendAt as number,
        }
      : null,
    // The open chat's own link (login list / CHATINFO `li`), strictly read;
    // an open chat only, so a normal chat's answer keeps its v1 shape.
    ...(isOpenKakaoChatType(type) ? { link_id: positiveSignedInt64String(chat.li) } : {}),
    // Team-state as this read's CHATINFO showed it for a normal chat: true or
    // false when accepted, absent when not read or not readable (a caller keeps
    // what it knew rather than reading a failure as "not a team").
    ...(team !== undefined && !isOpenKakaoChatType(type) ? { team } : {}),
  }
}

const META_TYPE_TITLE = 3
// Team-state meta: its presence on a normal group chat's CHATINFO is what makes
// it a Team Chat (a Regular Chat and a Team Chat share the same chat type).
const META_TYPE_TEAM = 15

interface ChannelMetaEntry {
  type?: number
  content?: string
}

interface ChannelInfoData {
  chatId?: unknown
  left?: unknown
  type?: unknown
  activeMembersCount?: unknown
  newMessageCount?: unknown
  invalidNewMessageCount?: unknown
  lastLogId?: unknown
  lastSeenLogId?: unknown
  lastChatLog?: Record<string, unknown> | null
  displayMembers?: Array<Record<string, unknown>>
  chatMetas?: ChannelMetaEntry[]
  li?: unknown
  /** OpenChannelInfoExtra.directChat (node-kakao): true for an open 1:1. */
  directChat?: unknown
}

interface ChannelInfoResponse {
  chatInfo?: ChannelInfoData
}

function extractTitle(body: Record<string, unknown>): string | null {
  const info = (body as ChannelInfoResponse).chatInfo
  const metas = info?.chatMetas
  if (!Array.isArray(metas)) return null

  const titleMeta = metas.find((m) => m?.type === META_TYPE_TITLE)
  const content = titleMeta?.content
  return typeof content === 'string' && content.length > 0 ? content : null
}

/**
 * Team-state of one CHATINFO answer about the asked chat. It is decided only on
 * an answer whose packet status is 0, whose body status is absent or the number
 * 0 and whose chatId is exactly the asked chat; anything else is undefined
 * (unknown), never "not a team". The answer's own room type wins: an open chat
 * has no team-state (undefined) and an explicitly named DirectChat, MemoChat or
 * PlusChat is not a Team Chat (false). Otherwise true when `chatMetas` holds an
 * object entry whose type is the number 15; false only when every entry is
 * well formed (an object with an integer type) and none is 15; undefined for a
 * left chat, no meta list, or a malformed entry without a valid 15.
 */
function readTeamMeta(response: LocoPacket, expectedChatId: string): boolean | undefined {
  try {
    assertLocoOk(response, 'CHATINFO')
    const bodyStatus = (response.body as Record<string, unknown>).status
    if (bodyStatus !== undefined && bodyStatus !== 0) return undefined
    const info = (response.body as ChannelInfoResponse).chatInfo
    if (!info || typeof info !== 'object' || readStateId(info.chatId) !== expectedChatId) return undefined
    if (info.left !== undefined && info.left !== false) return undefined
    if (isOpenKakaoChatType(info.type)) return undefined
    if (isExplicitNonGroupKakaoChatType(info.type)) return false
    const metas = info.chatMetas
    if (!Array.isArray(metas)) return undefined
    const wellFormed = (m: unknown): m is ChannelMetaEntry =>
      m !== null && typeof m === 'object' && !Array.isArray(m) && Number.isInteger((m as ChannelMetaEntry).type)
    if (metas.some((m) => wellFormed(m) && m.type === META_TYPE_TEAM)) return true
    return metas.every(wellFormed) ? false : undefined
  } catch {
    return undefined
  }
}

function extractChannelInfo(body: Record<string, unknown>, expectedChatId: string): ChannelInfoData {
  const info = (body as ChannelInfoResponse).chatInfo
  if (!info || typeof info !== 'object') {
    throw new Error('CHATINFO response missing chatInfo')
  }
  const responseChatId = longToString(info.chatId)
  if (responseChatId !== expectedChatId) {
    throw new Error('CHATINFO response chatId mismatch')
  }
  return info
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`CHATINFO response invalid ${field}`)
  }
  return value as number
}

function requiredChatType(value: unknown): KakaoChat['type'] {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  return requiredNonNegativeInteger(value, 'type')
}

function channelInfoToChatData(info: ChannelInfoData): ChatData {
  const type = requiredChatType(info.type)
  const activeMembers = requiredNonNegativeInteger(info.activeMembersCount, 'activeMembersCount')
  // A count Kakao marks invalid is unknown: never report it as 0 unread.
  const unreadCount =
    info.invalidNewMessageCount === true ? null : requiredNonNegativeInteger(info.newMessageCount, 'newMessageCount')
  const displayMembers = Array.isArray(info.displayMembers) ? info.displayMembers : []
  const memberIds: unknown[] = []
  const memberNames: string[] = []

  for (const member of displayMembers) {
    if (!member || typeof member !== 'object') continue
    if (member.userId === undefined || typeof member.nickName !== 'string') continue
    memberIds.push(member.userId)
    memberNames.push(member.nickName)
  }

  return {
    c: info.chatId,
    t: type,
    a: activeMembers,
    n: unreadCount,
    l: info.lastChatLog ?? null,
    ll: info.lastLogId,
    i: memberIds,
    k: memberNames,
    li: info.li,
  }
}

function extractChannelMaxLogId(body: Record<string, unknown>, expectedChatId: string): Long {
  const info = extractChannelInfo(body, expectedChatId)
  if (readStateId(info.chatId) !== expectedChatId || (info.left !== undefined && info.left !== false)) {
    throw new Error('message_history_room_unavailable')
  }
  const latest = readStateId(info.lastLogId)
  if (latest === null) throw new Error('message_history_watermark_unavailable')
  return Long.fromString(latest, true)
}

interface OpenLinkInfoResponse {
  ols?: Array<{ ln?: unknown }>
}

function extractOpenLinkName(body: Record<string, unknown>): string | null {
  const ols = (body as OpenLinkInfoResponse).ols
  if (!Array.isArray(ols) || ols.length === 0) return null
  const ln = ols[0]?.ln
  return typeof ln === 'string' && ln.length > 0 ? ln : null
}

function isOpenChat(chat: ChatData): boolean {
  return isOpenKakaoChatType(chat.t)
}

function getOpenLinkId(chat: ChatData): Long | null {
  // BSON decoding promotes an int64 that fits in 53 bits to a number, and a
  // real open-link id does, so the wire value usually arrives as a plain
  // positive integer rather than a Long.
  const linkId: unknown = chat.li
  if (typeof linkId === 'number') {
    return Number.isSafeInteger(linkId) && linkId > 0 ? Long.fromNumber(linkId) : null
  }
  return bsonToLong(linkId) ?? null
}

function matchesSearch(chat: ChatData, term: string): boolean {
  const names = (chat.k ?? []) as string[]
  const lower = term.toLowerCase()
  return names.some((n) => n.toLowerCase().includes(lower))
}

function findMaxLogId(logs: Array<Record<string, unknown>>, field: string): Long | null {
  return logs.reduce<Long | null>((max, log) => {
    const id = readStateId(log[field])
    if (id === null) return max
    const current = Long.fromString(id, true)
    return !max || current.greaterThan(max) ? current : max
  }, null)
}

// Adapted page-admission invariant from KiwiTalk chat.rs apply_sync_page,
// 912528b6407a02a1f9b17cbc6fa3331497e6cabc (Apache-2.0). See protocol/NOTICE.md.
// Validate the whole page before accepting any record or advancing its cursor.
function historyRowId(log: unknown, chatId: string): string | null {
  if (!log || typeof log !== 'object' || Array.isArray(log)) return null
  const row = log as Record<string, unknown>
  if (readStateId(row.chatId) !== chatId) return null
  const id = readStateId(row.logId)
  return id === '0' ? null : id
}

function validatedHistoryRows(value: unknown, chatId: string): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.some(log => historyRowId(log, chatId) === null)) {
    throw new KakaoTalkError('message_history_invalid', 'message_history_invalid')
  }
  return value as Array<Record<string, unknown>>
}

function collectChats(chatDatas: ChatData[], into: ChatData[], seen: Set<string>): void {
  for (const chat of chatDatas) {
    const id = longToString(chat.c)
    if (!seen.has(id)) {
      seen.add(id)
      into.push(chat)
    }
  }
}

function wrapError(
  error: unknown,
  code: string,
  options?: { classifyResponseFailure?: boolean; classifyGetChatFailure?: boolean },
): KakaoTalkError {
  if (error instanceof KakaoTalkError) {
    const responseFailureKind =
      error.responseFailureKind ?? (options?.classifyResponseFailure ? 'transient_or_unknown' : undefined)
    const getChatFailureReason =
      error.getChatFailureReason ?? (options?.classifyGetChatFailure ? 'transport_or_unknown' : undefined)
    if (responseFailureKind === error.responseFailureKind && getChatFailureReason === error.getChatFailureReason) {
      return error
    }
    return new KakaoTalkError(error.message, error.code, {
      cause: error.cause ?? error,
      serverStatus: error.serverStatus,
      responseFailureKind,
      responseStatusSource: error.responseStatusSource,
      getChatFailureReason,
      memberSnapshotFailure: error.memberSnapshotFailure,
      memberEntryFailure: error.memberEntryFailure,
      memberRecordFailure: error.memberRecordFailure,
      memberEntryConsistency: error.memberEntryConsistency,
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new KakaoTalkError(message, code, {
    cause: error,
    memberRecordFailure: error instanceof MemberRecordError ? error.memberRecordFailure : undefined,
    memberEntryConsistency: error instanceof MemberEntryConsistencyError ? error.memberEntryConsistency : undefined,
    serverStatus: error instanceof LocoResponseError ? error.serverStatus : undefined,
    responseStatusSource: error instanceof LocoResponseError ? error.responseStatusSource : undefined,
    responseFailureKind:
      error instanceof LocoResponseError
        ? error.responseFailureKind
        : options?.classifyResponseFailure
          ? 'transient_or_unknown'
          : undefined,
    getChatFailureReason: options?.classifyGetChatFailure
      ? error instanceof LocoResponseError && error.responseFailureKind === 'provider_rejection'
        ? 'provider_rejection'
        : error instanceof LocoResponseError && error.responseStatusSource === 'packet' && error.serverStatus === -1
          ? 'synthetic_connection_close'
          : 'transport_or_unknown'
      : undefined,
  })
}

function isLoginResponseError(
  error: unknown,
): error is Error & { code: 'invalid_access_token' | 'login_rejected'; serverStatus: number } {
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { code?: unknown; serverStatus?: unknown }
  return (
    (candidate.code === 'invalid_access_token' || candidate.code === 'login_rejected') &&
    typeof candidate.serverStatus === 'number'
  )
}

const MAX_PAGES = 50

function syncStatePath(deviceUuid: string): string {
  return join(getConfigDir(), `kakaotalk-sync-state-${deviceUuid}.json`)
}

async function loadSyncState(deviceUuid: string): Promise<SyncState | undefined> {
  const path = syncStatePath(deviceUuid)
  if (!existsSync(path)) return undefined
  const content = await readFile(path, 'utf-8')
  const parsed = JSON.parse(content) as Partial<SyncState>

  if (
    parsed.version !== 2 ||
    typeof parsed.revision !== 'number' ||
    !Array.isArray(parsed.chatIds) ||
    !Array.isArray(parsed.maxIds) ||
    parsed.chatIds.length !== parsed.maxIds.length ||
    !parsed.lastTokenId ||
    typeof parsed.lbk !== 'number'
  ) {
    return undefined
  }

  return parsed as SyncState
}

async function saveSyncState(deviceUuid: string, state: SyncState): Promise<void> {
  await mkdir(getConfigDir(), { recursive: true })
  const path = syncStatePath(deviceUuid)
  await writeFile(path, JSON.stringify(state, null, 2))
  await chmod(path, 0o600)
}

function toLongLike(v: unknown): { low: number; high: number } {
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    return { low, high }
  }
  if (typeof v === 'number') {
    const big = BigInt(v)
    return { low: Number(big & 0xffffffffn), high: Number((big >> 32n) & 0xffffffffn) }
  }
  return { low: 0, high: 0 }
}

function buildSyncState(loginResult: LoginListResponse, previousRevision: number): SyncState {
  const chatDatas = (loginResult.chatDatas ?? []) as Array<Record<string, unknown>>
  return {
    version: 2,
    revision: typeof loginResult.revision === 'number' ? loginResult.revision : previousRevision,
    chatIds: chatDatas.map((chat) => toLongLike(chat.c)),
    maxIds: chatDatas.map((chat) => toLongLike(chat.ll)),
    lastTokenId: toLongLike(loginResult.lastTokenId),
    lbk: typeof loginResult.lbk === 'number' ? loginResult.lbk : 0,
  }
}

function deleteFromSyncState(state: SyncState, chatId: string): void {
  const index = state.chatIds.findIndex((entry) => longToString(entry) === chatId)
  if (index === -1) return

  state.chatIds.splice(index, 1)
  state.maxIds.splice(index, 1)
}

function upsertSyncState(state: SyncState, chatId: unknown, maxId: unknown): void {
  const chatIdString = longToString(chatId)
  const nextChatId = toLongLike(chatId)
  const nextMaxId = toLongLike(maxId)
  const index = state.chatIds.findIndex((entry) => longToString(entry) === chatIdString)

  if (index === -1) {
    state.chatIds.push(nextChatId)
    state.maxIds.push(nextMaxId)
    return
  }

  state.chatIds[index] = nextChatId
  state.maxIds[index] = nextMaxId
}

function mergeSyncState(previous: SyncState | undefined, loginResult: LoginListResponse): SyncState {
  const next = previous
    ? {
        version: 2 as const,
        revision: previous.revision,
        chatIds: [...previous.chatIds],
        maxIds: [...previous.maxIds],
        lastTokenId: previous.lastTokenId,
        lbk: previous.lbk,
      }
    : buildSyncState(loginResult, 0)

  next.revision = typeof loginResult.revision === 'number' ? loginResult.revision : next.revision
  next.lastTokenId = toLongLike(loginResult.lastTokenId)
  next.lbk = typeof loginResult.lbk === 'number' ? loginResult.lbk : next.lbk

  const delChatIds = Array.isArray(loginResult.delChatIds) ? loginResult.delChatIds : []
  for (const chatId of delChatIds) {
    deleteFromSyncState(next, longToString(chatId))
  }

  const chatDatas = Array.isArray(loginResult.chatDatas) ? loginResult.chatDatas : []
  for (const chat of chatDatas) {
    upsertSyncState(next, chat.c, chat.ll)
  }

  return next
}

function nullableString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function nullableNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function isNonZeroLong(v: unknown): boolean {
  if (typeof v === 'number') return v !== 0
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    return low !== 0 || high !== 0
  }
  return v !== undefined && v !== null
}

// Reject synthetic LocoConnection close packets ({ statusCode: -1, body.error: 'connection closed' })
// and explicit body-level failures. Required for any SDK method whose response body has no
// caller-visible error channel (e.g. GETMEM/MEMBER return `[]` for both empty rooms and dead
// sockets). Throwing here lets executeWithReconnect detect session death and reconnect.
function assertLocoOk(response: LocoPacket, command: string): void {
  if (typeof response.statusCode !== 'number' || !Number.isFinite(response.statusCode)) {
    throw new LocoResponseError(`${command} failed: response status unavailable`, 'transient_or_unknown')
  }
  if (isSyntheticConnectionClose(response)) {
    throw new LocoResponseError(`${command} failed: connection closed`, 'transient_or_unknown', {
      serverStatus: response.statusCode,
      responseStatusSource: 'packet',
    })
  }
  if (response.statusCode !== 0) {
    throw new LocoResponseError(`${command} failed: statusCode=${response.statusCode}`, 'provider_rejection', {
      serverStatus: response.statusCode,
      responseStatusSource: 'packet',
    })
  }
  const bodyStatus = response.body.status
  if (typeof bodyStatus === 'number' && bodyStatus !== 0) {
    throw new LocoResponseError(`${command} failed: body.status=${bodyStatus}`, 'provider_rejection', {
      serverStatus: bodyStatus,
      responseStatusSource: 'body',
    })
  }
}

function writeResult(response: LocoPacket, chatId: string) {
  if (!Number.isSafeInteger(response.statusCode) ||
      (response.body?.status !== undefined && !Number.isSafeInteger(response.body.status))) {
    throw new Error('WRITE acknowledgement status invalid')
  }
  try {
    assertLocoOk(response, 'WRITE')
  } catch (error) {
    if (error instanceof LocoResponseError && error.responseFailureKind === 'provider_rejection' &&
        error.serverStatus !== undefined) {
      return { success: false as const, status_code: error.serverStatus }
    }
    throw error
  }
  const logId = positiveSignedInt64String(response.body.logId)
  if (logId === null || (response.body.chatId !== undefined &&
      positiveSignedInt64String(response.body.chatId) !== chatId)) {
    throw new Error('WRITE acknowledgement identity invalid')
  }
  return { success: true as const, status_code: 0, chat_id: chatId, log_id: logId }
}

// Inverse only of node-kakao 8512e469 OpenUploadApiClient's three link-image
// URL builders. No arbitrary display URL, upload, decoding or guessed default.
function nicknameProfile(record: Record<string, unknown>, nickname: unknown) {
  if (record.ptp !== 2 || !validNickname(nickname)) return undefined
  const images = [record.pi, record.fpi, record.opi,
    record.profileImageUrl, record.fullProfileImageUrl, record.originalProfileImageUrl]
    .filter(value => value !== undefined && value !== null && value !== '')
  if (images.length === 0) return undefined
  const keys = images.map(value => typeof value === 'string'
    ? /^https?:\/\/open\.kakaocdn\.net\/dn\/([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)\/img(?:_s|_l)?\.jpg$/.exec(value)?.[1]
    : undefined)
  const key = keys[0]
  if (!key || key.length > 1024 || keys.some(value => value !== key)) return undefined
  return { nickname, profile_path: key }
}

function validNickname(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 80 &&
    !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)
}

function privilegeBit(value: unknown, bit: bigint): boolean | null {
  // INFOLINK pv is BSON int64. The packet decoder promotes small values to
  // numbers but keeps large masks as Long; never flatten those to Number.
  if (typeof value !== 'number' && (!value || typeof value !== 'object' || Array.isArray(value))) return null
  const normalized = readStateId(value)
  if (normalized === null) return null
  const mask = BigInt(normalized)
  if (mask > MAX_SIGNED_INT64) return null
  return (mask & bit) !== 0n
}

// LinkPrivilegeMask (KiwiTalk talk-loco-client openlink): ANY_PROFILE_ALLOWED 32, USE_PASSCODE 64.
const anyProfileAllowed = (value: unknown) => privilegeBit(value, 32n)
const passcodeRequired = (value: unknown) => privilegeBit(value, 64n)

// A passcode as a person types it: bounded, without control characters.
function validPasscode(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64 &&
    !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)
}

function validJoinToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 1024 && /^[\x21-\x7e]+$/.test(value)
}

function formatMember(member: Record<string, unknown>): KakaoMember {
  const anonymous = nicknameProfile(member, member.nickName)
  return {
    user_id: longToString(member.userId),
    nickname: typeof member.nickName === 'string' ? member.nickName : '',
    profile_image_url: nullableString(member.profileImageUrl ?? member.pi),
    full_profile_image_url: nullableString(member.fullProfileImageUrl ?? member.fpi),
    original_profile_image_url: nullableString(member.originalProfileImageUrl ?? member.opi),
    status_message: nullableString(member.statusMessage),
    country_iso: nullableString(member.countryIso),
    user_type: nullableNumber(member.type),
    open_token: nullableNumber(member.opt),
    open_profile_link_id: isNonZeroLong(member.pli) ? longToString(member.pli) : null,
    open_permission: nullableNumber(member.mt),
    ...(typeof member.ptp === 'number' && Number.isSafeInteger(member.ptp) && member.ptp > 0
      ? { open_profile_type: member.ptp } : {}),
    ...(anonymous ? { open_nickname_profile: anonymous } : {}),
  }
}

function memberIdKey(member: Record<string, unknown>): string | null {
  const value = member.userId
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  }
  if (!value || typeof value !== 'object' || !('low' in value) || !('high' in value)) {
    return null
  }
  const { low, high } = value as {
    low: unknown
    high: unknown
  }
  if (
    !Number.isInteger(low) ||
    !Number.isInteger(high) ||
    (low as number) < -0x80000000 ||
    (low as number) > 0xffffffff ||
    (high as number) < -0x80000000 ||
    (high as number) > 0xffffffff
  ) {
    return null
  }
  const numeric = (BigInt((high as number) >>> 0) << 32n) | BigInt((low as number) >>> 0)
  // The exact unsigned 64-bit decimal, as longToString, displayMemberIds and
  // parseLong use; open-chat members carry IDs above 2^53.
  return numeric > 0n ? numeric.toString() : null
}

function mergeMemberRecords(
  primaryMembers: Array<Record<string, unknown>>,
  fallbackMembers: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = []
  const indexByUserId = new Map<string, number>()

  const upsert = (member: Record<string, unknown>) => {
    const userId = memberIdKey(member)
    if (!userId) return

    const existingIndex = indexByUserId.get(userId)
    if (existingIndex === undefined) {
      indexByUserId.set(userId, merged.length)
      merged.push(member)
      return
    }

    merged[existingIndex] = { ...member, ...merged[existingIndex] }
  }

  for (const member of primaryMembers) upsert(member)
  for (const member of fallbackMembers) upsert(member)

  return merged
}

type MemberRecordSource = KakaoTalkMemberRecordFailure['source']

function memberIdShape(value: unknown): 'safe' | 'overSafe' | 'nonPositive' | 'missing' | 'other' {
  if (value === undefined || value === null) return 'missing'
  let numeric: bigint
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return 'other'
    numeric = BigInt(value)
  } else if (typeof value === 'object' && 'low' in value && 'high' in value) {
    const { low, high } = value as { low: unknown; high: unknown }
    if (!Number.isInteger(low) || !Number.isInteger(high) ||
        (low as number) < -0x80000000 || (low as number) > 0xffffffff ||
        (high as number) < -0x80000000 || (high as number) > 0xffffffff) return 'other'
    // The same unsigned reading memberIdKey uses.
    numeric = (BigInt((high as number) >>> 0) << 32n) | BigInt((low as number) >>> 0)
  } else {
    return 'other'
  }
  if (numeric <= 0n) return 'nonPositive'
  return numeric <= BigInt(Number.MAX_SAFE_INTEGER) ? 'safe' : 'overSafe'
}

function memberRecordError(
  value: unknown,
  source: MemberRecordSource,
  rule: KakaoTalkMemberRecordFailure['rule'],
  activeCount: number | null,
): MemberRecordError {
  const failure: KakaoTalkMemberRecordFailure = {
    source, rule, recordCount: Array.isArray(value) ? value.length : null, activeCount,
    safeIds: 0, overSafeIds: 0, nonPositiveIds: 0, missingIds: 0, otherIds: 0, nonObjects: 0, duplicates: 0,
  }
  const seen = new Set<string>()
  for (const raw of Array.isArray(value) ? value : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      failure.nonObjects++
      continue
    }
    const shape = memberIdShape((raw as Record<string, unknown>).userId)
    failure[`${shape}Ids` as 'safeIds' | 'overSafeIds' | 'nonPositiveIds' | 'missingIds' | 'otherIds']++
    const id = memberIdKey(raw as Record<string, unknown>)
    if (id && seen.has(id)) failure.duplicates++
    if (id) seen.add(id)
  }
  const message = rule === 'not_array' ? `${source} member snapshot missing` : `${source} member snapshot invalid`
  return new MemberRecordError(message, Object.freeze(failure))
}

// `olu` is Kakao's OpenLinkChannelUserStruct, not an `m` record: its name is
// `nn` and its permission `lmt` (node-kakao structToOpenLinkChannelUserInfo).
// Read as the open member (OpenMemberStruct) it stands for, so the account's
// row keeps its name, photos, open token, profile link and permission. Only
// fields olu actually carries are set (a name only as a string): an entry row
// wins over CHATINFO's when the two are merged, and an absent olu field must
// leave CHATINFO's value in place.
function openLinkUserAsMember(olu: Record<string, unknown>): Record<string, unknown> {
  const member: Record<string, unknown> = { userId: olu.userId }
  if (typeof olu.nn === 'string') member.nickName = olu.nn
  for (const [from, to] of [['pi', 'pi'], ['fpi', 'fpi'], ['opi', 'opi'], ['opt', 'opt'], ['pli', 'pli'], ['lmt', 'mt'], ['ptp', 'ptp']]) {
    if (olu[from] !== undefined) member[to] = olu[from]
  }
  return member
}

// The signed-in account's own olu as the profile it uses in this open chat:
// its type (ptp) and, when present, its profile link (pli). An olu without an
// integer type, or with a link that is not a canonical positive int64, names
// no usable profile. A missing type is never filled in from the link.
function openSelfProfile(olu: Record<string, unknown>): KakaoOpenSelfProfile | undefined {
  const type = olu.ptp
  if (typeof type !== 'number' || !Number.isSafeInteger(type) || type < 1) return undefined
  if (olu.pli === undefined || olu.pli === null) return { profile_type: type, link_id: null }
  if (readStateId(olu.pli) === '0') return { profile_type: type, link_id: null }
  const link = positiveSignedInt64String(olu.pli)
  return link === null ? undefined : { profile_type: type, link_id: link }
}

function exactMemberRecords(
  value: unknown,
  source: MemberRecordSource,
  activeCount: number | null = null,
): {
  records: Array<Record<string, unknown>>
  ids: Set<string>
} {
  if (!Array.isArray(value)) {
    throw memberRecordError(value, source, 'not_array', activeCount)
  }
  const records: Array<Record<string, unknown>> = []
  const ids = new Set<string>()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw memberRecordError(value, source, 'not_object', activeCount)
    }
    const record = raw as Record<string, unknown>
    const id = memberIdKey(record)
    if (!id) {
      throw memberRecordError(value, source, 'id_invalid', activeCount)
    }
    if (ids.has(id)) {
      throw memberRecordError(value, source, 'duplicate', activeCount)
    }
    ids.add(id)
    records.push(record)
  }
  return { records, ids }
}

function sameIds(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id))
}

function subsetIds(subset: Set<string>, superset: Set<string>): boolean {
  return [...subset].every((id) => superset.has(id))
}

type MemberView = { records: Array<Record<string, unknown>>; ids: Set<string> }
type ChannelMemberView = MemberView & { activeMembers: number }
type MemberRounds = {
  firstChat: ChannelMemberView
  firstMembers: MemberView
  secondChat: ChannelMemberView
  secondMembers: MemberView
}

// One round's names by exact user ID from its CHATINFO display members and
// GETMEM records. A member both answers name differently, or without a
// non-empty string name, has none in this round.
function roundMemberNames(chat: MemberView, members: MemberView): Map<string, string | null> {
  const names = new Map<string, string | null>()
  for (const record of [...members.records, ...chat.records]) {
    const id = memberIdKey(record)
    if (!id) continue
    const name = typeof record.nickName === 'string' && record.nickName.trim() !== '' ? record.nickName : null
    names.set(id, names.has(id) && names.get(id) !== name ? null : name)
  }
  return names
}

// Names both rounds confirmed: the same exact ID with the same name in each.
// A changed member count, or a round naming more members than the room
// holds, confirms none.
function confirmedMemberNames(rounds: MemberRounds): Array<{ user_id: string; nickname: string }> {
  const { firstChat, firstMembers, secondChat, secondMembers } = rounds
  if (firstChat.activeMembers !== secondChat.activeMembers) return []
  const first = roundMemberNames(firstChat, firstMembers)
  const second = roundMemberNames(secondChat, secondMembers)
  if (first.size > firstChat.activeMembers || second.size > secondChat.activeMembers) return []
  const confirmed: Array<{ user_id: string; nickname: string }> = []
  for (const [id, name] of second) {
    if (name !== null && first.get(id) === name) confirmed.push({ user_id: id, nickname: name })
  }
  return confirmed
}

class RoomNoLongerCurrent extends Error {
  constructor(readonly reason: 'missing' | 'left' | 'invalid') {
    super('CHATINFO response invalid or left room')
  }
}

function channelMemberView(info: ChannelInfoData): {
  activeMembers: number
  records: Array<Record<string, unknown>>
  ids: Set<string>
} {
  const activeMembers = requiredNonNegativeInteger(info.activeMembersCount, 'activeMembersCount')
  const displayMembers = exactMemberRecords(info.displayMembers ?? [], 'CHATINFO', activeMembers)
  if (displayMembers.records.length > activeMembers) {
    throw memberRecordError(info.displayMembers, 'CHATINFO', 'exceeds_active', activeMembers)
  }
  return {
    activeMembers,
    ...displayMembers,
  }
}

function formatMessages(
  logs: Array<Record<string, unknown>>,
  count: number,
  chatId: string,
  nameCache: MemberNameCache,
  observe?: HistoryObserver,
): KakaoMessage[] {
  // Select the suffix before projecting it. Wall-clock ties or reversals must
  // not discard a newer native log that the caller can no longer recover.
  logs.sort((left, right) => {
    const a = BigInt(longToString(left.logId))
    const b = BigInt(longToString(right.logId))
    return a < b ? -1 : a > b ? 1 : 0
  })

  const selected = logs.slice(-count)
  if (observe) {
    try {
      const collected = new Set(logs.map(log => longToString(log.logId)))
      const kept = new Set(selected.map(log => longToString(log.logId)))
      observe({ method: 'getMessages', result: 'suffix_selection', distinct: collected.size, selected: selected.length },
        id => collected.has(id), id => kept.has(id))
    } catch { /* Delivery never depends on the observer. */ }
  }
  return selected.map((log) => formatForwardMessage(log, chatId, nameCache))
}

function formatForwardMessage(log: Record<string, unknown>, chatId: string, nameCache: MemberNameCache): KakaoMessage {
  const rawRevision = log.revision
  const revision = rawRevision == null ? undefined : readStateId(rawRevision)
  // The shared ID parser is unsigned; revisions are nonnegative signed int64.
  if (revision === null || (revision !== undefined && BigInt(revision) > MAX_SIGNED_INT64) ||
      (rawRevision && typeof rawRevision === 'object' && !Long.isLong(rawRevision))) {
    throw new KakaoTalkError('message_revision_invalid', 'message_revision_invalid')
  }
  return {
    log_id: longToString(log.logId),
    ...(revision === undefined ? {} : { revision }),
    type: log.type as number,
    author_id: log.authorId as number,
    author_name: nameCache.lookup(chatId, log.authorId as number),
    message: log.message as string,
    attachment: parseAttachmentJson(log.attachment),
    sent_at: log.sendAt as number,
  }
}

type HistoryMethod = 'MCHATLOGS' | 'SYNCMSG' | 'CHATINFO'
type HistoryEvidence =
  | { method: HistoryMethod; result: 'closed' | 'rejected' | 'invalid_status'; status?: number; source?: string }
  | { method: HistoryMethod; result: 'response'; shape?: 'missing' | 'null' | 'invalid' | 'array'
      rawRows?: number; rowsBeyondCursor?: number; validRows?: boolean; eof?: boolean; isOK?: boolean }
  | { method: 'getMessages'; result: 'suffix_selection'; distinct: number; selected: number }
  | { method: HistoryMethod; result: 'cursor_filter'; afterCursor: number; distinct: number; selected: number }
type HistoryObserver = (evidence: HistoryEvidence, contains?: (logId: string) => boolean,
  selected?: (logId: string) => boolean) => void

// Keep the original acknowledgement and validation owners. A synthetic close
// is not a server reply. Only expose membership predicates, never packet data.
function checkHistoryResponse(response: LocoPacket, method: HistoryMethod, chatId: string,
  observe?: HistoryObserver, requestedCursor?: Long) {
  try {
    assertLocoOk(response, method)
  } catch (error) {
    if (observe) {
      try {
        if (error instanceof LocoResponseError && error.responseFailureKind === 'provider_rejection') {
          observe({ method, result: 'rejected', status: error.serverStatus, source: error.responseStatusSource })
        } else {
          observe({ method, result: isSyntheticConnectionClose(response) ? 'closed' : 'invalid_status' })
        }
      } catch { /* Observers cannot replace the first failure. */ }
    }
    throw error
  }
  if (!observe) return
  try {
    if (method === 'CHATINFO') return void observe({ method, result: 'response' })
    const { chatLogs, eof, isOK } = response.body
    const shape = Array.isArray(chatLogs) ? 'array' : chatLogs === undefined ? 'missing' : chatLogs === null ? 'null' : 'invalid'
    const evidence: HistoryEvidence = { method, result: 'response', shape }
    if (typeof eof === 'boolean') evidence.eof = eof
    if (typeof isOK === 'boolean') evidence.isOK = isOK
    if (!Array.isArray(chatLogs)) return void observe(evidence)
    const ids = new Set<string>()
    // The recent reader checks page progress but does not filter individual
    // rows. Report that boundary separately from its final suffix selection.
    const boundary = requestedCursor && BigInt(requestedCursor.toUnsigned().toString())
    let beyond = 0
    let valid = true
    for (const log of chatLogs) {
      const id = historyRowId(log, chatId)
      if (id === null) valid = false
      else {
        ids.add(id)
        if (boundary !== undefined && BigInt(id) > boundary) beyond++
      }
    }
    if (boundary !== undefined && valid) evidence.rowsBeyondCursor = beyond
    observe({ ...evidence, rawRows: chatLogs.length, validRows: valid }, valid ? id => ids.has(id) : undefined)
  } catch { /* Do not alter delivery, retries or validation. */ }
}

function buildMessagePage(
  logs: Array<Record<string, unknown>>,
  count: number,
  cursor: Long,
  protocolComplete: boolean,
  chatId: string,
  nameCache: MemberNameCache,
  observe?: HistoryObserver,
  method: HistoryMethod = 'MCHATLOGS',
): KakaoMessagePage {
  const cursorValue = BigInt(cursor.toString())
  let afterCursor = 0
  const unique = new Map<string, Record<string, unknown>>()

  for (const log of logs) {
    const logId = longToString(log.logId)
    if (BigInt(logId) <= cursorValue) continue
    afterCursor++
    if (!unique.has(logId)) unique.set(logId, log)
  }

  const ordered = [...unique.entries()].sort(([left], [right]) => {
    const a = BigInt(left)
    const b = BigInt(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
  const selected = ordered.slice(0, count)
  const nextCursor = selected.at(-1)?.[0] ?? null
  if (observe) {
    try {
      const passed = new Set(unique.keys())
      const kept = new Set(selected.map(([id]) => id))
      observe({ method, result: 'cursor_filter', afterCursor, distinct: unique.size, selected: selected.length },
        id => passed.has(id), id => kept.has(id))
    } catch { /* A diagnostic sink cannot invalidate this page. */ }
  }

  return {
    messages: selected.map(([, log]) => formatForwardMessage(log, chatId, nameCache)),
    next_cursor: nextCursor,
    complete: protocolComplete && ordered.length <= count,
  }
}

function buildReplyExtra(target: KakaoReplyTarget): KakaoReplyExtra {
  return {
    attach_only: false,
    attach_type: target.type,
    src_logId: target.log_id,
    src_userId: target.author_id,
    src_message: target.message,
    src_type: target.type,
    src_mentions: [],
    mentions: [],
  }
}

// Each single-media send: its message type, the extension assumed for a name
// without one, and the code of its outcome-unknown error.
const SINGLE_MEDIA = {
  photo: { msgType: KAKAO_MESSAGE_TYPE.PHOTO, extension: 'jpg', unknownCode: 'send_photo_failed' },
  video: { msgType: KAKAO_MESSAGE_TYPE.VIDEO, extension: 'mp4', unknownCode: 'send_video_failed' },
  audio: { msgType: KAKAO_MESSAGE_TYPE.AUDIO, extension: 'm4a', unknownCode: 'send_audio_failed' },
  file: { msgType: KAKAO_MESSAGE_TYPE.FILE, extension: '', unknownCode: 'send_file_failed' },
} as const

export class KakaoTalkClient {
  private oauthToken: string | null = null
  private userId: string | null = null
  private deviceUuid: string | null = null
  private deviceType: KakaoDeviceType = 'tablet'
  private state: SessionState | null = null
  private initPromise: Promise<SessionState> | null = null
  private closed = false
  private readonly membershipPushes = new MembershipPushEvidence()
  private pushHandlers = new Set<KakaoPushHandler>()
  private sessionEventHandlers = new Set<KakaoSessionEventHandler>()
  private nameCache = new MemberNameCache()
  // Entry progress handed out by failed entries; each continues at most once.
  private memberEntryProgress = new WeakMap<KakaoMemberEntryProgress, MemberEntryProgressState>()
  // Per session and room: the read positions its first CHATONROOM answered.
  // The server answers a/w on that first entry only, so it is never repeated.
  private entryWatermarks = new WeakMap<SessionState, Map<string, Promise<KakaoReadWatermarks>>>()
  // Where media bytes go. The defaults are the real media connection and fetch.
  private mediaIo: MediaIo = {}
  // Media sends in flight; close() ends the HTTP uploads that need this session.
  private readonly mediaCloses = new Set<AbortController>()

  private readonly connectionAdmission: KakaoConnectionAdmission | undefined
  private admissionSequence = 0
  private admissionController: AbortController | null = null
  private admissionFailure: ConnectionAdmissionFailureCode | null = null

  constructor(options: KakaoTalkClientOptions = {}) {
    try {
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error()
      const admission = options.connectionAdmission
      if (admission !== undefined && typeof admission !== 'function') throw new Error()
      this.connectionAdmission = admission
    } catch {
      throw new KakaoTalkError('Invalid connection admission options', 'connection_admission_failed')
    }
  }

  async login(
    credentials?: { oauthToken: string; userId: string; deviceUuid?: string; deviceType?: KakaoDeviceType },
    accountId?: string,
  ): Promise<this> {
    if (credentials) {
      if (!credentials.oauthToken) throw new KakaoTalkError('OAuth token is required', 'missing_token')
      if (!credentials.userId) throw new KakaoTalkError('User ID is required', 'missing_user_id')
      this.oauthToken = credentials.oauthToken
      this.userId = credentials.userId
      this.deviceUuid = credentials.deviceUuid ?? `agent-messenger-${credentials.userId}`
      this.deviceType = credentials.deviceType ?? 'tablet'
      return this
    }
    const { ensureKakaoAuth } = await import('./ensure-auth')
    const account = await ensureKakaoAuth(accountId)
    return this.login({
      oauthToken: account.oauth_token,
      userId: account.user_id,
      deviceUuid: account.device_uuid,
      deviceType: account.device_type,
    })
  }

  getCredentials(): { oauthToken: string; userId: string; deviceUuid: string; deviceType: KakaoDeviceType } {
    this.ensureAuth()
    return {
      oauthToken: this.oauthToken!,
      userId: this.userId!,
      deviceUuid: this.deviceUuid!,
      deviceType: this.deviceType,
    }
  }

  private ensureAuth(): void {
    if (this.oauthToken === null) {
      throw new KakaoTalkError('Not authenticated. Call .login() first.', 'not_authenticated')
    }
  }

  private async ensureSession(): Promise<SessionState> {
    this.ensureAuth()
    if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
    if (this.admissionFailure) throw new KakaoTalkError('Connection admission blocked', this.admissionFailure)
    if (this.state) return this.state

    // Guard against concurrent init — reuse the in-flight promise
    const isOwner = !this.initPromise
    if (!this.initPromise) {
      // Publish the owner before user admission code can reenter acquisition.
      this.initPromise = this.connectionAdmission
        ? Promise.resolve().then(() => this.connectWithAdmission())
        : this.connect()
    }

    try {
      const state = await this.initPromise
      // close() may have been called while we were awaiting connect()
      if (this.closed) {
        state.session.close()
        throw new KakaoTalkError('Client is closed', 'client_closed')
      }
      const wasNew = this.state !== state
      this.state = state
      if (isOwner && wasNew) {
        this.emitSessionEvent({ type: 'connected', userId: this.userId! })
      }
      return state
    } catch (error) {
      // Reset so next call retries cleanly; connect() already wraps in KakaoTalkError
      this.state = null
      this.initPromise = null
      throw error
    }
  }

  async acquireSession(): Promise<LocoSession> {
    const state = await this.ensureSession()
    return state.session
  }

  onPush(handler: KakaoPushHandler): () => void {
    this.pushHandlers.add(handler)
    return () => {
      this.pushHandlers.delete(handler)
    }
  }

  onSessionEvent(handler: KakaoSessionEventHandler): () => void {
    this.sessionEventHandlers.add(handler)
    return () => {
      this.sessionEventHandlers.delete(handler)
    }
  }

  isConnected(): boolean {
    return this.state !== null && !this.closed
  }

  private async executeWithReconnect<T>(operation: (state: SessionState) => Promise<T>): Promise<T> {
    let state = await this.ensureSession()
    try {
      return await operation(state)
    } catch (error) {
      // Only retry when the session we started with is dead (desktop app eviction,
      // network drop, etc.). Comparing session identity (not just null) handles the case
      // where a concurrent call already reconnected and replaced this.state.
      if (this.state?.session === state.session) throw error

      try {
        state.session.close()
      } catch {}
      // initPromise is intentionally NOT cleared here: a concurrent caller may already
      // be awaiting an in-flight replacement, and starting a parallel one would send a
      // second LOGINLIST with the same duuid — re-introducing the very self-eviction
      // this layer prevents. Lifecycle paths (onClose / invalidateSession) own that field.
      state = await this.ensureSession()
      return operation(state)
    }
  }

  private blockConnectionAdmission(code: ConnectionAdmissionFailureCode): KakaoTalkError {
    if (this.admissionFailure === null) {
      this.admissionFailure = code
      this.emitSessionEvent({ type: 'connection_blocked', code })
    }
    return new KakaoTalkError('Connection admission blocked', this.admissionFailure)
  }

  private async connectWithAdmission(): Promise<SessionState> {
    if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
    const credentials = this.getCredentials()
    const controller = new AbortController()
    this.admissionController = controller
    const { signal } = controller
    const context: KakaoConnectionAdmissionContext = Object.freeze({
      attemptSequence: ++this.admissionSequence,
      signal,
    })
    let onAbort!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new KakaoTalkError('Client is closed', 'client_closed'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      let admitted: boolean
      try {
        // Race observes late rejection too, even when the callback ignores abort.
        admitted = await Promise.race([
          Promise.resolve().then(() => {
            if (signal.aborted) throw new KakaoTalkError('Client is closed', 'client_closed')
            return this.connectionAdmission!(context)
          }),
          cancelled,
        ])
      } catch {
        if (this.closed || signal.aborted) throw new KakaoTalkError('Client is closed', 'client_closed')
        throw this.blockConnectionAdmission('connection_admission_failed')
      }
      if (this.closed || signal.aborted) throw new KakaoTalkError('Client is closed', 'client_closed')
      if (
        credentials.oauthToken !== this.oauthToken ||
        credentials.userId !== this.userId ||
        credentials.deviceUuid !== this.deviceUuid ||
        credentials.deviceType !== this.deviceType
      ) {
        throw this.blockConnectionAdmission('connection_admission_failed')
      }
      if (admitted !== true) throw this.blockConnectionAdmission('connection_admission_denied')
      // No await before connect takes ownership; use the admitted tuple for its I/O.
      return this.connect(credentials)
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.admissionController === controller) this.admissionController = null
    }
  }

  private async connect(credentials?: ReturnType<KakaoTalkClient['getCredentials']>): Promise<SessionState> {
    const session = new LocoSession()
    session.onPush((packet) => this.dispatchPush(session, packet))
    session.onClose(() => {
      if (this.state?.session === session) {
        this.state = null
        this.initPromise = null
        this.emitSessionEvent({ type: 'disconnected' })
      }
    })

    let stage: KakaoTalkConnectFailure['stage'] = 'sync_read'
    const observation = observeConnect()
    try {
      const syncState = await loadSyncState(credentials?.deviceUuid ?? this.deviceUuid!)
      stage = 'session_login'
      observation.enter('session_prepare')
      const loginResult = await session.login(
        credentials?.oauthToken ?? this.oauthToken!,
        credentials?.userId ?? this.userId!,
        credentials?.deviceUuid ?? this.deviceUuid!,
        syncState,
        credentials?.deviceType ?? this.deviceType,
        observation,
      )

      stage = 'sync_merge'
      observation.enter('sync_merge')
      const newSyncState = mergeSyncState(syncState, loginResult)
      stage = 'sync_save'
      observation.enter('sync_save')
      await saveSyncState(credentials?.deviceUuid ?? this.deviceUuid!, newSyncState)

      stage = 'name_cache'
      observation.enter('name_cache')
      this.nameCache.ingest((loginResult.chatDatas ?? []) as ChatData[])

      return { session, loginResult }
    } catch (error) {
      const { error: cause, trace } = observation.recordFailure(error)
      try {
        session.close()
      } catch {
        // Cleanup must not replace the failed connect's original cause.
      }
      const rejection = isLoginResponseError(cause) ? cause : undefined
      const systemCode = getErrorProperty(cause, 'code')
      throw new KakaoTalkError(cause instanceof Error ? cause.message : String(cause), rejection?.code ?? 'login_failed', {
        cause,
        serverStatus: rejection?.serverStatus,
        connectFailure: rejection ? undefined : {
          stage,
          reason: CONNECT_FAILURE_CODES.find(code => code === systemCode) ?? 'unknown',
        },
        connectTrace: trace,
      })
    }
  }

  private dispatchPush(session: LocoSession, packet: LocoPacket): void {
    // Only fan out pushes from the currently adopted session. While state is null
    // (pre-adoption during connect, or post-invalidation during reconnect) the
    // packet is discarded — we never want a not-yet-adopted or already-dead session
    // to reach subscribers and look "live".
    if (this.state?.session !== session) return

    this.membershipPushes.observe(session, packet, positiveSignedInt64String)

    if (packet.method === 'KICKOUT') {
      this.emitSessionEvent({ type: 'kicked', reason: 'Session kicked — another device logged in' })
      this.invalidateSession(session)
      return
    }

    if (packet.method === 'CHANGESVR') {
      for (const handler of this.pushHandlers) {
        try {
          handler(packet)
        } catch {}
      }
      this.invalidateSession(session)
      this.emitSessionEvent({ type: 'disconnected' })
      this.ensureSession().catch(() => {
        // ensureSession already cleared state on failure; subsequent API calls will retry
        // and surface the error. Listeners do not receive 'connected' until a reconnect
        // succeeds, which is the correct outcome.
      })
      return
    }

    for (const handler of this.pushHandlers) {
      try {
        handler(packet)
      } catch {}
    }
  }

  private invalidateSession(session: LocoSession): void {
    if (this.state?.session === session) {
      this.state = null
      this.initPromise = null
    }
    try {
      session.close()
    } catch {}
  }

  private emitSessionEvent(event: KakaoSessionEvent): void {
    for (const handler of this.sessionEventHandlers) {
      try {
        handler(event)
      } catch {}
    }
  }

  async getChats(options?: { all?: boolean; search?: string; resolveTitles?: boolean }): Promise<KakaoChat[]> {
    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const allChats: ChatData[] = []
        const seenChatIds = new Set<string>()

        collectChats((loginResult.chatDatas ?? []) as ChatData[], allChats, seenChatIds)

        // Paginate via LCHATLIST when explicitly requested (--all / --search) OR when
        // the login snapshot is empty. New device registrations often return an empty
        // chatDatas with eof=true because the server has no prior sync state for the
        // device — LCHATLIST fetches the canonical chat list regardless of device history.
        const snapshotEmpty = allChats.length === 0
        if (options?.all || options?.search || snapshotEmpty) {
          let cursor: ChatListResponse = loginResult
          let pages = 0
          const requireCompleteList = options?.all === true

          while (pages < MAX_PAGES) {
            // Trust eof only when the snapshot had data. When the snapshot was empty
            // (new device), ignore eof for the first iteration so we always attempt
            // at least one LCHATLIST call.
            if (cursor.eof && !snapshotEmpty) break
            if (cursor.eof && snapshotEmpty && pages > 0) break

            const lastTokenId = bsonToLong(cursor.lastTokenId)
            const lastChatId = bsonToLong(cursor.lastChatId)

            const response = await session.getChatList(lastTokenId, lastChatId)
            if (requireCompleteList) assertLocoOk(response, 'LCHATLIST')
            const body = response.body as unknown as ChatListResponse
            if (requireCompleteList && !Array.isArray(body.chatDatas)) {
              throw new Error('LCHATLIST pagination incomplete: chatDatas unavailable')
            }
            const chatDatas = (body.chatDatas ?? []) as ChatData[]
            cursor = body
            pages++

            if (chatDatas.length === 0) {
              if (requireCompleteList && body.eof !== true) {
                throw new Error('LCHATLIST pagination incomplete: empty non-EOF page')
              }
              break
            }

            collectChats(chatDatas, allChats, seenChatIds)
            this.nameCache.ingest(chatDatas)
          }

          if (requireCompleteList && cursor.eof !== true) {
            throw new Error(`LCHATLIST pagination incomplete after ${pages} pages`)
          }
        }

        allChats.sort((a, b) => ((b.o as number) ?? 0) - ((a.o as number) ?? 0))

        let results = allChats
        if (options?.search) {
          results = allChats.filter((c) => matchesSearch(c, options.search!))
        }

        const headers = options?.resolveTitles
          ? await Promise.all(
              results.map((chat) => this.fetchChatHeader(session, parseLong(longToString(chat.c)), chat)),
            )
          : null

        return results.map((chat, i) =>
          formatChat(chat, headers ? headers[i].title : null, this.nameCache, headers?.[i].team),
        )
      } catch (error) {
        throw wrapError(error, 'get_chats_failed')
      }
    })
  }

  /**
   * Read only CHATINFO metadata for this exact room; no CHATONROOM, name,
   * message or profile resolution. IDs use unsigned BSON 64-bit bit patterns
   * (0..2^64-1), matching longToString; input chatId must be positive canonical
   * decimal. Unusable/missing log IDs stay null, and zero is not a write target.
   * unread_count requires invalidNewMessageCount === false and a safe count.
   */
  async getChatReadState(chatId: string): Promise<KakaoChatReadState> {
    const parsedChatId = parseReadStateInput(chatId, 'chat')
    const session = await this.acquireSession()
    try {
      return this.decodeChatReadState(session, await session.getChannelInfo(parsedChatId), chatId)
    } catch (error) {
      throw wrapError(error, 'get_chat_read_state_failed', { classifyResponseFailure: true })
    }
  }

  /** One CHATINFO on an already ready session; never acquire, connect or replay. */
  async getChatReadStateOnce(chatId: string, options: { signal?: AbortSignal } = {}): Promise<KakaoChatReadState> {
    const parsedChatId = parseReadStateInput(chatId, 'chat')
    options.signal?.throwIfAborted()
    const session = this.state?.session
    if (!session || this.closed) {
      throw new KakaoTalkError('Read state session unavailable before dispatch', 'get_chat_read_state_not_dispatched')
    }
    try {
      const response = await session.getChannelInfo(parsedChatId)
      options.signal?.throwIfAborted()
      this.assertHistorySession(session)
      const result = this.decodeChatReadState(session, response, chatId)
      this.assertHistorySession(session)
      return result
    } catch (error) {
      throw wrapError(error, 'get_chat_read_state_failed', { classifyResponseFailure: true })
    }
  }

  /** Bounded identity observation for an existing open room, never JOIN or reconnect.
   * At most eight packets: CHATINFO, CHATINFO[, INFOLINK title],
   * CHATINFO/GETMEM twice, INFOLINK identity. All share one captured session.
   */
  async getOpenRoomIdentityOnce(chatId: string, linkId: string, options: { signal?: AbortSignal } = {}): Promise<{
    read_state: KakaoChatReadState; chat: KakaoChat; members: KakaoMemberSnapshot; link: KakaoOpenLink
  }> {
    const cid = parseReadStateInput(chatId, 'chat')
    const lid = parsePositiveSignedInt64(linkId, 'link')
    const state = this.state
    const session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Open room identity session unavailable or replaced', 'get_open_room_identity_failed')
      }
    }
    check()
    try {
      const response = await session!.getChannelInfo(cid)
      check()
      const read_state = this.decodeChatReadState(session!, response, chatId)
      if (!isOpenKakaoChatType(read_state.type) || read_state.link_id !== linkId) {
        throw new Error('open_room_identity_link_mismatch')
      }
      const chat = await this.getChatOnSession(session!, cid, chatId, check)
      check()
      const members = await this.getMemberSnapshotOnSession(session!, cid, chatId, check)
      check()
      const link = await this.getOpenLinkOnSession(session!, lid, linkId, check)
      check()
      return { read_state, chat, members, link }
    } catch (error) {
      throw wrapError(error, 'get_open_room_identity_failed', { classifyResponseFailure: true })
    }
  }

  private checkedRoomInfo(session: LocoSession, response: LocoPacket, room: string): ChannelInfoData {
    assertLocoOk(response, 'CHATINFO')
    if (response.body.chatInfo == null) throw new RoomNoLongerCurrent('missing')
    let info: ChannelInfoData
    try {
      info = extractChannelInfo(response.body, room)
    } catch {
      throw new RoomNoLongerCurrent('invalid')
    }
    // The legacy long conversion alone may round or truncate the supplied room ID.
    if (readStateId(info.chatId) !== room) throw new RoomNoLongerCurrent('invalid')
    if (info.left !== undefined && info.left !== false) {
      this.membershipPushes.retire(session, room)
      throw new RoomNoLongerCurrent(info.left === true ? 'left' : 'invalid')
    }
    return info
  }

  private decodeChatReadState(session: LocoSession, response: LocoPacket, chatId: string): KakaoChatReadState {
    const info = this.checkedRoomInfo(session, response, chatId)
    const type = requiredChatType(info.type)
    if ((typeof type === 'number' && !Number.isSafeInteger(type)) || (typeof type === 'string' && !type.trim())) {
      throw new Error('CHATINFO response invalid type')
    }
    const linkId = isOpenKakaoChatType(type) ? readStateId(info.li) : null
    return {
      chat_id: chatId,
      type,
      last_message_id: readStateId(info.lastLogId),
      last_read_message_id: readStateId(info.lastSeenLogId),
      link_id: linkId === '0' ? null : linkId,
      open_direct: isOpenKakaoChatType(type) && typeof info.directChat === 'boolean' ? info.directChat : null,
      unread_count:
        info.invalidNewMessageCount === false &&
        Number.isSafeInteger(info.newMessageCount) &&
        (info.newMessageCount as number) >= 0
          ? (info.newMessageCount as number)
          : null,
    }
  }

  /**
   * Fetch one chat directly by id via read-only CHATINFO.
   *
   * Unlike `getChats()`, this does not depend on the login-time snapshot or
   * LCHATLIST pagination, so a room first observed from a live push can be
   * resolved without interpreting protocol fields outside this SDK.
   * The returned chat type preserves numeric values and non-empty protocol
   * strings, including DirectChat, MultiChat, PlusChat, MemoChat, OM, and OD;
   * unknown non-empty strings are preserved for forward compatibility.
   */
  async getChatOnce(chatId: string, options: { signal?: AbortSignal; observeActive?: boolean } = {}): Promise<KakaoChat> {
    const cid = parseChatId(chatId), state = this.state, session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Room snapshot session unavailable or replaced', 'get_room_snapshot_failed')
      }
    }
    check()
    const result = await this.getChatOnSession(session!, cid, longToString(cid), check, options.observeActive)
    check()
    return result
  }

  /**
   * Find one chat in the present session's chat list (LCHATLIST from its
   * start), without reconnecting or any other request kind than CHATINFO for
   * the found chat's header (and INFOLINK for an untitled open chat). A room
   * this account was member-invited into after login is refused by CHATINFO on
   * the same session, while a new login lists it; this read lets a caller ask the list. Read-only. chatId must be a
   * canonical positive uint64. Resolves null when this read of the list, to
   * EOF, did not show the chat: that is no evidence the account is not in it.
   * A refused header read leaves title null and team absent.
   */
  async findChatInListOnce(chatId: string, options: { signal?: AbortSignal } = {}): Promise<KakaoChat | null> {
    const cid = parseReadStateInput(chatId, 'chat'), wanted = longToString(cid), state = this.state, session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Chat list session unavailable or replaced', 'find_chat_in_list_failed')
      }
    }
    check()
    try {
      let lastTokenId: Long | undefined
      let lastChatId: Long | undefined
      // The first request asks from position 0:0; a page naming it again repeats.
      let lastCursor = '0:0'
      for (let pages = 0; pages < MAX_PAGES; pages++) {
        const response = await session!.getChatList(lastTokenId, lastChatId)
        check()
        assertLocoOk(response, 'LCHATLIST')
        const body = response.body as unknown as ChatListResponse
        if (!Array.isArray(body.chatDatas)) {
          throw new KakaoTalkError('LCHATLIST chatDatas unavailable', 'find_chat_in_list_failed')
        }
        const chatDatas = body.chatDatas as ChatData[]
        const chat = chatDatas.find((candidate) => longToString(candidate.c) === wanted)
        if (chat) {
          this.nameCache.ingest([chat])
          const header = await this.fetchChatHeader(session!, cid, chat, check)
          check()
          return formatChat(chat, header.title, this.nameCache, header.team)
        }
        if (body.eof === true) return null
        if (chatDatas.length === 0) {
          throw new KakaoTalkError('LCHATLIST pagination incomplete: empty non-EOF page', 'find_chat_in_list_failed')
        }
        // The packet decoder promotes a small int64 to a number, so the next
        // page's position is read exactly in every form; a missing or repeated
        // position would ask the same page again.
        const token = readStateId(body.lastTokenId), last = readStateId(body.lastChatId)
        const cursor = token === null || last === null ? null : `${token}:${last}`
        if (cursor === null || cursor === lastCursor) {
          throw new KakaoTalkError('LCHATLIST pagination incomplete: next page position unavailable', 'find_chat_in_list_failed')
        }
        lastCursor = cursor
        lastTokenId = parseLong(token!)
        lastChatId = parseLong(last!)
      }
      throw new KakaoTalkError(`LCHATLIST pagination incomplete after ${MAX_PAGES} pages`, 'find_chat_in_list_failed')
    } catch (error) {
      throw wrapError(error, 'find_chat_in_list_failed', { classifyResponseFailure: true })
    }
  }

  async getChat(chatId: string, options: { observeActive?: boolean } = {}): Promise<KakaoChat> {
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    return this.executeWithReconnect(({ session }) => this.getChatOnSession(session, parsedChatId, normalizedChatId, undefined, options.observeActive))
  }

  private async getChatOnSession(session: LocoSession, parsedChatId: Long, normalizedChatId: string, check?: () => void, observeActive = false): Promise<KakaoChat> {
    check?.()
    try {
      const response = await session.getChannelInfo(parsedChatId)
      check?.()
      const info = this.checkedRoomInfo(session, response, normalizedChatId)
      const body = response.body
      const chat = channelInfoToChatData(info)
      this.nameCache.ingest([chat])
      const team = readTeamMeta(response, normalizedChatId)

      let title = extractTitle(body)
      if (!title && isOpenChat(chat)) {
        const linkId = getOpenLinkId(chat)
        if (linkId) {
          try {
            const openLinkResponse = await session.getOpenLinkInfo([linkId])
            check?.()
            title = extractOpenLinkName(openLinkResponse.body as Record<string, unknown>)
          } catch (error) {
            if (check) throw error
            title = null
          }
        }
      }

      const result = formatChat(chat, title, this.nameCache, team)
      if (observeActive === true) result.explicit_active = info.left === false
      return result
    } catch (error) {
      if (error instanceof RoomNoLongerCurrent && (observeActive === true || error.reason !== 'invalid')) {
        const absent = error.reason === 'missing' || observeActive !== true
        throw new KakaoTalkError(absent ? 'CHATINFO response missing chatInfo' : 'CHATINFO room no longer current', 'get_chat_failed', {
          responseFailureKind: 'transient_or_unknown',
          getChatFailureReason: absent ? 'chat_info_absent' : 'chat_info_not_current',
        })
      }
      throw wrapError(error, 'get_chat_failed', {
        classifyResponseFailure: true,
        classifyGetChatFailure: true,
      })
    }
  }

  /**
   * Resolve the user-set room title via CHATINFO. Returns null on any error
   * (network, malformed response, or no TITLE meta present). Designed to be
   * fire-and-forget per chat — failures don't poison the whole `getChats` call.
   */
  async getChatTitle(chatId: string): Promise<string | null> {
    let parsed: Long
    try {
      parsed = parseLong(chatId)
    } catch {
      return null
    }
    return this.executeWithReconnect(async ({ session, loginResult }) => {
      const chat = (loginResult.chatDatas ?? []).find((c) => String(c.c) === chatId)
      return (await this.fetchChatHeader(session, parsed, chat)).title
    })
  }

  /** The room title and the team-state read from one CHATINFO; a failed read leaves the team unknown. */
  private async fetchChatHeader(
    session: LocoSession,
    chatId: Long,
    chat: ChatData | undefined,
    check?: () => void,
  ): Promise<{ title: string | null; team: boolean | undefined }> {
    let title: string | null = null
    let team: boolean | undefined
    try {
      const response = await session.getChannelInfo(chatId)
      title = extractTitle(response.body as Record<string, unknown>)
      team = readTeamMeta(response, longToString(chatId))
    } catch {
      title = null
      team = undefined
    }

    if (title) return { title, team }
    if (!chat || !isOpenChat(chat)) return { title: null, team }

    const linkId = getOpenLinkId(chat)
    if (!linkId) return { title: null, team }
    // A caller bound to one session stops here once it is replaced, closed or cancelled.
    check?.()

    try {
      const response = await session.getOpenLinkInfo([linkId])
      return { title: extractOpenLinkName(response.body as Record<string, unknown>), team }
    } catch {
      return { title: null, team }
    }
  }

  private assertHistorySession(session: LocoSession): void {
    if (this.closed || this.state?.session !== session) {
      throw new Error('message_history_session_changed')
    }
  }

  /**
   * Fetch one forward-only, lossless history page after `from`.
   *
   * The page never keeps only the newest `count` entries. If the protocol
   * returns more entries than requested, the oldest entries are returned and
   * `complete` remains false so callers can continue from `next_cursor`.
   */
  async getMessagePage(chatId: string, options?: { count?: number; from?: string; onHistoryEvidence?: HistoryObserver }): Promise<KakaoMessagePage> {
    const count = options?.count ?? 100
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new KakaoTalkError('Message page count must be an integer between 1 and 100', 'invalid_message_page_count')
    }
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    const cursor = options?.from ? parseLogId(options.from) : Long.fromNumber(0)

    const session = await this.acquireSession()
    try {
      this.assertHistorySession(session)
      const response = await session.getChatLogs([parsedChatId], [cursor])
      this.assertHistorySession(session)
      checkHistoryResponse(response, 'MCHATLOGS', normalizedChatId, options?.onHistoryEvidence)
      const batch = validatedHistoryRows(response.body.chatLogs ?? [], normalizedChatId)

      if (batch.length > 0) {
        return buildMessagePage(batch, count, cursor, response.body.eof === true, normalizedChatId, this.nameCache, options?.onHistoryEvidence)
      }

      // CHATINFO is read-only and supplies a fresh lastLogId even for rooms
      // absent from the login snapshot. This avoids CHATONROOM, which can
      // advance server-side unread state.
      const chatInfoResponse = await session.getChannelInfo(parsedChatId)
      this.assertHistorySession(session)
      checkHistoryResponse(chatInfoResponse, 'CHATINFO', normalizedChatId, options?.onHistoryEvidence)
      const maxLogId = extractChannelMaxLogId(chatInfoResponse.body as Record<string, unknown>, normalizedChatId)
      if (maxLogId.lessThanOrEqual(cursor.toUnsigned())) {
        return { messages: [], next_cursor: null, complete: true }
      }

      const syncResponse = await session.syncMessages(parsedChatId, 0, cursor, maxLogId)
      this.assertHistorySession(session)
      checkHistoryResponse(syncResponse, 'SYNCMSG', normalizedChatId, options?.onHistoryEvidence)
      if (syncResponse.body.chatLogs != null && !Array.isArray(syncResponse.body.chatLogs)) {
        throw new Error('message_history_invalid')
      }
      const syncBatch = validatedHistoryRows(syncResponse.body.chatLogs ?? [], normalizedChatId)
      // KiwiTalk apply_sync_page admits the whole bounded interval first.
      if (syncBatch.some(log => Long.fromString(readStateId(log.logId)!, true).greaterThan(maxLogId.toUnsigned()))) {
        throw new KakaoTalkError('message_history_invalid', 'message_history_invalid')
      }
      const maxReturned = findMaxLogId(syncBatch, 'logId')
      // Forward page contract of the production SDK18 reader and KiwiTalk's
      // sync_chat_stream: isOK ends the interval. On the real provider every
      // startup interval answered isOK before CHATINFO's lastLogId (request
      // b8c1e9f7, 55 rooms), so requiring that target here rejected all of
      // them. The held count stays zero; the recent reader keeps its stricter
      // suffix proof.
      const protocolComplete =
        syncResponse.body.isOK === true ||
        (maxReturned !== null && maxReturned.toUnsigned().greaterThanOrEqual(maxLogId))

      return buildMessagePage(syncBatch, count, cursor, protocolComplete, normalizedChatId, this.nameCache, options?.onHistoryEvidence, 'SYNCMSG')
    } catch (error) {
      throw wrapError(error, 'get_message_page_failed')
    }
  }

  /** Read the first forward page after a verified watermark on the ready session. */
  async getMessagePageReadOnlyOnce(
    chatId: string,
    options: { from: string; count?: number; signal?: AbortSignal; onHistoryEvidence?: HistoryObserver },
  ): Promise<KakaoMessagePage> {
    const room = parseReadStateInput(chatId, 'chat')
    const cursor = parseReadStateInput(options.from, 'log')
    const count = options.count ?? 50
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new KakaoTalkError('Message page count must be an integer between 1 and 100', 'invalid_message_page_count')
    }

    const { session, check } = this.captureReadySession(options.signal, 'message_history_session_changed')
    try {
      const response = await session.getChatLogs([room], [cursor])
      check()
      checkHistoryResponse(response, 'MCHATLOGS', chatId, options?.onHistoryEvidence)
      const rows = validatedHistoryRows(response.body.chatLogs ?? [], chatId)
      const page = buildMessagePage(rows, count, cursor.toUnsigned(), response.body.eof === true, chatId, this.nameCache, options?.onHistoryEvidence)
      if (!page.messages.length) {
        throw new KakaoTalkError('Forward read did not prove a successor', 'message_history_unavailable')
      }
      return page
    } catch (error) {
      check()
      throw wrapError(error, 'get_message_page_failed')
    }
  }

  /** Recent room opening only: MCHATLOGS, never a read-marking fallback.
   * Reuses the existing page/row owner. Four pages maximum on the captured
   * ready session; an incomplete suffix is unavailable, never an empty success.
   */
  async getRecentMessagesReadOnlyOnce(chatId: string, options: { count?: number; signal?: AbortSignal } = {}): Promise<KakaoMessage[]> {
    parseReadStateInput(chatId, 'chat')
    const count = options.count ?? 20
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new KakaoTalkError('Invalid recent count', 'invalid_message_page_count')
    const state = this.state, session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Recent history session unavailable or replaced', 'message_history_session_changed')
      }
    }
    check()
    return this.getMessagesOnSession(session!, chatId, { count }, check)
  }

  async getMessages(chatId: string, options?: { count?: number; from?: string; recentAfter?: string; onHistoryEvidence?: HistoryObserver }): Promise<KakaoMessage[]> {
    const anchor = options?.recentAfter
    const count = options?.count ?? 20
    if (anchor !== undefined) {
      if (options?.from !== undefined || typeof anchor !== 'string' || readStateId(anchor) !== anchor || anchor === '0') {
        throw new KakaoTalkError('Invalid recent history anchor', 'invalid_log_id')
      }
      if (!Number.isInteger(count) || count < 1 || count > 100) {
        throw new KakaoTalkError('Invalid recent count', 'invalid_message_page_count')
      }
    }
    const session = await this.acquireSession()
    if (anchor !== undefined) {
      // The caller observed this real log in the same room. It only chooses
      // the starting position: the provider must still prove the suffix.
      const tail = await this.getMessagesOnSession(session, chatId, { count, from: anchor })
      // getMessagesOnSession orders the distinct rows by native log ID.
      if (tail.length === count && BigInt(tail[0]!.log_id) > BigInt(anchor)) return tail
      // A completed interval can be too short (e.g. after room re-entry).
      // The anchored interval may already have used SYNCMSG. Only bulk EOF
      // from the start may fill the missing prefix; never start a second sync.
      return this.getMessagesOnSession(session, chatId, { count, bulkOnly: true })
    }
    return this.getMessagesOnSession(session, chatId, options)
  }

  private async getMessagesOnSession(session: LocoSession, chatId: string,
    options?: { count?: number; from?: string; bulkOnly?: true; onHistoryEvidence?: HistoryObserver }, readOnlyCheck?: () => void): Promise<KakaoMessage[]> {
    try {
      this.assertHistorySession(session)
      readOnlyCheck?.()
      const count = options?.count ?? 20
      const cursor = options?.from ? parseLong(options.from) : undefined

      const cid = parseLong(chatId)

      const allMessages: Array<Record<string, unknown>> = []
      const seenLogIds = new Set<string>()
      let cur = cursor ?? Long.fromNumber(0)
      let bulkStopped = false
      // MCHATLOGS answered nothing from the room's start (no prefix received).
      let startAnsweredEmpty = false

      try {
        for (let page = 0; page < (readOnlyCheck ? 4 : MAX_PAGES); page++) {
          readOnlyCheck?.()
          const response = await session.getChatLogs([cid], [cur])
          this.assertHistorySession(session)
          readOnlyCheck?.()
          checkHistoryResponse(response, 'MCHATLOGS', chatId, options?.onHistoryEvidence, cur)
          const batch = validatedHistoryRows(response.body.chatLogs ?? [], chatId)
          if (batch.length === 0) {
            // Empty alone does not prove a current suffix. Keep the validated
            // prefix and check the fresh room target before returning it.
            startAnsweredEmpty = cursor === undefined && page === 0
            bulkStopped = true
            break
          }

          for (const log of batch) {
            const lid = longToString(log.logId)
            if (!seenLogIds.has(lid)) {
              seenLogIds.add(lid)
              allMessages.push(log)
            }
          }

          const maxLog = findMaxLogId(batch, 'logId')
          if (!maxLog || maxLog.toUnsigned().lessThanOrEqual(cur.toUnsigned())) {
            throw new KakaoTalkError('message_history_stalled', 'message_history_stalled')
          }
          if (response.body.eof === true) {
            return formatMessages(allMessages, count, chatId, this.nameCache, options?.onHistoryEvidence)
          }

          cur = maxLog
        }
      } catch (error) {
        // A fallback stays on this operation's acquired session; never replay
        // history across a replacement, including a late successful response.
        this.assertHistorySession(session)
        readOnlyCheck?.()
        if (readOnlyCheck) throw error
        if (error instanceof KakaoTalkError ||
            (error instanceof LocoResponseError && error.responseFailureKind === 'provider_rejection')) {
          throw error
        }
        // KiwiTalk apply_sync_page/update_forward retain accepted page progress.
        // Adapt that invariant here: the existing fallback stays on this one
        // session and starts after the prefix, never from the original cursor.
        // This is operation-local RAM, not a durable cross-call checkpoint.
        bulkStopped = true
      }

      if (readOnlyCheck) throw new KakaoTalkError('Recent suffix not proved by bounded read-only pages', 'message_history_unavailable')
      if (!bulkStopped) {
        throw Object.assign(new Error('message_history_page_limit'), {
          historyStage: 'MCHATLOGS', pagesRead: MAX_PAGES,
        })
      }

      if (options?.bulkOnly) throw new Error('message_history_unavailable')

      // CHATONROOM represents entering a room and can advance unread state on
      // the server. Use CHATINFO for a fresh target, then SYNCMSG with zero
      // held logs for the missing interval. Even cnt=0 is not proof of no
      // read side effects, so this operation must never be replayed.
      // A missing/stale login watermark proves neither emptiness nor currency.
      const chatInfoResponse = await session.getChannelInfo(cid)
      this.assertHistorySession(session)
      checkHistoryResponse(chatInfoResponse, 'CHATINFO', chatId, options?.onHistoryEvidence)
      const maxLogId = extractChannelMaxLogId(chatInfoResponse.body as Record<string, unknown>, chatId)
      if (maxLogId.lessThanOrEqual(cur.toUnsigned())) {
        if (allMessages.length > 0 && maxLogId.lessThan(cur.toUnsigned())) {
          throw new Error('message_history_target_changed')
        }
        return formatMessages(allMessages, count, chatId, this.nameCache, options?.onHistoryEvidence)
      }

      let reachedEnd = false
      for (let page = 0; page < MAX_PAGES; page++) {
        const response = await session.syncMessages(cid, 0, cur, maxLogId)
        this.assertHistorySession(session)
        checkHistoryResponse(response, 'SYNCMSG', chatId, options?.onHistoryEvidence, cur)
        const batch = validatedHistoryRows(response.body.chatLogs ?? [], chatId)
        if (batch.length === 0) {
          // The room holds nothing this account can read: MCHATLOGS answered
          // nothing from the start and SYNCMSG ends the whole interval to the
          // fresh target with isOK and no record (KiwiTalk sync_chat_stream).
          // Any received record, a cursor, or an empty answer without isOK
          // proves no empty room and stays unavailable.
          if (page === 0 && startAnsweredEmpty && allMessages.length === 0 && response.body.isOK === true) {
            return []
          }
          throw new Error('message_history_unavailable')
        }

        for (const log of batch) {
          const lid = longToString(log.logId)
          if (!seenLogIds.has(lid)) {
            seenLogIds.add(lid)
            allMessages.push(log)
          }
        }

        const maxLog = findMaxLogId(batch, 'logId')

        if (!maxLog || maxLog.toUnsigned().lessThanOrEqual(cur.toUnsigned())) {
          throw new Error('message_history_stalled')
        }
        if (maxLog.toUnsigned().greaterThan(maxLogId)) throw new Error('message_history_invalid')
        if (maxLog.toUnsigned().equals(maxLogId)) {
          reachedEnd = true
          break
        }
        if (response.body.isOK === true) throw new Error('message_history_incomplete')
        cur = maxLog
      }
      if (!reachedEnd) {
        throw Object.assign(new Error('message_history_page_limit'), {
          historyStage: 'SYNCMSG', pagesRead: MAX_PAGES,
        })
      }

      return formatMessages(allMessages, count, chatId, this.nameCache, options?.onHistoryEvidence)
    } catch (error) {
      throw new KakaoTalkError('message_history_unavailable', 'get_messages_failed', { cause: error })
    }
  }

  async getMemberSnapshotOnce(chatId: string, options: { signal?: AbortSignal } = {}): Promise<KakaoMemberSnapshot> {
    const cid = parseChatId(chatId), state = this.state, session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Room snapshot session unavailable or replaced', 'get_room_snapshot_failed')
      }
    }
    check()
    const result = await this.getMemberSnapshotOnSession(session!, cid, longToString(cid), check)
    check()
    return result
  }

  async getMemberSnapshot(chatId: string): Promise<KakaoMemberSnapshot> {
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    return this.executeWithReconnect(({ session }) => this.getMemberSnapshotOnSession(session, parsedChatId, normalizedChatId))
  }

  /**
   * Display-only member names of one room on the current session only: no
   * acquire, reconnect, login, retry or CHATONROOM; the same four reads as the
   * strict snapshot (CHATINFO, GETMEM, CHATINFO, GETMEM). Only members both
   * rounds showed under the same exact user ID with the same non-empty name
   * are returned, and none when the room's member count changed between the
   * rounds or a round holds more members than the room. An incomplete roster
   * still yields the names it confirmed; it never becomes a complete list.
   */
  async getConfirmedMemberNamesOnce(chatId: string, options: { signal?: AbortSignal } = {}): Promise<KakaoConfirmedMemberNames> {
    const cid = parseChatId(chatId), normalizedChatId = longToString(cid), state = this.state, session = state?.session
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('member_names_session_unavailable_or_replaced', 'get_member_names_failed')
      }
    }
    try {
      check()
      const rounds = await this.readMemberRounds(session!, cid, normalizedChatId, check)
      check()
      return { chat_id: normalizedChatId, names: confirmedMemberNames(rounds) }
    } catch (error) {
      throw wrapError(error, 'get_member_names_failed')
    }
  }

  // CHATINFO, GETMEM, CHATINFO, GETMEM on one session, each answer checked
  // for its status and exact record shape; `check` runs after every answer.
  private async readMemberRounds(
    session: LocoSession, parsedChatId: Long, normalizedChatId: string, check?: () => void,
  ): Promise<MemberRounds> {
    check?.()
    const firstChatResponse = await session.getChannelInfo(parsedChatId)
    check?.()
    const firstChat = channelMemberView(this.checkedRoomInfo(session, firstChatResponse, normalizedChatId))
    const firstMemberResponse = await session.getAllMembers(parsedChatId)
    check?.()
    assertLocoOk(firstMemberResponse, 'GETMEM')
    const firstMembers = exactMemberRecords(firstMemberResponse.body.members ?? [], 'GETMEM')
    const secondChatResponse = await session.getChannelInfo(parsedChatId)
    check?.()
    const secondChat = channelMemberView(this.checkedRoomInfo(session, secondChatResponse, normalizedChatId))
    const secondMemberResponse = await session.getAllMembers(parsedChatId)
    check?.()
    assertLocoOk(secondMemberResponse, 'GETMEM')
    const secondMembers = exactMemberRecords(secondMemberResponse.body.members ?? [], 'GETMEM')
    return { firstChat, firstMembers, secondChat, secondMembers }
  }

  private async getMemberSnapshotOnSession(session: LocoSession, parsedChatId: Long, normalizedChatId: string, check?: () => void): Promise<KakaoMemberSnapshot> {
    try {
      const { firstChat, firstMembers, secondChat, secondMembers } =
        await this.readMemberRounds(session, parsedChatId, normalizedChatId, check)
      if (
        firstChat.activeMembers !== secondChat.activeMembers ||
        firstMembers.records.length !== firstChat.activeMembers ||
        secondMembers.records.length !== secondChat.activeMembers ||
        !sameIds(firstChat.ids, secondChat.ids) ||
        !sameIds(firstMembers.ids, secondMembers.ids) ||
        !subsetIds(secondChat.ids, secondMembers.ids)
      ) {
        throw new KakaoTalkError('member_snapshot_changed_or_incomplete', 'get_member_snapshot_failed', {
          memberSnapshotFailure: Object.freeze({
            firstActiveCount: firstChat.activeMembers,
            firstMemberCount: firstMembers.records.length,
            secondActiveCount: secondChat.activeMembers,
            secondMemberCount: secondMembers.records.length,
            displayIdsStable: sameIds(firstChat.ids, secondChat.ids),
            memberIdsStable: sameIds(firstMembers.ids, secondMembers.ids),
            displayMembersContained: subsetIds(secondChat.ids, secondMembers.ids),
          }),
        })
      }
      return {
        chat_id: normalizedChatId,
        active_members: secondChat.activeMembers,
        members: mergeMemberRecords(secondMembers.records, secondChat.records).map(formatMember),
        complete: true,
        consistency_basis: 'stable_double_read_chatinfo_getmem',
      }
    } catch (error) {
      throw wrapError(error, 'get_member_snapshot_failed')
    }
  }

  /**
   * Every member's read position in the room (CHATONROOM a/w), on the current
   * session only: no acquire, reconnect, login or retry. CHATONROOM is the
   * room entry and may clear this account's unread count for the room, so
   * call it only where opening the room may mark it read. The server answers
   * a/w only on a session's first CHATONROOM of a room: that first answer
   * (this call's or an explicit member entry's) is kept and returned again;
   * a room is never entered twice for it. An entry that answered none, or
   * failed, stays unavailable for the rest of the session.
   * Ported from agent-messenger getReadWatermarks (48c987da, dc21ed69; MIT).
   */
  async enterRoomReadWatermarks(
    chatId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<KakaoReadWatermarks> {
    const cid = parseChatId(chatId)
    const normalizedChatId = longToString(cid)
    const state = this.state
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || this.closed || this.state !== state) {
        throw new KakaoTalkError('read_watermarks_session_changed', 'get_read_watermarks_failed')
      }
    }
    try {
      check()
      const entries = this.entryWatermarksOf(state!)
      let pending = entries.get(normalizedChatId)
      if (!pending) {
        pending = state!.session.enterRoom(cid).then((entry) => {
          assertLocoOk(entry, 'CHATONROOM')
          if (longToString(entry.body.c) !== normalizedChatId) throw new Error('read_watermarks_chat_mismatch')
          return extractReadWatermarks(entry.body as Record<string, unknown>, normalizedChatId)
        })
        pending.catch(() => {})
        entries.set(normalizedChatId, pending)
      }
      const value = await pending
      check()
      return value
    } catch (error) {
      throw wrapError(error, 'get_read_watermarks_failed')
    }
  }

  private entryWatermarksOf(state: SessionState): Map<string, Promise<KakaoReadWatermarks>> {
    let entries = this.entryWatermarks.get(state)
    if (!entries) {
      entries = new Map()
      this.entryWatermarks.set(state, entries)
    }
    return entries
  }

  /**
   * Explicit entry on the current session only: no reconnect, replay or login.
   * Given the progress of an earlier failed entry, it sends no CHATONROOM and
   * asks MEMBER only for the IDs not received yet; the progress is used up.
   */
  async enterRoomMemberSnapshot(
    chatId: string,
    options: { signal?: AbortSignal; progress?: KakaoMemberEntryProgress } = {},
  ): Promise<KakaoMemberSnapshot> {
    const cid = parseChatId(chatId)
    const normalizedChatId = longToString(cid)
    const state = this.state
    const check = () => {
      options.signal?.throwIfAborted()
      if (!state || this.closed || this.state !== state) {
        throw new KakaoTalkError('member_entry_session_changed', 'get_member_snapshot_failed')
      }
    }
    check()
    const session = state!.session
    let resumed: MemberEntryProgressState | undefined
    if (options.progress !== undefined) {
      resumed = this.memberEntryProgress.get(options.progress)
      this.memberEntryProgress.delete(options.progress)
      if (!resumed || resumed.state !== state || resumed.chatId !== normalizedChatId) {
        throw new KakaoTalkError('member_entry_progress_invalid', 'get_member_snapshot_failed')
      }
    }
    // Set once the whole ID list is known (or given back); kept on failure
    // while it still holds, so a passing CHATINFO failure loses nothing.
    let progress: MemberEntryProgressState | undefined = resumed
    const entryInfo: { shape: KakaoTalkMemberEntryConsistency['entryShape'];
      openSelf: KakaoTalkMemberEntryConsistency['openSelfRecord']; selfProfile?: KakaoOpenSelfProfile } =
      { shape: resumed ? 'resumed' : 'ids', openSelf: 'absent', selfProfile: resumed?.selfProfile }
    try {
      const before = await session.getChannelInfo(cid)
      check()
      const first = channelMemberView(this.checkedRoomInfo(session, before, normalizedChatId))
      if (first.activeMembers < 1 || first.activeMembers > 5000) throw new Error('member_entry_count_invalid')
      let members: ReturnType<typeof exactMemberRecords>
      if (resumed) {
        // The room must still look as it did when its ID list was read.
        if (first.activeMembers !== resumed.activeMembers || !sameIds(first.ids, resumed.displayIds)) {
          progress = undefined
          throw new Error('member_entry_progress_stale')
        }
        members = await this.readMemberEntryBatches(session, cid, normalizedChatId, resumed, check)
      } else {
        members = await this.enterAndReadMembers(session, cid, normalizedChatId, first, state!, check, (value) => {
          progress = value
        }, entryInfo)
      }
      const after = await session.getChannelInfo(cid)
      check()
      const second = channelMemberView(this.checkedRoomInfo(session, after, normalizedChatId))
      if (
        first.activeMembers !== second.activeMembers ||
        members.records.length !== second.activeMembers ||
        !sameIds(first.ids, second.ids) ||
        !subsetIds(second.ids, members.ids)
      ) {
        // The room changed under the list: nothing read so far can continue.
        progress = undefined
        const account = this.userId ? longToString(parseUserId(this.userId)) : null
        throw new MemberEntryConsistencyError(Object.freeze({
          entryShape: entryInfo.shape,
          firstActive: first.activeMembers,
          secondActive: second.activeMembers,
          recordCount: members.records.length,
          firstDisplayCount: first.ids.size,
          secondDisplayCount: second.ids.size,
          displayIdsStable: sameIds(first.ids, second.ids),
          displayContainedCount: [...second.ids].filter((id) => members.ids.has(id)).length,
          openSelfRecord: entryInfo.openSelf,
          accountInRecords: account !== null && members.ids.has(account),
        }))
      }
      return {
        chat_id: normalizedChatId,
        active_members: second.activeMembers,
        members: mergeMemberRecords(members.records, second.records).map(formatMember),
        complete: true,
        consistency_basis: 'entered_chatinfo_member',
        ...(entryInfo.selfProfile ? { self_open_profile: entryInfo.selfProfile } : {}),
      }
    } catch (error) {
      const failure = wrapError(error, 'get_member_snapshot_failed')
      if (error instanceof RoomNoLongerCurrent && error.reason !== 'missing') progress = undefined
      if (progress && progress.state === this.state && !this.closed && progress.rows.size < progress.ids.length) {
        const handle: KakaoMemberEntryProgress = Object.freeze({
          chat_id: normalizedChatId,
          active_members: progress.activeMembers,
          received: progress.rows.size,
        })
        this.memberEntryProgress.set(handle, progress)
        failure.memberEntryProgress = handle
      }
      throw failure
    }
  }

  /**
   * The members a stopped entry already received, in its ID-list order, for
   * display only. Reading them does not use the progress up; a used-up,
   * foreign or closed-session progress has none.
   */
  memberEntryProgressMembers(progress: KakaoMemberEntryProgress): KakaoMember[] {
    const kept = this.memberEntryProgress.get(progress)
    if (!kept || kept.state !== this.state || this.closed) return []
    return kept.ids.flatMap((id) => {
      const record = kept.rows.get(id)
      return record ? [formatMember(record)] : []
    })
  }

  private async enterAndReadMembers(
    session: SessionState['session'],
    cid: Long,
    normalizedChatId: string,
    first: ReturnType<typeof channelMemberView>,
    state: SessionState,
    check: () => void,
    keep: (progress: MemberEntryProgressState) => void,
    entryInfo: { shape: KakaoTalkMemberEntryConsistency['entryShape'];
      openSelf: KakaoTalkMemberEntryConsistency['openSelfRecord']; selfProfile?: KakaoOpenSelfProfile },
  ): Promise<ReturnType<typeof exactMemberRecords>> {
    const entry = await session.enterRoom(cid)
    check()
    assertLocoOk(entry, 'CHATONROOM')
    if (longToString(entry.body.c) !== normalizedChatId) throw new Error('member_entry_chat_mismatch')
    // This session's first entry of the room: its read positions are kept for
    // enterRoomReadWatermarks, which then sends no second CHATONROOM.
    const entries = this.entryWatermarksOf(state)
    if (!entries.has(normalizedChatId)) {
      const body = entry.body as Record<string, unknown>
      const kept = Promise.resolve().then(() => extractReadWatermarks(body, normalizedChatId))
      kept.catch(() => {})
      entries.set(normalizedChatId, kept)
    }
    // The profile this account uses in the open chat, from its own olu only.
    const ownOlu = entry.body.olu
    if (ownOlu && typeof ownOlu === 'object' && !Array.isArray(ownOlu) && this.userId) {
      if (memberIdKey(ownOlu as Record<string, unknown>) === longToString(parseUserId(this.userId))) {
        entryInfo.selfProfile = openSelfProfile(ownOlu as Record<string, unknown>)
      }
    }
    // CHATONROOM can return full records even above 100 active members.
    // Accept that unambiguous wire shape; the exact identities and the
    // second CHATINFO count/consistency checks still apply below.
    if (first.activeMembers <= 100 || (entry.body.mi === undefined && Array.isArray(entry.body.m))) {
      if (entry.body.mi !== undefined) throw new Error('member_entry_shape_invalid')
      entryInfo.shape = 'records'
      const listed = exactMemberRecords(entry.body.m, 'CHATONROOM')
      // An open chat answers the signed-in member's own open-link record as
      // `olu` beside `m` (node-kakao TalkOpenChannelDataSession.chatON adds it
      // to the user list after `m`). It may only fill the signed-in account's
      // own missing slot: its ID must be this account's and absent from `m`.
      // Any other ID would count someone twice or someone unknown, so it is
      // never added. Every count check still holds.
      const olu = entry.body.olu
      if (olu && typeof olu === 'object' && !Array.isArray(olu)) {
        const id = memberIdKey(olu as Record<string, unknown>)
        const account = this.userId ? longToString(parseUserId(this.userId)) : null
        if (id && id === account && listed.ids.has(id)) {
          entryInfo.openSelf = 'present'
        } else if (id && id === account) {
          entryInfo.openSelf = 'added'
          return exactMemberRecords([...(entry.body.m as unknown[]), openLinkUserAsMember(olu as Record<string, unknown>)],
            'CHATONROOM')
        } else if (id) {
          entryInfo.openSelf = 'foreign'
        }
      }
      return listed
    }
    const idsFailure = (validatedIdCount: number | null = null, containsSelf: boolean | null = null) => {
      const kind = (value: unknown): KakaoTalkMemberEntryFailure['idsKind'] =>
        value === undefined ? 'absent' : value === null ? 'null' : Array.isArray(value) ? 'array' : 'other'
      return new KakaoTalkError('member_entry_ids_invalid', 'get_member_snapshot_failed', {
        memberEntryFailure: Object.freeze({
          activeCount: first.activeMembers,
          idsKind: kind(entry.body.mi),
          idCount: Array.isArray(entry.body.mi) ? entry.body.mi.length : null,
          recordsKind: kind(entry.body.m),
          recordCount: Array.isArray(entry.body.m) ? entry.body.m.length : null,
          validatedIdCount,
          containsSelf,
        }),
      })
    }
    if (
      !Array.isArray(entry.body.mi) ||
      entry.body.m !== undefined ||
      entry.body.mi.length < first.activeMembers - 1 ||
      entry.body.mi.length > first.activeMembers
    ) {
      throw idsFailure()
    }
    const requested = exactMemberRecords(
      entry.body.mi.map((userId: unknown) => ({ userId })),
      'CHATONROOM',
    )
    // node-kakao's normal-channel data owner fills the authenticated self
    // when CHATONROOM mi omits it. Only that known identity may fill the
    // one missing slot; MEMBER must still return its actual record.
    const selfUserId = longToString(parseUserId(this.userId ?? ''))
    if (requested.ids.size === first.activeMembers - 1 && !requested.ids.has(selfUserId)) {
      requested.ids.add(selfUserId)
    }
    if (requested.ids.size !== first.activeMembers || !requested.ids.has(selfUserId)) {
      throw idsFailure(requested.ids.size, requested.ids.has(selfUserId))
    }
    const progress: MemberEntryProgressState = {
      state,
      chatId: normalizedChatId,
      activeMembers: first.activeMembers,
      displayIds: first.ids,
      ids: [...requested.ids],
      rows: new Map(),
      selfProfile: entryInfo.selfProfile,
    }
    keep(progress)
    return this.readMemberEntryBatches(session, cid, normalizedChatId, progress, check)
  }

  // MEMBER for the IDs without a row yet, 100 at a time in ID-list order. A
  // batch counts only when it returns exactly the IDs it asked for.
  private async readMemberEntryBatches(
    session: SessionState['session'],
    cid: Long,
    normalizedChatId: string,
    progress: MemberEntryProgressState,
    check: () => void,
  ): Promise<ReturnType<typeof exactMemberRecords>> {
    const missing = progress.ids.filter((id) => !progress.rows.has(id))
    for (let offset = 0; offset < missing.length; offset += 100) {
      check()
      const batch = missing.slice(offset, offset + 100)
      const response = await session.getMembersByIds(cid, batch.map(parseUserId))
      check()
      assertLocoOk(response, 'MEMBER')
      if (response.body.chatId !== undefined && longToString(response.body.chatId) !== normalizedChatId) {
        throw new Error('member_entry_member_chat_mismatch')
      }
      const exact = exactMemberRecords(response.body.members, 'MEMBER')
      if (!sameIds(new Set(batch), exact.ids)) throw new Error('member_entry_batch_incomplete')
      for (const record of exact.records) progress.rows.set(memberIdKey(record)!, record)
    }
    const members = exactMemberRecords(
      progress.ids.map((id) => progress.rows.get(id)),
      'MEMBER',
    )
    if (!sameIds(new Set(progress.ids), members.ids)) throw new Error('member_entry_incomplete')
    return members
  }

  async getMembers(chatId: string): Promise<KakaoMember[]> {
    try {
      return (await this.getMemberSnapshot(chatId)).members
    } catch (error) {
      if (error instanceof KakaoTalkError && error.code === 'get_member_snapshot_failed') {
        throw new KakaoTalkError(error.message, 'get_members_failed', {
          cause: error,
          serverStatus: error.serverStatus,
          memberSnapshotFailure: error.memberSnapshotFailure,
          memberRecordFailure: error.memberRecordFailure,
        })
      }
      throw error
    }
  }

  /** Read exactly one selected peer, or self and peer, on the prepared session. Never acquire or replay. */
  async getSelectedMembersOnce(chatId: string, userIds: string[]): Promise<KakaoMember[]> {
    const cid = parsePositiveSignedInt64(chatId, 'chat')
    if (!Array.isArray(userIds) || userIds.length < 1 || userIds.length > 2) {
      throw new KakaoTalkError('selected_member_count_invalid', 'get_selected_members_failed')
    }
    const ids = Array.from(userIds, (id) => parsePositiveSignedInt64(id, 'user'))
    const requested = new Set(ids.map(longToString))
    if (requested.size !== ids.length) {
      throw new KakaoTalkError('selected_member_ids_duplicate', 'get_selected_members_failed')
    }
    const state = this.state
    const check = () => {
      if (!state || this.closed || this.state !== state || this.admissionFailure) {
        throw new KakaoTalkError('selected_member_session_changed', 'get_selected_members_failed')
      }
    }
    check()
    try {
      const response = await state!.session.getMembersByIds(cid, ids)
      check()
      assertLocoOk(response, 'MEMBER')
      if (response.body.status !== undefined && !Number.isSafeInteger(response.body.status)) {
        throw new Error('selected_member_status_invalid')
      }
      if (positiveSignedInt64String(response.body.chatId) !== longToString(cid)) {
        throw new Error('selected_member_chat_mismatch')
      }
      const exact = exactMemberRecords(response.body.members, 'MEMBER')
      if (!sameIds(requested, exact.ids)) throw new Error('selected_member_ids_mismatch')
      return exact.records.map((record) => {
        const rawLink = record.pli
        if (rawLink === undefined || rawLink === null || readStateId(rawLink) === '0') {
          return formatMember({ ...record, pli: null })
        }
        const link = positiveSignedInt64String(rawLink)
        if (link === null) throw new Error('selected_member_link_invalid')
        return formatMember({ ...record, pli: parseLong(link) })
      })
    } catch (error) {
      throw wrapError(error, 'get_selected_members_failed', { classifyResponseFailure: true })
    }
  }

  async getMembersByIds(chatId: string, userIds: string[]): Promise<KakaoMember[]> {
    if (userIds.length === 0) return []
    const parsedChatId = parseChatId(chatId)
    const memberIds = userIds.map((id) => parseUserId(id))
    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.getMembersByIds(parsedChatId, memberIds)
        assertLocoOk(response, 'MEMBER')
        const members = (response.body.members ?? []) as Array<Record<string, unknown>>
        return members.map(formatMember)
      } catch (error) {
        throw wrapError(error, 'get_members_failed')
      }
    })
  }

  async sendMessage(chatId: string, text: string, options?: { replyTo?: KakaoReplyTarget }): Promise<KakaoSendResult> {
    const target = parsePositiveSignedInt64(chatId, 'chat')
    // Acquire once before WRITE. Losing the acknowledgement must never replay the message on a replacement.
    const { session } = await this.ensureSession()
    try {
      const response = options?.replyTo
        ? await session.sendReply(target, text, buildReplyExtra(options.replyTo) as unknown as Record<string, unknown>)
        : await session.sendMessage(target, text)
      const result = writeResult(response, chatId)
      return result.success
        ? { ...result, sent_at: response.body.sendAt as number }
        : { ...result, chat_id: chatId, log_id: '0', sent_at: 0 }
    } catch (error) {
      throw wrapError(error, 'send_message_failed', { classifyResponseFailure: true })
    }
  }

  /** One plain WRITE on the already connected session. Never acquire or replay on a replacement. */
  async sendTextOnce(chatId: string, text: string) {
    const target = parsePositiveSignedInt64(chatId, 'chat')
    if (!this.state || this.closed || this.admissionFailure) {
      throw new KakaoTalkError('No prepared session for WRITE', 'send_session_not_ready')
    }
    try {
      return writeResult(await this.state.session.sendMessage(target, text), chatId)
    } catch (error) {
      throw wrapError(error, 'send_message_failed', { classifyResponseFailure: true })
    }
  }

  async sendTyping(chatId: string, opts?: { linkId?: string }): Promise<KakaoTypingResult> {
    const parsedChatId = parseChatId(chatId)
    const parsedLinkId = opts?.linkId !== undefined ? parseLinkId(opts.linkId) : undefined

    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.sendTyping(parsedChatId, parsedLinkId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session — matches the markRead pattern.
        if (response.statusCode !== 0) {
          throw new Error(`ACTION failed: statusCode=${response.statusCode}`)
        }
        return {
          success: true,
          status_code: response.statusCode,
          chat_id: chatId,
        }
      } catch (error) {
        throw wrapError(error, 'send_typing_failed')
      }
    })
  }

  async sendAttachment(
    chatId: string,
    data: Uint8Array | Buffer,
    filename: string,
    mimeType?: string,
  ): Promise<KakaoSendResult>
  async sendAttachment(chatId: string, attachments: ReadonlyArray<AttachmentInput>): Promise<KakaoSendResult>
  async sendAttachment(
    chatId: string,
    dataOrAttachments: Uint8Array | Buffer | ReadonlyArray<AttachmentInput>,
    filename?: string,
    mimeType?: string,
  ): Promise<KakaoSendResult> {
    const inputs: ReadonlyArray<AttachmentInput> = Array.isArray(dataOrAttachments)
      ? dataOrAttachments
      : [{ data: dataOrAttachments, filename: filename!, mime: mimeType }]
    const plan = planAttachments(inputs)
    switch (plan.kind) {
      case 'single':
        return this.dispatchSingleAttachment(chatId, plan.resolved)
      case 'multiphoto':
        return this.sendMultiPhoto(
          chatId,
          plan.items.map((it) => ({ data: it.data, filename: it.filename })),
        )
      case 'sequential': {
        let last: KakaoSendResult | null = null
        for (const r of plan.resolved) {
          const result = await this.dispatchSingleAttachment(chatId, r)
          if (!result.success) return result
          last = result
        }
        return last!
      }
    }
  }

  private dispatchSingleAttachment(chatId: string, r: ResolvedAttachment): Promise<KakaoSendResult> {
    switch (r.kind) {
      case 'photo':
        return this.sendPhoto(chatId, r.data, r.filename)
      case 'video':
        return this.sendVideo(chatId, r.data, r.filename)
      case 'audio':
        return this.sendAudio(chatId, r.data, r.filename)
      case 'file':
        return this.sendFile(chatId, r.data, r.filename, r.mime)
    }
  }

  // Captured before the first entry packet; held only by the entry owner.
  captureEntryMedia(chatId: string) {
    const state = this.state
    if (!state || this.closed) return null
    const members = this.membershipPushes.capture(state.session, chatId)
    const receipt = state.session.captureReceiveContinuity()
    const unchanged = () => !this.closed && this.state === state && receipt.unchanged() && members.unchanged()
    const current = () => unchanged() && receipt.live()
    return { unchanged, current, sendOnce: (kind: keyof typeof SINGLE_MEDIA | 'photos',
      items: Array<{ data: Uint8Array; filename: string }>, guard: () => boolean) => {
      const bound = { state, current: () => guard() === true && current() }
      if (kind === 'photos') return this.sendPhotoGroup(chatId, items, {}, bound)
      if (items.length !== 1 || !Object.hasOwn(SINGLE_MEDIA, kind)) {
        throw new KakaoTalkError('Invalid bound media', 'media_not_dispatched')
      }
      return this.sendSingleMediaItem(chatId, items[0]!.data, items[0]!.filename, SINGLE_MEDIA[kind], {}, bound)
    } }
  }

  async sendPhoto(
    chatId: string,
    photo: Uint8Array | Buffer,
    filename = 'image.jpg',
    options: KakaoMediaSendOptions = {},
  ): Promise<KakaoSendResult> {
    return this.sendSingleMediaItem(chatId, photo, filename, SINGLE_MEDIA.photo, options)
  }

  async sendVideo(
    chatId: string,
    video: Uint8Array | Buffer,
    filename = 'video.mp4',
    options: KakaoMediaSendOptions = {},
  ): Promise<KakaoSendResult> {
    return this.sendSingleMediaItem(chatId, video, filename, SINGLE_MEDIA.video, options)
  }

  async sendAudio(
    chatId: string,
    audio: Uint8Array | Buffer,
    filename = 'audio.m4a',
    options: KakaoMediaSendOptions = {},
  ): Promise<KakaoSendResult> {
    return this.sendSingleMediaItem(chatId, audio, filename, SINGLE_MEDIA.audio, options)
  }

  async sendFile(
    chatId: string,
    file: Uint8Array | Buffer,
    filename: string,
    mimeType = 'application/octet-stream',
    options: KakaoMediaSendOptions = {},
  ): Promise<KakaoSendResult> {
    void mimeType
    return this.sendSingleMediaItem(chatId, file, filename, SINGLE_MEDIA.file, options)
  }

  async sendMultiPhoto(
    chatId: string,
    photos: Array<{ data: Uint8Array | Buffer; filename?: string }>,
    options: KakaoMediaSendOptions = {},
  ): Promise<KakaoSendResult> {
    return this.sendPhotoGroup(chatId, photos, options)
  }

  private sendPhotoGroup(
    chatId: string, photos: Array<{ data: Uint8Array | Buffer; filename?: string }>,
    options: KakaoMediaSendOptions, bound?: BoundMediaSession,
  ): Promise<KakaoSendResult> {
    if (photos.length < 2) {
      throw new KakaoTalkError(
        'sendMultiPhoto requires at least 2 photos; use sendPhoto for a single image',
        'media_not_dispatched',
        { phase: 'ship', providerStatus: null },
      )
    }
    return this.runMediaSend(
      chatId,
      'send_multi_photo_failed',
      options.signal,
      async () => ({
        parsedChatId: parseChatId(chatId),
        prepared: await Promise.all(
          photos.map(async (p, i) => {
            const bytes = p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data)
            const filename = p.filename ?? `image-${i + 1}.jpg`
            const dim = detectImageDimensions(bytes)
            const checksum = (await sha1Hex(bytes)).toLowerCase()
            const ext = filename.includes('.') ? filename.split('.').pop()! : 'jpg'
            return { bytes, filename, dim, checksum, ext }
          }),
        ),
      }),
      (context, { parsedChatId, prepared }) =>
        // The answers are compared with the id as the provider writes it.
        sendMultiPhotoMedia(context, { chatId: longToString(parsedChatId), parsedChatId, photos: prepared }),
      bound,
    )
  }

  private sendSingleMediaItem(
    chatId: string,
    bytes: Uint8Array | Buffer,
    filename: string,
    kind: (typeof SINGLE_MEDIA)[keyof typeof SINGLE_MEDIA],
    options: KakaoMediaSendOptions,
    bound?: BoundMediaSession,
  ): Promise<KakaoSendResult> {
    const { msgType } = kind
    return this.runMediaSend(
      chatId,
      kind.unknownCode,
      options.signal,
      async () => {
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        const parsedChatId = parseChatId(chatId)
        return {
          // The answers are compared with the id as the provider writes it.
          chatId: longToString(parsedChatId),
          parsedChatId,
          data,
          msgType,
          filename,
          image: msgType === KAKAO_MESSAGE_TYPE.PHOTO ? detectImageDimensions(data) : undefined,
          checksum: await sha1Hex(data),
          extension: filename.includes('.') ? filename.split('.').pop()! : kind.extension,
        }
      },
      sendSingleMedia,
      bound,
    )
  }

  /**
   * Runs one media send and reports it under one contract:
   *
   * - registered: `{ success: true, status_code: 0, chat_id, log_id, sent_at }`;
   * - the provider explicitly refused and no message was created: returns
   *   `{ success: false, status_code: <provider status>, log_id: "0", sent_at: 0 }`;
   * - nothing that can create the message was sent: throws `media_not_dispatched`;
   * - a request that can create the message may have reached the provider and
   *   its answer does not settle whether the message exists (missing, unusable,
   *   or a status with no established meaning): throws `unknownCode`. Never
   *   `success: false`.
   *
   * Every throw carries only `phase` and `providerStatus`. The distinction is
   * made from how far the attempt got, never from an error's text.
   */
  private async runMediaSend<Prepared>(
    chatId: string,
    unknownCode: string,
    signal: AbortSignal = new AbortController().signal,
    prepare: () => Promise<Prepared>,
    send: (context: MediaSendContext, prepared: Prepared) => Promise<MediaSendOutcome>,
    bound?: BoundMediaSession,
  ): Promise<KakaoSendResult> {
    const attempt: MediaSendAttempt = { phase: 'ship', registrationAttempted: false }
    const closed = new AbortController()
    this.mediaCloses.add(closed)
    let failure: unknown
    // A cancelled send must not hash the file or acquire a session.
    const throwIfCancelled = () => {
      if (signal.aborted) throw new MediaStepError('ship', 'aborted')
    }
    try {
      this.ensureAuth()
      throwIfCancelled()
      const prepared = await prepare()
      throwIfCancelled()
      const execute = async ({ session }: SessionState) => {
        if (bound && bound.current() !== true) throw new MediaStepError('ship', 'closed')
        // executeWithReconnect reruns this on a replacement session. After a
        // request that can create the message, nothing is dispatched again: a
        // second send could duplicate it, and its refusal would say nothing
        // about the first.
        if (attempt.registrationAttempted) throw failure
        try {
          return await send(
            {
              session,
              io: this.mediaIo,
              userId: this.userId!,
              deviceType: this.deviceType,
              accountHeaders: () => this.accountRestHeaders(),
              positiveId: positiveSignedInt64String,
              signal,
              closed: closed.signal,
              guard: bound?.current,
              attempt,
            },
            prepared,
          )
        } catch (error) {
          failure = error
          throw error
        }
      }
      const outcome = bound ? await execute(bound.state) : await this.executeWithReconnect(execute)
      if (outcome.kind === 'sent') {
        return { success: true, status_code: 0, chat_id: chatId, log_id: outcome.logId, sent_at: outcome.sentAt }
      }
      return {
        success: false,
        status_code: outcome.providerStatus,
        chat_id: chatId,
        log_id: longToString(undefined),
        sent_at: 0,
      }
    } catch (error) {
      const step = error instanceof MediaStepError ? error : null
      const phase = step?.phase ?? attempt.phase
      const detail = { phase, providerStatus: step?.providerStatus ?? null }
      // Both words come from fixed lists; the text is for a reader, not for classification.
      const where = `${phase}: ${step?.failure ?? 'failed'}`
      throw attempt.registrationAttempted
        ? new KakaoTalkError(`Media send outcome unknown (${where})`, unknownCode, detail)
        : new KakaoTalkError(`Media send not dispatched (${where})`, 'media_not_dispatched', detail)
    } finally {
      this.mediaCloses.delete(closed)
    }
  }

  // The bubble-reaction HTTP identity: the account's REST headers with the
  // same talk-* additions the media HTTP upload sends to talk-pilsner.
  private bubbleReactionHttp() {
    this.ensureAuth()
    if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
    if (this.userId === null) throw new KakaoTalkError('Not authenticated. Call .login() first.', 'not_authenticated')
    const device = getLocoDeviceConfig(this.deviceType)
    return {
      fetch: this.mediaIo.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init)),
      authorizedHeaders: directHeaders(this.accountRestHeaders(), {
        agent: `${device.os === 'mac' ? 'macos' : device.os}/${device.appVersion}`,
        userId: this.userId,
        language: LANG,
      }).authorizedHeaders,
    }
  }

  /**
   * Sets (kind 1..6) or cancels (kind 0) this account's general reaction on
   * one message of a direct or normal group chat, with exactly one HTTP
   * request. It never retries and never uses the LOCO session; an unknown
   * outcome must not be resent by the caller either.
   */
  async setBubbleReactionOnce(chatId: string, logId: string, kind: BubbleReactionKind): Promise<BubbleReactionOutcome> {
    let http
    try {
      http = this.bubbleReactionHttp()
    } catch {
      return { outcome: 'not_sent' }
    }
    return setBubbleReactionOnce(http, chatId, logId, kind, Date.now())
  }

  /** The current general reaction members of one message, read once. */
  async getBubbleReactionMembers(chatId: string, logId: string): Promise<BubbleReactionMembers> {
    return getBubbleReactionMembers(this.bubbleReactionHttp(), chatId, logId)
  }

  /**
   * One Team Chat's own profile (name, intro, host, state), read once from the
   * team service with this account's credentials. A chat that is not a Team
   * Chat fails as `not_team`; nothing is written, joined or retried.
   */
  async getTeamChatInfoOnce(chatId: string, options?: { signal?: AbortSignal }): Promise<TeamChatInfo> {
    return getTeamChatInfoOnce(this.bubbleReactionHttp(), chatId, options?.signal)
  }

  // The account's REST identity, shared by getProfile and the media HTTP upload.
  private accountRestHeaders(): Record<string, string> {
    const deviceConfig = getLocoDeviceConfig(this.deviceType)
    const userAgent =
      deviceConfig.os !== 'android'
        ? `KT/${deviceConfig.appVersion} Md/${PC_OS_NAME} ${LANG}`
        : `KT/${deviceConfig.appVersion} An/13 ${LANG}`
    return {
      Authorization: `${this.oauthToken}-${this.deviceUuid}`,
      A: `${deviceConfig.os}/${deviceConfig.appVersion}/${LANG}`,
      'User-Agent': userAgent,
      Accept: '*/*',
      'Accept-Language': LANG,
    }
  }

  /**
   * Create-or-resolve one normal direct chat with exactly one peer.
   *
   * This is intentionally single-dispatch. It acquires one ready session, sends
   * CREATE once, and never passes through executeWithReconnect. The current
   * Android donor maps status 0 to a newly created room and -310 to an existing
   * room; both must carry a canonical positive signed-64 chatId. Any missing or
   * malformed acknowledgement is outcome-unknown and must not be auto-retried.
   */
  async createDirectChatOnce(peerId: string): Promise<KakaoCreateDirectChatResult> {
    const parsedPeerId = parsePositiveSignedInt64(peerId, 'peer')
    const session = await this.acquireSession()
    try {
      const response = await session.createDirectChat(parsedPeerId)
      const status = response.statusCode
      if (!Number.isSafeInteger(status) || isSyntheticConnectionClose(response)) {
        throw new LocoResponseError('CREATE outcome unknown: transport acknowledgement missing', 'transient_or_unknown', {
          serverStatus: Number.isSafeInteger(status) ? status : undefined,
          responseStatusSource: Number.isSafeInteger(status) ? 'packet' : undefined,
        })
      }
      if (status !== 0 && status !== -310) {
        return {
          success: false,
          status_code: status,
          outcome: 'rejected',
          peer_id: peerId,
          chat_id: null,
        }
      }
      const chatId = positiveSignedInt64String(response.body?.chatId)
      if (chatId === null) {
        throw new Error('CREATE outcome unknown: canonical positive chatId missing')
      }
      return status === 0
        ? { success: true, status_code: 0, outcome: 'created', peer_id: peerId, chat_id: chatId }
        : { success: true, status_code: -310, outcome: 'existing', peer_id: peerId, chat_id: chatId }
    } catch (error) {
      throw wrapError(error, 'create_direct_chat_unknown', { classifyResponseFailure: true })
    }
  }

  /**
   * Read one open link (INFOLINK) and return only what identifies it: its
   * link id, type (1=PROFILE, 2=CHANNEL), whether it is active and its owner's
   * user id (ol.olu.userId). Read-only and asked once on the current session.
   * Anything but exactly one link with these fields, the asked id among them,
   * is refused; nothing is filled in.
   */
  async getOpenLink(linkId: string): Promise<KakaoOpenLink> {
    const parsedLinkId = parsePositiveSignedInt64(linkId, 'link')
    const session = await this.acquireSession()
    return this.getOpenLinkOnSession(session, parsedLinkId, linkId)
  }

  private async getOpenLinkOnSession(session: LocoSession, parsedLinkId: Long, linkId: string, check?: () => void): Promise<KakaoOpenLink> {
    check?.()
    try {
      const response = await session.getOpenLinkInfo([parsedLinkId])
      check?.()
      // A successful packet without an object body was received, not lost.
      // Keep non-zero packet/provider statuses in the existing status owner.
      if (response.statusCode === 0 &&
        (!response.body || typeof response.body !== 'object' || Array.isArray(response.body))) {
        throw new OpenLinkResponseError('response_invalid', 'INFOLINK response invalid body')
      }
      assertLocoOk(response, 'INFOLINK')
      const ols = response.body.ols
      if (!Array.isArray(ols) || ols.length !== 1) throw new OpenLinkResponseError('response_invalid', 'INFOLINK response invalid: not exactly one link')
      const link = ols[0] as Record<string, unknown> | null
      if (!link || typeof link !== 'object' || Array.isArray(link)) throw new OpenLinkResponseError('response_invalid', 'INFOLINK response invalid link')
      const actualId = positiveSignedInt64String(link.li)
      if (actualId !== linkId) throw new OpenLinkResponseError(actualId === null ? 'link_id_invalid' : 'link_id_mismatch', 'INFOLINK response invalid link id')
      if (typeof link.lt !== 'number' || !Number.isSafeInteger(link.lt)) throw new OpenLinkResponseError('link_type_invalid', 'INFOLINK response invalid type')
      if (typeof link.ac !== 'boolean') throw new OpenLinkResponseError('activation_invalid', 'INFOLINK response invalid activation')
      const owner = link.olu && typeof link.olu === 'object' && !Array.isArray(link.olu)
        ? memberIdKey(link.olu as Record<string, unknown>) : null
      if (owner === null) throw new OpenLinkResponseError('owner_invalid', 'INFOLINK response invalid owner')
      return { link_id: linkId, link_type: link.lt, active: link.ac, owner_user_id: owner,
        any_profile_allowed: anyProfileAllowed(link.pv) }
    } catch (error) {
      throw wrapError(error, 'get_open_link_failed', { classifyResponseFailure: true })
    }
  }

  /**
   * Join one open link (JOINLINK) — an open profile link or a shared invite's
   * channel link — with the given profile of this account, at most once: one
   * ready session, one packet, never through
   * executeWithReconnect. Only the body status is Kakao's answer: a non-zero
   * integer body status is a refusal; zero with a zero header and a canonical
   * chatRoom.chatId is a join whose room and link the caller must still verify.
   * Zero under a non-zero header, or an answer without an integer body status,
   * is outcome 'unknown' with the room, link and owner the answer named. A
   * missing acknowledgement throws as outcome-unknown. Neither may be retried
   * automatically. Status 0 does not mean a new room was created.
   */
  async joinOpenDirectOnce(linkId: string, profile: KakaoOpenJoinProfile,
    options: { token?: string } = {}): Promise<KakaoJoinOpenDirectResult> {
    const parsedLinkId = parsePositiveSignedInt64(linkId, 'link')
    if (options.token !== undefined && !validJoinToken(options.token)) {
      throw new KakaoTalkError('Invalid open join token', 'invalid_open_join_token')
    }
    let wire: { ptp: 1 } | { ptp: 16; pli: Long } | { ptp: 2; nn: string; pp: string }
    if (profile?.kind === 'main') {
      wire = { ptp: 1 }
    } else if (profile?.kind === 'open_profile') {
      wire = { ptp: 16, pli: parsePositiveSignedInt64(profile.link_id, 'link') }
    } else if (profile?.kind === 'anonymous' && validNickname(profile.nickname) &&
      typeof profile.profile_path === 'string' && profile.profile_path.length <= 1024 &&
      /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(profile.profile_path)) {
      wire = { ptp: 2, nn: profile.nickname, pp: profile.profile_path }
    } else {
      throw new KakaoTalkError('Invalid open join profile', 'invalid_open_profile')
    }
    const session = await this.acquireSession()
    try {
      const response = await session.joinOpenLink(parsedLinkId, wire, options.token)
      const header = response.statusCode
      if (!Number.isSafeInteger(header) || isSyntheticConnectionClose(response)) {
        throw new LocoResponseError('JOINLINK outcome unknown: transport acknowledgement missing', 'transient_or_unknown', {
          serverStatus: Number.isSafeInteger(header) ? header : undefined,
          responseStatusSource: Number.isSafeInteger(header) ? 'packet' : undefined,
        })
      }
      const body = response.body && typeof response.body === 'object' ? response.body : {}
      const status = body.status
      if (typeof status === 'number' && Number.isSafeInteger(status) && status !== 0) {
        return {
          success: false, status_code: status, outcome: 'rejected',
          chat_id: null, chat_type: null, link_id: null, owner_user_id: null,
        }
      }
      // The answered room, link and owner are returned as read; a missing or
      // unusable room id is null and never hides a link or owner the answer named.
      const room = body.chatRoom as Record<string, unknown> | undefined
      const chatId = room && typeof room === 'object' ? positiveSignedInt64String(room.chatId) : null
      const ol = body.ol as Record<string, unknown> | undefined
      const owner = ol && typeof ol === 'object' && ol.olu && typeof ol.olu === 'object' && !Array.isArray(ol.olu)
        ? memberIdKey(ol.olu as Record<string, unknown>) : null
      const named = {
        chat_id: chatId,
        chat_type: room && (typeof room.type === 'string' || (typeof room.type === 'number' && Number.isSafeInteger(room.type)))
          ? room.type as string | number : null,
        link_id: ol && typeof ol === 'object' ? positiveSignedInt64String(ol.li) : null,
        owner_user_id: owner,
      }
      // No integer body status, or a header that contradicts body status 0:
      // the join is unknown, but what the answer named is kept.
      if (status !== 0 || header !== 0) return { success: false, status_code: null, outcome: 'unknown', ...named }
      return { success: true, status_code: 0, outcome: 'joined', ...named }
    } catch (error) {
      throw wrapError(error, 'join_open_direct_unknown', { classifyResponseFailure: true })
    }
  }

  /**
   * Read the open link one shared invite URL names (JOININFO), once, on the
   * current ready session: no acquire, reconnect or retry, and nothing is
   * joined. Only an exact https://open.kakao.com/o/<code> URL is asked. The
   * answer must name one link with a canonical id, type, activation, owner and
   * name; anything else is refused and nothing is filled in. A provider
   * refusal keeps its status (responseFailureKind provider_rejection).
   */
  async getOpenLinkJoinInfoOnce(url: string, options: { signal?: AbortSignal } = {}): Promise<KakaoOpenLinkJoinInfo> {
    if (typeof url !== 'string' || !OPEN_INVITE_URL.test(url)) {
      throw new KakaoTalkError('Invalid open link invite URL', 'invalid_open_link_url')
    }
    const { session, check } = this.captureReadySession(options.signal, 'get_open_link_join_info_failed')
    try {
      const response = await session.getOpenLinkJoinInfo(url)
      check()
      if (response.statusCode === 0 && !isPlainRecord(response.body)) throw new Error('JOININFO response invalid body')
      assertLocoOk(response, 'JOININFO')
      // donor getJoinInfo accepts only an explicit success status.
      if (response.body.status !== 0) throw new Error('JOININFO response status missing')
      const ol = response.body.ol
      if (!isPlainRecord(ol)) throw new Error('JOININFO response invalid link')
      const linkId = positiveSignedInt64String(ol.li)
      if (linkId === null) throw new Error('JOININFO response invalid link id')
      if (typeof ol.lt !== 'number' || !Number.isSafeInteger(ol.lt)) throw new Error('JOININFO response invalid type')
      if (typeof ol.ac !== 'boolean') throw new Error('JOININFO response invalid activation')
      const owner = isPlainRecord(ol.olu) ? memberIdKey(ol.olu) : null
      if (owner === null) throw new Error('JOININFO response invalid owner')
      if (typeof ol.ln !== 'string' || ol.ln.length > OPEN_LINK_TEXT_MAX) throw new Error('JOININFO response invalid name')
      if (ol.lu !== undefined && ol.lu !== null && (typeof ol.lu !== 'string' || ol.lu.length > OPEN_LINK_TEXT_MAX)) {
        throw new Error('JOININFO response invalid link url')
      }
      return {
        link_id: linkId, link_type: ol.lt, active: ol.ac, owner_user_id: owner,
        any_profile_allowed: anyProfileAllowed(ol.pv),
        // As answered: the caller compares it with the asked invite.
        link_url: typeof ol.lu === 'string' ? ol.lu : null,
        name: ol.ln,
        description: typeof ol.desc === 'string' && ol.desc.length <= OPEN_LINK_TEXT_MAX ? ol.desc : null,
        owner_nickname: isPlainRecord(ol.olu) && validNickname(ol.olu.nn) ? ol.olu.nn : null,
        member_limit: typeof ol.ml === 'number' && Number.isSafeInteger(ol.ml) && ol.ml > 0 ? ol.ml : null,
        passcode_required: passcodeRequired(ol.pv),
      }
    } catch (error) {
      throw wrapError(error, 'get_open_link_join_info_failed', { classifyResponseFailure: true })
    }
  }

  /**
   * Check one passcode for a passcode link (CHECKJOIN { li, pc }), once, on
   * the current ready session: no acquire, reconnect or retry, and nothing is
   * joined. A non-zero body status is Kakao's refusal, returned with no token;
   * status 0 must carry a bounded token, which the one JOINLINK then takes.
   * The passcode is sent as typed and never kept.
   */
  async checkOpenLinkPasscodeOnce(linkId: string, passcode: string,
    options: { signal?: AbortSignal } = {}): Promise<KakaoOpenLinkPasscodeCheck> {
    const parsedLinkId = parsePositiveSignedInt64(linkId, 'link')
    if (!validPasscode(passcode)) throw new KakaoTalkError('Invalid open link passcode', 'invalid_open_link_passcode')
    const { session, check } = this.captureReadySession(options.signal, 'check_open_link_passcode_failed')
    try {
      const response = await session.checkOpenLinkPasscode(parsedLinkId, passcode)
      check()
      if (response.statusCode === 0 && !isPlainRecord(response.body)) throw new Error('CHECKJOIN response invalid body')
      const status = isPlainRecord(response.body) ? response.body.status : undefined
      if (typeof status === 'number' && Number.isSafeInteger(status) && status !== 0) return { status_code: status, token: null }
      assertLocoOk(response, 'CHECKJOIN')
      if (status !== 0) throw new Error('CHECKJOIN response status missing')
      if (!validJoinToken(response.body.tk)) throw new Error('CHECKJOIN response invalid token')
      return { status_code: 0, token: response.body.tk }
    } catch (error) {
      throw wrapError(error, 'check_open_link_passcode_failed', { classifyResponseFailure: true })
    }
  }

  /**
   * The active open profiles this account owns (SYNCLINK from token 0), once,
   * on the current ready session; no acquire, reconnect or retry. Links of
   * another type, inactive ones and ones another user owns are left out. An
   * answer without ols is an empty list; a malformed entry refuses the whole
   * answer. This is the list as Kakao answered it, not a proved inventory.
   */
  async listOwnOpenProfilesOnce(options: { signal?: AbortSignal } = {}): Promise<KakaoOwnOpenProfile[]> {
    const { session, check } = this.captureReadySession(options.signal, 'list_own_open_profiles_failed')
    const self = this.userId
    try {
      const response = await session.syncOpenLinks(0)
      check()
      if (response.statusCode === 0 && !isPlainRecord(response.body)) throw new Error('SYNCLINK response invalid body')
      assertLocoOk(response, 'SYNCLINK')
      // donor getLatestLinkList accepts only an explicit success status.
      if (response.body.status !== 0) throw new Error('SYNCLINK response status missing')
      const ols = response.body.ols
      if (ols === undefined || ols === null) return []
      if (!Array.isArray(ols) || ols.length > OWN_OPEN_LINKS_MAX) throw new Error('SYNCLINK response invalid list')
      const profiles: KakaoOwnOpenProfile[] = []
      const seen = new Set<string>()
      for (const item of ols) {
        if (!isPlainRecord(item)) throw new Error('SYNCLINK response invalid link')
        const linkId = positiveSignedInt64String(item.li)
        const owner = isPlainRecord(item.olu) ? memberIdKey(item.olu) : null
        if (linkId === null || typeof item.lt !== 'number' || typeof item.ac !== 'boolean' || owner === null ||
          typeof item.ln !== 'string' || item.ln.length > OPEN_LINK_TEXT_MAX || seen.has(linkId)) {
          throw new Error('SYNCLINK response invalid link')
        }
        seen.add(linkId)
        if (item.lt !== 1 || item.ac !== true || owner !== self) continue
        profiles.push({ link_id: linkId, name: item.ln,
          nickname: isPlainRecord(item.olu) && validNickname(item.olu.nn) ? item.olu.nn : null })
      }
      return profiles
    } catch (error) {
      throw wrapError(error, 'list_own_open_profiles_failed', { classifyResponseFailure: true })
    }
  }

  // The current ready session, captured once; check() refuses a cancelled
  // call and a session replaced or closed meanwhile. Never acquires one.
  private captureReadySession(signal: AbortSignal | undefined, code: string): { session: LocoSession; check: () => void } {
    const state = this.state
    const session = state?.session
    const check = () => {
      signal?.throwIfAborted()
      if (!state || !session || this.closed || this.state !== state || this.state.session !== session) {
        throw new KakaoTalkError('Ready session unavailable or replaced', code)
      }
    }
    check()
    return { session: session!, check }
  }

  /**
   * Explicit read, opt-in: one empty-range SYNCMSG on the current session.
   * cur=max=target, cnt=0. No link field, history continuation or replay.
   * Only a valid isOK boolean is a verdict. Legacy NOTIREAD owners are unchanged.
   */
  async syncReadOnce(chatId: string, logId: string, options: { signal?: AbortSignal } = {}): Promise<KakaoSyncReadResult> {
    const cid = parseReadStateInput(chatId, 'chat')
    const target = parseReadStateInput(logId, 'log')
    options.signal?.throwIfAborted()
    const current = this.state?.session
    if (!current || this.closed) {
      throw new KakaoTalkError('Explicit read session unavailable before dispatch', 'sync_read_not_dispatched')
    }
    let session: LocoSession
    try { session = await this.acquireSession() }
    catch { throw new KakaoTalkError('Explicit read session unavailable before dispatch', 'sync_read_not_dispatched') }
    options.signal?.throwIfAborted()
    if (session !== current || this.closed || this.state?.session !== current) {
      throw new KakaoTalkError('Explicit read session replaced before dispatch', 'sync_read_not_dispatched')
    }
    try {
      const response = await session.syncMessages(cid, 0, target, target)
      options.signal?.throwIfAborted()
      this.assertHistorySession(session)
      // A header/body failure or malformed verdict is unknown, never an ACK.
      if (response.statusCode !== 0 || !response.body ||
          (response.body.status !== undefined && response.body.status !== 0) ||
          typeof response.body.isOK !== 'boolean') {
        throw new Error('SYNCMSG explicit read verdict unavailable')
      }
      // Returned logs are diagnostics only, not applied proof or history input.
      if (response.body.chatLogs != null) validatedHistoryRows(response.body.chatLogs, chatId)
      return { success: true, status_code: 0, applied: response.body.isOK, chat_id: chatId, target_log_id: logId }
    } catch (error) {
      throw wrapError(error, 'sync_read_unknown', { classifyResponseFailure: true })
    }
  }

  /**
   * Opt-in single dispatch: acquire the existing session once and never replay
   * after NOTIREAD, including session replacement/close. Inputs are canonical
   * positive unsigned 64-bit decimal strings (1..2^64-1). Pass the verified room
   * linkId for open chats, omit for normal chats; this does not verify log/link
   * membership. Only an explicit integer body.status is a provider result.
   * Header/transport/missing-ack failures throw mark_read_unknown with
   * responseFailureKind=transient_or_unknown. Do not automatically retry.
   * Result chat_id/watermark are input echoes, not applied state or unread proof.
   */
  async markReadOnce(chatId: string, logId: string, opts?: { linkId?: string }): Promise<KakaoMarkReadResult> {
    const parsedChatId = parseReadStateInput(chatId, 'chat')
    const parsedWatermark = parseReadStateInput(logId, 'log')
    const parsedLinkId = opts?.linkId !== undefined ? parseReadStateInput(opts.linkId, 'link') : undefined
    const session = await this.acquireSession()
    try {
      const response = await session.markRead(parsedChatId, parsedWatermark, parsedLinkId)
      if (response.statusCode !== 0) {
        throw new LocoResponseError('NOTIREAD outcome unknown: header failure', 'transient_or_unknown', {
          serverStatus: Number.isSafeInteger(response.statusCode) ? response.statusCode : undefined,
          responseStatusSource: 'packet',
        })
      }
      const status = response.body?.status
      if (typeof status !== 'number' || !Number.isSafeInteger(status)) {
        throw new Error('NOTIREAD outcome unknown: explicit integer body.status missing')
      }
      return { success: status === 0, status_code: status, chat_id: chatId, watermark: logId }
    } catch (error) {
      throw wrapError(error, 'mark_read_unknown', { classifyResponseFailure: true })
    }
  }

  /**
   * Advance the read watermark for `chatId` up to and including `logId`.
   * The caller decides open vs normal: pass `opts.linkId` for open chats
   * (오픈채팅) and omit it for normal chats. Open chats without a `linkId`
   * are rejected by the server with a non-zero `body.status` — this method
   * does not auto-detect.
   */
  async markRead(chatId: string, logId: string, opts?: { linkId?: string }): Promise<KakaoMarkReadResult> {
    const parsedChatId = parseChatId(chatId)
    const parsedWatermark = parseLogId(logId)
    const parsedLinkId = opts?.linkId !== undefined ? parseLinkId(opts.linkId) : undefined

    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.markRead(parsedChatId, parsedWatermark, parsedLinkId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session. The NOTIREAD command result lives in body.status.
        if (response.statusCode !== 0) {
          throw new Error(`NOTIREAD failed: statusCode=${response.statusCode}`)
        }
        const bodyStatus = typeof response.body.status === 'number' ? response.body.status : 0
        return {
          success: bodyStatus === 0,
          status_code: bodyStatus,
          chat_id: chatId,
          watermark: logId,
        }
      } catch (error) {
        throw wrapError(error, 'mark_read_failed')
      }
    })
  }

  async leaveChat(chatId: string): Promise<KakaoLeaveChatResult> {
    const parsedChatId = parseChatId(chatId)

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const response = await session.leaveChat(parsedChatId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session. The LEAVE command result lives in statusCode.
        if (response.statusCode !== 0) {
          throw new Error(`LEAVE failed: statusCode=${response.statusCode}`)
        }
        // Evict the departed chat from in-memory caches so subsequent getChats()
        // calls do not return stale entries for this room.  Normalize via
        // longToString(parsedChatId) so the cache key matches the canonical
        // format used by the server (e.g. "0100" → "100").
        const normalizedChatId = longToString(parsedChatId)
        const raw = (loginResult.chatDatas ?? []) as ChatData[]
        const idx = raw.findIndex((c) => longToString(c.c) === normalizedChatId)
        if (idx !== -1) raw.splice(idx, 1)
        this.nameCache.forget(normalizedChatId)
        return {
          success: true,
          status_code: 0,
          chat_id: chatId,
        }
      } catch (error) {
        throw wrapError(error, 'leave_chat_failed')
      }
    })
  }

  /**
   * Leave one chat with exactly one LEAVE.
   *
   * Single-dispatch counterpart of leaveChat: one ready session, one LEAVE,
   * never executeWithReconnect. As in the KiwiTalk donor (7e8bcc34,
   * talk-loco-client channel leave; headless-talk removes the channel after
   * success), only status 0 means the account left; the chat then leaves this
   * login's cached list. Any other integer status is a provider rejection. A
   * missing or malformed acknowledgement is outcome-unknown and must not be
   * auto-retried.
   */
  async leaveChatOnce(chatId: string): Promise<KakaoLeaveChatOnceResult> {
    const parsedChatId = parsePositiveSignedInt64(chatId, 'chat')
    const state = await this.ensureSession()
    try {
      const response = await state.session.leaveChat(parsedChatId)
      const status = response.statusCode
      if (!Number.isSafeInteger(status) || isSyntheticConnectionClose(response)) {
        throw new LocoResponseError('LEAVE outcome unknown: transport acknowledgement missing', 'transient_or_unknown', {
          serverStatus: Number.isSafeInteger(status) ? status : undefined,
          responseStatusSource: Number.isSafeInteger(status) ? 'packet' : undefined,
        })
      }
      if (status !== 0) {
        return { success: false, status_code: status, outcome: 'rejected', chat_id: chatId }
      }
      const normalizedChatId = longToString(parsedChatId)
      const raw = (state.loginResult.chatDatas ?? []) as ChatData[]
      const index = raw.findIndex((chat) => longToString(chat.c) === normalizedChatId)
      if (index !== -1) raw.splice(index, 1)
      this.nameCache.forget(normalizedChatId)
      return { success: true, status_code: 0, outcome: 'left', chat_id: chatId }
    } catch (error) {
      throw wrapError(error, 'leave_chat_unknown', { classifyResponseFailure: true })
    }
  }

  async getProfile(): Promise<KakaoProfile> {
    this.ensureAuth()
    try {
      const apiPrefix = getLocoDeviceConfig(this.deviceType).os !== 'android' ? 'mac' : 'android'
      const headers = this.accountRestHeaders()

      const [profileRes, settingsRes] = await Promise.all([
        fetch(`https://katalk.kakao.com/${apiPrefix}/profile3/me.json`, { headers }),
        fetch(`https://katalk.kakao.com/${apiPrefix}/account/more_settings.json?since=0&lang=ko`, { headers }),
      ])

      if (!profileRes.ok) {
        throw new KakaoTalkError(`Profile request failed: ${profileRes.status}`, 'profile_request_failed')
      }

      const profileData = (await profileRes.json()) as Record<string, unknown>
      const profile = profileData.profile as Record<string, unknown> | undefined

      let accountDisplayId: string | null = null
      let accountEmail: string | null = null
      let pstnNumber: string | null = null
      let emailVerified: boolean | null = null
      if (settingsRes.ok) {
        const settingsData = (await settingsRes.json()) as Record<string, unknown>
        accountDisplayId = (settingsData.accountDisplayId as string) || null
        accountEmail = (settingsData.accountEmail as string) || null
        pstnNumber = (settingsData.pstnNumber as string) || null
        emailVerified = typeof settingsData.emailVerified === 'boolean' ? settingsData.emailVerified : null
      }

      return {
        user_id: this.userId!,
        nickname: (profile?.nickName as string) || '',
        profile_image_url: (profile?.profileImageUrl as string) || null,
        original_profile_image_url: (profile?.originalProfileImageUrl as string) || null,
        background_image_url: (profile?.backgroundImageUrl as string) || null,
        original_background_image_url: (profile?.originalBackgroundImageUrl as string) || null,
        fullname: (profile?.fullname as string) || null,
        status_message: (profile?.statusMessage as string) || null,
        account_display_id: accountDisplayId,
        account_email: accountEmail,
        pstn_number: pstnNumber,
        email_verified: emailVerified,
      }
    } catch (error) {
      throw wrapError(error, 'get_profile_failed')
    }
  }

  close(): void {
    this.closed = true
    this.admissionController?.abort()
    for (const send of this.mediaCloses) send.abort()
    if (this.state) {
      this.state.session.close()
    } else if (this.initPromise) {
      this.initPromise.then((s) => s.session.close()).catch(() => {})
    }
    this.state = null
    this.initPromise = null
    this.pushHandlers.clear()
    this.sessionEventHandlers.clear()
    this.nameCache.clear()
  }

  lookupAuthorName(chatId: string, authorId: number): string | null {
    return this.nameCache.lookup(chatId, authorId)
  }
}
