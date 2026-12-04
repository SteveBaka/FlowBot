import { protocol } from 'electron'
import { join, normalize, sep, extname } from 'path'
import { existsSync } from 'fs'
import { readFile } from 'fs/promises'

export const EMOJI_ASSET_SCHEME = 'weflow-emoji'

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg'
}

function resolveEmojiAssetRoot(): string | null {
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'emoji-assets') : '',
    join(__dirname, '..', 'public', 'assets')
  ].filter(Boolean)

  // app.asar 内的非 ASCII 文件名在 Electron 42 下读不出来，必须用真实目录
  return candidates.find((candidate) => existsSync(candidate) && !candidate.includes(`app.asar${sep}`)) || null
}

export function registerEmojiAssetScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: EMOJI_ASSET_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ])
}

export function registerEmojiAssetProtocol(): void {
  protocol.handle(EMOJI_ASSET_SCHEME, async (request) => {
    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    const root = resolveEmojiAssetRoot()
    if (!root) {
      return new Response('Not Found', { status: 404 })
    }

    let relative: string
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'asset') {
        return new Response('Not Found', { status: 404 })
      }
      relative = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    const normalized = normalize(relative)
    const extension = extname(normalized).toLowerCase()
    const mime = MIME_TYPES[extension]
    if (!mime) {
      return new Response('Not Found', { status: 404 })
    }

    const rootPrefix = root.endsWith(sep) ? root : root + sep
    const target = join(root, normalized)
    if (!target.startsWith(rootPrefix) || !existsSync(target)) {
      return new Response('Not Found', { status: 404 })
    }

    try {
      const data = await readFile(target)
      return new Response(data, {
        headers: {
          'content-type': mime,
          'cache-control': 'public, max-age=86400'
        }
      })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
  })
}
