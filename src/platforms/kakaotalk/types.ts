import { z } from 'zod'

export interface ExtractedKakaoToken {
  oauth_token: string
  user_id: string
  refresh_token?: string
  device_uuid?: string
  agent_header?: string
  user_agent?: string
  xvc_header?: string
  login_form_body?: string
}

export type KakaoAuthMethod = 'login' | 'extract'
export type KakaoAuthErrorCode = 'invalid_access_token' | 'login_rejected'

export interface KakaoAccountCredentials {
  account_id: string
  oauth_token: string
  user_id: string
  refresh_token?: string
  device_uuid: string
  device_type: KakaoDeviceType
  auth_method?: KakaoAuthMethod
  created_at: string
  updated_at: string
}

export interface KakaoConfig {
  current_account: string | null
  accounts: Record<string, KakaoAccountCredentials>
}

export type KakaoDeviceType = 'pc' | 'tablet'

export interface KakaoAuthOptions {
  email?: string
  password?: string
  passwordFile?: string
  passcode?: string
  deviceType?: KakaoDeviceType
  force?: boolean
  pretty?: boolean
  debug?: boolean
}

export interface KakaoLoginResult {
  authenticated: boolean
  next_action?: string
  message?: string
  warning?: string
  account_id?: string
  device_type?: KakaoDeviceType
  user_id?: string
  error?: string
  passcode?: string
  remaining_seconds?: number
}

export const KAKAO_NEXT_ACTIONS: Record<string, { next_action: string; message: string }> = {
  provide_email: { next_action: 'provide_email', message: 'Provide --email flag.' },
  provide_password: { next_action: 'provide_password', message: 'Provide --password flag.' },
  provide_passcode: {
    next_action: 'provide_passcode',
    message: 'SMS passcode sent to your phone. Provide --passcode flag.',
  },
  choose_device: {
    next_action: 'choose_device',
    message: 'Tablet slot occupied. Provide --device-type pc or --device-type tablet with --force to replace.',
  },
}

export type KakaoOpenChatType = 2 | 13 | 14 | 15 | 16 | 'OM' | 'OD'
export const KNOWN_KAKAO_CHAT_STRING_TYPES = ['DirectChat', 'MultiChat', 'PlusChat', 'MemoChat', 'OM', 'OD'] as const
export type KakaoChatType = number | string

export function isKnownKakaoChatStringType(value: unknown): value is (typeof KNOWN_KAKAO_CHAT_STRING_TYPES)[number] {
  return (
    typeof value === 'string' &&
    KNOWN_KAKAO_CHAT_STRING_TYPES.includes(value as (typeof KNOWN_KAKAO_CHAT_STRING_TYPES)[number])
  )
}

/** Read-only same-room CHATINFO metadata; no message/member/profile contents. */
export interface KakaoChatReadState {
  /** Canonical positive unsigned 64-bit decimal string. */
  chat_id: string
  type: KakaoChatType
  /** Canonical uint64 string, zero allowed; null means absent or unusable. */
  last_message_id: string | null
  /** Raw lastSeenLogId metadata; self-watermark semantics need provider verification. */
  last_read_message_id: string | null
  /** Positive room li for an open chat only; never a member profile link. */
  link_id: string | null
  /** CHATINFO directChat of an open chat (true for an open 1:1); null when absent or not an open chat. */
  open_direct: boolean | null
  /** Non-negative safe integer only when the provider explicitly marks it valid. */
  unread_count: number | null
}

export interface KakaoChat {
  chat_id: string
  type: KakaoChatType
  display_name: string | null
  display_member_ids: string[] | null
  title: string | null
  active_members: number
  /** Null when Kakao marked the count invalid (CHATINFO invalidNewMessageCount): unknown, never 0. */
  unread_count: number | null
  /** The open chat's own link id (room li), canonical positive int64; null for normal chats or when absent. Never a member's profile link. */
  link_id?: string | null
  /**
   * Team-state of a normal chat from this read's CHATINFO: true when it carried the
   * team-state meta (type 15, a Team Chat), false when an accepted answer listed metas
   * without it. Absent when CHATINFO was not read or not readable, and for open chats:
   * unknown, never "not a team".
   */
  team?: boolean
  /** Opt-in observation from this exact CHATINFO only. False includes missing evidence. */
  explicit_active?: boolean
  last_message: {
    author_id: number
    author_name: string | null
    message: string
    sent_at: number
  } | null
}

export interface KakaoMessage {
  log_id: string
  /** Explicit native nonnegative int64 revision, as exact decimal; absent means unknown. */
  revision?: string
  type: number
  author_id: number
  author_name: string | null
  message: string
  attachment: Record<string, unknown> | null
  sent_at: number
}

export interface KakaoMessagePage {
  messages: KakaoMessage[]
  next_cursor: string | null
  complete: boolean
}

export interface KakaoMember {
  user_id: string
  nickname: string
  profile_image_url: string | null
  full_profile_image_url: string | null
  original_profile_image_url: string | null
  status_message: string | null
  country_iso: string | null
  /** KakaoTalk UserType: 100=FRIEND, 1000=OPEN_PROFILE, etc. `null` when the server omits the field. */
  user_type: number | null
  /** Open-chat-only fields below; `null` for normal chats. */
  open_token: number | null
  open_profile_link_id: string | null
  /** Explicit OpenLinkChannelUserStruct.ptp only; omission is unknown, never MAIN. */
  open_profile_type?: number
  /** Observed ptp=2 nickname and a proven existing open-CDN access key. RAM only. */
  open_nickname_profile?: { nickname: string; profile_path: string }
  /** OpenChannelUserPerm bitfield: 1=OWNER, 2=NONE, 4=MANAGER, 8=BOT. Forward-compatible with future values. */
  open_permission: number | null
}

/**
 * Display-only names of one room's members: only members that both of a
 * same-session double read (CHATINFO and GETMEM, twice) showed under the same
 * exact user ID with the same non-empty name. It is never a complete member
 * list, membership proof, recipient set or send authority.
 */
export interface KakaoConfirmedMemberNames {
  chat_id: string
  names: Array<{ user_id: string; nickname: string }>
}

export interface KakaoMemberSnapshot {
  chat_id: string
  active_members: number
  members: KakaoMember[]
  complete: true
  consistency_basis: 'stable_double_read_chatinfo_getmem' | 'entered_chatinfo_member'
  /**
   * An explicit entry's own open-link record (CHATONROOM olu) of the signed-in
   * account: the profile type it uses in this open chat and, for an open
   * profile, that profile's link. Absent when the entry answered none.
   */
  self_open_profile?: KakaoOpenSelfProfile
}

/**
 * Every member's read position in one room, as the first CHATONROOM of the
 * room on one LOCO session answered it (a/w): each user read through the
 * log `watermark` (exact decimals).
 */
export interface KakaoReadWatermarks {
  chat_id: string
  watermarks: Array<{ user_id: string; watermark: string }>
}

/** The signed-in account's profile in one open chat, as its CHATONROOM olu named it. */
export interface KakaoOpenSelfProfile {
  /** Pinned node-kakao OpenProfileType: 1=MAIN, 2=KAKAO_ANON, 4=KAKAO_ANON_2,
   * 8=UNKNOWN_1, 16=OPEN_PROFILE. Display classification grants no JOIN authority. */
  profile_type: number
  /** Canonical positive int64 profile link; null when olu carries none. */
  link_id: string | null
}

/** One open link read by INFOLINK, reduced to what identifies it. */
export interface KakaoOpenLink {
  link_id: string
  /** OpenLinkType: 1=PROFILE, 2=CHANNEL. */
  link_type: number
  active: boolean
  /** The link owner's user id (ol.olu.userId), exact decimal string. */
  owner_user_id: string
  /** null means the provider did not supply a usable privilege mask. */
  any_profile_allowed: boolean | null
}

/** The profile the signed-in account joins an open profile link with. */
export type KakaoOpenJoinProfile = { kind: 'main' } | { kind: 'open_profile'; link_id: string }
  | { kind: 'anonymous'; nickname: string; profile_path: string }

/**
 * The open link a shared invite URL names (JOININFO ol), reduced to what a
 * preview shows and a join must match. Nothing is joined by reading it.
 */
export interface KakaoOpenLinkJoinInfo extends KakaoOpenLink {
  /** ol.lu as answered (bounded string), or null when absent; the caller compares it. */
  link_url: string | null
  /** ol.ln: the room or open profile name. */
  name: string
  /** ol.desc when a bounded string; else null. */
  description: string | null
  /** ol.olu.nn: the owner's open nickname when a valid one; else null. */
  owner_nickname: string | null
  /** ml (open chat member limit) when a positive integer; else null. */
  member_limit: number | null
  /** pv USE_PASSCODE (64): a join needs the link's passcode first; null without a usable mask. */
  passcode_required: boolean | null
}

/**
 * One CHECKJOIN answer for a passcode link: a refusal keeps Kakao's status and
 * no token; status 0 carries the join token JOINLINK then takes as tk.
 */
export interface KakaoOpenLinkPasscodeCheck {
  status_code: number
  token: string | null
}

/** One open profile this account owns (SYNCLINK, link type 1, active). */
export interface KakaoOwnOpenProfile {
  link_id: string
  /** ol.ln as answered. */
  name: string
  /** ol.olu.nn: the nickname this profile shows, when a valid one. */
  nickname: string | null
}

export type KakaoJoinOpenDirectResult =
  | {
      success: true
      status_code: 0
      outcome: 'joined'
      /** chatRoom.chatId when canonical; null when missing or unusable (the join stays unconfirmed). */
      chat_id: string | null
      /** chatRoom.type as answered (for example 'OD'); null when absent. */
      chat_type: string | number | null
      /** ol.li as answered. */
      link_id: string | null
      /** ol.olu.userId: the joined link's owner. */
      owner_user_id: string | null
    }
  | {
      success: false
      status_code: number
      outcome: 'rejected'
      chat_id: null
      chat_type: null
      link_id: null
      owner_user_id: null
    }
  | {
      /**
       * Body status 0 under a non-zero packet header: whether Kakao joined is
       * unknown. The room, link and owner the answer named are returned as
       * read so a caller can still see an answer naming another link or owner.
       */
      success: false
      status_code: null
      outcome: 'unknown'
      chat_id: string | null
      chat_type: string | number | null
      link_id: string | null
      owner_user_id: string | null
    }

export interface KakaoSendResult {
  success: boolean
  status_code: number
  chat_id: string
  log_id: string
  sent_at: number
}

export type KakaoCreateDirectChatResult =
  | {
      success: true
      status_code: 0
      outcome: 'created'
      peer_id: string
      chat_id: string
    }
  | {
      success: true
      status_code: -310
      outcome: 'existing'
      peer_id: string
      chat_id: string
    }
  | {
      success: false
      status_code: number
      outcome: 'rejected'
      peer_id: string
      chat_id: null
    }

// LOCO message_type values. Source: KakaoTalk APK 26.4.2 + typeclaw inbound parser.
export const KAKAO_MESSAGE_TYPE = {
  TEXT: 1,
  PHOTO: 2,
  VIDEO: 3,
  AUDIO: 5,
  FILE: 18,
  REPLY: 26,
  MULTIPHOTO: 27,
} as const

// PHOTO `extra` keys verified by inbound capture of a real KakaoTalk client
// photo message (2026-05). The bare minimum the receiver needs to render
// the inline preview is k/s/w/h/mt/cs — url and thumbnailUrl are server-issued
// pre-signed URLs that the recipient regenerates locally from k, so we don't
// supply them on outbound.
export interface KakaoPhotoExtra {
  k: string
  s: number
  w: number
  h: number
  mt: string
  cs: string
  url?: string
  thumbnailUrl?: string
  thumbnailWidth?: number
  thumbnailHeight?: number
  expire?: number
}

export interface KakaoFileExtra {
  k: string
  s: number
  name: string
  mt: string
  cs: string
  expire?: number
  url?: string
}

// MULTIPHOTO extra — each per-file field of KakaoPhotoExtra becomes a
// parallel array. Verified by inbound capture of a real multi-photo message
// (2026-05). csl uses lowercase hex (unlike PHOTO's cs which is uppercase).
export interface KakaoMultiPhotoExtra {
  kl: string[]
  wl: number[]
  hl: number[]
  mtl: string[]
  sl: number[]
  csl: string[]
  cmtl?: string[]
  imageUrls?: string[]
  thumbnailUrls?: string[]
  thumbnailWidths?: number[]
  thumbnailHeights?: number[]
  expire?: number
}

// REPLY (type 26) extra. Field names verified against storycraft/node-kakao
// (src/chat/attachment/reply.ts) and jhleekr/kakao.py: `Id` fields are
// camelCase (src_logId, NOT src_log_id), and src_mentions/mentions are
// required even when empty.
export interface KakaoReplyExtra {
  attach_only: boolean
  attach_type: number
  src_logId: string
  src_userId: number
  src_message: string
  src_type: number
  src_mentions: unknown[]
  mentions: unknown[]
  src_linkId?: string
}

export interface KakaoReplyTarget {
  log_id: string
  author_id: number
  message: string
  type: number
}

/** One explicit SYNCMSG verdict; IDs bind input, never prove application. */
export interface KakaoSyncReadResult {
  success: true
  status_code: 0
  applied: boolean
  chat_id: string
  target_log_id: string
}

export interface KakaoMarkReadResult {
  success: boolean
  status_code: number
  chat_id: string
  watermark: string
}

export interface KakaoLeaveChatResult {
  success: boolean
  status_code: number
  chat_id: string
}

export type KakaoLeaveChatOnceResult =
  | {
      success: true
      status_code: 0
      outcome: 'left'
      chat_id: string
    }
  | {
      success: false
      status_code: number
      outcome: 'rejected'
      chat_id: string
    }

export interface KakaoTypingResult {
  success: boolean
  status_code: number
  chat_id: string
}

export const KakaoChatSchema = z.object({
  chat_id: z.string(),
  type: z.union([z.number(), z.string().min(1)]),
  display_name: z.string().nullable(),
  display_member_ids: z.array(z.string()).nullable().optional(),
  title: z.string().nullable(),
  active_members: z.number(),
  unread_count: z.number().nullable(),
  link_id: z.string().nullable().optional(),
  last_message: z
    .object({
      author_id: z.number(),
      author_name: z.string().nullable(),
      message: z.string(),
      sent_at: z.number(),
    })
    .nullable(),
})

export const KakaoMessageSchema = z.object({
  log_id: z.string(),
  revision: z.string()
    .refine((value) => /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n)
    .optional(),
  type: z.number(),
  author_id: z.number(),
  author_name: z.string().nullable(),
  message: z.string(),
  attachment: z.record(z.string(), z.unknown()).nullable(),
  sent_at: z.number(),
})

export const KakaoMessagePageSchema = z.object({
  messages: z.array(KakaoMessageSchema),
  next_cursor: z.string().nullable(),
  complete: z.boolean(),
})

export const KakaoMemberSchema = z.object({
  user_id: z.string(),
  nickname: z.string(),
  profile_image_url: z.string().nullable(),
  full_profile_image_url: z.string().nullable(),
  original_profile_image_url: z.string().nullable(),
  status_message: z.string().nullable(),
  country_iso: z.string().nullable(),
  user_type: z.number().nullable(),
  open_token: z.number().nullable(),
  open_profile_link_id: z.string().nullable(),
  open_profile_type: z.number().int().positive().optional(),
  open_nickname_profile: z.object({ nickname: z.string(), profile_path: z.string() }).optional(),
  open_permission: z.number().nullable(),
})

export const KakaoMemberSnapshotSchema = z.object({
  chat_id: z.string(),
  active_members: z.number().int().nonnegative(),
  members: z.array(KakaoMemberSchema),
  complete: z.literal(true),
  consistency_basis: z.enum(['stable_double_read_chatinfo_getmem', 'entered_chatinfo_member']),
  self_open_profile: z
    .object({ profile_type: z.number().int(), link_id: z.string().nullable() })
    .optional(),
})

export const KakaoSendResultSchema = z.object({
  success: z.boolean(),
  status_code: z.number(),
  chat_id: z.string(),
  log_id: z.string(),
  sent_at: z.number(),
})

export const KakaoCreateDirectChatResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    success: z.literal(true),
    status_code: z.literal(0),
    outcome: z.literal('created'),
    peer_id: z.string(),
    chat_id: z.string(),
  }),
  z.object({
    success: z.literal(true),
    status_code: z.literal(-310),
    outcome: z.literal('existing'),
    peer_id: z.string(),
    chat_id: z.string(),
  }),
  z.object({
    success: z.literal(false),
    status_code: z.number().int().refine((value) => value !== 0 && value !== -310),
    outcome: z.literal('rejected'),
    peer_id: z.string(),
    chat_id: z.null(),
  }),
])

export const KakaoMarkReadResultSchema = z.object({
  success: z.boolean(),
  status_code: z.number(),
  chat_id: z.string(),
  watermark: z.string(),
})

export const KakaoLeaveChatResultSchema = z.object({
  success: z.boolean(),
  status_code: z.number(),
  chat_id: z.string(),
})

export const KakaoLeaveChatOnceResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    success: z.literal(true),
    status_code: z.literal(0),
    outcome: z.literal('left'),
    chat_id: z.string(),
  }),
  z.object({
    success: z.literal(false),
    status_code: z.number().int().refine((value) => value !== 0),
    outcome: z.literal('rejected'),
    chat_id: z.string(),
  }),
])

export const KakaoTypingResultSchema = z.object({
  success: z.boolean(),
  status_code: z.number(),
  chat_id: z.string(),
})

export interface KakaoProfile {
  user_id: string
  nickname: string
  profile_image_url: string | null
  original_profile_image_url: string | null
  background_image_url?: string | null
  original_background_image_url?: string | null
  fullname?: string | null
  status_message: string | null
  account_display_id: string | null
  account_email?: string | null
  pstn_number?: string | null
  email_verified?: boolean | null
}

export const KakaoProfileSchema = z.object({
  user_id: z.string(),
  nickname: z.string(),
  profile_image_url: z.string().nullable(),
  original_profile_image_url: z.string().nullable(),
  background_image_url: z.string().nullable().optional(),
  original_background_image_url: z.string().nullable().optional(),
  fullname: z.string().nullable().optional(),
  status_message: z.string().nullable(),
  account_display_id: z.string().nullable(),
  account_email: z.string().nullable().optional(),
  pstn_number: z.string().nullable().optional(),
  email_verified: z.boolean().nullable().optional(),
})

export const KakaoAccountCredentialsSchema = z.object({
  account_id: z.string(),
  oauth_token: z.string(),
  user_id: z.string(),
  refresh_token: z.string().optional(),
  device_uuid: z.string(),
  device_type: z.enum(['pc', 'tablet']),
  auth_method: z.enum(['login', 'extract']).optional(),
  created_at: z.string(),
  updated_at: z.string(),
})

export const KakaoConfigSchema = z.object({
  current_account: z.string().nullable(),
  accounts: z.record(z.string(), KakaoAccountCredentialsSchema),
})

// Real-time push event types

export interface KakaoTalkPushMessageEvent {
  type: 'MSG'
  chat_id: string
  log_id: string
  author_id: number
  author_name: string | null
  message: string
  message_type: number
  attachment: Record<string, unknown> | null
  sent_at: number
}

export type KakaoEmoticonKind = 'sticker' | 'sticker_ani' | 'actioncon' | 'sticker_gif' | 'ditem_emoticon'

export const KAKAO_EMOTICON_KIND_BY_TYPE = {
  6: 'ditem_emoticon',
  12: 'sticker',
  20: 'sticker_ani',
  22: 'actioncon',
  25: 'sticker_gif',
} as const satisfies Record<number, KakaoEmoticonKind>

export type KakaoEmoticonMessageType = keyof typeof KAKAO_EMOTICON_KIND_BY_TYPE

export const KAKAO_EMOTICON_MESSAGE_TYPES = Object.keys(KAKAO_EMOTICON_KIND_BY_TYPE).map(
  Number,
) as KakaoEmoticonMessageType[]

export interface KakaoTalkPushEmoticonEvent {
  type: 'EMOTICON'
  chat_id: string
  log_id: string
  author_id: number
  author_name: string | null
  message_type: KakaoEmoticonMessageType
  emoticon_kind: KakaoEmoticonKind
  pack_id: string | null
  sticker_path: string | null
  sent_at: number
}

export interface KakaoTalkPushMemberEvent {
  type: 'NEWMEM' | 'DELMEM'
  chat_id: string
  member: { user_id: number }
}

export interface KakaoTalkPushReadEvent {
  type: 'DECUNREAD'
  chat_id: string
  user_id: number
  watermark: string
}

export interface KakaoTalkPushGenericEvent {
  type: string
  [key: string]: unknown
}

/** A general reaction: 1 heart, 2 like, 3 check, 4 laugh, 5 surprise, 6 sad. */
export type KakaoReactionKind = 1 | 2 | 3 | 4 | 5 | 6

export interface KakaoReactionCount {
  kind: KakaoReactionKind
  count: number
}

/**
 * The current general (type-1) reaction counts of one message, from a
 * CHGLOGMETA push. `revision` orders changes of one chat; `reactions` is the
 * complete general aggregate at that revision, sorted by kind (an empty list
 * is a known empty aggregate). Mini/custom (type-2) items are not included.
 */
export interface KakaoTalkPushReactionEvent {
  type: 'CHGLOGMETA'
  chat_id: string
  log_id: string
  link_id: string | null
  revision: string
  reactions: KakaoReactionCount[]
}

export type KakaoTalkPushEvent =
  | KakaoTalkPushMessageEvent
  | KakaoTalkPushEmoticonEvent
  | KakaoTalkPushMemberEvent
  | KakaoTalkPushReadEvent
  | KakaoTalkPushReactionEvent
  | KakaoTalkPushGenericEvent

export interface KakaoTalkListenerEventMap {
  message: [event: KakaoTalkPushMessageEvent]
  emoticon: [event: KakaoTalkPushEmoticonEvent]
  member_joined: [event: KakaoTalkPushMemberEvent]
  member_left: [event: KakaoTalkPushMemberEvent]
  read: [event: KakaoTalkPushReadEvent]
  reaction: [event: KakaoTalkPushReactionEvent]
  kakaotalk_event: [event: KakaoTalkPushGenericEvent]
  connected: [info: { userId: string }]
  disconnected: []
  error: [error: Error]
}

export const KakaoTalkPushMessageEventSchema = z.object({
  type: z.literal('MSG'),
  chat_id: z.string(),
  log_id: z.string(),
  author_id: z.number(),
  author_name: z.string().nullable(),
  message: z.string(),
  message_type: z.number(),
  attachment: z.record(z.string(), z.unknown()).nullable(),
  sent_at: z.number(),
})

export const KakaoTalkPushEmoticonEventSchema = z.object({
  type: z.literal('EMOTICON'),
  chat_id: z.string(),
  log_id: z.string(),
  author_id: z.number(),
  author_name: z.string().nullable(),
  message_type: z.union([z.literal(6), z.literal(12), z.literal(20), z.literal(22), z.literal(25)]),
  emoticon_kind: z.enum(['sticker', 'sticker_ani', 'actioncon', 'sticker_gif', 'ditem_emoticon']),
  pack_id: z.string().nullable(),
  sticker_path: z.string().nullable(),
  sent_at: z.number(),
})

export const KakaoTalkPushMemberEventSchema = z.object({
  type: z.enum(['NEWMEM', 'DELMEM']),
  chat_id: z.string(),
  member: z.object({ user_id: z.number() }),
})

export const KakaoTalkPushReadEventSchema = z.object({
  type: z.literal('DECUNREAD'),
  chat_id: z.string(),
  user_id: z.number(),
  watermark: z.string(),
})
