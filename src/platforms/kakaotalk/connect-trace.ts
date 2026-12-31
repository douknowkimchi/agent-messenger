import type { PacketFailureObservation } from './protocol/connection'
import { KakaoLoginResponseError, isSyntheticConnectionClose } from './protocol/login-response'
import type { LocoPacket } from './protocol/types'

export const CONNECT_FAILURE_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EROFS', 'EIO'] as const

const CONNECT_TRACE_CODES = [...CONNECT_FAILURE_CODES, 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED',
  'ERR_SOCKET_CLOSED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_STREAM_DESTROYED', 'ERR_INVALID_ARG_TYPE',
  'ERR_OUT_OF_RANGE', 'EISDIR', 'ENOTDIR', 'EMFILE', 'EDQUOT'] as const

const ERROR_TYPES = ['Error', 'TypeError', 'SyntaxError', 'RangeError', 'AggregateError',
  'KakaoTalkError', 'LoginResponseError'] as const

type LoginCall =
  | 'session_prepare' | 'booking_connect' | 'getconf_request' | 'getconf_response'
  | 'checkin_connect' | 'checkin_request' | 'checkin_response' | 'session_connect'
  | 'login_prepare' | 'loginlist_request' | 'loginlist_response'

type ConnectCall = 'sync_read' | LoginCall | 'sync_merge' | 'sync_save' | 'name_cache'
type LoginPacket = 'GETCONF' | 'CHECKIN' | 'LOGINLIST'
const RESPONSE_CALL = { GETCONF: 'getconf_response', CHECKIN: 'checkin_response', LOGINLIST: 'loginlist_response' } as const
type ErrorType = (typeof ERROR_TYPES)[number] | 'unknown'
type FailureKind = 'error' | 'timeout' | 'closed' | 'decode' | 'rejected' | 'invalid_response'
type PacketStatus =
  | { responseStatus: number; statusSource: 'packet' | 'body' }
  | { responseStatus?: never; statusSource?: never }

/** Bounded failure diagnostics for one connect attempt. Never contains a raw error or packet. */
export type KakaoTalkConnectTrace = Readonly<{
  call: ConnectCall
  lastCompleted: ConnectCall | 'none'
  response: LoginPacket | 'none'
  failedAt: string
  errorType: ErrorType
  causeType: ErrorType
  causeCode: (typeof CONNECT_TRACE_CODES)[number] | 'unknown'
  kind: FailureKind
} & PacketStatus>

export interface LoginObservation {
  enter: (call: LoginCall) => void
  receive: (expected: LoginPacket, packet: LocoPacket) => void
  transportFailure: (expected: LoginPacket, failure: PacketFailureObservation) => void
  fail: (error: unknown, kind?: 'invalid_response') => void
}

export function getErrorProperty(error: unknown, property: 'code' | 'cause' | 'name'): unknown {
  if (!(error instanceof Error)) return undefined
  try {
    return (error as Error & NodeJS.ErrnoException)[property]
  } catch {
    return undefined
  }
}

function errorType(error: unknown): ErrorType {
  const name = getErrorProperty(error, 'name')
  if (name === 'KakaoLoginResponseError') return 'LoginResponseError'
  return ERROR_TYPES.find(type => type === name) ?? 'unknown'
}

function describeConnectError(
  error: unknown,
): Pick<KakaoTalkConnectTrace, 'errorType' | 'causeType' | 'causeCode'> {
  const cause = getErrorProperty(error, 'cause')
  const code = getErrorProperty(error, 'code')
  const causeCode = getErrorProperty(cause, 'code')
  return {
    errorType: errorType(error),
    causeType: errorType(cause),
    causeCode: CONNECT_TRACE_CODES.find(candidate => candidate === causeCode) ??
      CONNECT_TRACE_CODES.find(candidate => candidate === code) ?? 'unknown',
  }
}

function isInt32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647
}

function connectPacketStatus(packet: Pick<LocoPacket, 'statusCode'>, bodyStatus?: unknown): PacketStatus {
  if (isInt32(bodyStatus) && (bodyStatus !== 0 || packet.statusCode === 0)) {
    return { responseStatus: bodyStatus, statusSource: 'body' }
  }
  return isInt32(packet.statusCode) ? { responseStatus: packet.statusCode, statusSource: 'packet' } : {}
}

/** Call-local observation shared with the existing login call. */
export function observeConnect() {
  let call: KakaoTalkConnectTrace['call'] = 'sync_read'
  let lastCompleted: KakaoTalkConnectTrace['lastCompleted'] = 'none'
  let response: KakaoTalkConnectTrace['response'] = 'none'
  let status: ReturnType<typeof connectPacketStatus> = {}
  let responseKind: 'closed' | 'invalid_response' | undefined
  let observedFailure: { error: unknown; trace: KakaoTalkConnectTrace } | undefined

  const enter = (next: KakaoTalkConnectTrace['call']) => {
    // The preceding step progressed. Discard a provisional socket error if its
    // request continued with a real response or the existing GETCONF fallback.
    lastCompleted = call
    call = next
    responseKind = undefined
    observedFailure = undefined
  }
  const recordFailure = (error: unknown, hint?: KakaoTalkConnectTrace['kind']) => {
    if (observedFailure) return observedFailure
    const types = describeConnectError(error)
    const kind = hint === 'decode' || types.errorType === 'SyntaxError'
      ? 'decode'
      : (responseKind ?? (types.causeCode === 'ETIMEDOUT' ? 'timeout' : (hint ?? 'error')))
    const trace: KakaoTalkConnectTrace = {
      call, lastCompleted, response, ...status, ...types, kind, failedAt: new Date().toISOString(),
    }
    observedFailure = { error, trace }
    return observedFailure
  }
  const receive = (expected: LoginPacket, packet: Pick<LocoPacket, 'method' | 'statusCode'>, bodyStatus?: unknown) => {
    enter(RESPONSE_CALL[expected])
    if (packet.method === expected) {
      response = expected
      status = connectPacketStatus(packet, bodyStatus)
    } else {
      responseKind = 'invalid_response'
    }
  }
  return {
    enter,
    recordFailure,
    receive(expected: LoginPacket, packet: LocoPacket) {
      if (packet.packetId === 0 && packet.method === '' && isSyntheticConnectionClose(packet)) {
        responseKind = 'closed'
        return
      }
      receive(expected, packet, packet.body.status)
    },
    transportFailure(expected: LoginPacket, failure: PacketFailureObservation) {
      if (failure.header && !observedFailure) receive(expected, failure.header)
      recordFailure(failure.error, failure.kind)
    },
    fail(error: unknown, hint?: 'invalid_response') {
      if (error instanceof KakaoLoginResponseError && call === 'loginlist_response' && response === 'LOGINLIST') {
        if (status.responseStatus === error.serverStatus && error.serverStatus !== 0) {
          recordFailure(error, 'rejected')
          return
        }
        hint = 'invalid_response'
      }
      recordFailure(error, hint)
    },
  }
}
