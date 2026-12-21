import { ConfigService } from './config'
import { chatService, type ChatSession, type Message } from './chatService'
import { wcdbService } from './wcdbService'
import { httpService } from './httpService'
import { resolveInboundVideo as mediaResolveInboundVideo, resolveInboundImage as mediaResolveInboundImage, resolveInboundVoice as mediaResolveInboundVoice, resolveForwardMediaForItems } from './mediaService'
import { groupAnalyticsService } from './groupAnalyticsService'
import { broadcastToAllBots, cacheGroup, cachePrivate, getCachedGroupName, numericIdOf, resolveGroupSearchName, resolvePrivateSearchName, scheduleGroupRefresh, schedulePrivateRefresh } from './botManager'
import { identityResolver } from './identityResolver'
import { getEnhancedMessageSender } from '../plugins/enhancedMessageSender'
import { existsSync, promises as fs } from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { pathToFileURL } from 'url'

interface SessionBaseline {
  lastTimestamp: number
  unreadCount: number
}

interface PushSessionResult {
  fetched: boolean
  maxFetchedTimestamp: number
  incomingCandidateCount: number
  observedIncomingCount: number
  expectedIncomingCount: number
  retry: boolean
}

interface PushSessionOptions {
  scanRecentRevokes?: boolean
}

type MessagePushEventName = 'message.new' | 'message.revoke'

/** 推送事件的消息类型枚举（对外稳定契约，新增值只追加不改名） */
export type ResolvedMessageType =
  | 'text'
  | 'sticker'
  | 'image'
  | 'voice'
  | 'video'
  | 'file'
  | 'link'
  | 'location'
  | 'card'
  | 'call'
  | 'forward'
  | 'quote'
  | 'system'
  | 'other'

interface MessagePushPayload {
  event: MessagePushEventName
  sessionId: string
  sessionType: 'private' | 'group' | 'official' | 'other'
  rawid: string
  avatarUrl?: string
  groupAvatarUrl?: string
  sourceName: string
  senderId?: string
  senderName?: string
  senderCard?: string
  groupName?: string
  selfId?: string
  atUsers?: string[]
  content: string | null
  /**
   * 归一化消息类型。插件侧无需再靠 imagePath/emojiUrl/voicePath 谁非空来反推类型。
   * 与 OneBot 出站（47/49 统一标 sticker）和 HTTP API ChatLab 类型保持同一口径：
   * - sticker: 微信 localType=47，或 49 复合消息内含表情（emojiCdnUrl 非空）
   * - image:   localType=3 的普通图片
   * - forward: 合并转发；quote: 引用回复；其他见 ResolvedMessageType
   */
  messageType: ResolvedMessageType
  timestamp: number
  imagePath?: string
  imagePathHd?: string
  imageBaseMd5?: string
  imageDecryptFailed?: boolean
  senderIdAlias?: string
  /** 微信 CDN 原始地址（兜底用，可能受防盗链/时效影响） */
  emojiUrl?: string
  /** 本地已落盘的表情文件绝对路径（同机可直读；容器内路径） */
  emojiPath?: string
  /** 表情 md5，供下游按内容去重缓存 */
  emojiMd5?: string
  videoPath?: string
  videoMd5?: string
  videoPosterPath?: string
  videoMeta?: {
    durationSec?: number
    sizeBytes?: number
    posterAvailable?: boolean
    fileMissing?: boolean
  }
  voicePath?: string
  voiceMeta?: {
    durationSec?: number
    sizeBytes?: number
    available: boolean
    unavailableReason?: 'not_cached' | 'decode_failed'
  }
  // 入站合并转发（INBOUND-FORWARD-PUSH-PLAN §3.3；content 与 forwardText 同值恒为渲染全文）
  forwardText?: string
  forwardTitle?: string
  forwardCount?: number
  forwardItems?: any[]
  forwardTruncated?: boolean
  forwardMaxItems?: number
  quoted?: {
    senderId?: string    // 被引用者 wxid（refermsg chatusr 原样）
    senderName?: string  // 被引用者显示名（displayname）
    content?: string     // 被引用原文（媒体引用为归一化占位）
    svrid?: string       // 被引用消息服务器 ID
    isSelf: boolean      // FlowBot 裁决：被引用者是否为登录账号（宽松比较）
  }
}

const PUSH_CONFIG_KEYS = new Set([
  'messagePushEnabled',
  'messagePushFilterMode',
  'messagePushFilterList',
  'dbPath',
  'decryptKey',
  'myWxid'
])

class MessagePushService {
  private readonly configService: ConfigService
  private readonly sessionBaseline = new Map<string, SessionBaseline>()
  private readonly recentMessageKeys = new Map<string, number>()
  private readonly seenMessageKeys = new Map<string, number>()
  private readonly recentlyRevokedOriginalTokens = new Map<string, number>()
  private readonly seenPrimedSessions = new Set<string>()
  private readonly groupNicknameCache = new Map<string, { nicknames: Record<string, string>; updatedAt: number }>()
  private readonly pushAvatarCacheDir: string
  private readonly pushAvatarDataCache = new Map<string, string>()
  private readonly debounceMs = 350
  private readonly lookbackSeconds = 2
  private readonly recentMessageTtlMs = 10 * 60 * 1000
  private readonly groupNicknameCacheTtlMs = 1 * 60 * 1000
  private readonly messageTableRescanDelayMs = 500
  private readonly recentRevokeScanSeconds = 150
  private readonly directRevokeScanLimit = 20
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private messageTableRescanTimer: ReturnType<typeof setTimeout> | null = null
  private processing = false
  private rerunRequested = false
  private started = false
  private baselineReady = false
  private messageTableScanRequested = false
  private readonly pendingMessageTableNames = new Set<string>()
  private selfInfoCache: { wxid: string; displayName: string; updatedAt: number } | null = null
  private readonly selfInfoCacheTtlMs = 60 * 1000
  private botGroupNicknameCache = new Map<string, { nickname: string; updatedAt: number }>()
  private readonly botGroupNicknameTtlMs = 10 * 60 * 1000

  constructor() {
    this.configService = ConfigService.getInstance()
    this.pushAvatarCacheDir = path.join(this.configService.getCacheBasePath(), 'push-avatar-files')
  }

  private async getSelfInfo(): Promise<{ wxid: string; displayName: string }> {
    const now = Date.now()
    if (this.selfInfoCache && (now - this.selfInfoCache.updatedAt) < this.selfInfoCacheTtlMs) {
      return { wxid: this.selfInfoCache.wxid, displayName: this.selfInfoCache.displayName }
    }
    let wxid = ''
    let displayName = ''
    try {
      wxid = this.configService.getMyWxidCleaned()
      if (wxid) {
        const contact = await Promise.race([
          chatService.getContact(wxid),
          new Promise<null>((_, reject) => setTimeout(() => reject(new Error('getContact timeout')), 5000))
        ])
        if (contact?.nickName) displayName = contact.nickName
      }
    } catch (e: any) {
      console.warn('[MessagePushService] getSelfInfo error:', e?.message || e)
    }
    this.selfInfoCache = { wxid, displayName, updatedAt: now }
    return { wxid, displayName }
  }

  /**
   * 获取机器人在某群的群昵称（微信群 @ 用群昵称，如"机器人群昵称"），带缓存。
   */
  private async getBotGroupNickname(sessionId: string): Promise<string> {
    const cached = this.botGroupNicknameCache.get(sessionId)
    if (cached && Date.now() - cached.updatedAt < this.botGroupNicknameTtlMs) {
      return cached.nickname
    }
    try {
      const selfInfo = await this.getSelfInfo()
      if (selfInfo.wxid && String(sessionId).endsWith('@chatroom')) {
        const result = await wcdbService.getGroupNicknames(String(sessionId))
        if (result.success && result.nicknames) {
          const key = selfInfo.wxid.toLowerCase()
          for (const [memberIdRaw, nicknameRaw] of Object.entries(result.nicknames)) {
            if (String(memberIdRaw || '').trim().toLowerCase() === key) {
              const nickname = String(nicknameRaw || '').trim()
              if (nickname) {
                this.botGroupNicknameCache.set(sessionId, { nickname, updatedAt: Date.now() })
                return nickname
              }
            }
          }
        }
      }
    } catch {}
    this.botGroupNicknameCache.set(sessionId, { nickname: '', updatedAt: Date.now() })
    return ''
  }

  start(): void {
    if (this.started) return
    this.started = true
    void this.refreshConfiguration('startup')
  }

  stop(): void {
    this.started = false
    this.processing = false
    this.rerunRequested = false
    this.resetRuntimeState()
  }

  handleDbMonitorChange(type: string, json: string): void {
    if (!this.started) return
    if (!this.isPushEnabled()) return

    let payload: Record<string, unknown> | null = null
    try {
      payload = JSON.parse(json)
    } catch {
      payload = null
    }

    const tableName = String(payload?.table || '').trim()
    const messageTableNames = this.collectMessageTableNamesFromPayload(payload)

    // 联系人/群成员/群相关表变更 → 失效头像/昵称/群成员缓存，保证改头像/资料及时透出。
    // 优先精确匹配表名；无法定位具体表时保守失效（非消息/会话变更都可能有身份数据变化）。
    const isIdentityChange = (() => {
      if (tableName) {
        const t = tableName.toLowerCase()
        return t.includes('contact') || t.includes('chatroom') ||
          t.includes('group') || t.includes('member') || t.includes('avatar')
      }
      return false
    })()
    if (isIdentityChange) {
      try { chatService.invalidateContactCaches() } catch {}
      try { groupAnalyticsService.invalidateGroupMembersCache() } catch {}
      this.groupNicknameCache.clear()
      return
    }

    if (this.isSessionTableChange(tableName)) {
      this.scheduleSync()
      return
    }

    if (!tableName && messageTableNames.length === 0) {
      this.scheduleSync()
      return
    }

    if (this.isMessageTableChange(tableName) || messageTableNames.length > 0) {
      this.scheduleSync({
        scanMessageBackedSessions: true,
        messageTableNames
      })
      this.scheduleMessageTableRescan(messageTableNames)
    }
  }

  async handleConfigChanged(key: string): Promise<void> {
    if (!PUSH_CONFIG_KEYS.has(String(key || '').trim())) return
    if (key === 'dbPath' || key === 'decryptKey' || key === 'myWxid') {
      this.resetRuntimeState()
      chatService.close()
    }
    await this.refreshConfiguration(`config:${key}`)
  }

  handleConfigCleared(): void {
    this.resetRuntimeState()
    chatService.close()
  }

  private isPushEnabled(): boolean {
    return this.configService.get('messagePushEnabled') === true
  }

  private resetRuntimeState(): void {
    this.sessionBaseline.clear()
    this.recentMessageKeys.clear()
    this.seenMessageKeys.clear()
    this.recentlyRevokedOriginalTokens.clear()
    this.seenPrimedSessions.clear()
    this.groupNicknameCache.clear()
    this.baselineReady = false
    this.messageTableScanRequested = false
    this.pendingMessageTableNames.clear()
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.messageTableRescanTimer) {
      clearTimeout(this.messageTableRescanTimer)
      this.messageTableRescanTimer = null
    }
  }

  private async refreshConfiguration(reason: string): Promise<void> {
    if (!this.isPushEnabled()) {
      this.resetRuntimeState()
      return
    }

    const connectResult = await chatService.connect()
    if (!connectResult.success) {
      console.warn(`[MessagePushService] Bootstrap connect failed (${reason}):`, connectResult.error)
      return
    }

    await this.bootstrapBaseline()
  }

  private async bootstrapBaseline(): Promise<void> {
    const sessionsResult = await chatService.getSessions()
    if (!sessionsResult.success || !sessionsResult.sessions) {
      return
    }
    this.setBaseline(sessionsResult.sessions as ChatSession[])
    this.baselineReady = true
  }

  private scheduleSync(options: { scanMessageBackedSessions?: boolean; messageTableNames?: string[] } = {}): void {
    if (options.scanMessageBackedSessions) {
      this.messageTableScanRequested = true
    }
    for (const tableName of options.messageTableNames || []) {
      const normalized = String(tableName || '').trim()
      if (normalized) this.pendingMessageTableNames.add(normalized)
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.flushPendingChanges()
    }, this.debounceMs)
  }

  private scheduleMessageTableRescan(messageTableNames: string[]): void {
    if (this.messageTableRescanTimer) {
      clearTimeout(this.messageTableRescanTimer)
    }

    const tableNames = [...messageTableNames]
    this.messageTableRescanTimer = setTimeout(() => {
      this.messageTableRescanTimer = null
      if (!this.started || !this.isPushEnabled()) return
      this.scheduleSync({
        scanMessageBackedSessions: true,
        messageTableNames: tableNames
      })
    }, this.messageTableRescanDelayMs)
  }

  private async flushPendingChanges(): Promise<void> {
    if (this.processing) {
      this.rerunRequested = true
      return
    }

    this.processing = true
    try {
      if (!this.isPushEnabled()) return
      const scanMessageBackedSessions = this.messageTableScanRequested
      this.messageTableScanRequested = false
      const pendingMessageTableNames = Array.from(this.pendingMessageTableNames)
      this.pendingMessageTableNames.clear()

      const connectResult = await chatService.connect()
      if (!connectResult.success) {
        console.warn('[MessagePushService] Sync connect failed:', connectResult.error)
        return
      }

      const sessionsResult = await chatService.getSessions()
      if (!sessionsResult.success || !sessionsResult.sessions) {
        return
      }

      const sessions = sessionsResult.sessions as ChatSession[]
      if (!this.baselineReady) {
        this.setBaseline(sessions)
        this.baselineReady = true
        return
      }

      const previousBaseline = new Map(this.sessionBaseline)
      const messageTableTargetSessionIds = this.resolveMessageTableTargetSessionIds(sessions, pendingMessageTableNames)

      const candidates = sessions.filter((session) => {
        const sessionId = String(session.username || '').trim()
        const previous = previousBaseline.get(session.username)
        if (sessionId && messageTableTargetSessionIds.has(sessionId)) {
          return true
        }
        if (this.shouldInspectSession(previous, session)) {
          return true
        }
        return scanMessageBackedSessions && this.shouldScanMessageBackedSession(previous, session)
      })
      const candidateIds = new Set<string>()
      for (const session of candidates) {
        const sessionId = String(session.username || '').trim()
        if (sessionId) candidateIds.add(sessionId)
        const previous = previousBaseline.get(session.username) || this.sessionBaseline.get(session.username)
        const scanRecentRevokes = this.hasUnreadCountDecreased(previous, session) ||
          (this.hasUnreadCountChanged(previous, session) && this.isRevokeSessionSummary(session)) ||
          (Boolean(sessionId) && messageTableTargetSessionIds.has(sessionId))
        const result = await this.pushSessionMessages(
          session,
          previous,
          { scanRecentRevokes }
        )
        this.updateInspectedBaseline(session, previousBaseline.get(session.username), result)
        if (result.retry) {
          this.rerunRequested = true
        }
      }

      for (const session of sessions) {
        const sessionId = String(session.username || '').trim()
        if (!sessionId || candidateIds.has(sessionId)) continue
        this.updateObservedBaseline(session, previousBaseline.get(sessionId))
      }
    } finally {
      this.processing = false
      if (this.rerunRequested) {
        this.rerunRequested = false
        this.scheduleSync({ scanMessageBackedSessions: this.messageTableScanRequested })
      }
    }
  }

  private setBaseline(sessions: ChatSession[]): void {
    const previousBaseline = new Map(this.sessionBaseline)
    const nextBaseline = new Map<string, SessionBaseline>()
    const nowSeconds = Math.floor(Date.now() / 1000)
    this.sessionBaseline.clear()
    for (const session of sessions) {
      const username = String(session.username || '').trim()
      if (!username) continue
      const previous = previousBaseline.get(username)
      const sessionTimestamp = Number(session.lastTimestamp || 0)
      const initialTimestamp = sessionTimestamp > 0 ? sessionTimestamp : nowSeconds
      nextBaseline.set(username, {
        lastTimestamp: Math.max(sessionTimestamp, Number(previous?.lastTimestamp || 0), previous ? 0 : initialTimestamp),
        unreadCount: Number(session.unreadCount || 0)
      })
    }
    for (const [username, baseline] of nextBaseline.entries()) {
      this.sessionBaseline.set(username, baseline)
    }
  }

  private updateObservedBaseline(session: ChatSession, previous: SessionBaseline | undefined): void {
    const username = String(session.username || '').trim()
    if (!username) return

    const sessionTimestamp = Number(session.lastTimestamp || 0)
    const previousTimestamp = Number(previous?.lastTimestamp || 0)
    this.sessionBaseline.set(username, {
      lastTimestamp: Math.max(sessionTimestamp, previousTimestamp),
      unreadCount: Number(session.unreadCount ?? previous?.unreadCount ?? 0)
    })
  }

  private updateInspectedBaseline(
    session: ChatSession,
    previous: SessionBaseline | undefined,
    result: PushSessionResult
  ): void {
    const username = String(session.username || '').trim()
    if (!username) return

    const previousTimestamp = Number(previous?.lastTimestamp || 0)
    const current = this.sessionBaseline.get(username) || previous || { lastTimestamp: 0, unreadCount: 0 }
    const nextTimestamp = result.retry
      ? previousTimestamp
      : Math.max(previousTimestamp, current.lastTimestamp, result.maxFetchedTimestamp)

    this.sessionBaseline.set(username, {
      lastTimestamp: nextTimestamp,
      unreadCount: result.retry
        ? Number(previous?.unreadCount || 0)
        : Number(session.unreadCount || 0)
    })
  }

  private shouldInspectSession(previous: SessionBaseline | undefined, session: ChatSession): boolean {
    const sessionId = String(session.username || '').trim()
    if (!sessionId || sessionId.toLowerCase().includes('placeholder_foldgroup')) {
      return false
    }

    const lastTimestamp = Number(session.lastTimestamp || 0)
    const unreadCount = Number(session.unreadCount || 0)

    if (!previous) {
      return unreadCount > 0 && lastTimestamp > 0
    }

    if (this.isRevokeSessionSummary(session) && lastTimestamp >= previous.lastTimestamp) {
      return true
    }

    return lastTimestamp > previous.lastTimestamp || unreadCount !== previous.unreadCount
  }

  private hasUnreadCountChanged(previous: SessionBaseline | undefined, session: ChatSession): boolean {
    if (!previous) return false
    return Number(session.unreadCount || 0) !== Number(previous.unreadCount || 0)
  }

  private hasUnreadCountDecreased(previous: SessionBaseline | undefined, session: ChatSession): boolean {
    if (!previous) return false
    return Number(session.unreadCount || 0) < Number(previous.unreadCount || 0)
  }

  private shouldScanMessageBackedSession(previous: SessionBaseline | undefined, session: ChatSession): boolean {
    const sessionId = String(session.username || '').trim()
    if (!sessionId || sessionId.toLowerCase().includes('placeholder_foldgroup')) {
      return false
    }

    const sessionType = this.getSessionType(sessionId, session)
    if (sessionType === 'private' && !this.isRevokeSessionSummary(session)) {
      return false
    }

    return Boolean(previous) || Number(session.lastTimestamp || 0) > 0
  }

  private async pushSessionMessages(
    session: ChatSession,
    previous: SessionBaseline | undefined,
    options: PushSessionOptions = {}
  ): Promise<PushSessionResult> {
    const selfInfo = await this.getSelfInfo()
    const previousTimestamp = Math.max(0, Number(previous?.lastTimestamp || 0))
    const previousUnreadCount = Math.max(0, Number(previous?.unreadCount || 0))
    const currentUnreadCount = Math.max(0, Number(session.unreadCount || 0))
    const expectedIncomingCount = previous
      ? Math.max(0, currentUnreadCount - previousUnreadCount)
      : 0
    const since = previous
      ? Math.max(0, previousTimestamp - this.lookbackSeconds)
      : 0
    const newMessagesResult = await chatService.getNewMessages(session.username, since, 1000)
    const fetchedMessages = newMessagesResult.success && Array.isArray(newMessagesResult.messages)
      ? newMessagesResult.messages
      : []
    if (fetchedMessages.length === 0 && !options.scanRecentRevokes) {
      return {
        fetched: false,
        maxFetchedTimestamp: previousTimestamp,
        incomingCandidateCount: 0,
        observedIncomingCount: 0,
        expectedIncomingCount,
        retry: expectedIncomingCount > 0
      }
    }

    const sessionId = String(session.username || '').trim()
    const maxFetchedTimestamp = fetchedMessages.reduce((max, message) => {
      const createTime = Number(message.createTime || 0)
      return Number.isFinite(createTime) && createTime > max ? createTime : max
    }, previousTimestamp)
    const seenPrimed = sessionId ? this.seenPrimedSessions.has(sessionId) : false
    const sameTimestampIncoming: Message[] = []
    const candidateMessages: Message[] = []
    let observedIncomingCount = 0

    for (const message of fetchedMessages) {
      const messageKey = String(message.messageKey || '').trim()
      if (!messageKey) continue
      const createTime = Number(message.createTime || 0)
      const seen = this.isSeenMessage(messageKey)
      const recent = this.isRecentMessage(messageKey)
      const revokeMessage = this.isRevokeSystemMessage(message)

      if (message.isSend !== 1) {
        if (!previous || createTime > previousTimestamp || (seenPrimed && createTime === previousTimestamp)) {
          observedIncomingCount += 1
        }
      }

      if (previous && !seenPrimed && createTime < previousTimestamp) {
        if (revokeMessage && !recent) {
          candidateMessages.push(message)
          continue
        }
        this.rememberSeenMessageKey(messageKey)
        continue
      }

      if (seen || recent) {
        if (seen && !recent && revokeMessage) {
          candidateMessages.push(message)
        }
        continue
      }
      if (message.isSend === 1) continue
      if (previous && !seenPrimed && createTime === previousTimestamp) {
        if (revokeMessage) {
          candidateMessages.push(message)
        } else {
          sameTimestampIncoming.push(message)
        }
        continue
      }

      candidateMessages.push(message)
    }

    const futureIncomingCount = candidateMessages.filter((message) => {
      const createTime = Number(message.createTime || 0)
      return !previous || createTime > previousTimestamp || seenPrimed
    }).length
    const sameTimestampAllowance = previous && !seenPrimed
      ? Math.max(0, expectedIncomingCount - futureIncomingCount)
      : 0
    const selectedSameTimestamp = sameTimestampAllowance > 0
      ? sameTimestampIncoming.slice(-sameTimestampAllowance)
      : []
    const messagesToPush = [...selectedSameTimestamp, ...candidateMessages]
    const suppressedNormalMessageKeys = this.collectSuppressedNormalMessageKeys(messagesToPush, fetchedMessages)
    const incomingCandidateCount = messagesToPush.length

    for (const message of messagesToPush) {
      const messageKey = String(message.messageKey || '').trim()
      if (!messageKey) continue
      if (!this.isRevokeSystemMessage(message) && suppressedNormalMessageKeys.has(messageKey)) {
        this.rememberMessageKey(messageKey)
        continue
      }
      if (!this.isRevokeSystemMessage(message) && this.isRecentlyRevokedOriginal(session.username, message)) {
        this.rememberMessageKey(messageKey)
        this.rememberSeenMessageKey(messageKey)
        continue
      }
      const payload = this.isRevokeSystemMessage(message)
        ? await this.buildRevokePayload(session, message, fetchedMessages)
        : await this.buildPayload(session, message)
      if (!payload) continue
      if (!this.shouldPushPayload(payload)) continue

      const cmd = this.matchCommand(payload.content)
      if (cmd) {
        const isGroup = payload.sessionType === 'group'
        if ((isGroup && cmd.allowGroups) || (!isGroup && cmd.allowPrivate)) {
          if (cmd.allowedSessions.length === 0 || cmd.allowedSessions.includes(payload.sessionId)) {
            try {
              const rendered = await this.renderStatusMessage(cmd.template)
              const sender = getEnhancedMessageSender()
              let contactName: string | undefined
              if (isGroup) {
                const numericId = numericIdOf(payload.sessionId)
                contactName = resolveGroupSearchName(numericId) || getCachedGroupName(payload.sessionId) || payload.groupName || session.displayName
              } else {
                const numericId = numericIdOf(payload.sessionId)
                contactName = resolvePrivateSearchName(numericId) || payload.sourceName || session.displayName
              }
              await sender.sendMessage(rendered, contactName || undefined)
            } catch (e) {
              console.warn(`[MessagePushService] Command reply failed: ${payload.sessionId}`, e)
            }
            this.rememberMessageKey(messageKey)
            this.bumpSessionBaseline(session.username, message)
            continue
          }
        }
      }

      if (!payload.imageDecryptFailed) {
        httpService.broadcastMessagePush(payload)
        broadcastToAllBots('messages:batch', payload, selfInfo.wxid, selfInfo.displayName)
        this.rememberMessageKey(messageKey)
        this.bumpSessionBaseline(session.username, message)
      } else {
        console.warn(`[MessagePushService] Image decrypt failed, message not pushed: ${payload.sessionId}/${payload.rawid}`)
      }
    }

    for (const message of fetchedMessages) {
      const messageKey = String(message.messageKey || '').trim()
      if (messageKey) this.rememberSeenMessageKey(messageKey)
    }
    if (sessionId) this.seenPrimedSessions.add(sessionId)

    const recentRevokeResult = options.scanRecentRevokes
      ? await this.pushRecentRevokeMessages(session, previous, fetchedMessages)
      : { pushedCount: 0, maxPushedTimestamp: 0 }

    return {
      fetched: true,
      maxFetchedTimestamp: Math.max(maxFetchedTimestamp, recentRevokeResult.maxPushedTimestamp),
      incomingCandidateCount: incomingCandidateCount + recentRevokeResult.pushedCount,
      observedIncomingCount,
      expectedIncomingCount,
      retry: expectedIncomingCount > 0 && observedIncomingCount < expectedIncomingCount
    }
  }

  private async pushRecentRevokeMessages(
    session: ChatSession,
    previous: SessionBaseline | undefined,
    contextMessages: Message[]
  ): Promise<{ pushedCount: number; maxPushedTimestamp: number }> {
    const selfInfo = await this.getSelfInfo()
    const sessionId = String(session.username || '').trim()
    if (!sessionId) return { pushedCount: 0, maxPushedTimestamp: 0 }

    const since = this.getRecentRevokeScanSince(session, previous)
    const revokeMessages = await this.getRecentRevokeMessagesFromTables(sessionId, since)
    if (revokeMessages.length === 0) {
      return { pushedCount: 0, maxPushedTimestamp: 0 }
    }

    const mergedMessages = this.mergeMessagesForRevokeLookup(contextMessages, revokeMessages)
    let pushedCount = 0
    let maxPushedTimestamp = 0

    for (const message of revokeMessages) {
      const messageKey = String(message.messageKey || '').trim()
      if (!messageKey || !this.isRevokeSystemMessage(message)) continue
      if (this.isRecentMessage(messageKey)) continue

      const payload = await this.buildRevokePayload(session, message, mergedMessages)
      if (!payload) continue
      if (!this.shouldPushPayload(payload)) continue

      httpService.broadcastMessagePush(payload)
      broadcastToAllBots('messages:batch', payload, selfInfo.wxid, selfInfo.displayName)
      this.rememberMessageKey(messageKey)
      this.rememberSeenMessageKey(messageKey)
      this.bumpSessionBaseline(sessionId, message)
      pushedCount += 1

      const createTime = Number(message.createTime || 0)
      if (Number.isFinite(createTime) && createTime > maxPushedTimestamp) {
        maxPushedTimestamp = createTime
      }
    }

    return { pushedCount, maxPushedTimestamp }
  }

  private getRecentRevokeScanSince(session: ChatSession, previous: SessionBaseline | undefined): number {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const anchor = Math.max(
      nowSeconds,
      Number(session.lastTimestamp || 0),
      Number(previous?.lastTimestamp || 0)
    )
    return Math.max(0, anchor - this.recentRevokeScanSeconds)
  }

  private async getRecentRevokeMessagesFromTables(sessionId: string, since: number): Promise<Message[]> {
    const tables = await this.getCandidateMessageTables(sessionId, since)
    if (tables.length === 0) return []

    const messages: Message[] = []
    const sinceSeconds = this.toSafeSqlInteger(since)
    for (const table of tables) {
      const sql = [
        `SELECT *, '${this.escapeSqlString(table.dbPath)}' AS _db_path, '${this.escapeSqlString(table.tableName)}' AS table_name`,
        `FROM ${this.quoteSqlIdentifier(table.tableName)}`,
        `WHERE create_time >= ${sinceSeconds}`,
        `AND (local_type IN (10000, 10002) OR message_content LIKE '%撤回%' OR message_content LIKE '%revokemsg%' OR message_content LIKE '%<replacemsg%' OR compress_content LIKE '%撤回%' OR compress_content LIKE '%revokemsg%')`,
        `ORDER BY create_time ASC, sort_seq ASC, local_id ASC`,
        `LIMIT ${this.directRevokeScanLimit}`
      ].join(' ')
      const result = await wcdbService.execQuery('message', table.dbPath, sql)
      if (!result.success || !Array.isArray(result.rows) || result.rows.length === 0) continue
      messages.push(...chatService.mapRowsToMessagesForApi(result.rows as Record<string, any>[]))
    }

    return messages
      .filter((message) => this.isRevokeSystemMessage(message))
      .sort((left, right) => this.compareMessagePosition(left, right))
  }

  private async getRecentRevokeContextMessages(sessionId: string, since: number): Promise<Message[]> {
    const tables = await this.getCandidateMessageTables(sessionId, since)
    if (tables.length === 0) return []

    const messages: Message[] = []
    const sinceSeconds = this.toSafeSqlInteger(since)
    for (const table of tables) {
      const sql = [
        `SELECT *, '${this.escapeSqlString(table.dbPath)}' AS _db_path, '${this.escapeSqlString(table.tableName)}' AS table_name`,
        `FROM ${this.quoteSqlIdentifier(table.tableName)}`,
        `WHERE create_time >= ${sinceSeconds}`,
        `ORDER BY create_time ASC, sort_seq ASC, local_id ASC`,
        `LIMIT ${this.directRevokeScanLimit * 4}`
      ].join(' ')
      const result = await wcdbService.execQuery('message', table.dbPath, sql)
      if (!result.success || !Array.isArray(result.rows) || result.rows.length === 0) continue
      messages.push(...chatService.mapRowsToMessagesForApi(result.rows as Record<string, any>[]))
    }

    return messages.sort((left, right) => this.compareMessagePosition(left, right))
  }

  private async findMessageByServerIdDirect(
    sessionId: string,
    revokeMessage: Message,
    serverId: string
  ): Promise<Message | undefined> {
    const normalizedServerId = this.normalizeMessageIdToken(serverId)
    if (!normalizedServerId) return undefined

    const source = this.parseMessageKeySource(revokeMessage.messageKey)
    const tables = source
      ? [source]
      : await this.getCandidateMessageTables(sessionId, Math.max(0, Number(revokeMessage.createTime || 0) - 5 * 60))
    const revokeLocalId = Number(revokeMessage.localId || 0)

    for (const table of tables) {
      const serverPredicate = this.buildServerIdPredicate('server_id', normalizedServerId)
      const localFilter = Number.isFinite(revokeLocalId) && revokeLocalId > 0
        ? `AND local_id <> ${this.toSafeSqlInteger(revokeLocalId)}`
        : ''
      const sql = [
        `SELECT *, '${this.escapeSqlString(table.dbPath)}' AS _db_path, '${this.escapeSqlString(table.tableName)}' AS table_name`,
        `FROM ${this.quoteSqlIdentifier(table.tableName)}`,
        `WHERE ${serverPredicate}`,
        localFilter,
        `AND local_type NOT IN (10000, 10002)`,
        `ORDER BY local_id ASC`,
        `LIMIT 1`
      ].filter(Boolean).join(' ')
      const result = await wcdbService.execQuery('message', table.dbPath, sql)
      if (!result.success || !Array.isArray(result.rows) || result.rows.length === 0) continue
      const [message] = chatService.mapRowsToMessagesForApi(result.rows as Record<string, any>[])
      if (message && !this.isRevokeSystemMessage(message)) return message
    }

    return undefined
  }

  private async getCandidateMessageTables(
    sessionId: string,
    since: number
  ): Promise<Array<{ dbPath: string; tableName: string }>> {
    const result = await wcdbService.getMessageTableStats(sessionId)
    if (!result.success || !Array.isArray(result.tables)) return []

    const sinceSeconds = Math.max(0, Number(since || 0))
    return result.tables
      .map((table) => ({
        dbPath: String(table?.db_path || table?.dbPath || '').trim(),
        tableName: String(table?.table_name || table?.tableName || '').trim(),
        lastTime: Number(table?.last_time || table?.lastTime || 0)
      }))
      .filter((table) => table.dbPath && table.tableName && (!sinceSeconds || table.lastTime >= sinceSeconds))
      .sort((left, right) => right.lastTime - left.lastTime)
  }

  private mergeMessagesForRevokeLookup(primary: Message[], secondary: Message[]): Message[] {
    const merged: Message[] = []
    const keys = new Set<string>()
    for (const message of [...primary, ...secondary]) {
      const key = String(message.messageKey || '').trim()
      if (key) {
        if (keys.has(key)) continue
        keys.add(key)
      }
      merged.push(message)
    }
    return merged
  }

  /** 入站视频编排已收敛 mediaService（MEDIA-INBOUND-CONVERGENCE-PLAN Step 1）：薄委托 */
  private resolveInboundVideo(message: Message) {
    return mediaResolveInboundVideo(message)
  }

  /** 入站图片编排已收敛 mediaService（MEDIA-INBOUND-CONVERGENCE-PLAN Step 2/3）：薄委托 */
  private resolveAndDecryptImage(message: Message, sessionId: string) {
    return mediaResolveInboundImage(message, sessionId)
  }

  /** 入站语音（INBOUND-VOICE-PUSH-PLAN §六 #4）：开关开才回源（避免默认链路解码开销）；
   * DB 定位/silk 解码走 chatService.getVoiceData，可用性归一走 mediaService 信号工厂 */
  private async resolveInboundVoice(message: Message, sessionId: string) {
    if (this.configService.get('inboundVoicePushEnabled') !== true) return undefined
    if (Number(message.localType || 0) !== 34) return undefined
    try {
      const result = await chatService.getVoiceData(
        sessionId,
        String(message.localId),
        Number(message.createTime) || undefined,
        message.serverIdRaw ?? message.serverId,
        message.senderUsername || undefined
      )
      return mediaResolveInboundVoice({
        voicePath: result.voicePath,
        durationSec: message.voiceDurationSeconds,
        error: result.error
      })
    } catch {
      return undefined
    }
  }

  /** 入站合并转发（INBOUND-FORWARD-PUSH-PLAN §4.2 F2）：开关开 + Type49 且解析出条目才产信号，
   * 仅标题保持现状（type=text 占位），避免假 forward；解析失败绝不抛出推送循环。
   * P1 媒体相位（PHASE2 §3.1）：clip → render 后按 rawItems 对条目挂 media_* 结构化字段，
   * 不改渲染文本（OneBot 通道 content 逐字节不变，媒体只进结构化字段）。 */
  private async resolveInboundForward(message: Message, messageCreateTimeSec: number) {
    if (this.configService.get('inboundForwardPushEnabled') !== true) return undefined
    if ((Number(message.localType || 0) & 0xFF) !== 49) return undefined
    try {
      const parsed = chatService.getForwardChatRecordDTO(message)
      if (!parsed || parsed.items.length === 0) return undefined
      const maxItems = Math.floor(Number(this.configService.get('forwardMaxItems'))) || 200
      const maxDepth = Math.floor(Number(this.configService.get('forwardMaxDepth'))) || 3
      const maxChars = Math.floor(Number(this.configService.get('forwardMaxChars'))) || 8000
      const { items, rawItems, truncated, total } = chatService.clipForwardItems(parsed.items, maxItems, maxDepth, parsed.rawItems)
      const forwardText = chatService.renderForwardText(parsed.title, items, {
        total,
        truncated,
        kept: items.length,
        maxChars
      })
      // PHASE2 P1：转发内图片/表情/视频 token 化（语音/文件按契约降级）；失败绝不阻断文本推送。
      // 延时闸 forwardMediaTimeoutMs（默认 3s）硬控媒体相对推送的额外延迟。
      if (this.configService.get('inboundForwardMediaEnabled') === true) {
        const maxMedia = Math.floor(Number(this.configService.get('forwardMaxMedia'))) || 20
        const mediaTimeoutMs = Math.min(60000, Math.max(500, Math.floor(Number(this.configService.get('forwardMediaTimeoutMs'))) || 3000))
        try {
          await resolveForwardMediaForItems(items, rawItems, {
            maxMedia,
            messageCreateTimeSec,
            timeoutMs: mediaTimeoutMs
          })
        } catch (e) {
          console.warn('[MessagePushService] forward media resolve failed (non-fatal):', e)
        }
      }
      return {
        forwardText,
        forwardTitle: parsed.title || undefined,
        forwardCount: items.length,
        forwardItems: items,
        forwardTruncated: truncated === true ? true : undefined,
        forwardMaxItems: maxItems
      }
    } catch {
      return undefined
    }
  }

  private async resolveSenderAlias(senderWxid: string): Promise<string | undefined> {
    if (!senderWxid) return undefined
    const persisted = identityResolver.resolveByRealWxidSync(senderWxid)
    if (persisted?.customWxid) return persisted.customWxid
    try {
      const contact = await chatService.getContact(senderWxid)
      if (contact?.alias) return contact.alias
    } catch {}
    return undefined
  }

  /**
   * 从消息原始 XML 提取 @ 用户 wxid 列表（微信群 @ 信息在 <atuserlist><username>..</username></atuserlist>）
   */
  private extractMessageAtUsers(message: Message): string[] {
    const raw = String(message.rawContent || message.content || '')
    if (!raw || !raw.toLowerCase().includes('atuserlist')) return []
    const ids: string[] = []
    const xmlRe = /<username[^>]*>([\s\S]*?)<\/username>/gi
    let m: RegExpExecArray | null
    while ((m = xmlRe.exec(raw)) !== null) {
      const id = String(m[1] || '').trim()
      if (id) ids.push(id)
    }
    if (ids.length === 0) {
      const jsonRe = /"atuserlist"\s*:\s*(\[[^\]]*\])/i
      const jm = raw.match(jsonRe)
      if (jm) {
        try {
          const arr = JSON.parse(jm[1])
          if (Array.isArray(arr)) {
            for (const a of arr) {
              const id = String(a || '').trim()
              if (id) ids.push(id)
            }
          }
        } catch {}
      }
    }
    return Array.from(new Set(ids))
  }

  /**
   * 组装引用信息（QUOTE-REPLY-SELF-MAPPING-DESIGN §五）：
   * isSelf 是 self 映射的仲裁点——FlowBot 同时掌握 myWxid 与 chatusr，
   * 用宽松比较（trim + lowercase）裁决，插件端据 isSelf 钉死 Reply.sender_id = self_id。
   */
  private buildQuotedPayload(message: Message): MessagePushPayload['quoted'] {
    const senderId = String(message.quotedSenderId || '').trim()
    const svrid = String(message.quotedSvrid || '').trim()
    if (!senderId && !svrid) return undefined

    let content = String(message.quotedContent || '').trim()
    // 媒体引用在解析层先落 __SVRID__ 标记（chatService.parseMediaQuoteMessage），
    // 推送时未回查原文，不能把内部标记透给下游
    if (content.startsWith('__SVRID__')) content = '[媒体消息]'

    const myWxid = this.configService.getMyWxidCleaned()
    const isSelf = Boolean(senderId && myWxid && senderId.toLowerCase() === myWxid.toLowerCase())

    return {
      senderId: senderId || undefined,
      senderName: String(message.quotedSender || '').trim() || undefined,
      content: content || undefined,
      svrid: svrid || undefined,
      isSelf
    }
  }

  private async buildPayload(session: ChatSession, message: Message): Promise<MessagePushPayload | null> {
    const sessionId = String(session.username || '').trim()
    const messageKey = String(message.messageKey || '').trim()
    if (!sessionId || !messageKey) return null

    const isGroup = sessionId.endsWith('@chatroom')
    const sessionType = this.getSessionType(sessionId, session)
    const content = this.getMessageDisplayContent(message)
    const rawid = this.getMessageRawId(message)
    const quoted = this.buildQuotedPayload(message)

    const createTime = Number(message.createTime || 0)
    const imageMd5 = String(message.imageMd5 || '').trim()
    const imagePath = await this.resolveAndDecryptImage(message, sessionId)
    const imageDecryptFailed = Number(message.localType || 0) === 3 && !imagePath
    const emojiUrl = message.emojiCdnUrl ? String(message.emojiCdnUrl).trim() || undefined : undefined
    // 表情补本地落盘：微信侧已有的 emojiLocalPath 直接复用；没有则按 md5/CDN 下载一次。
    // 这样下游（AstrBot 适配器等）可以像图片一样走本地文件，不再被微信 CDN 的
    // 防盗链与时效绑定。下载失败不影响推送，emojiUrl 仍在，行为退化为原状。
    const emojiPath = await this.resolveEmojiLocalPath(message)
    const emojiMd5 = message.emojiMd5 ? String(message.emojiMd5).trim() || undefined : undefined
    const video = await this.resolveInboundVideo(message)
    const voice = await this.resolveInboundVoice(message, sessionId)
    const forward = await this.resolveInboundForward(message, createTime)

    if (isGroup) {
      const groupInfo = await chatService.getContactAvatar(sessionId)
      const groupName = session.displayName || groupInfo?.displayName || sessionId
      const sourceName = await this.resolveGroupSourceName(sessionId, message, session)

      // sender_id：优先 WCDB sender_username；为空时兜底解析消息 XML <fromusername>（群消息发送者 wxid 权威来源）
      let senderId = String(message.senderUsername || '').trim() || undefined
      if (!senderId) {
        const fromUser = this.extractXmlValue(String(message.rawContent || message.content || ''), 'fromusername')
        if (fromUser) senderId = fromUser
      }

      const senderCard = await this.resolveGroupSourceCard(sessionId, message)

      // sender_name：senderCard（群昵称）→ 联系人显示名 → sourceName
      let senderName = senderCard
      if (!senderName && senderId) {
        try {
          const senderContact = await chatService.getContactAvatar(senderId)
          senderName = senderContact?.displayName || undefined
        } catch {}
      }
      if (!senderName) senderName = sourceName

      // avatar_url 语义 = 发送者头像：群消息无法低成本解析成员头像 → 置空，由下游走 group-members 查询
      // group_avatar_url 语义 = 群头像（原 avatar_url 承载，现显式分离）
      const groupAvatarUrl = await this.normalizePushAvatarUrl(session.avatarUrl || groupInfo?.avatarUrl)
      const myWxid = this.configService.getMyWxidCleaned()
      cacheGroup(sessionId, groupName, myWxid)
      scheduleGroupRefresh(sessionId)
      const senderIdAlias = senderId ? await this.resolveSenderAlias(senderId) : undefined
      let atUsers = this.extractMessageAtUsers(message)
      const selfId = this.configService.getMyWxidCleaned()
      // 兜底：微信群 @ 常为纯文本（"@机器人昵称 在做什么"），XML 无 atuserlist。
      // 从内容文本匹配机器人的 wxid / 全局昵称 / 群昵称（与 OneBot 检测逻辑一致）
      if ((!atUsers || atUsers.length === 0) && content && String(content).includes('@') && selfId) {
        const selfInfo = await this.getSelfInfo()
        const botNames = [selfId, selfInfo.displayName]
        const groupNick = await this.getBotGroupNickname(sessionId)
        if (groupNick) botNames.push(groupNick)
        const escapedNames = botNames
          .filter(Boolean)
          .map((n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        if (escapedNames.length > 0) {
          const atRegex = new RegExp(`@(?:${escapedNames.join('|')})`, 'i')
          if (atRegex.test(String(content))) atUsers = [selfId]
        }
      }
      return {
        event: 'message.new',
        sessionId,
        sessionType,
        rawid,
        selfId,
        atUsers,
        avatarUrl: undefined,
        groupAvatarUrl,
        groupName,
        sourceName,
        senderId,
        senderName,
        senderCard,
        timestamp: createTime,
        imagePath,
        imageBaseMd5: imageMd5 || undefined,
        imageDecryptFailed,
        senderIdAlias,
        emojiUrl,
        emojiPath,
        emojiMd5,
        quoted,
        ...(video ?? {}),
        ...(voice ?? {}),
        ...(forward ?? {}),
        // content 恒为渲染全文（§3.8-3 兼容规则：旧适配器 Plain(content) 即可分析）
        content: forward?.forwardText ?? content,
        messageType: this.resolveMessageType(message)
      }
    }

    const contactInfo = await chatService.getContactAvatar(sessionId)
    const avatarUrl = this.normalizePushAvatarUrl(session.avatarUrl || contactInfo?.avatarUrl)
    const senderId = String(message.senderUsername || '').trim() || sessionId
    cachePrivate(senderId)
    schedulePrivateRefresh(senderId)
    const senderIdAlias = await this.resolveSenderAlias(senderId)
    const sourceName = session.displayName || contactInfo?.displayName || sessionId
    return {
      event: 'message.new',
      sessionId,
      sessionType,
      rawid,
      selfId: this.configService.getMyWxidCleaned() || undefined,
      avatarUrl,
      sourceName,
      senderId,
      senderName: sourceName,
      timestamp: createTime,
      imagePath,
      imageBaseMd5: imageMd5 || undefined,
      imageDecryptFailed,
      senderIdAlias,
      emojiUrl,
      emojiPath,
      emojiMd5,
      quoted,
      ...(video ?? {}),
      ...(voice ?? {}),
      ...(forward ?? {}),
      content: forward?.forwardText ?? content,
      messageType: this.resolveMessageType(message)
    }
  }

  private isRevokeSystemMessage(message: Message): boolean {
    const localType = Number(message.localType || 0)
    const content = `${message.rawContent || ''}\n${message.parsedContent || ''}`
    if (content.includes('revokemsg') || content.includes('<replacemsg')) return true
    if (content.includes('撤回了一条消息') || content.includes('尝试撤回此消息')) return true
    if ((localType === 10000 || localType === 10002) && content.includes('撤回')) return true
    return false
  }

  private isRevokeSessionSummary(session: ChatSession): boolean {
    const lastMsgType = Number(session.lastMsgType || 0)
    const summary = String(session.summary || '').trim()
    return lastMsgType === 10002 || summary.includes('撤回了一条消息') || summary.includes('尝试撤回此消息')
  }

  private isSelfRevokeMessage(message: Message): boolean {
    const content = `${message.rawContent || ''}\n${message.parsedContent || ''}`
    return content.includes('你撤回')
  }

  private async findRevokedOriginalMessage(
    sessionId: string,
    revokeMessage: Message,
    fetchedMessages: Message[],
    revokedMessageId?: string
  ): Promise<Message | undefined> {
    const fromFetched = this.findRevokedOriginalInMessages(fetchedMessages, revokeMessage, revokedMessageId)
    if (fromFetched) return fromFetched

    const createTime = Number(revokeMessage.createTime || 0)
    if (!Number.isFinite(createTime) || createTime <= 0) return undefined

    if (revokedMessageId) {
      const directMessage = await this.findMessageByServerIdDirect(sessionId, revokeMessage, revokedMessageId)
      if (directMessage) return directMessage
    }

    const lookupMessages = await this.getRecentRevokeContextMessages(sessionId, Math.max(0, createTime - 5 * 60))
    if (lookupMessages.length === 0) return undefined
    return this.findRevokedOriginalInMessages(lookupMessages, revokeMessage, revokedMessageId)
  }

  private collectSuppressedNormalMessageKeys(messagesToPush: Message[], fetchedMessages: Message[]): Set<string> {
    const suppressed = new Set<string>()
    const pushKeySet = new Set(messagesToPush.map((message) => String(message.messageKey || '').trim()).filter(Boolean))
    for (const message of messagesToPush) {
      if (!this.isRevokeSystemMessage(message)) continue
      const originalMessage = this.findRevokedOriginalInMessages(fetchedMessages, message, this.extractRevokedMessageId(message))
      const originalKey = String(originalMessage?.messageKey || '').trim()
      if (originalKey && pushKeySet.has(originalKey)) {
        suppressed.add(originalKey)
      }
    }
    return suppressed
  }

  private findRevokedOriginalInMessages(
    messages: Message[],
    revokeMessage: Message,
    revokedMessageId?: string
  ): Message | undefined {
    if (revokedMessageId) {
      const byPlatformId = this.findMessageByPlatformId(messages, revokedMessageId, revokeMessage)
      if (byPlatformId) return byPlatformId
    }
    return this.findNearestMessageBeforeRevoke(messages, revokeMessage)
  }

  private findMessageByPlatformId(messages: Message[], revokedMessageId: string, revokeMessage: Message): Message | undefined {
    const normalizedTarget = this.normalizeMessageIdToken(revokedMessageId)
    if (!normalizedTarget) return undefined

    for (const message of messages) {
      if (message.messageKey === revokeMessage.messageKey) continue
      if (this.isRevokeSystemMessage(message)) continue
      if (this.getMessageIdTokens(message).has(normalizedTarget)) {
        return message
      }
    }
    return undefined
  }

  private findNearestMessageBeforeRevoke(messages: Message[], revokeMessage: Message): Message | undefined {
    const revokeCreateTime = Number(revokeMessage.createTime || 0)
    const revokeSortSeq = Number(revokeMessage.sortSeq || 0)
    const revokeLocalId = Number(revokeMessage.localId || 0)

    let best: Message | undefined
    for (const message of messages) {
      if (message.messageKey === revokeMessage.messageKey) continue
      if (message.isSend === 1) continue
      if (this.isRevokeSystemMessage(message)) continue

      const createTime = Number(message.createTime || 0)
      const sortSeq = Number(message.sortSeq || 0)
      const localId = Number(message.localId || 0)
      if (revokeCreateTime > 0 && createTime > revokeCreateTime) continue
      if (revokeCreateTime > 0 && createTime === revokeCreateTime) {
        if (revokeSortSeq > 0 && sortSeq > revokeSortSeq) continue
        if (revokeSortSeq <= 0 && revokeLocalId > 0 && localId > revokeLocalId) continue
      }

      if (!best || this.compareMessagePosition(message, best) > 0) {
        best = message
      }
    }
    return best
  }

  private compareMessagePosition(left: Message, right: Message): number {
    const leftCreateTime = Number(left.createTime || 0)
    const rightCreateTime = Number(right.createTime || 0)
    if (leftCreateTime !== rightCreateTime) return leftCreateTime - rightCreateTime

    const leftSortSeq = Number(left.sortSeq || 0)
    const rightSortSeq = Number(right.sortSeq || 0)
    if (leftSortSeq !== rightSortSeq) return leftSortSeq - rightSortSeq

    const leftLocalId = Number(left.localId || 0)
    const rightLocalId = Number(right.localId || 0)
    if (leftLocalId !== rightLocalId) return leftLocalId - rightLocalId

    return String(left.messageKey || '').localeCompare(String(right.messageKey || ''))
  }

  private getMessageIdTokens(message: Message): Set<string> {
    const tokens = new Set<string>()
    const add = (value: unknown) => {
      const normalized = this.normalizeMessageIdToken(value)
      if (normalized) tokens.add(normalized)
    }
    add(message.serverIdRaw)
    add(message.serverId)
    add(message.localId)
    const content = String(message.rawContent || '')
    add(this.extractXmlValue(content, 'newmsgid'))
    add(this.extractXmlValue(content, 'msgid'))
    add(this.extractXmlValue(content, 'oldmsgid'))
    add(this.extractXmlValue(content, 'svrid'))
    return tokens
  }

  private extractRevokedMessageId(message: Message): string | undefined {
    const content = String(message.rawContent || message.parsedContent || '')
    const candidates = [
      this.extractXmlValue(content, 'newmsgid'),
      this.extractXmlValue(content, 'msgid'),
      this.extractXmlValue(content, 'oldmsgid'),
      this.extractXmlValue(content, 'svrid'),
      message.serverIdRaw,
      message.serverId
    ]
    for (const candidate of candidates) {
      const normalized = this.normalizeMessageIdToken(candidate)
      if (normalized) return normalized
    }
    return undefined
  }

  private extractRevokerUsername(message: Message): string | undefined {
    const content = String(message.rawContent || '')
    const candidates = [
      this.extractXmlValue(content, 'fromusername'),
      this.extractXmlValue(content, 'session'),
      message.senderUsername
    ]
    for (const candidate of candidates) {
      const normalized = String(candidate || '').trim()
      if (normalized) return normalized
    }
    return undefined
  }

  private getRevokeFallbackContent(message: Message): string | null {
    const content = String(message.rawContent || message.parsedContent || '')
    const replacemsg = this.extractXmlValue(content, 'replacemsg')
    if (replacemsg && !replacemsg.includes('撤回了一条消息')) return replacemsg
    return null
  }

  private extractXmlValue(xml: string, tagName: string): string {
    const decoded = this.decodeBasicXmlEntities(String(xml || ''))
    const regex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i')
    const match = regex.exec(decoded)
    if (!match) return ''
    return match[1].replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').trim()
  }

  private decodeBasicXmlEntities(value: string): string {
    return value
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
  }

  private normalizeMessageIdToken(value: unknown): string {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    const numeric = /^-?\d+$/.test(raw) ? raw.replace(/^-/, '').replace(/^0+(?=\d)/, '') : raw
    return numeric === '0' ? '' : numeric
  }

  private parseMessageKeySource(messageKey?: string): { dbPath: string; tableName: string } | null {
    const raw = String(messageKey || '').trim()
    if (!raw) return null

    const parts = raw.split(':')
    if (parts.length < 3) return null
    parts.pop()
    const tableName = String(parts.pop() || '').trim()
    const encodedDbPath = parts.join(':')
    if (!tableName || !encodedDbPath) return null

    try {
      const dbPath = decodeURIComponent(encodedDbPath)
      return dbPath ? { dbPath, tableName } : null
    } catch {
      return { dbPath: encodedDbPath, tableName }
    }
  }

  private quoteSqlIdentifier(identifier: string): string {
    return `"${String(identifier || '').replace(/"/g, '""')}"`
  }

  private escapeSqlString(value: string): string {
    return String(value || '').replace(/'/g, "''")
  }

  private toSafeSqlInteger(value: unknown): number {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return 0
    return Math.max(0, Math.floor(numeric))
  }

  private buildServerIdPredicate(columnName: string, serverId: string): string {
    const column = this.quoteSqlIdentifier(columnName)
    const escaped = this.escapeSqlString(serverId)
    if (/^\d+$/.test(serverId)) {
      return `(${column} = ${serverId} OR CAST(${column} AS TEXT) = '${escaped}')`
    }
    return `CAST(${column} AS TEXT) = '${escaped}'`
  }

  private async buildRevokePayload(
    session: ChatSession,
    message: Message,
    fetchedMessages: Message[]
  ): Promise<MessagePushPayload | null> {
    const sessionId = String(session.username || '').trim()
    const messageKey = String(message.messageKey || '').trim()
    if (!sessionId || !messageKey) return null
    if (this.isSelfRevokeMessage(message)) return null

    const revokedMessageId = this.extractRevokedMessageId(message)
    const originalMessage = await this.findRevokedOriginalMessage(sessionId, message, fetchedMessages, revokedMessageId)
    const rawid = this.getDisplayRawId(originalMessage, revokedMessageId, message)
    const originalContent = originalMessage
      ? this.getMessageDisplayContent(originalMessage)
      : this.getRevokeFallbackContent(message)
    const safeContent = String(originalContent || '未知内容').trim() || '未知内容'
    const content = `对方撤回了一条消息（rawid：${rawid}） 内容为“${safeContent}”`
    this.rememberRecentlyRevokedOriginalTokens(sessionId, originalMessage, revokedMessageId, message)
    const isGroup = sessionId.endsWith('@chatroom')
    const sessionType = this.getSessionType(sessionId, session)
    const createTime = Number(message.createTime || 0)

    if (isGroup) {
      const groupInfo = await chatService.getContactAvatar(sessionId)
      const groupName = session.displayName || groupInfo?.displayName || sessionId
      const revokerUsername = this.extractRevokerUsername(message)
      const sourceMessage = revokerUsername ? { ...message, senderUsername: revokerUsername } : message
      const sourceName = await this.resolveGroupSourceName(sessionId, sourceMessage, session)
      const avatarUrl = await this.normalizePushAvatarUrl(session.avatarUrl || groupInfo?.avatarUrl)
      return {
        event: 'message.revoke',
        sessionId,
        sessionType,
        rawid,
        avatarUrl,
        groupName,
        sourceName,
        content,
        timestamp: createTime
      }
    }

    const contactInfo = await chatService.getContactAvatar(sessionId)
    const avatarUrl = await this.normalizePushAvatarUrl(session.avatarUrl || contactInfo?.avatarUrl)
    return {
      event: 'message.revoke',
      sessionId,
      sessionType,
      rawid,
      avatarUrl,
      sourceName: session.displayName || contactInfo?.displayName || sessionId,
      content,
      timestamp: createTime
    }
  }

  private getMessageRawId(message: Message): string {
    return String(message.serverIdRaw || '').trim()
  }

  private getDisplayRawId(originalMessage?: Message, revokedMessageId?: string, revokeMessage?: Message): string {
    const candidates = originalMessage
      ? [originalMessage.serverIdRaw, revokedMessageId]
      : [revokedMessageId, revokeMessage?.serverIdRaw]
    for (const candidate of candidates) {
      const normalized = this.normalizeMessageIdToken(candidate)
      if (normalized) return normalized
    }
    return '未知'
  }

  private rememberRecentlyRevokedOriginalTokens(
    sessionId: string,
    originalMessage?: Message,
    revokedMessageId?: string,
    revokeMessage?: Message
  ): void {
    const keyPrefix = String(sessionId || '').trim()
    if (!keyPrefix) return

    this.pruneRecentlyRevokedOriginalTokens()
    const tokens = new Set<string>()
    const add = (value: unknown) => {
      const normalized = this.normalizeMessageIdToken(value)
      if (normalized) tokens.add(normalized)
    }

    if (originalMessage) {
      add(originalMessage.serverIdRaw)
      add(originalMessage.serverId)
    }
    add(revokedMessageId)
    add(revokeMessage?.serverIdRaw)
    add(revokeMessage?.serverId)

    const now = Date.now()
    for (const token of tokens) {
      this.recentlyRevokedOriginalTokens.set(`${keyPrefix}\u0000${token}`, now)
    }
  }

  private isRecentlyRevokedOriginal(sessionId: string, message: Message): boolean {
    const keyPrefix = String(sessionId || '').trim()
    if (!keyPrefix) return false

    this.pruneRecentlyRevokedOriginalTokens()
    for (const token of this.getMessageIdTokens(message)) {
      if (this.recentlyRevokedOriginalTokens.has(`${keyPrefix}\u0000${token}`)) {
        return true
      }
    }
    return false
  }

  private pruneRecentlyRevokedOriginalTokens(): void {
    const now = Date.now()
    for (const [key, timestamp] of this.recentlyRevokedOriginalTokens.entries()) {
      if (now - timestamp > this.recentMessageTtlMs) {
        this.recentlyRevokedOriginalTokens.delete(key)
      }
    }
  }

  private async normalizePushAvatarUrl(avatarUrl?: string): Promise<string | undefined> {
    const normalized = String(avatarUrl || '').trim()
    if (!normalized) return undefined
    if (!normalized.startsWith('data:image/')) {
      return normalized
    }

    const cached = this.pushAvatarDataCache.get(normalized)
    if (cached) return cached

    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i.exec(normalized)
    if (!match) return undefined

    try {
      const mimeType = match[1].toLowerCase()
      const base64Data = match[2]
      const imageBuffer = Buffer.from(base64Data, 'base64')
      if (!imageBuffer.length) return undefined

      const ext = this.getImageExtFromMime(mimeType)
      const hash = createHash('sha1').update(normalized).digest('hex')
      const filePath = path.join(this.pushAvatarCacheDir, `avatar_${hash}.${ext}`)

      await fs.mkdir(this.pushAvatarCacheDir, { recursive: true })
      try {
        await fs.access(filePath)
      } catch {
        await fs.writeFile(filePath, imageBuffer)
      }

      const fileUrl = pathToFileURL(filePath).toString()
      this.pushAvatarDataCache.set(normalized, fileUrl)
      return fileUrl
    } catch {
      return undefined
    }
  }

  private getImageExtFromMime(mimeType: string): string {
    if (mimeType === 'image/png') return 'png'
    if (mimeType === 'image/gif') return 'gif'
    if (mimeType === 'image/webp') return 'webp'
    return 'jpg'
  }

  private getSessionType(sessionId: string, session: ChatSession): MessagePushPayload['sessionType'] {
    if (sessionId.endsWith('@chatroom')) {
      return 'group'
    }
    if (sessionId.startsWith('gh_') || session.type === 'official') {
      return 'official'
    }
    if (session.type === 'friend') {
      return 'private'
    }
    return 'other'
  }

  private shouldPushPayload(payload: MessagePushPayload): boolean {
    const sessionId = String(payload.sessionId || '').trim()
    const filterMode = this.getMessagePushFilterMode()
    if (filterMode === 'all') {
      return true
    }

    const filterList = this.getMessagePushFilterList()
    const listed = filterList.has(sessionId)
    if (filterMode === 'whitelist') {
      return listed
    }
    return !listed
  }

  private getMessagePushFilterMode(): 'all' | 'whitelist' | 'blacklist' {
    const value = this.configService.get('messagePushFilterMode')
    if (value === 'whitelist' || value === 'blacklist') return value
    return 'all'
  }

  private getMessagePushFilterList(): Set<string> {
    const value = this.configService.get('messagePushFilterList')
    if (!Array.isArray(value)) return new Set()
    return new Set(value.map((item) => String(item || '').trim()).filter(Boolean))
  }

  private collectMessageTableNamesFromPayload(payload: Record<string, unknown> | null): string[] {
    const tableNames = new Set<string>()
    const visit = (value: unknown, keyHint = '') => {
      if (value === null || value === undefined) return
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return
        const key = keyHint.toLowerCase()
        if (key.includes('table') && this.isMessageTableChange(trimmed)) {
          tableNames.add(trimmed)
          return
        }
        for (const match of trimmed.matchAll(/\b(?:msg|message)_[a-z0-9_]+/gi)) {
          const tableName = String(match[0] || '').trim()
          if (tableName && this.isMessageTableChange(tableName)) tableNames.add(tableName)
        }
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item, keyHint)
        return
      }
      if (typeof value !== 'object') return

      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        visit(nested, key)
      }
    }

    visit(payload)
    return Array.from(tableNames)
  }

  private isSessionTableChange(tableName: string): boolean {
    return String(tableName || '').trim().toLowerCase() === 'session'
  }

  private isMessageTableChange(tableName: string): boolean {
    const normalized = String(tableName || '').trim().toLowerCase()
    if (!normalized) return false
    return normalized === 'message' ||
      normalized === 'msg' ||
      normalized.startsWith('message_') ||
      normalized.startsWith('msg_') ||
      normalized.includes('message')
  }

  private resolveMessageTableTargetSessionIds(sessions: ChatSession[], tableNames: string[]): Set<string> {
    const targets = new Set<string>()
    if (!Array.isArray(tableNames) || tableNames.length === 0) return targets

    const fullHashLookup = new Map<string, string>()
    const shortHashLookup = new Map<string, string | null>()
    for (const session of sessions) {
      const sessionId = String(session.username || '').trim()
      if (!sessionId) continue
      const fullHash = createHash('md5').update(sessionId).digest('hex').toLowerCase()
      fullHashLookup.set(fullHash, sessionId)
      const shortHash = fullHash.slice(0, 16)
      const existing = shortHashLookup.get(shortHash)
      if (existing === undefined) {
        shortHashLookup.set(shortHash, sessionId)
      } else if (existing !== sessionId) {
        shortHashLookup.set(shortHash, null)
      }
    }

    for (const tableName of tableNames) {
      const matched = this.matchSessionIdByMessageTableName(tableName, fullHashLookup, shortHashLookup)
      if (matched) targets.add(matched)
    }
    return targets
  }

  private matchSessionIdByMessageTableName(
    tableName: string,
    fullHashLookup: Map<string, string>,
    shortHashLookup: Map<string, string | null>
  ): string | null {
    const normalized = String(tableName || '').trim().toLowerCase()
    if (!normalized) return null

    const suffix = normalized.startsWith('msg_') ? normalized.slice(4) : ''
    if (suffix) {
      const directFull = fullHashLookup.get(suffix)
      if (directFull) return directFull

      if (suffix.length >= 16) {
        const directShort = shortHashLookup.get(suffix.slice(0, 16))
        if (typeof directShort === 'string') return directShort
      }
    }

    const hashMatch = /[a-f0-9]{32}|[a-f0-9]{16}/i.exec(normalized)
    if (!hashMatch?.[0]) return null
    const hash = hashMatch[0].toLowerCase()
    if (hash.length >= 32) {
      const full = fullHashLookup.get(hash)
      if (full) return full
    }
    const short = shortHashLookup.get(hash.slice(0, 16))
    return typeof short === 'string' ? short : null
  }

  private bumpSessionBaseline(sessionId: string, message: Message): void {
    const key = String(sessionId || '').trim()
    if (!key) return

    const createTime = Number(message.createTime || 0)
    if (!Number.isFinite(createTime) || createTime <= 0) return

    const current = this.sessionBaseline.get(key) || { lastTimestamp: 0, unreadCount: 0 }
    if (createTime > current.lastTimestamp) {
      this.sessionBaseline.set(key, {
        ...current,
        lastTimestamp: createTime
      })
    }
  }

  /**
   * 表情本地落盘解析。优先级：
   * 1. WeFlow 侧已缓存（emojiLocalPath / 本地 Emojis 目录命中）→ 直接用
   * 2. 有 CDN 地址 → 调 chatService.downloadEmoji 下载并缓存（带体积上限与淘汰）
   * 3. 都失败 → undefined，推送仍带 emojiUrl，下游行为退化为原状
   * 下载超时/异常一律吞掉：表情拿不到不该阻断整条消息推送。
   */
  private async resolveEmojiLocalPath(message: Message): Promise<string | undefined> {
    if (!message.emojiCdnUrl && !message.emojiMd5 && !message.emojiLocalPath) return undefined
    const existing = message.emojiLocalPath ? String(message.emojiLocalPath).trim() : ''
    if (existing && existsSync(existing)) return existing
    const cdnUrl = message.emojiCdnUrl ? String(message.emojiCdnUrl).trim() : ''
    if (!cdnUrl) return undefined
    try {
      const r = await chatService.downloadEmoji(cdnUrl, message.emojiMd5 ? String(message.emojiMd5) : undefined)
      if (r.success && r.localPath && existsSync(r.localPath)) return r.localPath
    } catch {}
    return undefined
  }

  /**
   * 归一化消息类型。判定顺序刻意与 getMessageDisplayContent 的 switch 保持一致，
   * 避免同一消息在 content 占位符与 messageType 上给出互相矛盾的结论。
   * 表情优先于图片：resolveInboundImage 对非 3 类型返回 undefined，
   * 但 49 复合消息可能同时带 emojiCdnUrl 与其它载荷，必须先判表情。
   */
  private resolveMessageType(message: Message): ResolvedMessageType {
    const lt = Number(message.localType || 0)
    if (lt === 47) return 'sticker'
    if (lt === 49) {
      if (message.emojiCdnUrl) return 'sticker'
      // 引用回复在微信里是 49 + xmlType=57，必须在这里识别。
      // 49 分支是独立 return，不识别就会落到下面的 other，永远走不到 quotedContent 兜底。
      const kind = this.resolveType49Kind(message)
      if (kind === 'quote') return 'quote'
      if (kind === 'forward') return 'forward'
      if (kind === 'file') return 'file'
      if (kind === 'link') return 'link'
      return 'other'
    }
    if (lt === 1) return this.isReplyMessage(message) ? 'quote' : 'text'
    if (lt === 3) return 'image'
    if (lt === 34) return 'voice'
    if (lt === 43) return 'video'
    if (lt === 42) return 'card'
    if (lt === 48) return 'location'
    if (lt === 50) return 'call'
    if (lt === 10000 || lt === 10002) return 'system'
    if (Number(message.quotedContent || message.quotedSvrid)) return 'quote'
    return 'other'
  }

  /** 引用回复判定：本服务没有 quoteInfo 通道，直接用 parse 层已解析出的引用载荷 */
  private isReplyMessage(message: Message): boolean {
    return Boolean(String(message.quotedContent || '').trim() || String(message.quotedSvrid || '').trim())
  }

  /** 49 复合消息粗分类，仅用于 messageType；详细解析仍走内容渲染链路 */
  private resolveType49Kind(message: Message): 'forward' | 'file' | 'link' | 'quote' | 'other' {
    if (message.forwardItems && message.forwardItems.length > 0) return 'forward'
    const xml = String(message.rawContent || '')
    const subtype = /<type>\s*(\d+)\s*<\/type>/.exec(xml)
    const t = subtype ? subtype[1] : ''
    // 57 = 引用消息（与 httpService.mapType49 的 case '57' 对齐）
    if (t === '57') return 'quote'
    if (t === '19') return 'forward'
    if (t === '6') return 'file'
    if (t === '5' || t === '49' || t === '33' || t === '36') return 'link'
    if (message.linkUrl || message.linkTitle) return 'link'
    if (message.fileName) return 'file'
    return 'other'
  }

  private getMessageDisplayContent(message: Message): string | null {
    const normalizeTextContent = (value: string | null | undefined): string | null => {
      const text = String(value || '')
      if (!text) return null
      return text.replace(/^[\s]*([a-zA-Z0-9_@-]+):(?!\/\/)(?:\s*(?:\r?\n|<br\s*\/?>)\s*|\s*)/i, '').trim()
    }

    const cleanOfficialPrefix = (value: string | null): string | null => {
      if (!value) return value
      return value.replace(/^\s*\[视频号\]\s*/u, '').trim() || value
    }
    const lt = Number(message.localType || 0)
    switch (true) {
      case lt === 1:
        return cleanOfficialPrefix(normalizeTextContent(message.parsedContent || message.rawContent))
      case lt === 3:
        return '[图片]'
      case lt === 34:
        return '[语音]'
      case lt === 43:
        return '[视频]'
      case lt === 47:
        return '[表情]'
      case lt === 42:
        return cleanOfficialPrefix(message.cardNickname || '[名片]')
      case lt === 48:
        return '[位置]'
      case (lt & 0xFF) === 49: {
        if (message.emojiCdnUrl) return '[表情]'
        const base = cleanOfficialPrefix(message.linkTitle || message.fileName || '[消息]')
        const linkUrl = String(message.linkUrl || '').trim()
        // 卡片分享附带 URL（第二行纯链接），供下游（AstrBot 插件）按 URL 解析
        return linkUrl ? `${base}\n${linkUrl}` : base
      }
      default:
        return cleanOfficialPrefix(normalizeTextContent(message.parsedContent || message.rawContent) || null)
    }
  }

  private matchCommand(content: string) {
    const cfg = this.configService.get('flowbotCommand') as any
    if (!cfg || !cfg.enabled || !cfg.prefix) return null
    const text = String(content || '').trim()
    if (text === cfg.prefix) return cfg
    if (!text.startsWith(cfg.prefix)) return null
    const nextChar = text.charAt(cfg.prefix.length)
    if (nextChar !== '' && !/\s/.test(nextChar)) return null
    return cfg
  }

  private async renderStatusMessage(template: string): Promise<string> {
    let version = 'unknown'
    try {
      const buf = await fs.readFile('/opt/weflow/VERSION', 'utf8')
      version = String(buf).trim() || version
    } catch { }

    let uptimeStr = '-'
    try {
      const uptimeSec = Math.floor(process.uptime())
      const days = Math.floor(uptimeSec / 86400)
      const hours = Math.floor((uptimeSec % 86400) / 3600)
      const mins = Math.floor((uptimeSec % 3600) / 60)
      if (days > 0) uptimeStr = `${days}天 ${hours}h ${mins}m`
      else if (hours > 0) uptimeStr = `${hours}h ${mins}m`
      else uptimeStr = `${mins}m`
    } catch { }

    const platform = process.platform
    const nodeVersion = process.version
    const electronVersion = process.versions?.electron || '-'

    let weflowVersion = 'unknown'
    try {
      const { app } = require('electron')
      weflowVersion = app.getVersion()
    } catch { }

    return String(template)
      .replace(/\{version\}/g, version)
      .replace(/\{platform\}/g, platform)
      .replace(/\{uptime\}/g, uptimeStr)
      .replace(/\{nodeVersion\}/g, nodeVersion)
      .replace(/\{electronVersion\}/g, electronVersion)
      .replace(/\{weflowVersion\}/g, weflowVersion)
  }

  private async resolveGroupSourceName(chatroomId: string, message: Message, session: ChatSession): Promise<string> {
    const senderUsername = String(message.senderUsername || '').trim()
    if (!senderUsername) {
      return session.lastSenderDisplayName || '未知发送者'
    }

    const groupNicknames = await this.getGroupNicknames(chatroomId)
    const senderKey = senderUsername.toLowerCase()
    const nickname = groupNicknames[senderKey]

    if (nickname) {
      return nickname
    }

    const contactInfo = await chatService.getContactAvatar(senderUsername)
    return contactInfo?.displayName || senderUsername
  }

  private async resolveGroupSourceCard(chatroomId: string, message: Message): Promise<string | undefined> {
    const senderUsername = String(message.senderUsername || '').trim()
    if (!senderUsername) return undefined

    const groupNicknames = await this.getGroupNicknames(chatroomId)
    const senderKey = senderUsername.toLowerCase()
    return groupNicknames[senderKey] || undefined
  }

  private async getGroupNicknames(chatroomId: string): Promise<Record<string, string>> {
    const cacheKey = String(chatroomId || '').trim()
    if (!cacheKey) return {}

    const cached = this.groupNicknameCache.get(cacheKey)
    if (cached && Date.now() - cached.updatedAt < this.groupNicknameCacheTtlMs) {
      return cached.nicknames
    }

    const result = await wcdbService.getGroupNicknames(cacheKey)
    const nicknames = result.success && result.nicknames
      ? this.sanitizeGroupNicknames(result.nicknames)
      : {}
    this.groupNicknameCache.set(cacheKey, { nicknames, updatedAt: Date.now() })
    return nicknames
  }

  private sanitizeGroupNicknames(nicknames: Record<string, string>): Record<string, string> {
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

    const trusted: Record<string, string> = {}
    for (const [memberId, nicknameSet] of buckets.entries()) {
      if (nicknameSet.size !== 1) continue
      trusted[memberId] = Array.from(nicknameSet)[0]
    }
    return trusted
  }

  private isRecentMessage(messageKey: string): boolean {
    this.pruneRecentMessageKeys()
    const timestamp = this.recentMessageKeys.get(messageKey)
    return typeof timestamp === 'number' && Date.now() - timestamp < this.recentMessageTtlMs
  }

  private rememberMessageKey(messageKey: string): void {
    this.recentMessageKeys.set(messageKey, Date.now())
    this.pruneRecentMessageKeys()
  }

  private isSeenMessage(messageKey: string): boolean {
    this.pruneSeenMessageKeys()
    const timestamp = this.seenMessageKeys.get(messageKey)
    return typeof timestamp === 'number' && Date.now() - timestamp < this.recentMessageTtlMs
  }

  private rememberSeenMessageKey(messageKey: string): void {
    this.seenMessageKeys.set(messageKey, Date.now())
    this.pruneSeenMessageKeys()
  }

  private pruneRecentMessageKeys(): void {
    const now = Date.now()
    for (const [key, timestamp] of this.recentMessageKeys.entries()) {
      if (now - timestamp > this.recentMessageTtlMs) {
        this.recentMessageKeys.delete(key)
      }
    }
  }

  private pruneSeenMessageKeys(): void {
    const now = Date.now()
    for (const [key, timestamp] of this.seenMessageKeys.entries()) {
      if (now - timestamp > this.recentMessageTtlMs) {
        this.seenMessageKeys.delete(key)
      }
    }
  }

}

export const messagePushService = new MessagePushService()
