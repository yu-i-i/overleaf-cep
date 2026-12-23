import createEncryptor from '../../../git-sync/common/app/src/AccessTokenEncryptorHelper.mjs'

// Use the existing provider-aware token cipher, with shared settings as fallback.
const encryptor = createEncryptor('llm')

export async function encryptSecret(plain) {
  if (!plain) return plain
  return encryptor.encryptJson({ apiKey: plain })
}

export async function decryptSecret(stored) {
  if (!stored) return stored
  const value = await encryptor.decryptToJson(stored)
  if (typeof value?.apiKey !== 'string' || !value.apiKey) throw new Error('Invalid encrypted LLM credential')
  return value.apiKey
}
