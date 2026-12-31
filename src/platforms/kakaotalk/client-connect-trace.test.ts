import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'

import { KakaoTalkClient, KakaoTalkError, type KakaoTalkConnectTrace } from './index'
import { DEFAULT_SEND_TIMEOUT_MS, LocoConnection } from './protocol/connection'
import { decodePacket, encodePacket } from './protocol/packet'
import { LOCO_HEADER_SIZE, type LocoPacket } from './protocol/types'

const privateText = 'SYNTHETIC_CONNECT_PRIVATE'
const credentials = { oauthToken: privateText, userId: '1', deviceUuid: 'connect-test' }
const memoryRoot = 'Z:/SYNTHETIC_K2_CONNECT'
const originalFs = { ...fs }
const originalFsPromises = { ...fsPromises }
const originalConfigDir = process.env.AGENT_MESSENGER_CONFIG_DIR
const originalSetTimeout = globalThis.setTimeout

type Exchange = (request: LocoPacket, socket: SyntheticSocket, written: (error?: Error) => void) => void

const requests: string[] = []
const sockets: SyntheticSocket[] = []
const clients: KakaoTalkClient[] = []
let exchanges: Record<string, Exchange>
let saved: string | undefined
let reads: number
let writes: number
let saveError: { step: 'write' | 'chmod'; cause: Error } | undefined
let cleanupError: Error | undefined
let cleanupMethod: 'CHECKIN' | 'LOGINLIST'

class SyntheticSocket extends EventEmitter {
  method?: string
  closed = false

  write(data: Buffer, written: (error?: Error) => void): boolean {
    const request = decodePacket(data)?.packet
    if (!request || !exchanges[request.method]) throw new Error('Unexpected synthetic write')
    this.method = request.method
    requests.push(request.method)
    exchanges[request.method](request, this, written)
    return true
  }

  destroy(): void {
    this.closed = true
    if (this.method === cleanupMethod && cleanupError) throw cleanupError
    this.emit('close')
  }
}

function attachSocket(this: LocoConnection): Promise<void> {
  const socket = new SyntheticSocket()
  sockets.push(socket)
  const connection = this as unknown as { bindSocket: (socket: SyntheticSocket, reject: () => void) => void }
  connection.bindSocket(socket, () => {})
  return Promise.resolve()
}

function reply(body: Record<string, unknown>, statusCode = 0, method?: string): Exchange {
  return (request, socket, written) => {
    written()
    socket.emit('data', encodePacket({ ...request, method: method ?? request.method, statusCode, body }))
  }
}

function malformedReply(statusCode: number): Exchange {
  return (request, socket, written) => {
    written()
    const malformed = encodePacket({ ...request, statusCode, body: { marker: privateText } })
    malformed.writeInt32LE(-1, LOCO_HEADER_SIZE)
    socket.emit('data', malformed)
  }
}

function checkPath(path: unknown, allowRoot = false): void {
  const normalized = String(path).replaceAll('\\', '/')
  if (allowRoot && normalized === memoryRoot) return
  if (normalized !== memoryRoot + '/kakaotalk-sync-state-connect-test.json') throw new Error('Unexpected synthetic file I/O')
}

beforeAll(() => {
  process.env.AGENT_MESSENGER_CONFIG_DIR = memoryRoot
  mock.module('node:fs', () => ({
    ...originalFs,
    existsSync: (path: unknown) => {
      checkPath(path)
      return saved !== undefined
    },
  }))
  mock.module('node:fs/promises', () => ({
    ...originalFsPromises,
    mkdir: async (path: unknown) => { checkPath(path, true) },
    chmod: async (path: unknown) => {
      checkPath(path)
      if (saveError?.step === 'chmod') throw saveError.cause
    },
    readFile: async (path: unknown) => {
      checkPath(path)
      reads++
      if (saved === undefined) throw new Error('Unexpected synthetic read')
      return saved
    },
    writeFile: async (path: unknown, data: unknown) => {
      checkPath(path)
      writes++
      if (saveError?.step === 'write') throw saveError.cause
      saved = String(data)
    },
  }))
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.AGENT_MESSENGER_CONFIG_DIR
  else process.env.AGENT_MESSENGER_CONFIG_DIR = originalConfigDir
  mock.module('node:fs', () => originalFs)
  mock.module('node:fs/promises', () => originalFsPromises)
})

beforeEach(() => {
  saved = saveError = cleanupError = undefined
  cleanupMethod = 'LOGINLIST'
  reads = writes = requests.length = sockets.length = 0
  exchanges = {
    GETCONF: reply({ hosts: ['booking.synthetic.invalid'], wifi: { ports: [10] } }),
    CHECKIN: reply({ host: 'session.synthetic.invalid', port: 20, status: 0 }),
    LOGINLIST: reply({ status: 0, chatDatas: [], revision: 7, eof: true, marker: privateText }),
  }
  spyOn(LocoConnection.prototype, 'connectTls').mockImplementation(attachSocket)
  spyOn(LocoConnection.prototype, 'connectSecure').mockImplementation(attachSocket)
})

afterEach(() => {
  cleanupError = undefined
  for (const client of clients.splice(0)) client.close()
  for (const socket of sockets) {
    if (!socket.closed) socket.destroy()
  }
})

async function newClient(): Promise<KakaoTalkClient> {
  const client = new KakaoTalkClient()
  clients.push(client)
  return client.login(credentials)
}

async function failedConnect(expected: Partial<KakaoTalkConnectTrace>): Promise<KakaoTalkError> {
  const client = await newClient()
  const before = Date.now()
  const [result] = await Promise.allSettled([client.acquireSession()])
  expect(result.status).toBe('rejected')
  if (result.status !== 'rejected') throw new Error('Expected a connect error')
  expect(result.reason).toBeInstanceOf(KakaoTalkError)
  const error: KakaoTalkError = result.reason
  expect(error.connectTrace).toMatchObject(expected)
  const trace = error.connectTrace!
  const { failedAt, responseStatus, statusSource, ...required } = trace
  expect(Object.keys(required).sort()).toEqual([
    'call', 'causeCode', 'causeType', 'errorType', 'kind', 'lastCompleted', 'response',
  ])
  expect(failedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  expect(Date.parse(failedAt)).toBeGreaterThanOrEqual(before)
  expect(Date.parse(failedAt)).toBeLessThanOrEqual(Date.now())
  expect(Object.hasOwn(trace, 'statusSource')).toBe(Object.hasOwn(trace, 'responseStatus'))
  if (responseStatus !== undefined) expect(['packet', 'body']).toContain(statusSource!)
  expect(JSON.stringify(trace)).not.toContain(privateText)
  expect(client.isConnected()).toBe(false)
  return error
}

describe('KakaoTalk SDK connect failure trace', () => {
  it('keeps pre-read JSON decoding ahead of all connection calls', async () => {
    saved = privateText
    const error = await failedConnect({
      call: 'sync_read', lastCompleted: 'none', response: 'none',
      kind: 'decode', errorType: 'SyntaxError', causeType: 'unknown', causeCode: 'unknown',
    })
    expect(error.code).toBe('login_failed')
    expect(error.cause).toBeInstanceOf(SyntaxError)
    expect(error.connectFailure).toEqual({ stage: 'sync_read', reason: 'unknown' })
    expect(requests).toEqual([])
    expect(sockets).toHaveLength(0)
    expect(reads).toBe(1)
    expect(writes).toBe(0)
  })

  it('keeps the original write failure through a simultaneous synthetic close and a failing cleanup', async () => {
    const cause = Object.assign(new Error(privateText), { code: 'ECONNRESET' })
    cleanupError = Object.assign(new Error('SECONDARY close'), { code: 'EIO' })
    exchanges.LOGINLIST = (_request, socket, written) => {
      written(cause)
      socket.emit('close')
    }
    const error = await failedConnect({
      call: 'loginlist_request', lastCompleted: 'login_prepare', response: 'CHECKIN',
      kind: 'error', errorType: 'Error', causeType: 'unknown', causeCode: 'ECONNRESET',
    })
    expect(error.cause).toBe(cause)
    expect(error.connectFailure).toEqual({ stage: 'session_login', reason: 'ECONNRESET' })
    expect(error.serverStatus).toBeUndefined()
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
    expect(writes).toBe(0)
  })

  it('keeps a socket event cause that a later synthetic close would otherwise hide', async () => {
    const nested = Object.assign(new Error(privateText), { code: 'ENETUNREACH' })
    const cause = new TypeError(privateText, { cause: nested })
    exchanges.LOGINLIST = (_request, socket, written) => {
      written()
      socket.emit('error', cause)
      socket.emit('close')
    }
    const error = await failedConnect({
      call: 'loginlist_request', lastCompleted: 'login_prepare', response: 'CHECKIN',
      kind: 'error', errorType: 'TypeError', causeType: 'Error', causeCode: 'ENETUNREACH',
    })
    expect(error.cause).toBe(cause)
    expect(error.connectFailure).toEqual({ stage: 'session_login', reason: 'unknown' })
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
  })

  it('retains an undecodable frame before close without claiming an answer', async () => {
    const lost = new Error(privateText)
    spyOn(LocoConnection.prototype, 'connectSecure').mockImplementation(function (this: LocoConnection) {
      const bound = attachSocket.call(this)
      Object.assign(this, { crypto: { encrypt: (data: Buffer) => data, decrypt: () => { throw lost } } })
      return bound
    })
    exchanges.CHECKIN = (_request, socket, written) => {
      written()
      socket.emit('data', Buffer.from([1, 0, 0, 0, 0]))
      socket.emit('close')
    }
    const error = await failedConnect({
      call: 'checkin_request', lastCompleted: 'checkin_connect', response: 'GETCONF', kind: 'decode',
    })
    expect(error.cause).toBe(lost)
    expect(error.serverStatus).toBeUndefined()
    expect(requests).toEqual(['GETCONF', 'CHECKIN'])
  })

  it('classifies a synthetic close with no preceding cause and retains the previous real packet', async () => {
    exchanges.LOGINLIST = (_request, socket, written) => {
      written()
      socket.emit('close')
    }
    const error = await failedConnect({
      call: 'loginlist_request', lastCompleted: 'login_prepare', response: 'CHECKIN',
      kind: 'closed', responseStatus: 0, statusSource: 'body',
    })
    expect(error.code).toBe('login_failed')
    expect(error.serverStatus).toBeUndefined()
    expect(writes).toBe(0)
  })

  it('reports a real LOGINLIST body refusal, retaining original provider status over cleanup', async () => {
    exchanges.LOGINLIST = reply({ status: -950, marker: privateText }, -777)
    cleanupError = new Error('SECONDARY close')
    const error = await failedConnect({
      call: 'loginlist_response', lastCompleted: 'loginlist_request', response: 'LOGINLIST',
      kind: 'rejected', errorType: 'LoginResponseError', causeCode: 'unknown',
      responseStatus: -950, statusSource: 'body',
    })
    expect(error.code).toBe('invalid_access_token')
    expect(error.serverStatus).toBe(-950)
    expect(error.connectFailure).toBeUndefined()
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
    expect(writes).toBe(0)
  })

  it('reports a real packet refusal with packet status and supports signed int32 body status', async () => {
    exchanges.LOGINLIST = reply({}, -777)
    const packetError = await failedConnect({ kind: 'rejected', response: 'LOGINLIST', responseStatus: -777, statusSource: 'packet' })
    expect(packetError.code).toBe('login_rejected')
    exchanges.LOGINLIST = reply({ status: -2147483648 })
    const bodyError = await failedConnect({ kind: 'rejected', response: 'LOGINLIST', responseStatus: -2147483648, statusSource: 'body' })
    expect(bodyError.serverStatus).toBe(-2147483648)
  })

  it('never labels a differently named or non-int32 response as an explicit refusal in the trace', async () => {
    exchanges.LOGINLIST = reply({ status: -950 }, 0, 'OTHER')
    await failedConnect({ call: 'loginlist_response', kind: 'invalid_response', response: 'CHECKIN' })
    exchanges.LOGINLIST = reply({ status: 2147483648 })
    await failedConnect({ call: 'loginlist_response', kind: 'invalid_response', response: 'LOGINLIST' })
  })

  it('preserves the CHECKIN missing endpoint even when closing it fails', async () => {
    exchanges.CHECKIN = reply({ status: -41, marker: privateText })
    cleanupMethod = 'CHECKIN'
    cleanupError = new Error('SECONDARY close')
    const error = await failedConnect({
      call: 'checkin_response', lastCompleted: 'checkin_request', response: 'CHECKIN',
      kind: 'invalid_response', responseStatus: -41, statusSource: 'body',
    })
    expect((error.cause as Error).message).toBe('Checkin failed: no host/port in response')
    expect(requests).toEqual(['GETCONF', 'CHECKIN'])
    expect(writes).toBe(0)
  })

  it('reports a request timeout from the existing timer after a successful write', async () => {
    spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
      originalSetTimeout(callback, delay === DEFAULT_SEND_TIMEOUT_MS ? 1 : delay, ...args))
    exchanges.LOGINLIST = (_request, _socket, written) => { written() }
    const error = await failedConnect({
      call: 'loginlist_request', lastCompleted: 'login_prepare', response: 'CHECKIN',
      kind: 'timeout', errorType: 'Error', causeCode: 'unknown',
    })
    expect(error.code).toBe('login_failed')
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
    expect(writes).toBe(0)
  })

  it('distinguishes an actual LOGINLIST header with a malformed BSON body from a provider refusal', async () => {
    exchanges.LOGINLIST = malformedReply(-777)
    const error = await failedConnect({
      call: 'loginlist_response', lastCompleted: 'loginlist_request', response: 'LOGINLIST',
      kind: 'decode', responseStatus: -777, statusSource: 'packet',
    })
    expect(error.code).toBe('login_failed')
    expect(error.serverStatus).toBeUndefined()
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
    expect(writes).toBe(0)
  })

  it('closes the failed booking connection after recording its response header', async () => {
    exchanges.GETCONF = malformedReply(-42)
    await failedConnect({
      call: 'getconf_response', lastCompleted: 'getconf_request', response: 'GETCONF',
      kind: 'decode', responseStatus: -42, statusSource: 'packet',
    })
    expect(requests).toEqual(['GETCONF'])
    expect(sockets).toHaveLength(1)
    expect(sockets[0].closed).toBe(true)
    expect(writes).toBe(0)
  })

  for (const step of ['write', 'chmod'] as const) {
    it('keeps the successful LOGINLIST receipt when sync state ' + step + ' fails', async () => {
      const cause = Object.assign(new Error(privateText), { code: 'EDQUOT' })
      saveError = { step, cause }
      cleanupError = new Error('SECONDARY close')
      const error = await failedConnect({
        call: 'sync_save', lastCompleted: 'sync_merge', response: 'LOGINLIST',
        kind: 'error', responseStatus: 0, statusSource: 'body', causeCode: 'EDQUOT',
      })
      expect(error.cause).toBe(cause)
      expect(error.connectFailure).toEqual({ stage: 'sync_save', reason: 'unknown' })
      expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
      expect(writes).toBe(1)
      if (step === 'write') expect(saved).toBeUndefined()
      else expect(JSON.parse(saved!)).toMatchObject({ version: 2, revision: 7 })
    })
  }

  it('preserves the GETCONF fallback and adopts one session after saving sync state', async () => {
    exchanges.GETCONF = (_request, socket, written) => {
      written()
      socket.emit('close')
    }
    const client = await newClient()
    const [first, second] = await Promise.all([client.acquireSession(), client.acquireSession()])
    expect(first).toBe(second)
    expect(client.isConnected()).toBe(true)
    expect(requests).toEqual(['GETCONF', 'CHECKIN', 'LOGINLIST'])
    expect(writes).toBe(1)
    expect(JSON.parse(saved!)).toMatchObject({ version: 2, revision: 7 })
  })
})
