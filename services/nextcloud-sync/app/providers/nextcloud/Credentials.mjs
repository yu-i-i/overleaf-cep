import { readFile } from 'node:fs/promises'
import AccessTokenEncryptor from '@overleaf/access-token-encryptor'

let encryptor

export async function decryptCredentials(encrypted) {
  if (!encryptor) {
    // Web creates the key when the first account is linked. A worker only reads it.
    const env = process.env
    const password =
      env.NEXTCLOUD_TOKEN_CIPHER_PASSWORD || env.TOKEN_CIPHER_PASSWORD
    const label =
      env.NEXTCLOUD_TOKEN_CIPHER_LABEL || env.TOKEN_CIPHER_LABEL || 'OL_CEP-v3'
    const file =
      env.NEXTCLOUD_TOKEN_CIPHER_FILE ||
      env.TOKEN_CIPHER_FILE ||
      '/var/lib/overleaf/data/.token-cipher.json'
    const config = password
      ? { cipherLabel: label, cipherPasswords: { [label]: password } }
      : JSON.parse(await readFile(file, 'utf8'))
    encryptor = new AccessTokenEncryptor(config)
  }
  return encryptor.promises.decryptToJson(encrypted)
}
