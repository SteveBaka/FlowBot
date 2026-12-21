/**
 * HTTP API 服务
 * 提供 ChatLab 标准化格式的消息查询 API
 */
import * as http from 'http'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { URL } from 'url'
import { timingSafeEqual, randomUUID, randomBytes, createHash } from 'crypto'
import { logger } from './logger'
import * as botManager from './botManager'
import { chatService, Message } from './chatService'
import { wcdbService } from './wcdbService'
import { identityResolver } from './identityResolver'
import { ConfigService } from './config'
import { videoService } from './videoService'
import { imageDecryptService } from './imageDecryptService'
import { groupAnalyticsService } from './groupAnalyticsService'
import { detectImageMime, isImageBuffer, isWeChatDefaultAvatarBuffer } from './avatarHealthService'
import { snsService } from './snsService'
import { getPluginManager } from '../plugins/pluginManager'
import { SendOptions, MessageType } from '../plugins/plugin-interface'
import { getEnhancedMessageSender } from '../plugins/enhancedMessageSender'
import { prepareVideoForSend, detectVideoExt, prepareImageForSend } from './mediaService'

// ChatLab 格式定义
interface ChatLabHeader {
  version: string
  exportedAt: number
  generator: string
  description?: string
}

interface ChatLabMeta {
  name: string
  platform: string
  type: ApiSessionType
  groupId?: string
  groupAvatar?: string
  ownerId?: string
}

interface ChatLabMember {
  platformId: string
  accountName: string
  groupNickname?: string
  aliases?: string[]
  avatar?: string
}

interface ChatLabMessage {
  sender: string
  accountName: string
  groupNickname?: string
  timestamp: number
  type: number
  content: string | null
  platformMessageId?: string
  replyToMessageId?: string
  mediaPath?: string
}

interface ApiQuoteSnapshot {
  platformMessageId?: string
  sender?: string
  accountName?: string
  content?: string
  type?: number
}

interface ApiQuoteInfo {
  replyText?: string
  replyToMessageId?: string
  quote?: ApiQuoteSnapshot
}

interface ChatLabData {
  chatlab: ChatLabHeader
  meta: ChatLabMeta
  members: ChatLabMember[]
  messages: ChatLabMessage[]
}

interface ApiMediaOptions {
  enabled: boolean
  exportImages: boolean
  exportVoices: boolean
  exportVideos: boolean
  exportEmojis: boolean
}

type MediaKind = 'image' | 'voice' | 'video' | 'emoji'
type ApiSessionType = 'group' | 'private' | 'channel' | 'other'

interface ApiExportedMedia {
  kind: MediaKind
  fileName: string
  fullPath: string
  relativePath: string
}

interface MessagePushReplayEvent {
  id: number
  body: string
  createdAt: number
}

// ChatLab 消息类型映射
const ChatLabType = {
  TEXT: 0,
  IMAGE: 1,
  VOICE: 2,
  VIDEO: 3,
  FILE: 4,
  EMOJI: 5,
  LINK: 7,
  LOCATION: 8,
  RED_PACKET: 20,
  TRANSFER: 21,
  POKE: 22,
  CALL: 23,
  SHARE: 24,
  REPLY: 25,
  FORWARD: 26,
  CONTACT: 27,
  SYSTEM: 80,
  RECALL: 81,
  OTHER: 99
} as const

interface ImageTokenEntry {
  imagePath: string
  expires: number
  isThumb: boolean
  sessionId?: string
  imageMd5?: string
  imageDatName?: string
  kind?: 'image' | 'video'
}

const imageTokenCache = new Map<string, ImageTokenEntry>()
const IMAGE_TOKEN_TTL_MS = 2 * 60 * 1000
// 视频 token 单独 TTL：适配器下载大文件可能滞后，2 分钟图片级 TTL 不够用
export const VIDEO_TOKEN_TTL_MS = 60 * 60 * 1000
const IMAGE_TOKEN_MAX = 200
let imageTokenLastCleanup = 0
const IMAGE_TOKEN_CLEANUP_INTERVAL_MS = 30 * 1000

/** 池满腾坑（2026-09-02 加固）：先淘汰已过期项，保住长 TTL 视频 token
 * 不被高频图片流量按插入序挤出；无过期项才退化为最老项淘汰 */
function evictTokenSlot(now: number): void {
  for (const [key, entry] of imageTokenCache) {
    if (entry.expires < now) {
      imageTokenCache.delete(key)
      return
    }
  }
  const oldest = imageTokenCache.keys().next().value
  if (oldest) {
    imageTokenCache.delete(oldest)
  }
}

/** 图片/视频 token 共用分配：节流清理过期 → 腾坑 → 16 位随机 token → 入池 */
function allocMediaToken(
  filePath: string,
  opts: { ttlMs: number; kind: 'image' | 'video' | 'audio'; isThumb: boolean; sessionId?: string; imageMd5?: string; imageDatName?: string }
): string {
  const now = Date.now()

  if (now - imageTokenLastCleanup > IMAGE_TOKEN_CLEANUP_INTERVAL_MS) {
    imageTokenLastCleanup = now
    for (const [token, entry] of imageTokenCache) {
      if (entry.expires < now) {
        imageTokenCache.delete(token)
      }
    }
  }

  if (imageTokenCache.size >= IMAGE_TOKEN_MAX) {
    evictTokenSlot(now)
  }

  const TOKEN_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz'
  let token = ''
  do {
    token = ''
    for (let i = 0; i < 16; i++) {
      token += TOKEN_CHARS[Math.floor(Math.random() * 36)]
    }
  } while (imageTokenCache.has(token))

  imageTokenCache.set(token, {
    imagePath: filePath,
    expires: now + opts.ttlMs,
    isThumb: opts.isThumb,
    kind: opts.kind,
    sessionId: opts.sessionId,
    imageMd5: opts.imageMd5,
    imageDatName: opts.imageDatName,
  })

  return token
}

export function registerImageToken(imagePath: string): string {
  return registerImageTokenWithMeta(imagePath, { isThumb: isThumbnailFilePath(imagePath) })
}

export function registerImageTokenWithMeta(imagePath: string, meta: { isThumb: boolean; sessionId?: string; imageMd5?: string; imageDatName?: string; ttlMs?: number }): string {
  return allocMediaToken(imagePath, {
    ttlMs: meta.ttlMs ?? IMAGE_TOKEN_TTL_MS,
    kind: 'image',
    isThumb: meta.isThumb,
    sessionId: meta.sessionId,
    imageMd5: meta.imageMd5,
    imageDatName: meta.imageDatName,
  })
}

/** 入站视频 token（INBOUND-VIDEO-PUSH-PLAN §2.3）：复用图片令牌池（16 位随机 + LRU），
 * TTL 1h 独立；仅可经 /api/media 消费 */
export function registerVideoTokenWithMeta(videoPath: string): string {
  return allocMediaToken(videoPath, { ttlMs: VIDEO_TOKEN_TTL_MS, kind: 'video', isThumb: false })
}

/** 入站语音 token（INBOUND-VOICE-PUSH-PLAN §4.2）：复用媒体令牌池，TTL 1h 对齐视频；
 * 仅可经 /api/media 消费 */
export function registerVoiceTokenWithMeta(voicePath: string): string {
  return allocMediaToken(voicePath, { ttlMs: VIDEO_TOKEN_TTL_MS, kind: 'audio', isThumb: false })
}

export function isThumbnailFilePath(filePath: string): boolean {
  const base = path.basename(filePath)
  return base.includes('_t.') || base.includes('_thumb') || /_t\.[a-z]+$/.test(base)
}

export function getImagePathByToken(token: string): string | null {
  const entry = imageTokenCache.get(token)
  if (!entry) return null
  if (Date.now() > entry.expires) {
    imageTokenCache.delete(token)
    return null
  }
  if (!fs.existsSync(entry.imagePath)) {
    imageTokenCache.delete(token)
    return null
  }
  return entry.imagePath
}

export function getImageTokenCount(): number {
  return imageTokenCache.size
}

export function isThumbToken(token: string): boolean {
  return imageTokenCache.get(token)?.isThumb ?? false
}

export async function upgradeTokenOnAccess(token: string): Promise<string | null> {
  const entry = imageTokenCache.get(token)
  if (!entry || !entry.isThumb || !entry.sessionId || !entry.imageMd5) return null
  if (Date.now() > entry.expires) return null

  try {
    const { imageDecryptService } = require('./imageDecryptService')
    const hdDatPath = imageDecryptService.findHdDatForUpgrade(entry.sessionId, entry.imageMd5, entry.imageDatName)
    if (!hdDatPath) return null
    const ready = await imageDecryptService.waitForFullDatReady(hdDatPath, 2000)
    if (!ready) return null
    const result = await imageDecryptService.decryptImage({
      sessionId: entry.sessionId,
      imageMd5: entry.imageMd5,
      createTime: Number(entry.expires - IMAGE_TOKEN_TTL_MS),
      preferFilePath: true,
      suppressEvents: true,
      preferHd: true,
    })
    if (result?.success && result.localPath && !result.isThumb) {
      entry.imagePath = result.localPath
      entry.isThumb = false
      console.log(`[TokenUpgrade] Upgraded to HD on access: ${token}`)
      return result.localPath
    }
  } catch (e) {
    console.warn('[TokenUpgrade] failed:', e)
  }
  return null
}

class HttpService {
  private server: http.Server | null = null
  private configService: ConfigService
  private port: number = 5031
  private host: string = '127.0.0.1'
  private running: boolean = false
  private connections: Set<import('net').Socket> = new Set()
  private messagePushClients: Set<http.ServerResponse> = new Set()
  private messagePushReplayBuffer: MessagePushReplayEvent[] = []
  private messagePushHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private connectionMutex: boolean = false
  private messagePushEventId = 0
  private readonly messagePushReplayLimit = 1000
  private readonly messagePushReplayTtlMs = 10 * 60 * 1000
  private wsClients: Set<import('ws').WebSocket> = new Set()
  private wss: import('ws').WebSocketServer | null = null
  // 上传媒体注册表：token -> { path, expires }（/api/v1/media/upload）
  private mediaUploads = new Map<string, { path: string; expires: number }>()
  private readonly mediaUploadTtlMs = 5 * 60 * 1000

  // 图片发送限制（防微信粘贴冻结）：读 imageMaxBytes 配置（默认 5MB），WebUI 可调并与压缩分界点共用
  private imageSendMaxBytes(): number {
    try {
      const v = this.configService?.get('imageMaxBytes')
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    } catch {}
    return 5 * 1024 * 1024
  }
  constructor() {
    this.configService = ConfigService.getInstance()
  }

  /**
   * 启动 HTTP 服务
   */
  async start(port: number = 5031, host: string = '127.0.0.1'): Promise<{ success: boolean; port?: number; error?: string }> {
    if (this.running && this.server) {
      return { success: true, port: this.port }
    }

    this.port = port
    this.host = host

    this.startMediaUploadCleanup()

    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res))

      // 跟踪所有连接，以便关闭时能强制断开
      this.server.on('connection', (socket) => {
        // 使用互斥锁防止并发修改
        if (!this.connectionMutex) {
          this.connectionMutex = true
          this.connections.add(socket)
          this.connectionMutex = false
        }
        
        socket.on('close', () => {
          // 使用互斥锁防止并发修改
          if (!this.connectionMutex) {
            this.connectionMutex = true
            this.connections.delete(socket)
            this.connectionMutex = false
          }
        })
      })

      this.server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          console.error(`[HttpService] Port ${this.port} is already in use`)
          resolve({ success: false, error: `Port ${this.port} is already in use` })
        } else {
          console.error('[HttpService] Server error:', err)
          resolve({ success: false, error: err.message })
        }
      })

      this.server.listen(this.port, this.host, () => {
        this.running = true
        this.startMessagePushHeartbeat()
        this.setupWebSocket()
        console.log(`[HttpService] HTTP API server started on http://${this.host}:${this.port}`)
        resolve({ success: true, port: this.port })
      })
    })
  }

  /**
   * 停止 HTTP 服务
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        // 关闭 WebSocket 服务器
        if (this.wss) {
          for (const client of this.wsClients) {
            try {
              client.close()
            } catch {}
          }
          this.wsClients.clear()
          this.wss.close()
          this.wss = null
        }

        for (const client of this.messagePushClients) {
          try {
            client.end()
          } catch {}
        }
        this.messagePushClients.clear()
        this.messagePushReplayBuffer = []
        if (this.messagePushHeartbeatTimer) {
          clearInterval(this.messagePushHeartbeatTimer)
          this.messagePushHeartbeatTimer = null
        }
        // 使用互斥锁保护连接集合操作
        this.connectionMutex = true
        const socketsToClose = Array.from(this.connections)
        this.connections.clear()
        this.connectionMutex = false
        
        // 强制关闭所有活动连接
        for (const socket of socketsToClose) {
          try {
            socket.destroy()
          } catch (err) {
            console.error('[HttpService] Error destroying socket:', err)
          }
        }

        this.server.close(() => {
          this.running = false
          this.server = null
          console.log('[HttpService] HTTP API server stopped')
          resolve()
        })
      } else {
        this.running = false
        resolve()
      }
    })
  }

  /**
   * 检查服务是否运行
   */
  isRunning(): boolean {
    return this.running
  }

  /**
   * 获取当前端口
   */
  getPort(): number {
    return this.port
  }

  getDefaultMediaExportPath(): string {
    return this.getApiMediaExportPath()
  }

  getMessagePushStreamUrl(): string {
    return `http://${this.host}:${this.port}/api/v1/push/messages`
  }

  private nextMessagePushEventId(): number {
    this.messagePushEventId += 1
    if (!Number.isSafeInteger(this.messagePushEventId) || this.messagePushEventId <= 0) {
      this.messagePushEventId = 1
    }
    return this.messagePushEventId
  }

  private rememberMessagePushEvent(id: number, body: string): void {
    this.pruneMessagePushReplayBuffer()
    this.messagePushReplayBuffer.push({ id, body, createdAt: Date.now() })
    if (this.messagePushReplayBuffer.length > this.messagePushReplayLimit) {
      this.messagePushReplayBuffer.splice(0, this.messagePushReplayBuffer.length - this.messagePushReplayLimit)
    }
  }

  private pruneMessagePushReplayBuffer(): void {
    const cutoff = Date.now() - this.messagePushReplayTtlMs
    while (this.messagePushReplayBuffer.length > 0 && this.messagePushReplayBuffer[0].createdAt < cutoff) {
      this.messagePushReplayBuffer.shift()
    }
  }

  private parseMessagePushLastEventId(req: http.IncomingMessage, url?: URL): number {
    const queryValue = url?.searchParams.get('lastEventId') || url?.searchParams.get('last_event_id') || ''
    const headerValue = Array.isArray(req.headers['last-event-id'])
      ? req.headers['last-event-id'][0]
      : req.headers['last-event-id']
    const parsed = Number.parseInt(String(queryValue || headerValue || '0').trim(), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }

  private replayMessagePushEvents(res: http.ServerResponse, lastEventId: number): void {
    this.pruneMessagePushReplayBuffer()
    const events = lastEventId > 0
      ? this.messagePushReplayBuffer.filter((event) => event.id > lastEventId)
      : this.messagePushReplayBuffer

    for (const event of events) {
      if (res.writableEnded || res.destroyed) return
      res.write(event.body)
    }
  }

  broadcastMessagePush(payload: Record<string, unknown>): void {
    if (!this.running) return
    const eventId = this.nextMessagePushEventId()
    const eventName = this.getMessagePushEventName(payload)
    const eventBody = `id: ${eventId}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    this.rememberMessagePushEvent(eventId, eventBody)
    if (this.messagePushClients.size === 0) return

    for (const client of Array.from(this.messagePushClients)) {
      try {
        if (client.writableEnded || client.destroyed) {
          this.messagePushClients.delete(client)
          continue
        }
        client.write(eventBody)
      } catch {
        this.messagePushClients.delete(client)
        try { client.end() } catch {}
      }
    }
  }

  private getMessagePushEventName(payload: Record<string, unknown>): string {
    const eventName = String(payload?.event || '').trim()
    return /^[a-z0-9._-]+$/i.test(eventName) ? eventName : 'message.new'
  }

  async autoStart(): Promise<void> {
    let isDocker = false
    try { if (require('fs').existsSync('/.dockerenv')) isDocker = true } catch {}
    if (process.env.WEFLOW_DOCKER === '1') isDocker = true

    let enabled = this.configService.get('httpApiEnabled')
    const port = Number(this.configService.get('httpApiPort')) || 5031
    let host = String(this.configService.get('httpApiHost') || '127.0.0.1').trim() || '127.0.0.1'

    if (isDocker) {
      if (!enabled) {
        try { this.configService.set('httpApiEnabled', true) } catch {}
        enabled = true
        console.log('[HttpService] Docker: auto-enabling HTTP API')
      }
      host = '0.0.0.0'
      try { this.configService.set('httpApiHost', host) } catch {}
    }

    if (enabled) {
      try {
        await this.start(port, host)
        console.log(`[HttpService] Auto-started on ${host}:${port}`)
      } catch (err) {
        console.error('[HttpService] Auto-start failed:', err)
      }
    }
  }

    /**
     * 解析 POST 请求的 JSON Body
     */
    private async parseBody(req: http.IncomingMessage, maxBodySize?: number): Promise<Record<string, any>> {
        if (req.method !== 'POST') return {}
        // 默认 20MB（图片 base64 跨设备传输）；调用方可按路由放宽（如 media/upload 的视频 base64）
        const MAX_BODY_SIZE = maxBodySize ?? 20 * 1024 * 1024
        return new Promise((resolve) => {
            let body = ''
            let bodySize = 0
            req.on('data', chunk => {
                if (bodySize > MAX_BODY_SIZE) {
                    // 超限：标记后静默排空请求体（不销毁连接，以便能返回 413 响应）
                    if (!(req as any).__bodyTooLarge) {
                        ;(req as any).__bodyTooLarge = true
                        resolve({})
                    }
                    return
                }
                bodySize += chunk.length
                if (bodySize > MAX_BODY_SIZE) {
                    ;(req as any).__bodyTooLarge = true
                    req.resume()
                    resolve({})
                    return
                }
                body += chunk.toString()
            })
            req.on('end', () => {
                try {
                    resolve(JSON.parse(body))
                } catch {
                    resolve({})
                }
            })
            req.on('error', () => resolve({}))
        })
    }

    /**
     * 鉴权拦截器
     */
    private safeEqual(a: string, b: string): boolean {
        const bufA = Buffer.from(a)
        const bufB = Buffer.from(b)
        if (bufA.length !== bufB.length) return false
        return timingSafeEqual(bufA, bufB)
    }

    private verifyToken(req: http.IncomingMessage, url: URL, body: Record<string, any>): boolean {
        const expectedToken = String(this.configService.get('httpApiToken') || '').trim()
        if (!expectedToken) {
            // Docker 模式或开发环境：token 为空时允许
            let isDocker = false
            try { if (require('fs').existsSync('/.dockerenv')) isDocker = true } catch {}
            if (process.env.WEFLOW_DOCKER === '1') isDocker = true
            if (isDocker) return true
            console.warn('[HttpService] Access denied: httpApiToken not configured')
            return false
        }

        const authHeader = req.headers.authorization
        if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
            const token = authHeader.substring(7).trim()
            if (this.safeEqual(token, expectedToken)) return true
        }

        const queryToken = url.searchParams.get('access_token')
        if (queryToken && this.safeEqual(queryToken.trim(), expectedToken)) return true

        const bodyToken = body['access_token']
        return !!(bodyToken && this.safeEqual(String(bodyToken).trim(), expectedToken))
    }

    /**
     * 处理 HTTP 请求 (重构后)
     */
    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        // 仅允许本地来源的跨域请求
        const origin = req.headers.origin || ''
        if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin)
            res.setHeader('Vary', 'Origin')
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

        if (req.method === 'OPTIONS') {
            res.writeHead(204)
            res.end()
            return
        }

        const url = new URL(req.url || '/', `http://${this.host}:${this.port}`)
        const pathname = url.pathname

        if (pathname === '/api/image' && req.method === 'GET') {
            const token = url.searchParams.get('token') || ''
            if (!/^[a-z0-9]{16}$/.test(token)) {
                this.sendError(res, 400, 'Invalid token format')
                return
            }
            const entry = imageTokenCache.get(token)
            if (entry?.kind === 'video' || entry?.kind === 'audio') {
                this.sendError(res, 404, 'Image not found or expired')
                return
            }
            let filePath = getImagePathByToken(token)
            if (!filePath) {
                this.sendError(res, 404, 'Image not found or expired')
                return
            }
            if (entry?.isThumb) {
                const upgraded = await upgradeTokenOnAccess(token)
                if (upgraded && upgraded !== filePath) {
                    filePath = upgraded
                }
            }
            const ext = path.extname(filePath).toLowerCase()
            const mimeMap: Record<string, string> = {
                '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                '.png': 'image/png', '.gif': 'image/gif',
                '.webp': 'image/webp', '.bmp': 'image/bmp'
            }
            res.writeHead(200, {
                'Content-Type': mimeMap[ext] || 'application/octet-stream',
                'Cache-Control': 'no-cache, max-age=0',
                'X-Content-Type-Options': 'nosniff'
            })
            fs.createReadStream(filePath).pipe(res)
            return
        }

        if (pathname === '/api/media' && (req.method === 'GET' || req.method === 'HEAD')) {
            const token = url.searchParams.get('token') || ''
            if (!/^[a-z0-9]{16}$/.test(token)) {
                this.sendError(res, 400, 'Invalid token format')
                return
            }
            const entry = imageTokenCache.get(token)
            // 门禁放宽至 audio（INBOUND-VOICE-PUSH-PLAN：语音 token 仅经 /api/media 消费）
            if (!entry || (entry.kind !== 'video' && entry.kind !== 'audio') || entry.expires < Date.now()) {
                this.sendError(res, 404, 'Media not found or expired')
                return
            }
            if (!fs.existsSync(entry.imagePath)) {
                this.sendError(res, 404, 'Media file missing')
                return
            }
            const ext = path.extname(entry.imagePath).toLowerCase()
            const mimeMap: Record<string, string> = {
                '.mp4': 'video/mp4', '.mov': 'video/quicktime',
                '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo',
                // 语音（INBOUND-VOICE-PUSH-PLAN）：WAV 主形态；silk/amr 为原始格式预留
                '.wav': 'audio/wav', '.silk': 'audio/silk', '.amr': 'audio/amr'
            }
            const stat = fs.statSync(entry.imagePath)
            const baseHeaders: Record<string, string | number> = {
                'Content-Type': mimeMap[ext] || 'application/octet-stream',
                'Cache-Control': 'no-cache, max-age=0',
                'X-Content-Type-Options': 'nosniff',
                'Accept-Ranges': 'bytes'
            }
            // Range（单段 bytes=N-M / -N 后缀）：断点续传与拖动进度；非法/越界回 416
            const rangeMatch = req.headers.range ? /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range).trim()) : null
            if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
                const start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : (rangeMatch[2] ? Math.max(0, stat.size - parseInt(rangeMatch[2], 10)) : 0)
                const end = (rangeMatch[1] && rangeMatch[2]) ? Math.min(parseInt(rangeMatch[2], 10), stat.size - 1) : stat.size - 1
                if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
                    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
                    res.end()
                    return
                }
                res.writeHead(206, {
                    ...baseHeaders,
                    'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                    'Content-Length': String(end - start + 1)
                })
                if (req.method === 'HEAD') { res.end(); return }
                fs.createReadStream(entry.imagePath, { start, end }).pipe(res)
                return
            }
            res.writeHead(200, { ...baseHeaders, 'Content-Length': String(stat.size) })
            if (req.method === 'HEAD') { res.end(); return }
            fs.createReadStream(entry.imagePath).pipe(res)
            return
        }

        try {
            // media/upload 允许大视频 base64（≤100MB 原始字节 × base64 膨胀 1.333 ≈ 133MB + JSON 包裹开销 → 140MB）
            const isMediaUpload = pathname === '/api/v1/media/upload'
            const bodyParams = await this.parseBody(req, isMediaUpload ? 140 * 1024 * 1024 : undefined)

            // body 超上限：给客户端明确提示
            if ((req as any).__bodyTooLarge) {
                this.sendError(res, 413, isMediaUpload ? '请求体过大（>140MB，媒体上传上限）' : '请求体过大（>20MB）')
                return
            }

            for (const [key, value] of Object.entries(bodyParams)) {
                if (!url.searchParams.has(key)) {
                    url.searchParams.set(key, String(value))
                }
            }

            if (pathname !== '/health' && pathname !== '/api/v1/health' && pathname !== '/api/v1/app-version') {
                if (!this.verifyToken(req, url, bodyParams)) {
                    this.sendError(res, 401, 'Unauthorized: Invalid or missing access_token')
                    return
                }
            }

            if (pathname === '/health' || pathname === '/api/v1/health') {
                this.sendJson(res, { status: 'ok' })
            } else if (pathname === '/api/v1/app-version') {
                let appVersion = 'unknown'
                try {
                    const { app } = require('electron')
                    appVersion = app.getVersion()
                } catch {
                    appVersion = process.env.npm_package_version || 'unknown'
                }
                this.sendJson(res, { version: appVersion })
            } else if (pathname === '/api/v1/push/messages') {
                this.handleMessagePushStream(req, res, url)
            } else if (pathname === '/api/v1/messages') {
                await this.handleMessages(url, res)
            } else if (pathname === '/api/v1/sessions') {
                await this.handleSessions(url, res)
            } else if (
                pathname.startsWith('/api/v1/sessions/') &&
                pathname.endsWith('/messages')
            ) {
                const parts = pathname.split('/')
                const sessionId = decodeURIComponent(parts[4] || '')
                if (!sessionId) {
                    this.sendError(res, 400, 'Missing session ID')
                } else {
                    await this.handlePullMessages(sessionId, url, res)
                }
            } else if (pathname === '/api/v1/contacts') {
                await this.handleContacts(url, res)
            } else if (pathname === '/api/v1/group-members') {
                await this.handleGroupMembers(url, res)
            } else if (pathname.startsWith('/api/v1/avatar/')) {
                if (req.method !== 'GET' && req.method !== 'HEAD') return this.sendMethodNotAllowed(res, 'GET')
                let avatarUsername = ''
                try { avatarUsername = decodeURIComponent(pathname.slice('/api/v1/avatar/'.length)) } catch { avatarUsername = '' }
                await this.handleLocalAvatarRequest(avatarUsername, req, res)
            } else if (pathname === '/api/v1/sns/timeline') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleSnsTimeline(url, res)
            } else if (pathname === '/api/v1/sns/usernames') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleSnsUsernames(res)
            } else if (pathname === '/api/v1/sns/export/stats') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleSnsExportStats(url, res)
            } else if (pathname === '/api/v1/sns/media/proxy') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleSnsMediaProxy(url, res)
            } else if (pathname === '/api/v1/sns/export') {
                if (req.method !== 'POST') return this.sendMethodNotAllowed(res, 'POST')
                await this.handleSnsExport(url, res)
            } else if (pathname === '/api/v1/sns/block-delete/status') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleSnsBlockDeleteStatus(res)
            } else if (pathname === '/api/v1/sns/block-delete/install') {
                if (req.method !== 'POST') return this.sendMethodNotAllowed(res, 'POST')
                await this.handleSnsBlockDeleteInstall(res)
            } else if (pathname === '/api/v1/sns/block-delete/uninstall') {
                if (req.method !== 'POST') return this.sendMethodNotAllowed(res, 'POST')
                await this.handleSnsBlockDeleteUninstall(res)
            } else if (pathname.startsWith('/api/v1/sns/post/')) {
                if (req.method !== 'DELETE') return this.sendMethodNotAllowed(res, 'DELETE')
                await this.handleSnsDeletePost(pathname, res)
            } else if (pathname === '/api/v1/messages/send') {
                if (req.method !== 'POST') return this.sendMethodNotAllowed(res, 'POST')
                await this.handleSendMessage(req, res, bodyParams)
            } else if (pathname === '/api/v1/plugins') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleGetPlugins(res)
            } else if (pathname.match(/^\/api\/v1\/plugins\/[^/]+\/hook$/) && req.method === 'POST') {
                const pluginName = pathname.split('/')[4]
                await this.handleInstallHook(pluginName, req, res, bodyParams)
            } else if (pathname.match(/^\/api\/v1\/plugins\/[^/]+\/hook$/) && req.method === 'DELETE') {
                const pluginName = pathname.split('/')[4]
                await this.handleUninstallHook(pluginName, res)
            } else if (pathname === '/api/v1/hooks/status') {
                if (req.method !== 'GET') return this.sendMethodNotAllowed(res, 'GET')
                await this.handleGetHookStatus(res)
            } else if (pathname === '/api/v1/media/upload') {
                if (req.method !== 'POST') return this.sendMethodNotAllowed(res, 'POST')
                await this.handleMediaUpload(req, res, bodyParams)
            } else if (pathname.startsWith('/api/v1/media/')) {
                this.handleMediaRequest(pathname, res)
            } else if (pathname === '/api/v1/mgmt/config' && req.method === 'GET') {
                await this.handleMgmtGetConfig(res)
            } else if (pathname === '/api/v1/mgmt/config' && req.method === 'POST') {
                await this.handleMgmtSetConfig(req, res, bodyParams)
            } else if (pathname === '/api/v1/mgmt/system' && req.method === 'GET') {
                this.handleMgmtSystem(res)
            } else if (pathname === '/api/v1/mgmt/disclaimer' && req.method === 'GET') {
                this.handleMgmtDisclaimerGet(res)
            } else if (pathname === '/api/v1/mgmt/disclaimer' && req.method === 'POST') {
                this.handleMgmtDisclaimerSet(res)
            } else if (pathname === '/api/v1/mgmt/docker' && req.method === 'GET') {
                this.handleMgmtDocker(res)
            } else if (pathname === '/api/v1/mgmt/bots/start' && req.method === 'POST') {
                await this.handleMgmtBotStart(req, res, bodyParams)
            } else if (pathname === '/api/v1/mgmt/bots/stop' && req.method === 'POST') {
                await this.handleMgmtBotStop(req, res, bodyParams)
            } else if (pathname === '/api/v1/mgmt/bots/restart' && req.method === 'POST') {
                await this.handleMgmtBotRestart(req, res, bodyParams)
            } else if (pathname === '/api/v1/mgmt/bots/status' && req.method === 'GET') {
                this.handleMgmtBotStatus(res)
            } else if (pathname === '/api/v1/mgmt/send-status' && req.method === 'GET') {
                this.handleMgmtSendStatus(res)
            } else if (pathname === '/api/v1/mgmt/send-clear-queue' && req.method === 'POST') {
                this.handleMgmtSendClearQueue(res)
            } else if (pathname === '/api/v1/mgmt/send-clear-pinyin-cache' && req.method === 'POST') {
                this.handleMgmtSendClearPinyinCache(res)
            } else if (pathname === '/api/v1/mgmt/logs' && req.method === 'GET') {
                this.handleMgmtLogs(url, res)
            } else if (pathname === '/api/v1/mgmt/logs/stats' && req.method === 'GET') {
                this.handleMgmtLogStats(res)
            } else if (pathname === '/api/v1/mgmt/logs/clear' && req.method === 'POST') {
                this.handleMgmtLogClear(url, res)
            } else if (pathname.startsWith('/api/v1/mgmt/')) {
                const mgmtSub = pathname.slice('/api/v1/mgmt/'.length)
                this.sendError(res, 404, 'Unknown mgmt endpoint: ' + mgmtSub)
            } else {
                this.sendError(res, 404, 'Not Found')
            }
        } catch (error) {
            console.error('[HttpService] Request error:', error)
            this.sendError(res, 500, String(error))
        }
    }
  private startMessagePushHeartbeat(): void {
    if (this.messagePushHeartbeatTimer) return
    this.messagePushHeartbeatTimer = setInterval(() => {
      for (const client of Array.from(this.messagePushClients)) {
        try {
          if (client.writableEnded || client.destroyed) {
            this.messagePushClients.delete(client)
            continue
          }
          client.write(': ping\n\n')
        } catch {
          this.messagePushClients.delete(client)
          try { client.end() } catch {}
        }
      }
    }, 25000)
  }

  // 清理过期的上传媒体文件（/api/v1/media/upload 的 token 生命周期）
  private startMediaUploadCleanup(): void {
    setInterval(() => {
      const now = Date.now()
      for (const [token, entry] of this.mediaUploads) {
        if (entry.expires < now) {
          this.mediaUploads.delete(token)
          try { if (fs.existsSync(entry.path)) fs.unlinkSync(entry.path) } catch {}
        }
      }
    }, 60 * 1000)
  }

  private handleMessagePushStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (this.configService.get('messagePushEnabled') !== true) {
      this.sendError(res, 403, 'Message push is disabled')
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    res.flushHeaders?.()

    this.messagePushClients.add(res)
    res.write(`event: ready\ndata: ${JSON.stringify({ success: true, stream: this.getMessagePushStreamUrl() })}\n\n`)
    this.replayMessagePushEvents(res, this.parseMessagePushLastEventId(req, url))

    const cleanup = () => {
      this.messagePushClients.delete(res)
    }

    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  /**
   * 媒体上传：POST /api/v1/media/upload
   * 入参：image_base64/image_url（图片）或 video_base64/video_url（视频），可选 filename
   * 返回：{ success, token, expires, path }，token 用于 messages/send 的 image_token / media_path
   */
  private async handleMediaUpload(req: http.IncomingMessage, res: http.ServerResponse, bodyParams: Record<string, any>): Promise<void> {
    try {
      const { image_base64, image_url, video_base64, video_url, filename } = bodyParams
      let buf: Buffer | null = null
      let kind: 'image' | 'video' = 'image'
      if (video_base64 || video_url) kind = 'video'
      const maxBytes = kind === 'video' ? this.videoUploadMaxBytes() : 20 * 1024 * 1024
      const b64Input = kind === 'video' ? video_base64 : image_base64
      const urlInput = kind === 'video' ? video_url : image_url
      if (b64Input) {
        const raw = String(b64Input)
        const b64 = raw.includes('base64,') ? raw.slice(raw.indexOf('base64,') + 7) : raw
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64.trim())) {
          this.sendError(res, 400, kind === 'video' ? '视频 base64 解码失败（含非法字符）' : '图片 base64 解码失败（含非法字符）')
          return
        }
        buf = Buffer.from(b64, 'base64')
      } else if (urlInput) {
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), kind === 'video' ? 120000 : 15000)
          let resp: Response
          try {
            resp = await fetch(String(urlInput), { signal: controller.signal })
          } finally {
            clearTimeout(timer)
          }
          if (!resp.ok) {
            this.sendError(res, 400, `URL 下载失败: HTTP ${resp.status}`)
            return
          }
          buf = Buffer.from(await resp.arrayBuffer())
        } catch (error: any) {
          this.sendError(res, 400, `URL 下载失败: ${error?.name === 'AbortError' ? '超时' : error?.message || String(error)}`)
          return
        }
      }
      if (!buf || buf.length === 0) {
        this.sendError(res, 400, kind === 'video' ? 'video_base64 或 video_url 必须提供且有效' : 'image_base64 或 image_url 必须提供且有效')
        return
      }
      if (buf.length > maxBytes) {
        this.sendError(res, 400, `文件过大（>${Math.round(maxBytes / 1024 / 1024)}MB）`)
        return
      }
      const ext = kind === 'video' ? (detectVideoExt(buf) || '.mp4') : this.detectImageExt(buf)
      const token = randomBytes(8).toString('hex')
      const dir = path.join(os.tmpdir(), 'weflow_uploads')
      fs.mkdirSync(dir, { recursive: true })
      const filePath = path.join(dir, `${token}${ext}`)
      fs.writeFileSync(filePath, buf)
      const expires = Date.now() + this.mediaUploadTtlMs
      this.mediaUploads.set(token, { path: filePath, expires })
      this.sendJson(res, { success: true, token, expires, path: filePath, filename: filename || `${kind}${ext}` })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /** 视频上传大小上限（字节）——跟随 videoMaxBytes 配置，默认 100MB */
  private videoUploadMaxBytes(): number {
    try {
      const v = this.configService?.get('videoMaxBytes')
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    } catch {}
    return 100 * 1024 * 1024
  }

  private async handleLocalAvatarRequest(username: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const normalized = String(username || '').trim()
    if (!normalized) {
      this.sendError(res, 400, 'Missing username')
      return
    }
    try {
      const result = await wcdbService.getHeadImageBuffers([normalized])
      if (!result.success || !result.map) {
        this.sendError(res, 404, 'Avatar not found')
        return
      }
      const hex = String(result.map[normalized] || '').trim()
      if (!hex) {
        this.sendError(res, 404, 'Avatar not found')
        return
      }
      const buffer = Buffer.from(hex, 'hex')
      if (!buffer.length || !isImageBuffer(buffer) || isWeChatDefaultAvatarBuffer(buffer)) {
        this.sendError(res, 404, 'Avatar not found')
        return
      }
      const etag = '"' + createHash('md5').update(buffer).digest('hex') + '"'
      const ifNoneMatch = String(req.headers['if-none-match'] || '').trim()
      if (ifNoneMatch && ifNoneMatch === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' })
        res.end()
        return
      }
      res.writeHead(200, {
        'Content-Type': detectImageMime(buffer),
        'Content-Length': buffer.length,
        'Cache-Control': 'no-cache',
        'ETag': etag
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      res.end(buffer)
    } catch (e) {
      this.sendError(res, 500, String(e))
    }
  }

  private handleMediaRequest(pathname: string, res: http.ServerResponse): void {
    const mediaBasePath = path.resolve(this.getApiMediaExportPath())
    const relativePath = pathname.replace('/api/v1/media/', '')
    const fullPath = path.resolve(mediaBasePath, relativePath)

    // 防止路径穿越攻击
    if (!fullPath.startsWith(mediaBasePath + path.sep) && fullPath !== mediaBasePath) {
      this.sendError(res, 403, 'Forbidden')
      return
    }

    if (!fs.existsSync(fullPath)) {
      this.sendError(res, 404, 'Media not found')
      return
    }

    const ext = path.extname(fullPath).toLowerCase()
    const mimeTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.mp4': 'video/mp4'
    }
    const contentType = mimeTypes[ext] || 'application/octet-stream'

    try {
      const stat = fs.statSync(fullPath)
      res.setHeader('Content-Type', contentType)
      res.setHeader('Content-Length', stat.size)
      res.writeHead(200)

      const stream = fs.createReadStream(fullPath)
      stream.on('error', () => {
        if (!res.headersSent) {
          this.sendError(res, 500, 'Failed to read media file')
        } else {
          try { res.destroy() } catch {}
        }
      })
      stream.pipe(res)
    } catch (e) {
      this.sendError(res, 500, 'Failed to read media file')
    }
  }

  /**
   * 批量获取消息（循环游标直到满足 limit）
   * 绕过 chatService 的单 batch 限制，直接操作 wcdbService 游标
   */
  private async fetchMessagesBatch(
    talker: string,
    offset: number,
    limit: number,
    startTime: number,
    endTime: number,
    ascending: boolean,
    useLiteMapping: boolean = true
  ): Promise<{ success: boolean; messages?: Message[]; hasMore?: boolean; error?: string }> {
    try {
      // 深分页时放大 batch，避免 offset 很大时出现大量小批次循环。
      const batchSize = Math.min(2000, Math.max(500, limit))
      const beginTimestamp = startTime > 10000000000 ? Math.floor(startTime / 1000) : startTime
      const endTimestamp = endTime > 10000000000 ? Math.floor(endTime / 1000) : endTime

      const cursorResult = await wcdbService.openMessageCursorLite(talker, batchSize, ascending, beginTimestamp, endTimestamp)
      if (!cursorResult.success || !cursorResult.cursor) {
        return { success: false, error: cursorResult.error || '打开消息游标失败' }
      }

      const cursor = cursorResult.cursor
      try {
        const collectedRows: Record<string, any>[] = []
        let hasMore = true
        let skipped = 0
        let reachedLimit = false

        // 循环获取消息，处理 offset 跳过 + limit 累积
        while (collectedRows.length < limit && hasMore) {
          const batch = await wcdbService.fetchMessageBatch(cursor)
          if (!batch.success || !batch.rows || batch.rows.length === 0) {
            hasMore = false
            break
          }

          let rows = batch.rows
          hasMore = batch.hasMore === true

          // 处理 offset：跳过前 N 条
          if (skipped < offset) {
            const remaining = offset - skipped
            if (remaining >= rows.length) {
              skipped += rows.length
              continue
            }
            rows = rows.slice(remaining)
            skipped = offset
          }

          const remainingCapacity = limit - collectedRows.length
          if (rows.length > remainingCapacity) {
            collectedRows.push(...rows.slice(0, remainingCapacity))
            reachedLimit = true
            break
          }

          collectedRows.push(...rows)
        }

        const finalHasMore = hasMore || reachedLimit
        const messages = useLiteMapping
          ? chatService.mapRowsToMessagesLiteForApi(collectedRows)
          : chatService.mapRowsToMessagesForApi(collectedRows)
        await this.backfillMissingSenderUsernames(talker, messages)
        return { success: true, messages, hasMore: finalHasMore }
      } finally {
        await wcdbService.closeMessageCursor(cursor)
      }
    } catch (e) {
      console.error('[HttpService] fetchMessagesBatch error:', e)
      return { success: false, error: String(e) }
    }
  }

  /**
   * Query param helpers.
   */
  private parseIntParam(value: string | null, defaultValue: number, min: number, max: number): number {
    const parsed = parseInt(value || '', 10)
    if (!Number.isFinite(parsed)) return defaultValue
    return Math.min(Math.max(parsed, min), max)
  }

  private async backfillMissingSenderUsernames(talker: string, messages: Message[]): Promise<void> {
    if (!talker.endsWith('@chatroom')) return

    const targets = messages.filter((msg) => !String(msg.senderUsername || '').trim())
    if (targets.length === 0) return

    const myWxid = (this.configService.getMyWxidCleaned() || '').trim()
    const MAX_DETAIL_BACKFILL = 120
    if (targets.length > MAX_DETAIL_BACKFILL) {
      for (const msg of targets) {
        if (!msg.senderUsername && msg.isSend === 1 && myWxid) {
          msg.senderUsername = myWxid
        }
      }
      return
    }

    const queue = [...targets]
    const workerCount = Math.max(1, Math.min(6, queue.length))
    const state = {
      attempted: 0,
      hydrated: 0,
      consecutiveMiss: 0
    }
    const MAX_DETAIL_LOOKUPS = 80
    const MAX_CONSECUTIVE_MISS = 36
    const runWorker = async (): Promise<void> => {
      while (queue.length > 0) {
        if (state.attempted >= MAX_DETAIL_LOOKUPS) break
        if (state.consecutiveMiss >= MAX_CONSECUTIVE_MISS && state.hydrated <= 0) break
        const msg = queue.shift()
        if (!msg) break

        const localId = Number(msg.localId || 0)
        if (Number.isFinite(localId) && localId > 0) {
          state.attempted += 1
          try {
            const detail = await wcdbService.getMessageById(talker, localId)
            if (detail.success && detail.message) {
              const hydrated = chatService.mapRowsToMessagesForApi([detail.message])[0]
              if (hydrated?.senderUsername) {
                msg.senderUsername = hydrated.senderUsername
              }
              if ((msg.isSend === null || msg.isSend === undefined) && hydrated?.isSend !== undefined) {
                msg.isSend = hydrated.isSend
              }
              if (!msg.rawContent && hydrated?.rawContent) {
                msg.rawContent = hydrated.rawContent
              }
              if (msg.senderUsername) {
                state.hydrated += 1
                state.consecutiveMiss = 0
              } else {
                state.consecutiveMiss += 1
              }
            } else {
              state.consecutiveMiss += 1
            }
          } catch (error) {
            console.warn('[HttpService] backfill sender failed:', error)
            state.consecutiveMiss += 1
          }
        }

        if (!msg.senderUsername && msg.isSend === 1 && myWxid) {
          msg.senderUsername = myWxid
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  }

  private parseBooleanParam(url: URL, keys: string[], defaultValue: boolean = false): boolean {
    for (const key of keys) {
      const raw = url.searchParams.get(key)
      if (raw === null) continue
      const normalized = raw.trim().toLowerCase()
      if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
      if (['0', 'false', 'no', 'off'].includes(normalized)) return false
    }
    return defaultValue
  }

  private parseStringListParam(value: string | null): string[] | undefined {
    if (!value) return undefined
    const values = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    return values.length > 0 ? Array.from(new Set(values)) : undefined
  }

  private parseMediaOptions(url: URL): ApiMediaOptions {
    const mediaEnabled = this.parseBooleanParam(url, ['media', 'meiti'], false)
    if (!mediaEnabled) {
      return {
        enabled: false,
        exportImages: false,
        exportVoices: false,
        exportVideos: false,
        exportEmojis: false
      }
    }

    return {
      enabled: true,
      exportImages: this.parseBooleanParam(url, ['image', 'tupian'], true),
      exportVoices: this.parseBooleanParam(url, ['voice', 'vioce'], true),
      exportVideos: this.parseBooleanParam(url, ['video'], true),
      exportEmojis: this.parseBooleanParam(url, ['emoji'], true)
    }
  }

  private getApiSessionType(username: string): ApiSessionType {
    const normalized = String(username || '').trim()
    const lowered = normalized.toLowerCase()
    if (!normalized) return 'other'
    if (lowered.endsWith('@chatroom')) return 'group'
    if (lowered.startsWith('gh_')) return 'channel'
    if (lowered.includes('@openim')) return 'channel'
    if (lowered.startsWith('weixin') && lowered !== 'weixin') return 'channel'
    return 'private'
  }

  private async handleMessages(url: URL, res: http.ServerResponse): Promise<void> {
    const talker = (url.searchParams.get('talker') || '').trim()
    const limit = this.parseIntParam(url.searchParams.get('limit'), 100, 1, 10000)
    const offset = this.parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    const keyword = (url.searchParams.get('keyword') || '').trim()
    const startParam = url.searchParams.get('start')
    const endParam = url.searchParams.get('end')
    const chatlab = this.parseBooleanParam(url, ['chatlab'], false)
    const formatParam = (url.searchParams.get('format') || '').trim().toLowerCase()
    const format = formatParam || (chatlab ? 'chatlab' : 'json')
    const mediaOptions = this.parseMediaOptions(url)

    if (!talker) {
      this.sendError(res, 400, 'Missing required parameter: talker')
      return
    }

    if (format !== 'json' && format !== 'chatlab') {
      this.sendError(res, 400, 'Invalid format, supported: json/chatlab')
      return
    }

    const startTime = this.parseTimeParam(startParam)
    const endTime = this.parseTimeParam(endParam, true)
    let messages: Message[] = []
    let hasMore = false

    if (keyword) {
      const searchLimit = Math.max(1, limit) + 1
      const searchResult = await chatService.searchMessages(
        keyword,
        talker,
        searchLimit,
        offset,
        startTime,
        endTime
      )
      if (!searchResult.success || !searchResult.messages) {
        this.sendError(res, 500, searchResult.error || 'Failed to search messages')
        return
      }
      hasMore = searchResult.messages.length > limit
      messages = hasMore ? searchResult.messages.slice(0, limit) : searchResult.messages
    } else {
      const result = await this.fetchMessagesBatch(
        talker,
        offset,
        limit,
        startTime,
        endTime,
        false,
        !mediaOptions.enabled
      )
      if (!result.success || !result.messages) {
        this.sendError(res, 500, result.error || 'Failed to get messages')
        return
      }
      messages = result.messages
      hasMore = result.hasMore === true
    }

    const mediaMap = mediaOptions.enabled
      ? await this.exportMediaForMessages(messages, talker, mediaOptions)
      : new Map<number, ApiExportedMedia>()

    const displayNames = await this.getDisplayNames([talker])
    const talkerName = displayNames[talker] || talker

    if (format === 'chatlab') {
      const chatLabData = await this.convertToChatLab(messages, talker, talkerName, mediaMap)
      this.sendJson(res, {
        ...chatLabData,
        media: {
          enabled: mediaOptions.enabled,
          exportPath: this.getApiMediaExportPath(),
          count: mediaMap.size
        }
      })
      return
    }

    const apiMessages = messages.map((msg) => this.toApiMessage(msg, mediaMap.get(msg.localId)))
    this.sendJson(res, {
      success: true,
      talker,
      count: apiMessages.length,
      hasMore,
      media: {
        enabled: mediaOptions.enabled,
        exportPath: this.getApiMediaExportPath(),
        count: mediaMap.size
      },
      messages: apiMessages
    })
  }

  /**
   * 处理会话列表查询
   * GET /api/v1/sessions?keyword=xxx&limit=100
   */
  private async handleSessions(url: URL, res: http.ServerResponse): Promise<void> {
    const keyword = (url.searchParams.get('keyword') || '').trim()
    const limit = this.parseIntParam(url.searchParams.get('limit'), 100, 1, 10000)
    const format = (url.searchParams.get('format') || '').trim().toLowerCase()

    try {
      const sessions = await chatService.getSessions()
      if (!sessions.success || !sessions.sessions) {
        this.sendError(res, 500, sessions.error || 'Failed to get sessions')
        return
      }

      let filteredSessions = sessions.sessions
      if (keyword) {
        const lowerKeyword = keyword.toLowerCase()
        filteredSessions = sessions.sessions.filter(s => 
          s.username.toLowerCase().includes(lowerKeyword) ||
          (s.displayName && s.displayName.toLowerCase().includes(lowerKeyword))
        )
      }

      const limitedSessions = filteredSessions.slice(0, limit)

      // 补齐会话头像（含群头像：@chatroom 走 head_image.db）。
      // onlyMissingAvatar+skipDisplayName：仅查询缺失头像的会话，命中 avatarCache 的直接复用，减轻容器负担。
      try {
        const enrich = await chatService.enrichSessionsContactInfo(
          limitedSessions.map(s => s.username),
          { skipDisplayName: true, onlyMissingAvatar: true }
        )
        if (enrich.success && enrich.contacts) {
          for (const session of limitedSessions) {
            const info = enrich.contacts[session.username]
            if (info?.avatarUrl) session.avatarUrl = info.avatarUrl
          }
        }
      } catch (e) {
        console.error('[HttpService] handleSessions enrich avatar error:', e)
      }

      if (format === 'chatlab') {
        this.sendJson(res, {
          sessions: limitedSessions.map(s => ({
            id: s.username,
            name: s.displayName || s.username,
            platform: 'wechat',
            type: this.getApiSessionType(s.username),
            messageCount: s.messageCountHint || undefined,
            lastMessageAt: s.lastTimestamp,
            avatarUrl: s.avatarUrl
          }))
        })
        return
      }

      this.sendJson(res, {
        success: true,
        count: limitedSessions.length,
        sessions: limitedSessions.map(s => ({
          username: s.username,
          displayName: s.displayName,
          type: s.type,
          sessionType: this.getApiSessionType(s.username),
          lastTimestamp: s.lastTimestamp,
          unreadCount: s.unreadCount,
          avatarUrl: s.avatarUrl
        }))
      })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * ChatLab Pull: GET /api/v1/sessions/:id/messages?since=&limit=&offset=&end=
   * 返回 ChatLab 标准格式 + sync 分页块
   */
  private async handlePullMessages(sessionId: string, url: URL, res: http.ServerResponse): Promise<void> {
    const PULL_MAX_LIMIT = 5000
    const limit = this.parseIntParam(url.searchParams.get('limit'), PULL_MAX_LIMIT, 1, PULL_MAX_LIMIT)
    const offset = this.parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    const sinceParam = url.searchParams.get('since')
    const endParam = url.searchParams.get('end')

    const startTime = sinceParam ? this.parseTimeParam(sinceParam) : 0
    const endTime = endParam ? this.parseTimeParam(endParam, true) : 0

    try {
      const result = await this.fetchMessagesBatch(sessionId, offset, limit, startTime, endTime, true, true)
      if (!result.success || !result.messages) {
        this.sendError(res, 500, result.error || 'Failed to get messages')
        return
      }

      const messages = result.messages
      const hasMore = result.hasMore === true

      const displayNames = await this.getDisplayNames([sessionId])
      const talkerName = displayNames[sessionId] || sessionId
      const chatLabData = await this.convertToChatLab(messages, sessionId, talkerName)

      const lastTimestamp = messages.length > 0
        ? messages[messages.length - 1].createTime
        : undefined

      this.sendJson(res, {
        ...chatLabData,
        sync: {
          hasMore,
          nextSince: hasMore && lastTimestamp ? lastTimestamp : undefined,
          nextOffset: hasMore ? offset + messages.length : undefined,
          watermark: Math.floor(Date.now() / 1000)
        }
      })
    } catch (error) {
      console.error('[HttpService] handlePullMessages error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 处理联系人查询
   * GET /api/v1/contacts?keyword=xxx&limit=100
   */
  private async handleContacts(url: URL, res: http.ServerResponse): Promise<void> {
    const keyword = (url.searchParams.get('keyword') || '').trim()
    const limit = this.parseIntParam(url.searchParams.get('limit'), 100, 1, 10000)
    const forceRefresh = this.parseBooleanParam(url, ['forceRefresh'], false)

    try {
      const contacts = await chatService.getContacts({ forceRefresh })
      if (!contacts.success || !contacts.contacts) {
        this.sendError(res, 500, contacts.error || 'Failed to get contacts')
        return
      }

      let filteredContacts = contacts.contacts
      if (keyword) {
        const lowerKeyword = keyword.toLowerCase()
        filteredContacts = contacts.contacts.filter(c =>
          c.username.toLowerCase().includes(lowerKeyword) ||
          (c.nickname && c.nickname.toLowerCase().includes(lowerKeyword)) ||
          (c.remark && c.remark.toLowerCase().includes(lowerKeyword)) ||
          (c.displayName && c.displayName.toLowerCase().includes(lowerKeyword))
        )
      }

      const limited = filteredContacts.slice(0, limit)

      this.sendJson(res, {
        success: true,
        count: limited.length,
        contacts: limited
      })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 处理群成员查询
   * GET /api/v1/group-members?chatroomId=xxx@chatroom&includeMessageCounts=1&forceRefresh=0
   */
  private async handleGroupMembers(url: URL, res: http.ServerResponse): Promise<void> {
    const chatroomId = (url.searchParams.get('chatroomId') || url.searchParams.get('talker') || '').trim()
    const includeMessageCounts = this.parseBooleanParam(url, ['includeMessageCounts', 'withCounts'], false)
    const forceRefresh = this.parseBooleanParam(url, ['forceRefresh'], false)

    if (!chatroomId) {
      this.sendError(res, 400, 'Missing chatroomId')
      return
    }

    try {
      const result = await groupAnalyticsService.getGroupMembersPanelData(chatroomId, {
        forceRefresh,
        includeMessageCounts
      })
      if (!result.success || !result.data) {
        this.sendError(res, 500, result.error || 'Failed to get group members')
        return
      }

      this.sendJson(res, {
        success: true,
        chatroomId,
        count: result.data.length,
        fromCache: result.fromCache,
        updatedAt: result.updatedAt,
        members: result.data.map((member) => {
          const rawAvatarUrl = String(member.avatarUrl || '').trim()
          const hasLocalAvatar = rawAvatarUrl.toLowerCase().startsWith('data:')
          const localAvatarVersion = hasLocalAvatar ? createHash('md5').update(rawAvatarUrl).digest('hex').slice(0, 12) : ''
          return {
            wxid: member.username,
            displayName: member.displayName,
            nickname: member.nickname || '',
            remark: member.remark || '',
            alias: member.alias || '',
            groupNickname: member.groupNickname || '',
            // 本地 head_image 的 data URL 仅留给 Electron UI；HTTP 通道由代理层改写为签名头像地址
            avatarUrl: hasLocalAvatar ? '' : rawAvatarUrl,
            ...(hasLocalAvatar ? { hasLocalAvatar: true, localAvatarVersion } : {}),
            isOwner: Boolean(member.isOwner),
            isFriend: Boolean(member.isFriend),
            messageCount: Number.isFinite(member.messageCount) ? member.messageCount : 0
          }
        })
      })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private async handleSnsTimeline(url: URL, res: http.ServerResponse): Promise<void> {
    const limit = this.parseIntParam(url.searchParams.get('limit'), 20, 1, 200)
    const offset = this.parseIntParam(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    const usernames = this.parseStringListParam(url.searchParams.get('usernames'))
    const keyword = (url.searchParams.get('keyword') || '').trim() || undefined
    const resolveMedia = this.parseBooleanParam(url, ['media', 'resolveMedia', 'meiti'], true)
    const inlineMedia = resolveMedia && this.parseBooleanParam(url, ['inline'], false)
    const replaceMedia = resolveMedia && this.parseBooleanParam(url, ['replace'], true)
    const startTimeRaw = this.parseTimeParam(url.searchParams.get('start'))
    const endTimeRaw = this.parseTimeParam(url.searchParams.get('end'), true)
    const startTime = startTimeRaw > 0 ? startTimeRaw : undefined
    const endTime = endTimeRaw > 0 ? endTimeRaw : undefined

    const result = await snsService.getTimeline(limit, offset, usernames, keyword, startTime, endTime)
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to get sns timeline')
      return
    }

    let timeline = result.timeline || []
    if (resolveMedia && timeline.length > 0) {
      timeline = await this.enrichSnsTimelineMedia(timeline, inlineMedia, replaceMedia)
    }

    this.sendJson(res, {
      success: true,
      count: timeline.length,
      timeline
    })
  }

  private async handleSnsUsernames(res: http.ServerResponse): Promise<void> {
    const result = await snsService.getSnsUsernames()
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to get sns usernames')
      return
    }
    this.sendJson(res, {
      success: true,
      usernames: result.usernames || []
    })
  }

  private async handleSnsExportStats(url: URL, res: http.ServerResponse): Promise<void> {
    const fast = this.parseBooleanParam(url, ['fast'], false)
    const result = fast
      ? await snsService.getExportStatsFast()
      : await snsService.getExportStats()
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to get sns export stats')
      return
    }
    this.sendJson(res, result)
  }

  private async handleSnsMediaProxy(url: URL, res: http.ServerResponse): Promise<void> {
    const mediaUrl = (url.searchParams.get('url') || '').trim()
    if (!mediaUrl) {
      this.sendError(res, 400, 'Missing required parameter: url')
      return
    }

    const key = this.toSnsMediaKey(url.searchParams.get('key'))
    const result = await snsService.downloadImage(mediaUrl, key)
    if (!result.success) {
      this.sendError(res, 502, result.error || 'Failed to proxy sns media')
      return
    }

    if (result.data) {
      res.setHeader('Content-Type', result.contentType || 'application/octet-stream')
      res.setHeader('Content-Length', result.data.length)
      res.writeHead(200)
      res.end(result.data)
      return
    }

    if (result.cachePath && fs.existsSync(result.cachePath)) {
      try {
        const stat = fs.statSync(result.cachePath)
        res.setHeader('Content-Type', result.contentType || 'application/octet-stream')
        res.setHeader('Content-Length', stat.size)
        res.writeHead(200)

        const stream = fs.createReadStream(result.cachePath)
        stream.on('error', () => {
          if (!res.headersSent) {
            this.sendError(res, 500, 'Failed to read proxied sns media')
          } else {
            try { res.destroy() } catch {}
          }
        })
        stream.pipe(res)
        return
      } catch (error) {
        console.error('[HttpService] Failed to stream sns media cache:', error)
      }
    }

    this.sendError(res, 502, result.error || 'Failed to proxy sns media')
  }

  private async handleSnsExport(url: URL, res: http.ServerResponse): Promise<void> {
    const outputDir = String(url.searchParams.get('outputDir') || '').trim()
    if (!outputDir) {
      this.sendError(res, 400, 'Missing required field: outputDir')
      return
    }

    const rawFormat = String(url.searchParams.get('format') || 'json').trim().toLowerCase()
    const format = rawFormat === 'arkme-json' ? 'arkmejson' : rawFormat
    if (!['json', 'html', 'arkmejson'].includes(format)) {
      this.sendError(res, 400, 'Invalid format, supported: json/html/arkmejson')
      return
    }

    const usernames = this.parseStringListParam(url.searchParams.get('usernames'))
    const keyword = String(url.searchParams.get('keyword') || '').trim() || undefined
    const startTimeRaw = this.parseTimeParam(url.searchParams.get('start'))
    const endTimeRaw = this.parseTimeParam(url.searchParams.get('end'), true)

    const options: {
      outputDir: string
      format: 'json' | 'html' | 'arkmejson'
      usernames?: string[]
      keyword?: string
      exportMedia?: boolean
      exportImages?: boolean
      exportLivePhotos?: boolean
      exportVideos?: boolean
      startTime?: number
      endTime?: number
    } = {
      outputDir,
      format: format as 'json' | 'html' | 'arkmejson',
      usernames,
      keyword,
      exportMedia: this.parseBooleanParam(url, ['exportMedia'], false)
    }

    if (url.searchParams.has('exportImages')) options.exportImages = this.parseBooleanParam(url, ['exportImages'], false)
    if (url.searchParams.has('exportLivePhotos')) options.exportLivePhotos = this.parseBooleanParam(url, ['exportLivePhotos'], false)
    if (url.searchParams.has('exportVideos')) options.exportVideos = this.parseBooleanParam(url, ['exportVideos'], false)
    if (startTimeRaw > 0) options.startTime = startTimeRaw
    if (endTimeRaw > 0) options.endTime = endTimeRaw

    const result = await snsService.exportTimeline(options)
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to export sns timeline')
      return
    }
    this.sendJson(res, result)
  }

  private async handleSnsBlockDeleteStatus(res: http.ServerResponse): Promise<void> {
    const result = await snsService.checkSnsBlockDeleteTrigger()
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to check sns block-delete status')
      return
    }
    this.sendJson(res, result)
  }

  private async handleSnsBlockDeleteInstall(res: http.ServerResponse): Promise<void> {
    const result = await snsService.installSnsBlockDeleteTrigger()
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to install sns block-delete trigger')
      return
    }
    this.sendJson(res, result)
  }

  private async handleSnsBlockDeleteUninstall(res: http.ServerResponse): Promise<void> {
    const result = await snsService.uninstallSnsBlockDeleteTrigger()
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to uninstall sns block-delete trigger')
      return
    }
    this.sendJson(res, result)
  }

  private async handleSnsDeletePost(pathname: string, res: http.ServerResponse): Promise<void> {
    const postId = decodeURIComponent(pathname.replace('/api/v1/sns/post/', '')).trim()
    if (!postId) {
      this.sendError(res, 400, 'Missing required path parameter: postId')
      return
    }

    const result = await snsService.deleteSnsPost(postId)
    if (!result.success) {
      this.sendError(res, 500, result.error || 'Failed to delete sns post')
      return
    }
    this.sendJson(res, result)
  }

  private toSnsMediaKey(value: unknown): string | number | undefined {
    if (value == null) return undefined
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const text = String(value).trim()
    if (!text) return undefined
    if (/^-?\d+$/.test(text)) return Number(text)
    return text
  }

  private buildSnsMediaProxyUrl(rawUrl: string, key?: string | number): string | undefined {
    const target = String(rawUrl || '').trim()
    if (!target) return undefined
    const params = new URLSearchParams({ url: target })
    if (key !== undefined) params.set('key', String(key))
    return `http://${this.host}:${this.port}/api/v1/sns/media/proxy?${params.toString()}`
  }

  private async resolveSnsMediaUrl(
    rawUrl: string,
    key: string | number | undefined,
    inline: boolean
  ): Promise<{ resolvedUrl?: string; proxyUrl?: string }> {
    const proxyUrl = this.buildSnsMediaProxyUrl(rawUrl, key)
    if (!proxyUrl) return {}
    if (!inline) return { resolvedUrl: proxyUrl, proxyUrl }

    try {
      const resolved = await snsService.proxyImage(rawUrl, key)
      if (resolved.success && resolved.dataUrl) {
        return { resolvedUrl: resolved.dataUrl, proxyUrl }
      }
    } catch (error) {
      console.warn('[HttpService] resolveSnsMediaUrl inline failed:', error)
    }

    return { resolvedUrl: proxyUrl, proxyUrl }
  }

  private async enrichSnsTimelineMedia(posts: any[], inline: boolean, replace: boolean): Promise<any[]> {
    return Promise.all(
      (posts || []).map(async (post) => {
        const mediaList = Array.isArray(post?.media) ? post.media : []
        if (mediaList.length === 0) return post

        const nextMedia = await Promise.all(
          mediaList.map(async (media: any) => {
            const rawUrl = typeof media?.url === 'string' ? media.url : ''
            const rawThumb = typeof media?.thumb === 'string' ? media.thumb : ''
            const mediaKey = this.toSnsMediaKey(media?.key)

            const [urlResolved, thumbResolved] = await Promise.all([
              this.resolveSnsMediaUrl(rawUrl, mediaKey, inline),
              this.resolveSnsMediaUrl(rawThumb, mediaKey, inline)
            ])

            const nextItem: any = {
              ...media,
              rawUrl,
              rawThumb,
              resolvedUrl: urlResolved.resolvedUrl,
              resolvedThumbUrl: thumbResolved.resolvedUrl,
              proxyUrl: urlResolved.proxyUrl,
              proxyThumbUrl: thumbResolved.proxyUrl
            }

            if (replace) {
              nextItem.url = urlResolved.resolvedUrl || rawUrl
              nextItem.thumb = thumbResolved.resolvedUrl || rawThumb
            }

            if (media?.livePhoto && typeof media.livePhoto === 'object') {
              const livePhoto = media.livePhoto
              const rawLiveUrl = typeof livePhoto.url === 'string' ? livePhoto.url : ''
              const rawLiveThumb = typeof livePhoto.thumb === 'string' ? livePhoto.thumb : ''
              const liveKey = this.toSnsMediaKey(livePhoto.key ?? mediaKey)

              const [liveUrlResolved, liveThumbResolved] = await Promise.all([
                this.resolveSnsMediaUrl(rawLiveUrl, liveKey, inline),
                this.resolveSnsMediaUrl(rawLiveThumb, liveKey, inline)
              ])

              const nextLive: any = {
                ...livePhoto,
                rawUrl: rawLiveUrl,
                rawThumb: rawLiveThumb,
                resolvedUrl: liveUrlResolved.resolvedUrl,
                resolvedThumbUrl: liveThumbResolved.resolvedUrl,
                proxyUrl: liveUrlResolved.proxyUrl,
                proxyThumbUrl: liveThumbResolved.proxyUrl
              }

              if (replace) {
                nextLive.url = liveUrlResolved.resolvedUrl || rawLiveUrl
                nextLive.thumb = liveThumbResolved.resolvedUrl || rawLiveThumb
              }

              nextItem.livePhoto = nextLive
            }

            return nextItem
          })
        )

        return {
          ...post,
          media: nextMedia
        }
      })
    )
  }

  private getApiMediaExportPath(): string {
    return path.join(this.configService.getCacheBasePath(), 'api-media')
  }

  private sanitizeFileName(value: string, fallback: string): string {
    const safe = (value || '')
      .trim()
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\.+$/g, '')
    return safe || fallback
  }

  private ensureDir(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true })
    }
  }

  private detectImageExt(buffer: Buffer): string {
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg'
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png'
    if (buffer.length >= 6) {
      const sig6 = buffer.subarray(0, 6).toString('ascii')
      if (sig6 === 'GIF87a' || sig6 === 'GIF89a') return '.gif'
    }
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
    if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return '.bmp'
    return '.jpg'
  }

  private writeFileIfLarger(fullPath: string, data: Buffer): void {
    if (fs.existsSync(fullPath)) {
      try {
        const stat = fs.statSync(fullPath)
        if (!stat.isFile()) return
        if (data.length <= stat.size) return
      } catch {
        // If the existing export cannot be inspected, overwrite it below.
      }
    }

    fs.writeFileSync(fullPath, data)
  }

  private async exportMediaForMessages(
    messages: Message[],
    talker: string,
    options: ApiMediaOptions
  ): Promise<Map<number, ApiExportedMedia>> {
    const mediaMap = new Map<number, ApiExportedMedia>()
    if (!options.enabled || messages.length === 0) {
      return mediaMap
    }

    const sessionDir = path.join(this.getApiMediaExportPath(), this.sanitizeFileName(talker, 'session'))
    this.ensureDir(sessionDir)

    // 预热图片 hardlink 索引，减少逐条导出时的查找开销
    if (options.exportImages) {
      const imageMd5Set = new Set<string>()
      for (const msg of messages) {
        if (msg.localType !== 3) continue
        const imageMd5 = String(msg.imageMd5 || '').trim().toLowerCase()
        if (imageMd5) {
          imageMd5Set.add(imageMd5)
          continue
        }
        const imageDatName = String(msg.imageDatName || '').trim().toLowerCase()
        if (/^[a-f0-9]{32}$/i.test(imageDatName)) {
          imageMd5Set.add(imageDatName)
        }
      }
      if (imageMd5Set.size > 0) {
        try {
          await imageDecryptService.preloadImageHardlinkMd5s(Array.from(imageMd5Set))
        } catch {
          // ignore preload failures
        }
      }
    }

    for (const msg of messages) {
      const exported = await this.exportMediaForMessage(msg, talker, sessionDir, options)
      if (exported) {
        mediaMap.set(msg.localId, exported)
      }
    }

    return mediaMap
  }

  private async exportMediaForMessage(
    msg: Message,
    talker: string,
    sessionDir: string,
    options: ApiMediaOptions
  ): Promise<ApiExportedMedia | null> {
    try {
      if (msg.localType === 3 && options.exportImages) {
        const result = await imageDecryptService.decryptImage({
          sessionId: talker,
          imageMd5: msg.imageMd5,
          imageDatName: msg.imageDatName,
          createTime: msg.createTime,
          force: true,
          preferFilePath: true,
          hardlinkOnly: true,
          disableUpdateCheck: true,
          suppressEvents: true
        })

        let imagePath = result.success ? result.localPath : undefined
        if (!imagePath) {
          try {
            const cached = await imageDecryptService.resolveCachedImage({
              sessionId: talker,
              imageMd5: msg.imageMd5,
              imageDatName: msg.imageDatName,
              createTime: msg.createTime,
              preferFilePath: true,
              hardlinkOnly: true,
              disableUpdateCheck: true,
              suppressEvents: true
            })
            if (cached.success && cached.localPath) {
              imagePath = cached.localPath
            }
          } catch {
            // ignore resolve failures
          }
        }

        if (imagePath) {
          if (imagePath.startsWith('data:')) {
            const base64Match = imagePath.match(/^data:[^;]+;base64,(.+)$/)
            if (!base64Match) return null
            const imageBuffer = Buffer.from(base64Match[1], 'base64')
            const ext = this.detectImageExt(imageBuffer)
            const fileBase = this.sanitizeFileName(msg.imageMd5 || msg.imageDatName || `image_${msg.localId}`, `image_${msg.localId}`)
            const fileName = `${fileBase}${ext}`
            const targetDir = path.join(sessionDir, 'images')
            const fullPath = path.join(targetDir, fileName)
            this.ensureDir(targetDir)
            this.writeFileIfLarger(fullPath, imageBuffer)
            const relativePath = `${this.sanitizeFileName(talker, 'session')}/images/${fileName}`
            return { kind: 'image', fileName, fullPath, relativePath }
          }

          if (fs.existsSync(imagePath)) {
            const imageBuffer = fs.readFileSync(imagePath)
            const ext = this.detectImageExt(imageBuffer)
            const fileBase = this.sanitizeFileName(msg.imageMd5 || msg.imageDatName || `image_${msg.localId}`, `image_${msg.localId}`)
            const fileName = `${fileBase}${ext}`
            const targetDir = path.join(sessionDir, 'images')
            const fullPath = path.join(targetDir, fileName)
            this.ensureDir(targetDir)
            this.writeFileIfLarger(fullPath, imageBuffer)
            const relativePath = `${this.sanitizeFileName(talker, 'session')}/images/${fileName}`
            return { kind: 'image', fileName, fullPath, relativePath }
          }
        }
      }

      if (msg.localType === 34 && options.exportVoices) {
        const result = await chatService.getVoiceData(
          talker,
          String(msg.localId),
          msg.createTime || undefined,
          this.getMessageServerId(msg) || undefined
        )
        if (result.success && result.data) {
          const fileName = `voice_${msg.localId}.wav`
          const targetDir = path.join(sessionDir, 'voices')
          const fullPath = path.join(targetDir, fileName)
          this.ensureDir(targetDir)
          if (!fs.existsSync(fullPath)) {
            fs.writeFileSync(fullPath, Buffer.from(result.data, 'base64'))
          }
          const relativePath = `${this.sanitizeFileName(talker, 'session')}/voices/${fileName}`
          return { kind: 'voice', fileName, fullPath, relativePath }
        }
      }

      if (msg.localType === 43 && options.exportVideos && msg.videoMd5) {
        const info = await videoService.getVideoInfo(msg.videoMd5)
        if (info.exists && info.videoUrl && fs.existsSync(info.videoUrl)) {
          const ext = path.extname(info.videoUrl) || '.mp4'
          const fileName = `${this.sanitizeFileName(msg.videoMd5, `video_${msg.localId}`)}${ext}`
          const targetDir = path.join(sessionDir, 'videos')
          const fullPath = path.join(targetDir, fileName)
          this.ensureDir(targetDir)
          if (!fs.existsSync(fullPath)) {
            fs.copyFileSync(info.videoUrl, fullPath)
          }
          const relativePath = `${this.sanitizeFileName(talker, 'session')}/videos/${fileName}`
          return { kind: 'video', fileName, fullPath, relativePath }
        }
      }

      if (msg.localType === 47 && options.exportEmojis && msg.emojiCdnUrl) {
        const result = await chatService.downloadEmoji(msg.emojiCdnUrl, msg.emojiMd5)
        if (result.success && result.localPath && fs.existsSync(result.localPath)) {
          const sourceExt = path.extname(result.localPath) || '.gif'
          const fileName = `${this.sanitizeFileName(msg.emojiMd5 || `emoji_${msg.localId}`, `emoji_${msg.localId}`)}${sourceExt}`
          const targetDir = path.join(sessionDir, 'emojis')
          const fullPath = path.join(targetDir, fileName)
          this.ensureDir(targetDir)
          if (!fs.existsSync(fullPath)) {
            fs.copyFileSync(result.localPath, fullPath)
          }
          const relativePath = `${this.sanitizeFileName(talker, 'session')}/emojis/${fileName}`
          return { kind: 'emoji', fileName, fullPath, relativePath }
        }
      }
    } catch (e) {
      console.warn('[HttpService] exportMediaForMessage failed:', e)
    }

    return null
  }

  private toApiMessage(msg: Message, media?: ApiExportedMedia): Record<string, any> {
    const serverId = this.getMessageServerId(msg)
    const quoteInfo = this.extractApiQuoteInfo(msg)
    const apiMessage: Record<string, any> = {
      localId: msg.localId,
      serverId: serverId || '0',
      localType: msg.localType,
      createTime: msg.createTime,
      sortSeq: msg.sortSeq,
      isSend: msg.isSend,
      senderUsername: msg.senderUsername,
      content: this.getMessageContent(msg, quoteInfo),
      rawContent: msg.rawContent,
      parsedContent: msg.parsedContent,
      mediaType: media?.kind,
      mediaFileName: media?.fileName,
      mediaUrl: media ? `http://${this.host}:${this.port}/api/v1/media/${media.relativePath}` : undefined,
      mediaLocalPath: media?.fullPath
    }

    if (quoteInfo?.replyToMessageId) {
      apiMessage.replyToMessageId = quoteInfo.replyToMessageId
    }
    if (quoteInfo?.quote && Object.keys(quoteInfo.quote).length > 0) {
      apiMessage.quote = quoteInfo.quote
    }

    return apiMessage
  }

  private getMessageServerId(msg: Message): string {
    const raw = this.normalizeUnsignedIntToken(msg.serverIdRaw)
    if (raw && raw !== '0') return raw

    const fallback = this.normalizeUnsignedIntToken(msg.serverId)
    return fallback && fallback !== '0' ? fallback : ''
  }

  private normalizeUnsignedIntToken(value: unknown): string {
    if (value === null || value === undefined) return ''
    const text = String(value).trim()
    if (!text) return ''
    if (/^\d+$/.test(text)) {
      return text.replace(/^0+(?=\d)/, '')
    }

    const numeric = Number(value)
    if (!Number.isFinite(numeric) || numeric <= 0) return ''
    return String(Math.floor(numeric))
  }

  /**
   * 解析时间参数
   * 支持 YYYYMMDD 格式，返回秒级时间戳
   */
  private parseTimeParam(param: string | null, isEnd: boolean = false): number {
    if (!param) return 0

    // 纯数字且长度为 8，视为 YYYYMMDD
    if (/^\d{8}$/.test(param)) {
      const year = parseInt(param.slice(0, 4), 10)
      const month = parseInt(param.slice(4, 6), 10) - 1
      const day = parseInt(param.slice(6, 8), 10)
      const date = new Date(year, month, day)
      if (isEnd) {
        // 结束时间设为当天 23:59:59
        date.setHours(23, 59, 59, 999)
      }
      return Math.floor(date.getTime() / 1000)
    }

    // 纯数字，视为时间戳
    if (/^\d+$/.test(param)) {
      const ts = parseInt(param, 10)
      // 如果是毫秒级时间戳，转为秒级
      return ts > 10000000000 ? Math.floor(ts / 1000) : ts
    }

    return 0
  }

  private normalizeAccountId(value: string): string {
    const trimmed = String(value || '').trim()
    if (!trimmed) return trimmed

    if (trimmed.toLowerCase().startsWith('wxid_')) {
      const match = trimmed.match(/^(wxid_[^_]+)/i)
      if (match) return match[1]
      return trimmed
    }

    const suffixMatch = trimmed.match(/^(.+)_([a-zA-Z0-9]{4})$/)
    return suffixMatch ? suffixMatch[1] : trimmed
  }

  /**
   * 获取显示名称
   */
  private async getDisplayNames(usernames: string[]): Promise<Record<string, string>> {
    try {
      const result = await wcdbService.getDisplayNames(usernames)
      if (result.success && result.map) {
        return result.map
      }
    } catch (e) {
      console.error('[HttpService] Failed to get display names:', e)
    }
    // 返回空对象，调用方会使用 username 作为备用
    return {}
  }

  private async getAvatarUrls(usernames: string[]): Promise<Record<string, string>> {
    const lookupUsernames = Array.from(new Set(
      usernames.flatMap((username) => {
        const normalized = String(username || '').trim()
        if (!normalized) return []
        const cleaned = this.normalizeAccountId(normalized)
        return cleaned && cleaned !== normalized ? [normalized, cleaned] : [normalized]
      })
    ))

    if (lookupUsernames.length === 0) return {}

    try {
      const result = await wcdbService.getAvatarUrls(lookupUsernames)
      if (result.success && result.map) {
        const avatarMap: Record<string, string> = {}
        for (const [username, avatarUrl] of Object.entries(result.map)) {
          const normalizedUsername = String(username || '').trim()
          const normalizedAvatarUrl = String(avatarUrl || '').trim()
          if (!normalizedUsername || !normalizedAvatarUrl) continue

          avatarMap[normalizedUsername] = normalizedAvatarUrl
          avatarMap[normalizedUsername.toLowerCase()] = normalizedAvatarUrl

          const cleaned = this.normalizeAccountId(normalizedUsername)
          if (cleaned) {
            avatarMap[cleaned] = normalizedAvatarUrl
            avatarMap[cleaned.toLowerCase()] = normalizedAvatarUrl
          }
        }
        return avatarMap
      }
    } catch (e) {
      console.error('[HttpService] Failed to get avatar urls:', e)
    }

    return {}
  }

  private resolveAvatarUrl(avatarMap: Record<string, string>, candidates: Array<string | undefined | null>): string | undefined {
    for (const candidate of candidates) {
      const normalized = String(candidate || '').trim()
      if (!normalized) continue

      const cleaned = this.normalizeAccountId(normalized)
      const avatarUrl = avatarMap[normalized]
        || avatarMap[normalized.toLowerCase()]
        || avatarMap[cleaned]
        || avatarMap[cleaned.toLowerCase()]

      if (avatarUrl) return avatarUrl
    }

    return undefined
  }

  private lookupGroupNickname(groupNicknamesMap: Map<string, string>, sender: string): string {
    const key = String(sender || '').trim().toLowerCase()
    if (!key) return ''
    return groupNicknamesMap.get(key) || ''
  }

  private buildTrustedGroupNicknameMap(nicknames: Record<string, string>): Map<string, string> {
    const buckets = new Map<string, Set<string>>()
    for (const [memberIdRaw, nicknameRaw] of Object.entries(nicknames || {})) {
      const memberId = String(memberIdRaw || '').trim().toLowerCase()
      const nickname = String(nicknameRaw || '').trim()
      if (!memberId || !nickname) continue
      const slot = buckets.get(memberId)
      if (slot) {
        slot.add(nickname)
      } else {
        buckets.set(memberId, new Set([nickname]))
      }
    }

    const trusted = new Map<string, string>()
    for (const [memberId, nicknameSet] of buckets.entries()) {
      if (nicknameSet.size !== 1) continue
      trusted.set(memberId, Array.from(nicknameSet)[0])
    }
    return trusted
  }

  private resolveChatLabSenderInfo(
    msg: Message,
    talkerId: string,
    talkerName: string,
    myWxid: string,
    isGroup: boolean,
    senderNames: Record<string, string>,
    groupNicknamesMap: Map<string, string>
  ): { sender: string; accountName: string; groupNickname?: string } {
    let sender = String(msg.senderUsername || '').trim()
    let usedUnknownPlaceholder = false
    const sameAsMe = sender && myWxid && sender.toLowerCase() === myWxid.toLowerCase()
    const isSelf = msg.isSend === 1 || sameAsMe

    if (!sender && isSelf && myWxid) {
      sender = myWxid
    }

    if (!sender) {
      if (msg.localType === 10000 || msg.localType === 266287972401) {
        sender = talkerId
      } else {
        sender = `unknown_sender_${msg.localId || msg.createTime || 0}`
        usedUnknownPlaceholder = true
      }
    }

    const groupNickname = isGroup ? this.lookupGroupNickname(groupNicknamesMap, sender) : ''
    const displayName = senderNames[sender] || groupNickname || (usedUnknownPlaceholder ? '' : sender)
    const accountName = isSelf ? '我' : (displayName || '未知发送者')

    return {
      sender,
      accountName,
      groupNickname: groupNickname || undefined
    }
  }

  /**
   * 转换为 ChatLab 格式
   */
  private async convertToChatLab(
    messages: Message[],
    talkerId: string,
    talkerName: string,
    mediaMap: Map<number, ApiExportedMedia> = new Map()
  ): Promise<ChatLabData> {
    const isGroup = talkerId.endsWith('@chatroom')
    const myWxid = this.configService.getMyWxidCleaned() || ''
    const normalizedMyWxid = this.normalizeAccountId(myWxid).toLowerCase()

    // 收集所有发送者
    const senderSet = new Set<string>()
    for (const msg of messages) {
      if (msg.senderUsername) {
        senderSet.add(msg.senderUsername)
      }
    }

    // 获取发送者显示名
    const senderNames = await this.getDisplayNames(Array.from(senderSet))

    // 获取群昵称（如果是群聊）
    let groupNicknamesMap = new Map<string, string>()
    if (isGroup) {
      try {
        const result = await wcdbService.getGroupNicknames(talkerId)
        if (result.success && result.nicknames) {
          groupNicknamesMap = this.buildTrustedGroupNicknameMap(result.nicknames)
        }
      } catch (e) {
        console.error('[HttpService] Failed to get group nicknames:', e)
      }
    }

    // 构建成员列表
    const memberMap = new Map<string, ChatLabMember>()
    for (const msg of messages) {
      const senderInfo = this.resolveChatLabSenderInfo(msg, talkerId, talkerName, myWxid, isGroup, senderNames, groupNicknamesMap)
      if (!memberMap.has(senderInfo.sender)) {
        memberMap.set(senderInfo.sender, {
          platformId: senderInfo.sender,
          accountName: senderInfo.accountName,
          groupNickname: senderInfo.groupNickname
        })
      }
    }

    const [memberAvatarMap, myAvatarResult, sessionAvatarInfo] = await Promise.all([
      this.getAvatarUrls(Array.from(memberMap.keys()).filter((sender) => !sender.startsWith('unknown_sender_'))),
      myWxid
        ? chatService.getMyAvatarUrl()
        : Promise.resolve<{ success: boolean; avatarUrl?: string }>({ success: true }),
      isGroup ? chatService.getContactAvatar(talkerId) : Promise.resolve(null)
    ])

    for (const [sender, member] of memberMap.entries()) {
      if (sender.startsWith('unknown_sender_')) continue

      const normalizedSender = this.normalizeAccountId(sender).toLowerCase()
      const isSelfMember = Boolean(normalizedMyWxid && normalizedSender && normalizedSender === normalizedMyWxid)
      const avatarUrl = (isSelfMember ? myAvatarResult.avatarUrl : undefined)
        || this.resolveAvatarUrl(memberAvatarMap, isSelfMember ? [sender, myWxid] : [sender])

      if (avatarUrl) {
        member.avatar = avatarUrl
      }
    }

    // 转换消息
    const chatLabMessages: ChatLabMessage[] = messages.map(msg => {
      const senderInfo = this.resolveChatLabSenderInfo(msg, talkerId, talkerName, myWxid, isGroup, senderNames, groupNicknamesMap)
      const quoteInfo = this.extractApiQuoteInfo(msg)

      const chatLabMessage: ChatLabMessage = {
        sender: senderInfo.sender,
        accountName: senderInfo.accountName,
        groupNickname: senderInfo.groupNickname,
        timestamp: msg.createTime,
        type: this.mapMessageType(msg.localType, msg),
        content: this.getMessageContent(msg, quoteInfo),
        platformMessageId: this.getMessageServerId(msg) || undefined,
        mediaPath: mediaMap.get(msg.localId) ? `http://${this.host}:${this.port}/api/v1/media/${mediaMap.get(msg.localId)!.relativePath}` : undefined
      }
      if (quoteInfo?.replyToMessageId) {
        chatLabMessage.replyToMessageId = quoteInfo.replyToMessageId
      }
      return chatLabMessage
    })

    return {
      chatlab: {
        version: '0.0.2',
        exportedAt: Math.floor(Date.now() / 1000),
        generator: 'WeFlow'
      },
      meta: {
        name: talkerName,
        platform: 'wechat',
        type: this.getApiSessionType(talkerId),
        groupId: isGroup ? talkerId : undefined,
        groupAvatar: isGroup ? sessionAvatarInfo?.avatarUrl : undefined,
        ownerId: myWxid || undefined
      },
      members: Array.from(memberMap.values()),
      messages: chatLabMessages
    }
  }

  /**
   * 映射 WeChat 消息类型到 ChatLab 类型
   */
  private mapMessageType(localType: number, msg: Message): number {
    switch (localType) {
      case 1: // 文本
        return ChatLabType.TEXT
      case 3: // 图片
        return ChatLabType.IMAGE
      case 34: // 语音
        return ChatLabType.VOICE
      case 43: // 视频
        return ChatLabType.VIDEO
      case 47: // 动画表情
        return ChatLabType.EMOJI
      case 48: // 位置
        return ChatLabType.LOCATION
      case 42: // 名片
        return ChatLabType.CONTACT
      case 50: // 语音/视频通话
        return ChatLabType.CALL
      case 10000: // 系统消息
        return ChatLabType.SYSTEM
      case 49: // 复合消息
        return this.mapType49(msg)
      case 244813135921: // 引用消息
        return ChatLabType.REPLY
      case 266287972401: // 拍一拍
        return ChatLabType.POKE
      case 8594229559345: // 红包
        return ChatLabType.RED_PACKET
      case 8589934592049: // 转账
        return ChatLabType.TRANSFER
      default:
        return ChatLabType.OTHER
    }
  }

  /**
   * 映射 Type 49 子类型
   */
  private mapType49(msg: Message): number {
    // 49 复合消息内可能携带表情（emojiCdnUrl 非空），须先于 xmlType 判定，
    // 否则会落到 LINK/OTHER，与 OneBot 出站层把 47/49 统一标 sticker 的口径不一致。
    if (msg.emojiCdnUrl) return ChatLabType.EMOJI

    const xmlType = this.resolveType49Subtype(msg)

    switch (xmlType) {
      case '5': // 链接
      case '49':
        return ChatLabType.LINK
      case '6': // 文件
        return ChatLabType.FILE
      case '19': // 聊天记录
        return ChatLabType.FORWARD
      case '33': // 小程序
      case '36':
        return ChatLabType.SHARE
      case '57': // 引用消息
        return ChatLabType.REPLY
      case '2000': // 转账
        return ChatLabType.TRANSFER
      case '2001': // 红包
        return ChatLabType.RED_PACKET
      default:
        return ChatLabType.OTHER
    }
  }

  private extractType49Subtype(rawContent: string): string {
    const content = this.normalizeAppMessageContent(String(rawContent || ''))
    if (!content) return ''

    const appmsgMatch = /<appmsg[\s\S]*?>([\s\S]*?)<\/appmsg>/i.exec(content)
    if (appmsgMatch) {
      const appmsgInner = appmsgMatch[1]
        .replace(/<refermsg[\s\S]*?<\/refermsg>/gi, '')
        .replace(/<patMsg[\s\S]*?<\/patMsg>/gi, '')
      const typeMatch = /<type>([\s\S]*?)<\/type>/i.exec(appmsgInner)
      if (typeMatch) {
        return typeMatch[1].replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').trim()
      }
    }

    const fallbackMatch = /<type>([\s\S]*?)<\/type>/i.exec(content)
    if (fallbackMatch) {
      return fallbackMatch[1].replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').trim()
    }

    return ''
  }

  private resolveType49Subtype(msg: Message): string {
    const xmlType = String(msg.xmlType || '').trim()
    if (xmlType) return xmlType

    const extractedType = this.extractType49Subtype(msg.rawContent)
    if (extractedType) return extractedType

    switch (msg.appMsgKind) {
      case 'official-link':
      case 'link':
        return '5'
      case 'file':
        return '6'
      case 'chat-record':
        return '19'
      case 'miniapp':
        return '33'
      case 'quote':
        return '57'
      case 'transfer':
        return '2000'
      case 'red-packet':
        return '2001'
      case 'music':
        return '3'
      default:
        if (msg.linkUrl) return '5'
        if (msg.fileName) return '6'
        return ''
    }
  }

  private getType49Content(msg: Message, quoteInfo?: ApiQuoteInfo): string {
    const subtype = this.resolveType49Subtype(msg)
    const title = msg.linkTitle || msg.fileName || this.extractAppMessageTitle(msg.rawContent) || ''

    switch (subtype) {
      case '5':
      case '49':
        return title ? `[链接] ${title}` : '[链接]'
      case '6':
        return title ? `[文件] ${title}` : '[文件]'
      case '19': {
        // F5（INBOUND-FORWARD-PUSH-PLAN）：拉取 API 与推送同语义——chatService 单点渲染全文；
        // 解析失败/无条目回退标题占位
        try {
          const dto = chatService.getForwardChatRecordDTO(msg)
          if (dto && dto.items.length > 0) {
            const maxItems = Math.floor(Number(this.configService.get('forwardMaxItems'))) || 200
            const maxDepth = Math.floor(Number(this.configService.get('forwardMaxDepth'))) || 3
            const maxChars = Math.floor(Number(this.configService.get('forwardMaxChars'))) || 8000
            const { items, truncated, total } = chatService.clipForwardItems(dto.items, maxItems, maxDepth)
            return chatService.renderForwardText(dto.title, items, { total, truncated, kept: items.length, maxChars })
          }
        } catch {}
        return title ? `[聊天记录] ${title}` : '[聊天记录]'
      }
      case '33':
      case '36':
        return title ? `[小程序] ${title}` : '[小程序]'
      case '57':
        return msg.parsedContent || quoteInfo?.replyText || title || '[引用消息]'
      case '2000':
        return title ? `[转账] ${title}` : '[转账]'
      case '2001':
        return title ? `[红包] ${title}` : '[红包]'
      case '3':
        return title ? `[音乐] ${title}` : '[音乐]'
      default:
        return msg.parsedContent || title || '[消息]'
    }
  }

  /**
   * 获取消息内容
   */
  private getMessageContent(msg: Message, quoteInfo?: ApiQuoteInfo): string | null {
    const normalizeTextContent = (value: string | null | undefined): string | null => {
      const text = String(value || '')
      if (!text) return null
      return text.replace(/^[\s]*([a-zA-Z0-9_@-]+):(?!\/\/)(?:\s*(?:\r?\n|<br\s*\/?>)\s*|\s*)/i, '').trim()
    }

    if (msg.localType === 49) {
      return this.getType49Content(msg, quoteInfo)
    }

    if (this.isReplyMessage(msg, quoteInfo)) {
      return msg.parsedContent || quoteInfo?.replyText || this.extractAppMessageTitle(msg.rawContent) || '[引用消息]'
    }

    // 优先使用已解析的内容
    if (msg.parsedContent) {
      return msg.parsedContent
    }

    // 根据类型返回占位符
    switch (msg.localType) {
      case 1:
        return normalizeTextContent(msg.parsedContent || msg.rawContent)
      case 3:
        return '[图片]'
      case 34:
        return '[语音]'
      case 43:
        return '[视频]'
      case 47:
        return '[表情]'
      case 42:
        return msg.cardNickname || '[名片]'
      case 48:
        return '[位置]'
      case 49:
        return this.getType49Content(msg, quoteInfo)
      default:
        return normalizeTextContent(msg.parsedContent || msg.rawContent) || null
    }
  }

  private isReplyMessage(msg: Message, quoteInfo?: ApiQuoteInfo): boolean {
    if (!quoteInfo?.replyToMessageId && !quoteInfo?.quote) return false
    if (msg.localType === 244813135921) return true
    if (msg.localType === 49 && this.resolveType49Subtype(msg) === '57') return true
    return false
  }

  private extractApiQuoteInfo(msg: Message): ApiQuoteInfo | undefined {
    const rawContent = String(msg.rawContent || msg.content || '')
    if (!rawContent || !this.messageMayContainQuote(rawContent)) {
      return undefined
    }

    const normalized = this.normalizeAppMessageContent(rawContent)
    const referMsgXml = this.extractXmlBlock(normalized, 'refermsg')
    if (!referMsgXml) return undefined

    const replyToMessageId = this.extractReplyToMessageId(referMsgXml)
    const referTypeRaw = this.extractXmlValue(referMsgXml, 'type')
    const referContentRaw = this.extractXmlValue(referMsgXml, 'content')
    const quoteContent = this.resolveQuotedContent(referMsgXml, referTypeRaw, referContentRaw)
    const sender = this.resolveQuotedSender(referMsgXml)
    const accountName = this.resolveQuotedAccountName(referMsgXml)
    const quoteType = this.mapQuotedMessageType(referTypeRaw, referContentRaw)

    const quote: ApiQuoteSnapshot = {}
    if (replyToMessageId) quote.platformMessageId = replyToMessageId
    if (sender) quote.sender = sender
    if (accountName) quote.accountName = accountName
    if (quoteContent) quote.content = quoteContent
    if (quoteType !== undefined) quote.type = quoteType

    const replyText = this.extractAppMessageTitle(normalized)

    if (!replyToMessageId && Object.keys(quote).length === 0 && !replyText) {
      return undefined
    }

    return {
      replyText: replyText || undefined,
      replyToMessageId,
      quote: Object.keys(quote).length > 0 ? quote : undefined
    }
  }

  private messageMayContainQuote(content: string): boolean {
    return content.includes('<refermsg>') ||
      content.includes('&lt;refermsg&gt;') ||
      content.includes('<type>57</type>') ||
      content.includes('&lt;type&gt;57&lt;/type&gt;')
  }

  private normalizeAppMessageContent(content: string): string {
    return this.decodeHtmlEntities(String(content || ''))
  }

  private decodeHtmlEntities(text: string): string {
    if (!text) return ''
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
  }

  private extractXmlBlock(xml: string, tag: string): string {
    if (!xml || !tag) return ''
    const match = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'i').exec(xml)
    return match ? match[0] : ''
  }

  private extractXmlValue(xml: string, tag: string): string {
    if (!xml || !tag) return ''
    const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)
    if (!match) return ''
    return this.decodeHtmlEntities(match[1])
      .replace(/<!\[CDATA\[/g, '')
      .replace(/\]\]>/g, '')
      .trim()
  }

  private extractAppMessageTitle(content: string): string {
    const normalized = this.normalizeAppMessageContent(content || '')
    if (!normalized) return ''
    const appMsgXml = this.extractXmlBlock(normalized, 'appmsg')
    return this.sanitizeQuotedContent(this.extractXmlValue(appMsgXml || normalized, 'title'))
  }

  private extractReplyToMessageId(referMsgXml: string): string | undefined {
    const candidates = [
      this.extractXmlValue(referMsgXml, 'svrid'),
      this.extractXmlValue(referMsgXml, 'msgsvrid'),
      this.extractXmlValue(referMsgXml, 'newmsgid'),
      this.extractXmlValue(referMsgXml, 'msgid')
    ]

    for (const candidate of candidates) {
      const normalized = this.normalizeUnsignedIntToken(candidate)
      if (normalized && normalized !== '0') return normalized
    }

    return undefined
  }

  private resolveQuotedSender(referMsgXml: string): string | undefined {
    const chatusr = this.extractXmlValue(referMsgXml, 'chatusr')
    if (chatusr) return chatusr

    const fromusr = this.extractXmlValue(referMsgXml, 'fromusr')
    if (fromusr && !fromusr.endsWith('@chatroom')) return fromusr

    return undefined
  }

  private resolveQuotedAccountName(referMsgXml: string): string | undefined {
    const displayName = this.extractXmlValue(referMsgXml, 'displayname')
    if (!displayName || this.looksLikeWxid(displayName)) return undefined
    return displayName
  }

  private looksLikeWxid(value: string): boolean {
    const text = String(value || '').trim().toLowerCase()
    return Boolean(text) && (text.startsWith('wxid_') || /^wx[a-z0-9_-]{4,}$/.test(text))
  }

  private resolveQuotedContent(referMsgXml: string, referTypeRaw: string, referContentRaw: string): string {
    const referType = String(referTypeRaw || '').trim()
    switch (referType) {
      case '1':
        return this.extractPreferredQuotedText(referMsgXml)
      case '3':
        return '[图片]'
      case '34':
        return '[语音]'
      case '43':
        return '[视频]'
      case '47':
        return '[动画表情]'
      case '42':
        return '[名片]'
      case '48':
        return '[位置]'
      case '49': {
        const innerType = this.extractType49Subtype(referContentRaw)
        if (innerType === '57') {
          return this.extractAppMessageTitle(referContentRaw) || '[引用消息]'
        }
        if (innerType === '6') return '[文件]'
        if (innerType === '19') return '[聊天记录]'
        if (innerType === '33' || innerType === '36') return '[小程序]'
        return '[链接]'
      }
      default:
        if (!referContentRaw || referContentRaw.includes('wxid_')) return '[消息]'
        return this.sanitizeQuotedContent(referContentRaw)
    }
  }

  private extractPreferredQuotedText(referMsgXml: string): string {
    const candidateTags = [
      'selectedcontent',
      'selectedtext',
      'selectcontent',
      'selecttext',
      'quotecontent',
      'quotetext',
      'partcontent',
      'parttext',
      'excerpt',
      'summary',
      'preview',
      'content'
    ]

    for (const tag of candidateTags) {
      const value = this.sanitizeQuotedContent(this.extractXmlValue(referMsgXml, tag))
      if (value) return value
    }

    return ''
  }

  private sanitizeQuotedContent(content: string): string {
    if (!content) return ''
    return String(content || '')
      .replace(/wxid_[A-Za-z0-9_-]{3,}/g, '')
      .replace(/^[\s:：\-]+/, '')
      .replace(/[:：]{2,}/g, ':')
      .replace(/^[\s:：\-]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  private mapQuotedMessageType(referTypeRaw: string, referContentRaw: string): number | undefined {
    const referType = String(referTypeRaw || '').trim()
    switch (referType) {
      case '1':
        return ChatLabType.TEXT
      case '3':
        return ChatLabType.IMAGE
      case '34':
        return ChatLabType.VOICE
      case '43':
        return ChatLabType.VIDEO
      case '47':
        return ChatLabType.EMOJI
      case '48':
        return ChatLabType.LOCATION
      case '42':
        return ChatLabType.CONTACT
      case '50':
        return ChatLabType.CALL
      case '10000':
        return ChatLabType.SYSTEM
      case '49':
        return this.mapQuotedType49MessageType(referContentRaw)
      default:
        return undefined
    }
  }

  private mapQuotedType49MessageType(content: string): number {
    const subtype = this.extractType49Subtype(content)
    switch (subtype) {
      case '57':
        return ChatLabType.REPLY
      case '6':
        return ChatLabType.FILE
      case '19':
        return ChatLabType.FORWARD
      case '33':
      case '36':
        return ChatLabType.SHARE
      case '2000':
        return ChatLabType.TRANSFER
      case '2001':
        return ChatLabType.RED_PACKET
      case '5':
      case '49':
      default:
        return ChatLabType.LINK
    }
  }

  /**
   * 处理消息发送请求
   */
  private async handleSendMessage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyParams: any
  ): Promise<void> {
    try {
      const { session_id, content, type = 'text', at_users, reply_to, image_path, image_base64, image_url, image_token, media_path, video_base64, video_url } = bodyParams

      if (!session_id) {
        return this.sendError(res, 400, 'Missing required fields: session_id')
      }

      // 解析消息类型
      let messageType = MessageType.Text
      switch (String(type).toLowerCase()) {
        case 'image':
          messageType = MessageType.Image
          break
        case 'voice':
          messageType = MessageType.Voice
          break
        case 'video':
          messageType = MessageType.Video
          break
        case 'emoji':
          messageType = MessageType.Emoji
          break
        case 'file':
          messageType = MessageType.File
          break
        default:
          messageType = MessageType.Text
      }

      const strContent = String(content || '')
      const isImage = messageType === MessageType.Image
      const hasMediaInput = Boolean(image_path || image_base64 || image_url || image_token || media_path || video_base64 || video_url)
      if (!isImage && !strContent && !hasMediaInput) {
        return this.sendError(res, 400, 'Missing required fields: content')
      }

      const pluginManager = getPluginManager()
      const activePlugin = pluginManager.getActivePlugin()

      // Windows / DLL 通道：优先走 active plugin（既有行为）
      if (activePlugin && activePlugin.capabilities.canSendMessage) {
        let preparedImagePath = image_path
        if (!preparedImagePath && (image_base64 || image_url || image_token)) {
          const prepared = await this.prepareImageInput(image_path, image_base64, image_url, image_token)
          preparedImagePath = prepared.path || undefined
        }

        const sendOptions: SendOptions = {
          sessionId: session_id,
          content: strContent,
          type: messageType,
          atUsers: at_users,
          replyTo: reply_to,
          imagePath: preparedImagePath,
        }

        const result = await pluginManager.sendMessage(sendOptions)

        if (result.success) {
          this.sendJson(res, {
            success: true,
            message_id: result.messageId,
            timestamp: result.timestamp,
          })
        } else {
          this.sendError(res, 500, result.error || 'Failed to send message')
        }
        return
      }

      // Linux（Docker 容器）直连发送通道：wxid 精确定位 + 图片/文本
      if (process.platform === 'linux') {
        await this.sendViaLinuxSender(res, {
          sessionId: session_id,
          content: strContent,
          type: messageType,
          imagePath: image_path,
          imageBase64: image_base64,
          imageUrl: image_url,
          imageToken: image_token,
          atUsers: at_users,
          mediaPath: media_path,
          videoBase64: video_base64,
          videoUrl: video_url,
        })
        return
      }

      this.sendError(res, 503, 'No active message hook plugin. Please install and activate a hook first.')
    } catch (error) {
      console.error('[HttpService] Send message error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * Linux 直连发送：无 active plugin（Docker 容器）时使用 LinuxSender UI 自动化。
   * session_id 支持原生 wxid 定位（wxid → Contact 表显示名 → GUI 搜索）。
   */
  private async sendViaLinuxSender(
    res: http.ServerResponse,
    params: {
      sessionId: string
      content: string
      type: MessageType
      imagePath?: string
      imageBase64?: string
      imageUrl?: string
      imageToken?: string
      atUsers?: any[]
      mediaPath?: string
      videoBase64?: string
      videoUrl?: string
    }
  ): Promise<void> {
    try {
      const { sessionId, content, type, imagePath, imageBase64, imageUrl, imageToken, atUsers, mediaPath, videoBase64, videoUrl } = params

      // Linux UI 自动化支持 文本/图片/视频/文件 粘贴，其余类型给出明确错误
      if (type !== MessageType.Text && type !== MessageType.Image
        && type !== MessageType.Video && type !== MessageType.File) {
        this.sendError(res, 400, `Message type not supported on Linux sender: ${type} (supported: text, image, video, file)`)
        return
      }

      let targetImagePath: string | null = null
      if (type === MessageType.Image) {
        const prepared = await this.prepareImageInput(imagePath, imageBase64, imageUrl, imageToken)
        targetImagePath = prepared.path
        if (!targetImagePath) {
          this.sendError(res, 400, prepared.error || 'Image message requires image_token, image_base64, image_url or image_path')
          return
        }
      }

      // 视频/文件来源归一（base64 / 直链 / media_path token，媒体 upload 亦可走 media_path）
      let videoPath: string | undefined
      if (type === MessageType.Video || type === MessageType.File) {
        const src = videoBase64 ? `base64://${videoBase64}`
          : videoUrl        ? videoUrl
          : mediaPath       ? `file://${mediaPath}`
          : null
        if (!src) {
          this.sendError(res, 400, 'video requires video_base64 / video_url / media_path')
          return
        }
        const prepared = await prepareVideoForSend(src)
        if (!prepared) {
          console.error(`[HttpService] video normalization failed for ${String(src).slice(0, 80)}... (see [mediaService] logs for reason)`)
          this.sendError(res, 400, 'video download failed or size exceeded')
          return
        }
        videoPath = prepared.videoPath
      }

      const sessionTarget = await identityResolver.resolveSession(sessionId)
      const canonicalSessionId = sessionTarget.sessionId
      const displayName = sessionTarget.searchName
      if (!canonicalSessionId || !displayName) {
        this.sendError(res, 400, 'Unable to resolve session_id to a contact')
        return
      }
      if (canonicalSessionId !== sessionId || sessionTarget.matchedBy !== 'real_wxid') {
        console.log(`[IdentityResolver] session "${sessionId}" -> "${canonicalSessionId}" search="${displayName}" matchedBy=${sessionTarget.matchedBy} source=${sessionTarget.source}`)
      }

      // 群内 @：把 at_users（wxid）解析为显示名，供 LinuxSender 渲染 @ 选择器
      let atMentions: Array<{ wxid: string; name: string }> | undefined
      if (Array.isArray(atUsers) && atUsers.length > 0) {
        const wxids = atUsers.filter((u: any) => u && String(u).trim() && String(u).trim() !== 'all')
        if (wxids.length > 0) {
          const names = await this.getDisplayNames(wxids)
          atMentions = wxids.map((u: any) => {
            const wxid = String(u).trim()
            return { wxid, name: (names && names[wxid]) || wxid }
          })
        }
      }

      const sender = getEnhancedMessageSender()
      const result = await sender.sendMessage(content, displayName, targetImagePath || undefined, atMentions, videoPath, canonicalSessionId)

      if (targetImagePath) {
        this.scheduleTempImageCleanup(targetImagePath)
      }
      if (videoPath) {
        this.scheduleTempImageCleanup(videoPath)
      }

      if (result.success) {
        this.sendJson(res, {
          success: true,
          // 有真实 WCDB messageId（serverId）时优先返回；否则回退本地时间戳（与现状一致）
          message_id: (result as any).messageId || `local_${Date.now()}`,
          ...((result as any).ack ? { ack: (result as any).ack } : {}),
          ...((result as any).serverId ? { server_id: (result as any).serverId } : {}),
          timestamp: Date.now(),
        })
      } else {
        // 失败时带 ack 状态（如 ack_timeout），消费方可区分"卡框超时"vs"其他发送错误"
        this.sendError(res, 500, result.error || 'Failed to send message', (result as any).ack ? { ack: (result as any).ack } : undefined)
      }
    } catch (error) {
      console.error('[HttpService] Linux send error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 图片输入归一化（跨设备友好），优先级：image_token > image_base64 > image_url > image_path
   * 返回 { path, error }：path 为可用的本地文件路径；失败时 error 说明原因。
   */
  private async prepareImageInput(
    imagePath?: string,
    imageBase64?: string,
    imageUrl?: string,
    imageToken?: string
  ): Promise<{ path: string | null; error?: string }> {
    // ④ image_token：上传接口返回的服务器端文件（跨设备推荐）。
    // 依赖本类内存态 mediaUploads 反查，故保留在本方法；查到落盘路径后仍交给 mediaService
    // 走统一的闸 + 压缩管线。
    if (imageToken) {
      const entry = this.mediaUploads.get(String(imageToken))
      if (entry && entry.expires > Date.now() && fs.existsSync(entry.path)) {
        const err = this.validateSendImage(entry.path)
        if (err) return { path: null, error: err }
        const prepared = await prepareImageForSend({ path: entry.path })
        if (!prepared) return { path: null, error: '图片归一/压缩失败' }
        return { path: prepared.imagePath }
      }
      return { path: null, error: '图片 token 无效或已过期' }
    }
    // ① image_base64 / ② image_url / ③ image_path：交给 mediaService 统一归一（含
    // imageMaxBytes 闸 + 15s URL 超时 + 分界点压缩）。此处仅保留错误文案包装以兼容 REST 客户端。
    if (imageBase64) {
      const prepared = await prepareImageForSend({ base64: imageBase64 })
      if (!prepared) return { path: null, error: '图片 base64 解码失败' }
      return { path: prepared.imagePath }
    }
    if (imageUrl) {
      const prepared = await prepareImageForSend({ url: imageUrl })
      if (!prepared) return { path: null, error: `URL 下载失败: ${this.imageUrlErrHint(imageUrl)}` }
      return { path: prepared.imagePath }
    }
    if (imagePath) {
      const p = String(imagePath).trim()
      if (fs.existsSync(p)) {
        const prepared = await prepareImageForSend({ path: p })
        if (!prepared) return { path: null, error: '图片路径不可访问' }
        return { path: prepared.imagePath }
      }
      return { path: null, error: '路径不可访问（跨主机请使用 image_token / image_base64 / image_url）' }
    }
    return { path: null, error: 'Image message requires image_token, image_base64, image_url or image_path' }
  }

  /** 构造 image_url 拉取失败的提示文案（仅供错误信息，略去详情避免暴露内部） */
  private imageUrlErrHint(url: string): string {
    const m = /^https?:\/\/([^/]+)/i.exec(url)
    return m ? `HTTP/${m[1]} 下载失败` : '下载失败'
  }

  private detectImageExt(buf: Buffer): string {
    if (!buf || buf.length < 12) return '.png'
    if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg'
    if (buf[0] === 0x89 && buf[1] === 0x50) return '.png'
    if (buf[0] === 0x47 && buf[1] === 0x49) return '.gif'
    if (buf[0] === 0x52 && buf[1] === 0x49) return '.webp'
    if (buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp'
    return '.png'
  }

  /** 校验待发送图片（仅体积限制），超限返回错误文案，合法返回 null */
  private validateSendImage(filePath: string): string | null {
    try {
      const st = fs.statSync(filePath)
      if (st.size > this.imageSendMaxBytes()) {
        return `图片过大（>${Math.round(this.imageSendMaxBytes() / 1024 / 1024)}MB）`
      }
    } catch {
      return '图片校验失败'
    }
    return null
  }

  private scheduleTempImageCleanup(filePath: string): void {
    setTimeout(() => {
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath) } catch {}
    }, 60 * 1000)
  }

  /**
   * 处理获取插件列表请求
   */
  private async handleGetPlugins(res: http.ServerResponse): Promise<void> {
    try {
      const pluginManager = getPluginManager()
      const plugins = pluginManager.listPlugins()

      const pluginList = plugins.map(plugin => ({
        name: plugin.metadata.name,
        version: plugin.metadata.version,
        description: plugin.metadata.description,
        author: plugin.metadata.author,
        platform: plugin.metadata.platform,
        capabilities: plugin.capabilities,
        status: pluginManager.getHookState(plugin.metadata.name)?.status || 'unknown',
      }))

      this.sendJson(res, {
        success: true,
        plugins: pluginList,
        activePlugin: pluginManager.getActivePlugin()?.metadata.name || null,
      })
    } catch (error) {
      console.error('[HttpService] Get plugins error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 处理安装 Hook 请求
   */
  private async handleInstallHook(
    pluginName: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyParams: any
  ): Promise<void> {
    try {
      const { pid } = bodyParams

      if (!pid) {
        return this.sendError(res, 400, 'Missing required field: pid')
      }

      const pluginManager = getPluginManager()
      const plugin = pluginManager.getPlugin(pluginName)

      if (!plugin) {
        return this.sendError(res, 404, `Plugin not found: ${pluginName}`)
      }

      const success = await pluginManager.installHook(pluginName, pid)

      if (success) {
        this.sendJson(res, {
          success: true,
          message: `Hook installed for plugin ${pluginName}`,
          pid,
        })
      } else {
        this.sendError(res, 500, `Failed to install hook for plugin ${pluginName}`)
      }
    } catch (error) {
      console.error('[HttpService] Install hook error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 处理卸载 Hook 请求
   */
  private async handleUninstallHook(
    pluginName: string,
    res: http.ServerResponse
  ): Promise<void> {
    try {
      const pluginManager = getPluginManager()
      const plugin = pluginManager.getPlugin(pluginName)

      if (!plugin) {
        return this.sendError(res, 404, `Plugin not found: ${pluginName}`)
      }

      const success = await pluginManager.uninstallHook(pluginName)

      if (success) {
        this.sendJson(res, {
          success: true,
          message: `Hook uninstalled for plugin ${pluginName}`,
        })
      } else {
        this.sendError(res, 500, `Failed to uninstall hook for plugin ${pluginName}`)
      }
    } catch (error) {
      console.error('[HttpService] Uninstall hook error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 处理获取 Hook 状态请求
   */
  private async handleGetHookStatus(res: http.ServerResponse): Promise<void> {
    try {
      const pluginManager = getPluginManager()
      const activePlugin = pluginManager.getActivePlugin()

      if (!activePlugin) {
        return this.sendJson(res, {
          success: true,
          status: 'no_active_plugin',
          hookState: null,
        })
      }

      const hookState = pluginManager.getHookState()

      this.sendJson(res, {
        success: true,
        plugin: activePlugin.metadata.name,
        hookState,
      })
    } catch (error) {
      console.error('[HttpService] Get hook status error:', error)
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 设置 WebSocket 服务器
   */
  private setupWebSocket(): void {
    if (!this.server) return

    try {
      // 动态导入 ws 模块
      const WebSocket = require('ws')
      this.wss = new WebSocket.Server({ server: this.server, path: '/api/v1/ws' })

      this.wss.on('connection', (ws: import('ws').WebSocket, req: import('http').IncomingMessage) => {
        console.log('[HttpService] WebSocket client connected')

        // 验证 token
        const url = new URL(req.url || '/', `http://${this.host}:${this.port}`)
        const token = url.searchParams.get('access_token') || 
                      req.headers.authorization?.replace('Bearer ', '')

        if (!this.verifyTokenSync(token)) {
          ws.close(1008, 'Unauthorized')
          return
        }

        this.wsClients.add(ws)

        // 发送欢迎消息
        ws.send(JSON.stringify({
          event: 'connected',
          data: {
            message: 'WebSocket connected',
            timestamp: Date.now(),
          }
        }))

        // 监听消息
        ws.on('message', (data: Buffer) => {
          try {
            const message = JSON.parse(data.toString())
            this.handleWebSocketMessage(ws, message)
          } catch (error) {
            ws.send(JSON.stringify({
              event: 'error',
              data: { message: 'Invalid JSON' }
            }))
          }
        })

        // 监听关闭
        ws.on('close', () => {
          console.log('[HttpService] WebSocket client disconnected')
          this.wsClients.delete(ws)
        })

        // 监听错误
        ws.on('error', (error: Error) => {
          console.error('[HttpService] WebSocket error:', error)
          this.wsClients.delete(ws)
        })
      })

      console.log('[HttpService] WebSocket server initialized at /api/v1/ws')
    } catch (error) {
      console.error('[HttpService] Failed to initialize WebSocket:', error)
    }
  }

  /**
   * 验证 token (同步版本)
   */
  private verifyTokenSync(token: string | null): boolean {
    if (!token) return false
    const expectedToken = this.configService.get('httpApiToken')
    if (!expectedToken) return true
    return this.safeEqual(token.trim(), expectedToken)
  }

  /**
   * 处理 WebSocket 消息
   */
  private handleWebSocketMessage(ws: import('ws').WebSocket, message: any): void {
    const { action, data } = message

    switch (action) {
      case 'ping':
        ws.send(JSON.stringify({
          event: 'pong',
          data: { timestamp: Date.now() }
        }))
        break

      case 'send_message':
        this.handleWebSocketSendMessage(ws, data)
        break

      case 'get_status':
        this.handleWebSocketGetStatus(ws)
        break

      default:
        ws.send(JSON.stringify({
          event: 'error',
          data: { message: `Unknown action: ${action}` }
        }))
    }
  }

  /**
   * 处理 WebSocket 发送消息请求
   */
  private async handleWebSocketSendMessage(ws: import('ws').WebSocket, data: any): Promise<void> {
    try {
      const { session_id, content, type = 'text', at_users, reply_to, image_path } = data

      if (!session_id || !content) {
        ws.send(JSON.stringify({
          event: 'error',
          data: { message: 'Missing required fields: session_id, content' }
        }))
        return
      }

      const pluginManager = getPluginManager()
      const activePlugin = pluginManager.getActivePlugin()

      if (!activePlugin) {
        ws.send(JSON.stringify({
          event: 'error',
          data: { message: 'No active message hook plugin' }
        }))
        return
      }

      // 解析消息类型
      let messageType = MessageType.Text
      switch (type.toLowerCase()) {
        case 'text':
          messageType = MessageType.Text
          break
        case 'image':
          messageType = MessageType.Image
          break
        default:
          messageType = MessageType.Text
      }

      const sendOptions: SendOptions = {
        sessionId: session_id,
        content,
        type: messageType,
        atUsers: at_users,
        replyTo: reply_to,
        imagePath: image_path,
      }

      const result = await pluginManager.sendMessage(sendOptions)

      ws.send(JSON.stringify({
        event: 'send_result',
        data: result
      }))
    } catch (error) {
      ws.send(JSON.stringify({
        event: 'error',
        data: { message: String(error) }
      }))
    }
  }

  /**
   * 处理 WebSocket 获取状态请求
   */
  private handleWebSocketGetStatus(ws: import('ws').WebSocket): void {
    try {
      const pluginManager = getPluginManager()
      const activePlugin = pluginManager.getActivePlugin()
      const hookState = pluginManager.getHookState()

      ws.send(JSON.stringify({
        event: 'status',
        data: {
          plugin: activePlugin?.metadata.name || null,
          hookState,
          timestamp: Date.now(),
        }
      }))
    } catch (error) {
      ws.send(JSON.stringify({
        event: 'error',
        data: { message: String(error) }
      }))
    }
  }

  /**
   * 广播 WebSocket 消息
   */
  public broadcastWebSocket(event: string, data: any): void {
    const message = JSON.stringify({ event, data })
    for (const client of this.wsClients) {
      try {
        if (client.readyState === 1) { // WebSocket.OPEN
          client.send(message)
        }
      } catch (error) {
        console.error('[HttpService] WebSocket broadcast error:', error)
        this.wsClients.delete(client)
      }
    }
  }

  /**
   * 发送 JSON 响应
   */
  private sendJson(res: http.ServerResponse, data: any): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.writeHead(200)
    res.end(JSON.stringify(data, null, 2))
  }

  private sendMethodNotAllowed(res: http.ServerResponse, allow: string): void {
    res.setHeader('Allow', allow)
    this.sendError(res, 405, `Method Not Allowed. Allowed: ${allow}`)
  }

  // Management API handlers

    private handleMgmtGetConfig(res: http.ServerResponse): void {
        try {
            const store = (this.configService as any).store
            const getVal = (key: string) => {
                try { return store?.get?.(key) ?? (this.configService as any).get?.(key) } catch { return undefined }
            }
            const sensitiveKeys = ['decryptKey', 'httpApiToken', 'authPassword', 'imageAesKey']
            const keys = [
                'httpApiEnabled', 'httpApiPort', 'httpApiToken', 'httpApiHost',
                'messagePushEnabled', 'messagePushFilterMode', 'messagePushFilterList',
                'messageSendEnabled', 'messageSendMode',
                'notificationEnabled', 'notificationFilterMode',
                'myWxid', 'dbPath', 'onboardingDone', 'theme', 'language',
                'logEnabled', 'bots',
                'mediaTransferMode', 'mediaServerBaseUrl',
                'flowbotCommand',
                'sendDelayMode',
                'sendDelayCustom',
                'sendAutoDowngrade',
                'sendMerge',
                'sendDedup',
                'sendPriority',
                'sendBackpressureEnabled',
                'sendDynamicInterval',
                'sendFailureThreshold',
                'sendCooldownMs',
                'sendBackoffBaseMs',
                'imagePasteCapMs',
                'imageMaxBytes',
                // 图片出站压缩（MEDIA-SERVICE §11.5）
                'imageCompressEnabled',
                'imageCompressKeepResolution',
                'imageCompressFormat',
                'imageCompressPaletteMax',
                'imageUrlTimeoutMs',
                // 图片入站 CDN 直取兜底（IMAGE-HD-DOWNLOAD-ANALYSIS §8.6）
                'imageCdnDirectFetchEnabled',
                'imageCdnDirectFetchTimeoutMs',
                'imageCdnDirectFetchMinIntervalMs',
                'imageCdnDirectFetchHourlyLimit',
                'imageCdnDirectFetchMaxAgeMs',
                'imageCdnDirectFetchDiagMd5Log',
                'imageCdnDirectFetchPrefer',
                'imageLocalDecryptAttempts',
                'videoCalibrationLogEnabled',
                'inboundVideoPushEnabled',
                // 入站语音推送（INBOUND-VOICE-PUSH-PLAN；与 config schema 同步加键，防"开关失忆"）
                'inboundVoicePushEnabled',
                'voiceMaxBytes',
                'emojiMaxBytes',
                // 入站合并转发（INBOUND-FORWARD-PUSH-PLAN；与 config schema 同步加键）
                'inboundForwardPushEnabled',
                'forwardMaxItems',
                'forwardMaxDepth',
                'forwardMaxChars',
                // 合并转发条目媒体还原（PHASE2 P1；与 config schema 同步加键）
                'inboundForwardMediaEnabled',
                'forwardImageMediaEnabled',
                'forwardMaxMedia',
                'forwardMediaTimeoutMs',
                // SendAck 媒体回执（WebUI「消息管理」页读写）
                'sendAckEnabled',
                'sendAckUseEventMonitor',
                'sendAckPollIntervalMs',
                'sendAckTimeoutMsImage',
                'sendAckTimeoutMsVideo',
                'sendAckExtendWaitMs',
                'sendAckRetryAction',
                'sendAckImageFailOnTimeout',
                'sendAckImageMaxRetries',
                'sendAckVideoFailOnTimeout',
                'sendAckVideoMaxRetries',
                'sendAckRequireServerId',
                'sendAckInputClearProbeEnabled',
                'sendAckTimeoutPerMbMs',
                'sendAckTimeoutMaxMs',
                'sendAckVideoTimeoutMaxMs',
                'sendAckProbeDiffThreshold'
            ]
            const config: Record<string, any> = {}
            for (const key of keys) {
                const val = getVal(key)
                if (val !== undefined) {
                    config[key] = sensitiveKeys.includes(key) ? '[encrypted]' : val
                }
            }
            this.sendJson(res, config)
        } catch (error) {
            this.sendError(res, 500, String(error))
        }
    }

  /** 发送/队列运行状态（供 WebUI「消息管理」页只读回显） */
  private handleMgmtSendStatus(res: http.ServerResponse): void {
    try {
      const sender = getEnhancedMessageSender() as any
      const status = sender && typeof sender.getSendStatus === 'function'
        ? sender.getSendStatus()
        : { mode: 'unavailable', error: 'sender 未初始化' }
      this.sendJson(res, { success: true, status })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /** 清空待发队列（取消所有 PENDING 消息） */
  private handleMgmtSendClearQueue(res: http.ServerResponse): void {
    try {
      const sender = getEnhancedMessageSender() as any
      const count = sender && typeof sender.cancelPending === 'function' ? sender.cancelPending() : 0
      this.sendJson(res, { success: true, cancelled: count })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /** 清空拼音缓存 */
  private handleMgmtSendClearPinyinCache(res: http.ServerResponse): void {
    try {
      const sender = getEnhancedMessageSender() as any
      const cleared = sender && typeof sender.clearPinyinCache === 'function' ? sender.clearPinyinCache() : 0
      this.sendJson(res, { success: true, cleared })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private async handleMgmtSetConfig(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, any>): Promise<void> {
    try {
      const updated: string[] = []
      let botsConfigRaw: string | Record<string, any>[] | undefined
      for (const [key, value] of Object.entries(body)) {
        try {
          if ((this.configService as any).store?.set) {
            (this.configService as any).store.set(key, value)
          } else if ((this.configService as any).set) {
            (this.configService as any).set(key, value)
          }
          updated.push(key)
          if (key === 'bots') botsConfigRaw = value
        } catch (e) {
          console.warn(`[HttpService] Failed to set config key "${key}":`, e)
        }
      }
      // bot 配置变更立即对账运行实例（启停/重建），与 WebUI 插件通道刷新对等
      if (botsConfigRaw !== undefined) {
        try {
          const r = await botManager.applyBotsConfig(botsConfigRaw, (key: string) => {
            return (this.configService as any).store?.get?.(key) ?? (this.configService as any).get?.(key)
          })
          console.log(`[HttpService] Bots config reconciled: ${JSON.stringify(r)}`)
        } catch (e) {
          console.warn('[HttpService] Bots config reconciliation failed:', e)
        }
      }
      this.sendJson(res, { success: true, updated })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtSystem(res: http.ServerResponse): void {
    try {
      const os = require('os')
      this.sendJson(res, {
        uptime: os.uptime(),
        memory: { total: os.totalmem(), free: os.freemem(), used: os.totalmem() - os.freemem() },
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        electronVersion: process.versions?.electron || 'N/A'
      })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtDisclaimerGet(res: http.ServerResponse): void {
    try {
      const store = (this.configService as any).store
      const accepted = store?.get?.('disclaimerAccepted') ?? false
      this.sendJson(res, { success: true, accepted: !!accepted })
    } catch {
      this.sendJson(res, { success: true, accepted: false })
    }
  }

  private handleMgmtDisclaimerSet(res: http.ServerResponse): void {
    try {
      if ((this.configService as any).store?.set) {
        (this.configService as any).store.set('disclaimerAccepted', true)
      } else if ((this.configService as any).set) {
        (this.configService as any).set('disclaimerAccepted', true)
      }
      this.sendJson(res, { success: true })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtDocker(res: http.ServerResponse): void {
    try {
      let isDocker = false
      try { if (require('fs').existsSync('/.dockerenv')) isDocker = true } catch {}
      if (process.env.WEFLOW_DOCKER === '1') isDocker = true
      this.sendJson(res, {
        isDocker,
        WEFLOW_DOCKER: process.env.WEFLOW_DOCKER || '',
        ONEBOT_PORT: process.env.ONEBOT_PORT || ''
      })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private async handleMgmtBotStart(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, any>): Promise<void> {
    try {
      const rawBots = (this.configService as any).store?.get?.('bots') ?? (this.configService as any).get?.('bots')
      // 对账语义：新增的启动、删除的停止、配置变更的重建（而非跳过运行中的）
      const r = await botManager.applyBotsConfig(rawBots || '[]', (key: string) => {
        return (this.configService as any).store?.get?.(key) ?? (this.configService as any).get?.(key)
      })
      this.sendJson(res, { success: true, ...r })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private async handleMgmtBotStop(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, any>): Promise<void> {
    try {
      if (body.id) {
        await botManager.stopBot(body.id)
      } else {
        await botManager.stopAllBots()
      }
      this.sendJson(res, { success: true })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private async handleMgmtBotRestart(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, any>): Promise<void> {
    try {
      const ok = await botManager.restartBot(body.id, (key: string) => {
        return (this.configService as any).store?.get?.(key) ?? (this.configService as any).get?.(key)
      })
      this.sendJson(res, { success: ok })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtBotStatus(res: http.ServerResponse): void {
    try {
      this.sendJson(res, { success: true, bots: botManager.getBotStatus() })
    } catch (error) {
      this.sendJson(res, { success: true, bots: [] })
    }
  }

  private handleMgmtLogs(url: URL, res: http.ServerResponse): void {
    try {
      const categories = url.searchParams.get('categories')?.split(',') || undefined
      const level = url.searchParams.get('level') || 'all'
      const search = url.searchParams.get('search') || ''
      const lines = Number(url.searchParams.get('lines')) || 200
      const logs = logger.readLogs({ categories, level, search, lines })
      this.sendJson(res, { success: true, logs, count: logs.length })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtLogStats(res: http.ServerResponse): void {
    try {
      const stats = logger.getLogStats()
      this.sendJson(res, { success: true, stats, logDir: logger.getLogDir() })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  private handleMgmtLogClear(url: URL, res: http.ServerResponse): void {
    try {
      const category = url.searchParams.get('category') || undefined
      logger.clearLogs(category)
      this.sendJson(res, { success: true, cleared: category || 'all' })
    } catch (error) {
      this.sendError(res, 500, String(error))
    }
  }

  /**
   * 发送错误响应
   */
  private sendError(res: http.ServerResponse, code: number, message: string, extra?: Record<string, unknown>): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.writeHead(code)
    res.end(JSON.stringify(extra ? { error: message, ...extra } : { error: message }))
  }
}

export const httpService = new HttpService()
