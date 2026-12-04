export const EMOJI_ASSET_SCHEME = 'weflow-emoji'

/**
 * 把 wechat-emojis 返回的 'assets/face/微笑.png' 转成自定义协议 URL。
 * 打包后的 asar 无法读取非 ASCII 文件名，交给主进程从 resources/emoji-assets 读取。
 */
export function getEmojiAssetUrl(relativePath: string): string {
  const relative = relativePath.replace(/^assets[\\/]/, '').replace(/\\/g, '/')
  return `${EMOJI_ASSET_SCHEME}://asset/${encodeURI(relative)}`
}
