export const maxMediaBytes = 50 * 1024 * 1024
export const maxPdfPages = 100
export const maxChatPayloadBytes = 2 * 1024 * 1024
export const conversionFormats = ['text', 'fragment', 'standalone']
export const mediaExtensions = '.png,.jpg,.jpeg,.webp,.gif,.pdf'
export function acceptsMediaFile(name) {
  return /\.(?:png|jpe?g|webp|gif|pdf)$/i.test(name)
}
