export type EncryptionContext = {
  privateKey: CryptoKey
  publicKeyJwk: JsonWebKey
}

export type EncryptedMessagePayload = {
  v: 1
  iv: string
  ciphertext: string
  key_id: string
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(value: string) {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function canonicalPublicKey(jwk: JsonWebKey) {
  if (!jwk.x || !jwk.y) throw new Error('Invalid ECDH public key')
  return `${jwk.x}.${jwk.y}`
}

export async function createEncryptionContext(): Promise<EncryptionContext> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey'],
  )) as CryptoKeyPair
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
  return { privateKey: keyPair.privateKey, publicKeyJwk }
}

export async function deriveRoomKey(context: EncryptionContext, peerPublicKeyJwk: JsonWebKey) {
  const peerPublicKey = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const key = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPublicKey },
    context.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )

  const fingerprintInput = [canonicalPublicKey(context.publicKeyJwk), canonicalPublicKey(peerPublicKeyJwk)]
    .sort()
    .join(':')
  const fingerprint = await crypto.subtle.digest('SHA-256', textEncoder.encode(fingerprintInput))
  const keyId = bytesToHex(new Uint8Array(fingerprint)).slice(0, 24)
  return { key, keyId }
}

export async function encryptBytes(
  key: CryptoKey,
  keyId: string,
  bytes: ArrayBuffer,
): Promise<EncryptedMessagePayload> {
  const ivBytes = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ivBytes }, key, bytes)
  return {
    v: 1,
    iv: bytesToBase64(ivBytes),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    key_id: keyId,
  }
}

export async function decryptBytes(key: CryptoKey, payload: EncryptedMessagePayload) {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(payload.iv) },
    key,
    base64ToBytes(payload.ciphertext),
  )
}

export async function encryptText(key: CryptoKey, keyId: string, text: string): Promise<EncryptedMessagePayload> {
  return encryptBytes(key, keyId, textEncoder.encode(text).buffer as ArrayBuffer)
}

export async function decryptText(key: CryptoKey, payload: EncryptedMessagePayload) {
  return textDecoder.decode(await decryptBytes(key, payload))
}
