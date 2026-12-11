import { createClient } from '@supabase/supabase-js'
import { createEncryptionContext, decryptBytes, decryptText, deriveRoomKey, encryptBytes, encryptText } from '../src/crypto'

const url = process.env.VITE_SUPABASE_URL
const anonKey = process.env.VITE_SUPABASE_ANON_KEY

if (!url || !anonKey) {
  throw new Error('Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY')
}

function client() {
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 20 } },
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, label, timeoutMs = 10000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await check()
    if (value) return value
    await sleep(200)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function signIn(supabase, label) {
  const { data, error } = await supabase.auth.signInAnonymously()
  if (error) throw new Error(`${label} anonymous sign-in failed: ${error.message}`)
  if (!data.user) throw new Error(`${label} anonymous sign-in returned no user`)
  return data.user.id
}

async function matchOnce(supabase, label) {
  const { data, error } = await supabase.rpc('matchmake')
  if (error) throw new Error(`${label} matchmake failed: ${error.message}`)
  return data
}

async function waitForMatch(supabase, label) {
  return waitFor(
    async () => {
      const data = await matchOnce(supabase, label)
      return data?.state === 'matched' && data.room_id ? data : null
    },
    `${label} match`,
  )
}

function subscribe(channel, label) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label} channel subscribe timed out`)), 10000)
    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timeout)
        resolve()
      }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timeout)
        reject(new Error(`${label} channel failed with ${status}`))
      }
    })
  })
}

function nextBroadcast(channel, event, label) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 10000)
    channel.on('broadcast', { event }, ({ payload }) => {
      clearTimeout(timeout)
      resolve(payload)
    })
  })
}

const a = client()
const b = client()

try {
  const [idA, idB] = await Promise.all([signIn(a, 'client A'), signIn(b, 'client B')])
  console.log('anonymous auth: ok')

  const participantNotifications: Array<{ status?: string; room_id?: string | null }> = []
  const participantChannel = a
    .channel(`test:participant:${idA}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'participants', filter: `id=eq.${idA}` },
      (payload) => {
        const row = payload.new
        if (row?.status === 'matched' && row.room_id) participantNotifications.push(row)
      },
    )
  await subscribe(participantChannel, 'participant')
  await sleep(500)

  let firstMatch
  let second
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await matchOnce(a, 'client A')
    await matchOnce(b, 'client B')
    firstMatch = await matchOnce(a, 'client A refresh')
    second = await matchOnce(b, 'client B refresh')
    if (
      firstMatch?.state === 'matched' &&
      second?.state === 'matched' &&
      firstMatch.room_id &&
      firstMatch.room_id === second.room_id
    ) {
      break
    }
    if (firstMatch?.state === 'matched' && firstMatch.room_id) await a.rpc('end_room', { p_room_id: firstMatch.room_id })
    if (second?.state === 'matched' && second.room_id) await b.rpc('end_room', { p_room_id: second.room_id })
    await sleep(300)
  }

  if (
    firstMatch?.state !== 'matched' ||
    second?.state !== 'matched' ||
    !firstMatch.room_id ||
    firstMatch.room_id !== second.room_id
  ) {
    throw new Error(`clients did not share a room after clearing stale matches: ${firstMatch?.room_id} vs ${second?.room_id}`)
  }
  const roomId = second.room_id
  await waitFor(
    () => participantNotifications.some((row) => row.room_id === roomId),
    'postgres change notification for the controlled room',
  )
  console.log('transactional matchmaking and postgres changes: ok')

  const { data: ownRows, error: ownError } = await a
    .from('participants')
    .select('id,status,room_id')
    .eq('id', idA)
  if (ownError) throw new Error(`participant self-select failed: ${ownError.message}`)
  if (ownRows?.[0]?.room_id !== roomId) throw new Error('participant row was not updated to matched')

  const { data: foreignRows, error: foreignError } = await b
    .from('participants')
    .select('id')
    .eq('id', idA)
  if (foreignError) throw new Error(`participant foreign-select failed: ${foreignError.message}`)
  if (foreignRows && foreignRows.length > 0) throw new Error('RLS exposed another participant row')
  console.log('participant row-level security: ok')

  const topic = `random-talk:room:${roomId}`
  const channelA = a.channel(topic, { config: { broadcast: { self: false }, presence: { key: idA } } })
  const channelB = b.channel(topic, { config: { broadcast: { self: false }, presence: { key: idB } } })
  const encryptionA = await createEncryptionContext()
  const encryptionB = await createEncryptionContext()

  const aSawMessage = nextBroadcast(channelA, 'message', 'B-to-A message')
  const bSawMessage = nextBroadcast(channelB, 'message', 'A-to-B message')
  const aSawVoice = nextBroadcast(channelA, 'voice', 'B-to-A voice note')

  await Promise.all([subscribe(channelA, 'A'), subscribe(channelB, 'B')])
  await Promise.all([
    channelA.track({ joined_at: new Date().toISOString(), encryption_key: encryptionA.publicKeyJwk }),
    channelB.track({ joined_at: new Date().toISOString(), encryption_key: encryptionB.publicKeyJwk }),
  ])

  await waitFor(() => Object.keys(channelA.presenceState()).includes(idB), 'A seeing B presence')
  await waitFor(() => Object.keys(channelB.presenceState()).includes(idA), 'B seeing A presence')
  console.log('realtime presence: ok')

  const stateA = channelA.presenceState()
  const stateB = channelB.presenceState()
  const peerPublicKeyForA = stateA[idB]?.[0]?.encryption_key
  const peerPublicKeyForB = stateB[idA]?.[0]?.encryption_key
  if (!peerPublicKeyForA || !peerPublicKeyForB) throw new Error('presence did not carry both encryption public keys')

  const roomKeyA = await deriveRoomKey(encryptionA, peerPublicKeyForA)
  const roomKeyB = await deriveRoomKey(encryptionB, peerPublicKeyForB)
  if (roomKeyA.keyId !== roomKeyB.keyId) throw new Error('clients derived different encryption key IDs')
  console.log('ephemeral ECDH key exchange: ok')

  const encryptedForB = await encryptText(roomKeyA.key, roomKeyA.keyId, 'hello from A')
  await channelA.send({ type: 'broadcast', event: 'message', payload: { sender: idA, ...encryptedForB } })
  const bPayload = await bSawMessage
  if ('text' in bPayload) throw new Error('A-to-B payload exposed plaintext text')
  if (bPayload.key_id !== roomKeyA.keyId) throw new Error('A-to-B payload had the wrong encryption key ID')
  if ((await decryptText(roomKeyB.key, bPayload)) !== 'hello from A') throw new Error('B could not decrypt A message')

  const encryptedForA = await encryptText(roomKeyB.key, roomKeyB.keyId, 'hello from B')
  await channelB.send({ type: 'broadcast', event: 'message', payload: { sender: idB, ...encryptedForA } })
  const aPayload = await aSawMessage
  if ('text' in aPayload) throw new Error('B-to-A payload exposed plaintext text')
  if (aPayload.key_id !== roomKeyB.keyId) throw new Error('B-to-A payload had the wrong encryption key ID')
  if ((await decryptText(roomKeyA.key, aPayload)) !== 'hello from B') throw new Error('A could not decrypt B message')

  const voiceBytes = new TextEncoder().encode('fake compressed audio bytes').buffer as ArrayBuffer
  const encryptedVoiceForA = await encryptBytes(roomKeyB.key, roomKeyB.keyId, voiceBytes)
  await channelB.send({
    type: 'broadcast',
    event: 'voice',
    payload: {
      sender: idB,
      ...encryptedVoiceForA,
      mime_type: 'audio/webm;codecs=opus',
      duration_ms: 1200,
    },
  })
  const aVoicePayload = await aSawVoice
  if ('audio' in aVoicePayload || 'data' in aVoicePayload) throw new Error('voice payload exposed unencrypted audio')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(aVoicePayload.ciphertext)) throw new Error('voice ciphertext was not base64 encoded')
  const decryptedVoice = await decryptBytes(roomKeyA.key, aVoicePayload)
  if (new TextDecoder().decode(decryptedVoice) !== 'fake compressed audio bytes') throw new Error('A could not decrypt B voice note')
  if (aVoicePayload.mime_type !== 'audio/webm;codecs=opus') throw new Error('voice MIME type was not preserved')
  console.log('encrypted bidirectional text and voice broadcast messaging: ok')

  const { data: endData, error: endError } = await a.rpc('end_room', { p_room_id: roomId })
  if (endError) throw new Error(`end_room failed: ${endError.message}`)
  if (endData !== true) throw new Error('end_room did not return true')
  const { data: endedRows, error: endedError } = await a
    .from('participants')
    .select('status,room_id')
    .eq('id', idA)
  if (endedError) throw new Error(`participant post-end select failed: ${endedError.message}`)
  if (endedRows?.[0]?.status !== 'offline' || endedRows?.[0]?.room_id !== null) {
    throw new Error('end_room did not mark the participant offline')
  }
  console.log('room ending RPC: ok')

  await Promise.all([a.removeChannel(channelA), b.removeChannel(channelB)])
  console.log('Supabase end-to-end test passed')
} finally {
  await Promise.allSettled([a.realtime.disconnect(), b.realtime.disconnect()])
}
