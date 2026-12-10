// Synthetic main-session frames only. No account or Kakao endpoint is used.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_SEND_TIMEOUT_MS, LocoConnection } from './connection'
import { PING_INTERVAL_MS } from './config'
import { encodePacket } from './packet'
import { LocoSession } from './session'

function fixture() {
  const connection = new LocoConnection()
  const session = new LocoSession()
  Object.assign(session, { connection })
  const receive = (method = 'CHATINFO') => {
    const frame = encodePacket({ packetId: 1, statusCode: 0, method, bodyType: 0, body: { status: 0 } })
    const onData = (connection as unknown as { onData(chunk: Buffer): void }).onData.bind(connection)
    onData(frame.subarray(0, 4))
    return () => onData(frame.subarray(4))
  }
  return { connection, session, receive }
}

test('entry reply establishes readiness on a fresh session before the first heartbeat', (t) => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  for (let restart = 0; restart < 2; restart++) {
    const f = fixture()
    const receipt = f.session.captureReceiveContinuity()
    assert.equal(receipt.unchanged(), true)
    assert.equal(receipt.live(), false)
    const rest = f.receive()
    assert.equal(receipt.live(), false, 'an incomplete frame is not receive evidence')
    rest()
    assert.equal(receipt.live(), true)
    now += PING_INTERVAL_MS + 100
    assert.equal(receipt.live(), true, 'normal heartbeat RTT does not close attachment readiness')
    now += DEFAULT_SEND_TIMEOUT_MS
    assert.equal(receipt.live(), false, 'missing receive beyond the existing heartbeat deadline is refused')
    f.session.close()
  }
})

test('a new decoded reply refreshes liveness without changing the captured connection', (t) => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const f = fixture()
  f.receive()()
  const receipt = f.session.captureReceiveContinuity()
  now += PING_INTERVAL_MS + 100
  f.receive('PING')()
  now += PING_INTERVAL_MS + 100
  assert.equal(receipt.live(), true)
  assert.equal(receipt.unchanged(), true)
  f.session.close()
  assert.equal(receipt.unchanged(), false)
  assert.equal(receipt.live(), false)
})

test('replacement, explicit close and a decryption gap permanently retire captured entry receipts', () => {
  const f = fixture()
  f.receive()()
  const receipt = f.session.captureReceiveContinuity()
  Object.assign(f.session, { connection: new LocoConnection() })
  assert.equal(receipt.unchanged(), false)
  Object.assign(f.session, { connection: f.connection })
  const closed = f.session.captureReceiveContinuity()
  f.connection.close()
  assert.equal(closed.unchanged(), false)
  assert.equal(closed.live(), false)

  const g = fixture()
  g.receive()()
  const beforeGap = g.session.captureReceiveContinuity()
  Object.assign(g.connection, { crypto: { decrypt: () => { throw Error('synthetic corrupt frame') } } })
  const frame = Buffer.alloc(5)
  frame.writeUInt32LE(1)
  ;(g.connection as unknown as { onData(chunk: Buffer): void }).onData(frame)
  assert.equal(beforeGap.unchanged(), false)
  Object.assign(g.connection, { crypto: null })
  g.receive()()
  assert.equal(beforeGap.unchanged(), false, 'later traffic cannot revive a pre-gap receipt')
  g.session.close()
})
