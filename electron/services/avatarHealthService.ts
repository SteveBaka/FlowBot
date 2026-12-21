import crypto from 'crypto'

export interface AvatarMemberInput {
  username: string
  avatarUrl?: string
}

export type AvatarUrlState = 'ok' | 'default' | 'failed' | 'invalid'
export type HeadImageLoader = (usernames: string[]) => Promise<Record<string, string>>

const WECHAT_AVATAR_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) WindowsWechat(0x63090719) XWEB/8351',
  Referer: 'https://servicewechat.com/',
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9'
}

// 微信 CDN 对失效/默认头像 token 统一返回 120x120 PNG（5093 字节）
const WECHAT_DEFAULT_AVATAR_MD5 = 'fee9458c29cdccf10af7ec01155dc7f0'
const WECHAT_DEFAULT_AVATAR_SIZE = 5093
const AVATAR_FETCH_TIMEOUT_MS = 2500
const AVATAR_MAX_BYTES = 2 * 1024 * 1024
const AVATAR_URL_CLASSIFY_BUDGET_MS = 3000
const AVATAR_URL_OK_TTL_MS = 6 * 60 * 60 * 1000
const AVATAR_URL_FAILED_TTL_MS = 10 * 60 * 1000
const AVATAR_URL_CACHE_MAX_ENTRIES = 2000
const AVATAR_URL_FETCH_CONCURRENCY = 8

const urlStateCache = new Map<string, { state: AvatarUrlState; expiresAt: number }>()
const urlStateInflight = new Map<string, Promise<AvatarUrlState>>()

function pruneUrlStateCache(): void {
  if (urlStateCache.size <= AVATAR_URL_CACHE_MAX_ENTRIES) return
  const now = Date.now()
  for (const [key, value] of urlStateCache) {
    if (value.expiresAt <= now) urlStateCache.delete(key)
  }
  while (urlStateCache.size > AVATAR_URL_CACHE_MAX_ENTRIES) {
    const first = urlStateCache.keys().next()
    if (first.done) break
    urlStateCache.delete(first.value)
  }
}

export function isImageBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 2) return false
  if (buf[0] === 0x89 && buf[1] === 0x50) return true
  if (buf[0] === 0xff && buf[1] === 0xd8) return true
  if (buf[0] === 0x47 && buf[1] === 0x49) return true
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true
  return false
}

export function detectImageMime(buf: Buffer): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif'
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return 'image/webp'
  return 'image/jpeg'
}

export function isWeChatDefaultAvatarBuffer(buf: Buffer): boolean {
  if (!buf || buf.length !== WECHAT_DEFAULT_AVATAR_SIZE) return false
  return crypto.createHash('md5').update(buf).digest('hex') === WECHAT_DEFAULT_AVATAR_MD5
}

async function fetchAvatarBuffer(url: string): Promise<Buffer | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AVATAR_FETCH_TIMEOUT_MS)
  try {
    const resp = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: WECHAT_AVATAR_HEADERS
    })
    if (!resp.ok) return null
    const contentLength = Number(resp.headers.get('content-length') || 0)
    if (Number.isFinite(contentLength) && contentLength > AVATAR_MAX_BYTES) return null
    const arr = await resp.arrayBuffer()
    if (!arr || arr.byteLength === 0 || arr.byteLength > AVATAR_MAX_BYTES) return null
    const buf = Buffer.from(arr)
    return isImageBuffer(buf) ? buf : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function classifyAvatarUrl(rawUrl: string): Promise<AvatarUrlState> {
  const url = String(rawUrl || '').trim()
  if (!/^https?:\/\//i.test(url)) return 'invalid'

  const now = Date.now()
  const cached = urlStateCache.get(url)
  if (cached && cached.expiresAt > now) return cached.state

  const pending = urlStateInflight.get(url)
  if (pending) return pending

  const task = (async (): Promise<AvatarUrlState> => {
    const buf = await fetchAvatarBuffer(url)
    let state: AvatarUrlState
    let ttl = AVATAR_URL_OK_TTL_MS
    if (!buf) {
      state = 'failed'
      ttl = AVATAR_URL_FAILED_TTL_MS
    } else if (isWeChatDefaultAvatarBuffer(buf)) {
      state = 'default'
    } else {
      state = 'ok'
    }
    urlStateCache.set(url, { state, expiresAt: Date.now() + ttl })
    pruneUrlStateCache()
    return state
  })().finally(() => {
    urlStateInflight.delete(url)
  })

  urlStateInflight.set(url, task)
  return task
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index])
    }
  }
  const workerCount = Math.min(Math.max(limit, 1), items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

async function waitWithinBudget(promise: Promise<unknown>, budgetMs: number): Promise<void> {
  let timer: NodeJS.Timeout | null = null
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function resolveGroupMemberAvatarUrls(
  members: AvatarMemberInput[],
  loadHeadImages: HeadImageLoader
): Promise<Map<string, string>> {
  const normalized = (members || []).map((member) => ({
    username: String(member?.username || '').trim(),
    url: String(member?.avatarUrl || '').trim()
  }))

  const uniqueUrls = Array.from(new Set(
    normalized
      .map((member) => member.url)
      .filter((url) => /^https?:\/\//i.test(url))
  ))

  const urlStates = new Map<string, AvatarUrlState>()
  if (uniqueUrls.length > 0) {
    const classification = mapWithConcurrency(
      uniqueUrls,
      AVATAR_URL_FETCH_CONCURRENCY,
      async (url) => {
        const state = await classifyAvatarUrl(url)
        urlStates.set(url, state)
        return state
      }
    )
    void classification.catch(() => {})
    await waitWithinBudget(classification, AVATAR_URL_CLASSIFY_BUDGET_MS)
  }

  const localUsernames = Array.from(new Set(
    normalized
      .filter((member) => {
        if (!member.username) return false
        if (!member.url) return true
        if (!/^https?:\/\//i.test(member.url)) return true
        const state = urlStates.get(member.url)
        return state === 'default' || state === 'failed'
      })
      .map((member) => member.username)
  ))

  let headImageMap: Record<string, string> = {}
  if (localUsernames.length > 0) {
    try {
      headImageMap = (await loadHeadImages(localUsernames)) || {}
    } catch {
      headImageMap = {}
    }
  }

  const localDataUrlCache = new Map<string, string>()
  const getLocalDataUrl = (username: string): string => {
    if (localDataUrlCache.has(username)) return localDataUrlCache.get(username) || ''
    let dataUrl = ''
    const hex = String(headImageMap[username] || '').trim()
    if (hex) {
      try {
        const buf = Buffer.from(hex, 'hex')
        if (buf.length > 0 && buf.length <= AVATAR_MAX_BYTES && isImageBuffer(buf) && !isWeChatDefaultAvatarBuffer(buf)) {
          dataUrl = `data:${detectImageMime(buf)};base64,${buf.toString('base64')}`
        }
      } catch {
        dataUrl = ''
      }
    }
    localDataUrlCache.set(username, dataUrl)
    return dataUrl
  }

  const output = new Map<string, string>()
  for (const { username, url } of normalized) {
    if (!username) continue
    const localUrl = getLocalDataUrl(username)
    if (!url) {
      output.set(username, localUrl)
      continue
    }
    if (!/^https?:\/\//i.test(url)) {
      output.set(username, localUrl || url)
      continue
    }
    const state = urlStates.get(url)
    if (state === 'default') {
      output.set(username, localUrl)
    } else if (state === 'failed') {
      output.set(username, localUrl || url)
    } else {
      output.set(username, url)
    }
  }
  return output
}
