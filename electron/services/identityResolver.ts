import { existsSync } from 'fs'
import { join } from 'path'
import { wcdbService } from './wcdbService'

export type IdentityResolutionSource = 'identity_db' | 'wcdb' | 'literal'
export type IdentityMatchBy = 'real_wxid' | 'custom_wxid' | 'display_name' | 'literal'

export interface IdentityRecord {
  realWxid: string
  customWxid?: string
  displayName?: string
  nickname?: string
  type?: string
  numericId?: number
  avatarUrl?: string
}

export interface ResolvedSessionTarget {
  input: string
  sessionId: string
  searchName: string
  displayName: string
  customWxid?: string
  isGroup: boolean
  matchedBy: IdentityMatchBy
  source: IdentityResolutionSource
}

export interface ResolvedNumericIdentity {
  wxid: string
  displayName: string
  searchName: string
  customWxid?: string
  isGroup: boolean
}

interface IdentityLookupResult {
  record: IdentityRecord
  matchedBy: Exclude<IdentityMatchBy, 'literal'>
  source: Exclude<IdentityResolutionSource, 'literal'>
}

const SESSION_COLUMNS = 'real_wxid, custom_wxid, display_name, nickname, type, numeric_id, avatar_url'
const WCDB_CONTACTS_TTL_MS = 60 * 1000

// 不是“老号自定义 wxid”的系统/特殊账号（filehelper、weixin 等）
const SYSTEM_ACCOUNT_IDS = new Set([
  'filehelper', 'weixin', 'qqmail', 'fmessage', 'medianote',
  'floatbottle', 'newsapp', 'brandsessionholder',
  'brandservicesessionholder', 'notifymessage',
  'opencustomerservicemsg', 'notification_messages',
  'userexperience_alarm', 'helper_folders', 'placeholder_foldergroup',
  '@helper_folders', '@placeholder_foldergroup', 'mphelper', 'qmessage'
])

export function isLegacyCustomUsername(value: any): boolean {
  const id = trimText(value)
  if (!id) return false
  if (id.endsWith('@chatroom')) return false
  if (/^(wxid_|gh_|weixin)/i.test(id)) return false
  if (/^service_/i.test(id)) return false
  if (SYSTEM_ACCOUNT_IDS.has(id.toLowerCase())) return false
  return /^[A-Za-z][A-Za-z0-9_-]{4,29}$/.test(id)
}

function trimText(value: any): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isGroupRecord(record: IdentityRecord): boolean {
  return record.type === 'group' || /@chatroom$/i.test(record.realWxid)
}

function normalizeIdentityRow(row: any): IdentityRecord | null {
  if (!row) return null
  const realWxid = trimText(row.real_wxid ?? row.realWxid)
  if (!realWxid) return null
  const explicitCustom = trimText(row.custom_wxid ?? row.customWxid ?? row.alias)
  const customWxid = explicitCustom || (isLegacyCustomUsername(realWxid) ? realWxid : '')
  const displayName = trimText(row.display_name ?? row.displayName)
  const nickname = trimText(row.nickname ?? row.nick_name ?? row.nickName)
  const type = trimText(row.type)
  const numericRaw = row.numeric_id ?? row.numericId
  const numericId = numericRaw != null && Number.isFinite(Number(numericRaw)) ? Number(numericRaw) : undefined
  const avatarUrl = trimText(row.avatar_url ?? row.avatarUrl)
  return {
    realWxid,
    customWxid: customWxid || undefined,
    displayName: displayName || undefined,
    nickname: nickname || undefined,
    type: type || undefined,
    numericId,
    avatarUrl: avatarUrl || undefined
  }
}

function compactRowToRecord(row: any): IdentityRecord | null {
  if (!row) return null
  const realWxid = trimText(row.username || row.user_name || row.userName)
  if (!realWxid) return null
  const alias = trimText(row.alias || row.Alias)
  const legacyCustom = !alias && isLegacyCustomUsername(realWxid) ? realWxid : ''
  const remark = trimText(row.remark || row.Remark)
  const nickname = trimText(row.nick_name || row.nickName || row.nickname || row.NickName)
  const displayName = remark || nickname || alias || realWxid
  return {
    realWxid,
    customWxid: alias || legacyCustom || undefined,
    displayName,
    nickname: nickname || undefined,
    type: /@chatroom$/i.test(realWxid) ? 'group' : undefined
  }
}

class IdentityResolver {
  private identityDb: any = null
  private identityDbPath = ''
  private wcdbContactsCache: { loadedAt: number; rows: IdentityRecord[] } | null = null

  private resolveIdentityDbPath(): string {
    if (this.identityDbPath) return this.identityDbPath
    const configDir = process.env.WEFLOW_CONFIG_DIR || (process.env.WEFLOW_DOCKER ? '/opt/weflow/data' : '')
    this.identityDbPath = configDir ? join(configDir, 'identity.db') : ''
    return this.identityDbPath
  }

  private openIdentityDb(): any | null {
    if (this.identityDb) return this.identityDb
    const dbPath = this.resolveIdentityDbPath()
    if (!dbPath || !existsSync(dbPath)) return null
    try {
      const { DatabaseSync } = require('node:sqlite')
      this.identityDb = new DatabaseSync(dbPath, { readOnly: true })
      this.identityDb.exec('PRAGMA busy_timeout = 5000')
      return this.identityDb
    } catch {
      this.identityDb = null
      return null
    }
  }

  private resetIdentityDb(): void {
    try { this.identityDb?.close?.() } catch {}
    this.identityDb = null
  }

  private queryIdentityDb(sql: string, params: any[] = []): any[] {
    const db = this.openIdentityDb()
    if (!db) return []
    try {
      return db.prepare(sql).all(...params) as any[]
    } catch {
      this.resetIdentityDb()
      return []
    }
  }

  private lookupIdentityDb(input: string): IdentityLookupResult | null {
    const byReal = this.queryIdentityDb(
      `SELECT ${SESSION_COLUMNS} FROM contacts WHERE real_wxid = ? LIMIT 1`,
      [input]
    )
    if (byReal.length > 0) {
      const record = normalizeIdentityRow(byReal[0])
      if (record) return { record, matchedBy: 'real_wxid', source: 'identity_db' }
    }

    const byAlias = this.queryIdentityDb(
      `SELECT ${SESSION_COLUMNS} FROM contacts WHERE custom_wxid IS NOT NULL AND custom_wxid = ? COLLATE NOCASE LIMIT 1`,
      [input]
    )
    if (byAlias.length > 0) {
      const record = normalizeIdentityRow(byAlias[0])
      if (record) return { record, matchedBy: 'custom_wxid', source: 'identity_db' }
    }

    const byName = this.queryIdentityDb(
      `SELECT ${SESSION_COLUMNS} FROM contacts WHERE display_name = ? COLLATE NOCASE OR nickname = ? COLLATE NOCASE LIMIT 3`,
      [input, input]
    )
    if (byName.length === 1) {
      const record = normalizeIdentityRow(byName[0])
      if (record) return { record, matchedBy: 'display_name', source: 'identity_db' }
    }

    return null
  }

  private async fetchWcdbContacts(usernames?: string[]): Promise<IdentityRecord[] | null> {
    try {
      const result = await wcdbService.getContactsCompact(usernames || [])
      if (!result.success || !Array.isArray(result.contacts)) return null
      const records: IdentityRecord[] = []
      for (const row of result.contacts) {
        const record = compactRowToRecord(row)
        if (record) records.push(record)
      }
      return records
    } catch {
      return null
    }
  }

  private async getAllWcdbContacts(): Promise<IdentityRecord[]> {
    const now = Date.now()
    if (this.wcdbContactsCache && now - this.wcdbContactsCache.loadedAt < WCDB_CONTACTS_TTL_MS) {
      return this.wcdbContactsCache.rows
    }
    const rows = await this.fetchWcdbContacts()
    if (!rows || rows.length === 0) return []
    this.wcdbContactsCache = { loadedAt: now, rows }
    return rows
  }

  private async lookupWcdb(input: string): Promise<IdentityLookupResult | null> {
    const directRows = await this.fetchWcdbContacts([input])
    const direct = directRows?.find((row) => row.realWxid === input)
    if (direct) {
      return { record: direct, matchedBy: 'real_wxid', source: 'wcdb' }
    }

    const rows = await this.getAllWcdbContacts()
    if (rows.length === 0) return null
    const lowered = input.toLowerCase()

    const byReal = rows.filter((row) => row.realWxid.toLowerCase() === lowered)
    if (byReal.length === 1) {
      return { record: byReal[0], matchedBy: 'real_wxid', source: 'wcdb' }
    }

    const byAlias = rows.filter((row) => row.customWxid && row.customWxid.toLowerCase() === lowered)
    if (byAlias.length === 1) {
      return { record: byAlias[0], matchedBy: 'custom_wxid', source: 'wcdb' }
    }

    const byName = rows.filter((row) => (
      (row.displayName && row.displayName.toLowerCase() === lowered) ||
      (row.nickname && row.nickname.toLowerCase() === lowered)
    ))
    if (byName.length === 1) {
      return { record: byName[0], matchedBy: 'display_name', source: 'wcdb' }
    }

    return null
  }

  private buildSessionTarget(
    input: string,
    record: IdentityRecord,
    matchedBy: Exclude<IdentityMatchBy, 'literal'>,
    source: Exclude<IdentityResolutionSource, 'literal'>
  ): ResolvedSessionTarget {
    const isGroup = isGroupRecord(record)
    const displayName = record.displayName || record.nickname || record.realWxid
    const displayFallback = displayName && displayName !== record.realWxid ? displayName : ''
    const legacyCustom = isLegacyCustomUsername(record.realWxid) ? record.realWxid : ''
    const searchName = isGroup
      ? (displayFallback || record.realWxid)
      : (record.customWxid || legacyCustom || displayFallback || record.nickname || record.realWxid)
    return {
      input,
      sessionId: record.realWxid,
      searchName,
      displayName,
      customWxid: record.customWxid,
      isGroup,
      matchedBy,
      source
    }
  }

  async resolveSession(rawInput: string): Promise<ResolvedSessionTarget> {
    const input = String(rawInput || '').trim()
    if (!input) {
      return {
        input: '',
        sessionId: '',
        searchName: '',
        displayName: '',
        isGroup: false,
        matchedBy: 'literal',
        source: 'literal'
      }
    }

    let found = this.lookupIdentityDb(input)
    if (!found) {
      found = await this.lookupWcdb(input)
    }
    if (found) {
      return this.buildSessionTarget(input, found.record, found.matchedBy, found.source)
    }

    const isGroup = /@chatroom$/i.test(input)
    return {
      input,
      sessionId: input,
      searchName: input,
      displayName: input,
      isGroup,
      matchedBy: 'literal',
      source: 'literal'
    }
  }

  resolveByNumericSync(numericId: number | string): ResolvedNumericIdentity | null {
    const id = typeof numericId === 'string' ? parseInt(numericId, 10) : numericId
    if (!Number.isFinite(id)) return null
    const rows = this.queryIdentityDb(
      `SELECT ${SESSION_COLUMNS} FROM contacts WHERE numeric_id = ? LIMIT 2`,
      [Number(id)]
    )
    if (rows.length !== 1) return null
    const record = normalizeIdentityRow(rows[0])
    if (!record) return null
    const target = this.buildSessionTarget(record.realWxid, record, 'real_wxid', 'identity_db')
    return {
      wxid: record.realWxid,
      displayName: target.displayName,
      searchName: target.searchName,
      customWxid: record.customWxid,
      isGroup: target.isGroup
    }
  }

  resolveByRealWxidSync(realWxid: string): IdentityRecord | null {
    const id = String(realWxid || '').trim()
    if (!id) return null
    const rows = this.queryIdentityDb(
      `SELECT ${SESSION_COLUMNS} FROM contacts WHERE real_wxid = ? LIMIT 1`,
      [id]
    )
    if (rows.length === 0) return null
    return normalizeIdentityRow(rows[0])
  }

  resolveAliasByWxidSync(realWxid: string): string {
    const id = trimText(realWxid)
    if (!id) return ''

    const contactRows = this.queryIdentityDb(
      'SELECT * FROM contacts WHERE real_wxid = ? LIMIT 1',
      [id]
    )
    if (contactRows.length > 0) {
      const alias = trimText(contactRows[0]?.alias) || trimText(contactRows[0]?.custom_wxid)
      if (alias) return alias
    }

    const groupRows = this.queryIdentityDb(
      'SELECT * FROM group_nicknames WHERE lower(member_wxid) = lower(?) ORDER BY updated_at DESC LIMIT 20',
      [id]
    )
    for (const row of groupRows) {
      const alias = trimText(row?.alias)
      if (alias) return alias
    }

    return ''
  }
}

export const identityResolver = new IdentityResolver()
