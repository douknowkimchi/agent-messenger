import { type Socket, connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

import { debug } from '@/shared/utils/stderr'

import { LocoCrypto } from './crypto'
import { decodePacket, encodePacket } from './packet'
import type { LocoPacket } from './types'

export const DEFAULT_SEND_TIMEOUT_MS = 15_000

export class LocoConnection {
  private socket: Socket | null = null
  private crypto: LocoCrypto | null = null
  receiveGap = 0
  lastReceivedAt: number | null = null
  private buffer = Buffer.alloc(0)
  private decryptedBuffer = Buffer.alloc(0)
  private packetIdCounter = 0
  private pendingResolvers = new Map<
    number,
    { resolve: (packet: LocoPacket) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private timedOutIds = new Set<number>()
  private pushHandler: ((packet: LocoPacket) => void) | null = null
  private closeHandler: (() => void) | null = null

  async connectTls(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = tlsConnect({ host, port, rejectUnauthorized: true }, () => resolve())
      this.socket = socket
      socket.on('error', reject)
      socket.on('data', (data: Buffer) => this.onData(data))
      socket.on('close', () => this.handleClose())
    })
  }

  async connectSecure(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = netConnect({ host, port }, () => resolve())
      this.socket = socket
      socket.on('error', reject)
      socket.on('data', (data: Buffer) => this.onData(data))
      socket.on('close', () => this.handleClose())
    })
    await this.performHandshake()
  }

  private async performHandshake(): Promise<void> {
    this.crypto = new LocoCrypto()
    const handshakePacket = this.crypto.buildHandshakePacket()
    await this.write(handshakePacket)
  }

  // Writes raw bytes onto the LOCO stream after applying the same AES-128-GCM
  // framing as encrypted packets — used by the media-upload POST step where
  // the protocol expects the file payload to follow the POST request inside
  // the same encrypted channel. The whole payload is one secure frame
  // (4-byte size + nonce + ciphertext + tag), as it has always been sent.
  //
  // With `slices`, that same frame is handed to the socket `bytes` at a time
  // and each write goes through `each`, so a caller can bound a stalled write
  // without bounding the whole transfer. The bytes on the wire do not change.
  async writeRaw(
    data: Buffer,
    slices?: { bytes: number; each: (write: Promise<void>) => Promise<void> },
  ): Promise<void> {
    if (!this.crypto) throw new Error('crypto not initialised')
    const encrypted = this.crypto.encrypt(data)
    if (!slices) {
      await this.write(encrypted)
      return
    }
    for (let at = 0; at < encrypted.length; at += slices.bytes) {
      await slices.each(this.write(encrypted.subarray(at, at + slices.bytes)))
    }
  }

  async sendPacket(method: string, body: Record<string, unknown> = {}): Promise<LocoPacket> {
    const packetId = ++this.packetIdCounter
    const packet: LocoPacket = {
      packetId,
      statusCode: 0,
      method,
      bodyType: 0,
      body,
    }

    const raw = encodePacket(packet)
    const data = this.crypto ? this.crypto.encrypt(raw) : raw

    return new Promise((resolve, reject) => {
      let entry: {
        resolve: (packet: LocoPacket) => void
        timer: ReturnType<typeof setTimeout>
      }
      const timer = setTimeout(() => {
        if (this.pendingResolvers.get(packetId) !== entry) return
        this.pendingResolvers.delete(packetId)
        this.timedOutIds.add(packetId)
        reject(new Error(`LOCO packet timeout: ${method} (${DEFAULT_SEND_TIMEOUT_MS}ms)`))
      }, DEFAULT_SEND_TIMEOUT_MS)
      entry = { resolve, timer }
      this.pendingResolvers.set(packetId, entry)

      void this.write(data).catch((error: unknown) => {
        if (this.pendingResolvers.get(packetId) !== entry) return
        clearTimeout(entry.timer)
        this.pendingResolvers.delete(packetId)
        this.timedOutIds.add(packetId)
        reject(error)
      })
    })
  }

  onPush(handler: (packet: LocoPacket) => void): void {
    this.pushHandler = handler
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler
  }

  close(): void {
    this.receiveGap++
    this.lastReceivedAt = null
    this.socket?.destroy()
    this.socket = null
    this.timedOutIds.clear()
  }

  private write(data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error('Socket not connected'))
        return
      }
      this.socket.write(data, (err) => (err ? reject(err) : resolve()))
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    try {
      this.processBuffer()
    } catch (error) {
      this.receiveGap++
      throw error
    }
  }

  private processBuffer(): void {
    while (this.buffer.length > 0) {
      if (this.crypto) {
        // Decrypt each frame and accumulate into decryptedBuffer.
        // A single LOCO packet may span multiple encrypted frames.
        if (this.buffer.length < 4) return
        const frameSize = this.buffer.readUInt32LE(0)
        if (this.buffer.length < 4 + frameSize) return

        const encryptedBody = this.buffer.subarray(4, 4 + frameSize)
        this.buffer = this.buffer.subarray(4 + frameSize)

        let decrypted: Buffer
        try {
          decrypted = this.crypto.decrypt(encryptedBody)
        } catch (err) {
          this.receiveGap++
          debug(`[loco] decrypt failed: ${(err as Error).message}`)
          continue
        }

        this.decryptedBuffer = Buffer.concat([this.decryptedBuffer, decrypted])

        let result = decodePacket(this.decryptedBuffer)
        while (result) {
          this.decryptedBuffer = this.decryptedBuffer.subarray(result.bytesConsumed)
          this.dispatchPacket(result.packet)
          result = decodePacket(this.decryptedBuffer)
        }
      } else {
        const result = decodePacket(this.buffer)
        if (!result) return
        this.buffer = this.buffer.subarray(result.bytesConsumed)
        this.dispatchPacket(result.packet)
      }
    }
  }

  private dispatchPacket(packet: LocoPacket): void {
    this.lastReceivedAt = performance.now()
    if (this.timedOutIds.delete(packet.packetId)) return

    const entry = this.pendingResolvers.get(packet.packetId)
    if (entry) {
      clearTimeout(entry.timer)
      this.pendingResolvers.delete(packet.packetId)
      entry.resolve(packet)
    } else {
      this.pushHandler?.(packet)
    }
  }

  private handleClose(): void {
    this.lastReceivedAt = null
    this.receiveGap++
    for (const entry of this.pendingResolvers.values()) {
      clearTimeout(entry.timer)
      entry.resolve({ packetId: 0, statusCode: -1, method: '', bodyType: 0, body: { error: 'connection closed' } })
    }
    this.pendingResolvers.clear()
    this.closeHandler?.()
  }
}
