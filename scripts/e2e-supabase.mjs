import { createClient } from '@supabase/supabase-js'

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

  let resolveParticipantNotification
  const participantNotification = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for postgres change notification')), 10000)
    resolveParticipantNotification = (value) => {
      clearTimeout(timeout)
      resolve(value)
    }
  })
  const participantChannel = a
    .channel(`test:participant:${idA}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'participants', filter: `id=eq.${idA}` },
      (payload) => {
        const row = payload.new
        if (row?.status === 'matched' && row.room_id) resolveParticipantNotification(row)
      },
    )
  await subscribe(participantChannel, 'participant')
  await sleep(500)

  const first = await matchOnce(a, 'client A initial')
  if (first?.state === 'matched') throw new Error('new test user unexpectedly had an active room')
  const second = await waitForMatch(b, 'client B')
  const firstMatch = await waitForMatch(a, 'client A')

  if (firstMatch.room_id !== second.room_id) {
    throw new Error(`clients received different rooms: ${firstMatch.room_id} vs ${second.room_id}`)
  }
  const roomId = second.room_id
  const notifiedRow = await participantNotification
  if (notifiedRow.room_id !== roomId) throw new Error('postgres change notification had the wrong room')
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

  const aSawMessage = nextBroadcast(channelA, 'message', 'B-to-A message')
  const bSawMessage = nextBroadcast(channelB, 'message', 'A-to-B message')

  await Promise.all([subscribe(channelA, 'A'), subscribe(channelB, 'B')])
  await Promise.all([
    channelA.track({ joined_at: new Date().toISOString() }),
    channelB.track({ joined_at: new Date().toISOString() }),
  ])

  await waitFor(() => Object.keys(channelA.presenceState()).includes(idB), 'A seeing B presence')
  await waitFor(() => Object.keys(channelB.presenceState()).includes(idA), 'B seeing A presence')
  console.log('realtime presence: ok')

  await channelA.send({ type: 'broadcast', event: 'message', payload: { sender: idA, text: 'hello from A' } })
  const bPayload = await bSawMessage
  if (bPayload.text !== 'hello from A') throw new Error('B received incorrect message payload')

  await channelB.send({ type: 'broadcast', event: 'message', payload: { sender: idB, text: 'hello from B' } })
  const aPayload = await aSawMessage
  if (aPayload.text !== 'hello from B') throw new Error('A received incorrect message payload')
  console.log('bidirectional broadcast messaging: ok')

  const { data: endData, error: endError } = await a.rpc('end_room', { p_room_id: roomId })
  if (endError) throw new Error(`end_room failed: ${endError.message}`)
  if (endData !== true) throw new Error('end_room did not return true')
  console.log('room ending RPC: ok')

  await Promise.all([a.removeChannel(channelA), b.removeChannel(channelB)])
  console.log('Supabase end-to-end test passed')
} finally {
  await Promise.allSettled([a.realtime.disconnect(), b.realtime.disconnect()])
}
