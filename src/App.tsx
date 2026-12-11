import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { ensureAnonymousUser, supabase, supabaseConfigured } from './supabase'
import { createEncryptionContext, decryptBytes, decryptText, deriveRoomKey, encryptBytes, encryptText } from './crypto'
import type { EncryptionContext } from './crypto'

type Screen = 'landing' | 'chat'
type ChatStatus = 'connecting' | 'waiting' | 'matched' | 'ended' | 'closed' | 'error'
type ActionMode = 'idle' | 'skip' | 'next'
type MessageKind = 'me' | 'them' | 'end'

type ChatMessage = {
  id: number
  text: string
  kind: MessageKind
  audioUrl?: string
  audioDurationMs?: number
}

type MatchmakeResult = {
  state?: 'waiting' | 'matched'
  room_id?: string | null
  partner_id?: string | null
}

const MESSAGE_LIMIT = 1000
const MESSAGE_HISTORY = 400
const VOICE_NOTE_LIMIT_MS = 15000
const VOICE_NOTE_MAX_BYTES = 128 * 1024
const LOBBY_TOPIC = 'random-talk:lobby'

function supportedAudioMimeType() {
  if (typeof MediaRecorder === 'undefined') return ''
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type)) ?? ''
}

function voiceDurationLabel(durationMs?: number) {
  if (!durationMs) return 'Voice note'
  return `Voice note · ${Math.max(1, Math.round(durationMs / 1000))}s`
}

function Logo({ small = false }: { small?: boolean }) {
  return <span className={small ? 'logo logo--small' : 'logo'}>RT</span>
}

export default function App() {
  const [screen, setScreen] = useState<Screen>('landing')
  const [userId, setUserId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')

  async function startChat() {
    if (!supabaseConfigured || starting) return
    setStarting(true)
    setStartError('')
    try {
      const id = await ensureAnonymousUser()
      setUserId(id)
      setScreen('chat')
      window.history.pushState({}, '', '/chat')
      document.title = 'Chat — Random Talk'
    } catch (error) {
      setStartError(error instanceof Error ? error.message : 'Could not start chat.')
    } finally {
      setStarting(false)
    }
  }

  function goHome() {
    setScreen('landing')
    setUserId(null)
    window.history.pushState({}, '', '/')
    document.title = 'Random Talk — anonymous chat with a stranger'
  }

  if (screen === 'chat' && userId) {
    return <ChatPage userId={userId} onHome={goHome} />
  }

  return (
    <div className="landing">
      <main>
        <section className="hero">
          <Logo />
          <p className="hero__brand">Random Talk</p>
          <h1 className="hero__title">Start a random conversation.</h1>
          <p className="hero__text">
            We’ll pair you with one available person for a private text and voice chat. No profiles or accounts;
            messages are encrypted between your browsers and disappear when the chat ends.
          </p>
          <button className="btn" onClick={startChat} disabled={!supabaseConfigured || starting}>
            {starting ? 'Starting…' : 'Start chatting'}
          </button>
          <div className="verify-slot" aria-live="polite">
            {!supabaseConfigured && (
              <p className="verify-error">Add your Supabase URL and anon key to .env.local before starting.</p>
            )}
            {startError && <p className="verify-error">{startError}</p>}
          </div>
          <div className="links">
            <p>
              <span>How it works:</span> anonymous pairing, encrypted text and voice messages, no chat history
            </p>
          </div>
        </section>
      </main>
      <footer>
        <div className="foot">
          <p>Chat respectfully and keep personal details private.</p>
        </div>
      </footer>
    </div>
  )
}

function ChatPage({ userId, onHome }: { userId: string; onHome: () => void }) {
  const [status, setStatus] = useState<ChatStatus>('connecting')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [peerTyping, setPeerTyping] = useState(false)
  const [hint, setHint] = useState('Looking for someone…')
  const [actionMode, setActionMode] = useState<ActionMode>('idle')
  const [onlineCount, setOnlineCount] = useState<number | null>(null)
  const [input, setInput] = useState('')
  const [confirmingSkip, setConfirmingSkip] = useState(false)
  const [encryptionReady, setEncryptionReady] = useState(false)
  const [isRecording, setIsRecording] = useState(false)
  const [voiceError, setVoiceError] = useState('')

  const activeRef = useRef(false)
  const statusRef = useRef<ChatStatus>('connecting')
  const roomIdRef = useRef<string | null>(null)
  const roomChannelRef = useRef<RealtimeChannel | null>(null)
  const participantChannelRef = useRef<RealtimeChannel | null>(null)
  const lobbyChannelRef = useRef<RealtimeChannel | null>(null)
  const matchInFlightRef = useRef(false)
  const retryMatchRef = useRef<() => void>(() => {})
  const nextMessageIdRef = useRef(1)
  const roomGenerationRef = useRef(0)
  const roomJoinedAtRef = useRef(0)
  const sawPeerRef = useRef(false)
  const peerMissingTimerRef = useRef<number | null>(null)
  const typingTimerRef = useRef<number | null>(null)
  const typingHideTimerRef = useRef<number | null>(null)
  const typingSentRef = useRef(false)
  const lastTypingPingAtRef = useRef(0)
  const confirmTimerRef = useRef<number | null>(null)
  const encryptionContextRef = useRef<EncryptionContext | null>(null)
  const encryptionKeyRef = useRef<CryptoKey | null>(null)
  const encryptionKeyIdRef = useRef<string | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const recordingChunksRef = useRef<Blob[]>([])
  const recordingStartedAtRef = useRef(0)
  const recordingTimerRef = useRef<number | null>(null)
  const discardRecordingRef = useRef(false)
  const audioUrlsRef = useRef<Set<string>>(new Set())
  const messagesRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const updateStatus = useCallback((next: ChatStatus) => {
    statusRef.current = next
    setStatus(next)
  }, [])

  const pushMessage = useCallback(
    (text: string, kind: MessageKind, audio?: { url: string; durationMs?: number }) => {
      setMessages((current) => {
        if (kind === 'end' && current[current.length - 1]?.kind === 'end') return current
        const next = [
          ...current,
          {
            id: nextMessageIdRef.current++,
            text,
            kind,
            audioUrl: audio?.url,
            audioDurationMs: audio?.durationMs,
          },
        ]
        return next.length > MESSAGE_HISTORY ? next.slice(next.length - MESSAGE_HISTORY) : next
      })
    },
    [],
  )

  const pushAudioMessage = useCallback(
    (url: string, kind: Exclude<MessageKind, 'end'>, durationMs?: number) => {
      audioUrlsRef.current.add(url)
      pushMessage('', kind, { url, durationMs })
    },
    [pushMessage],
  )

  const clearAudioUrls = useCallback(() => {
    audioUrlsRef.current.forEach((url) => URL.revokeObjectURL(url))
    audioUrlsRef.current.clear()
  }, [])

  const discardVoiceRecording = useCallback(() => {
    discardRecordingRef.current = true
    if (recordingTimerRef.current !== null) {
      window.clearTimeout(recordingTimerRef.current)
      recordingTimerRef.current = null
    }
    const recorder = mediaRecorderRef.current
    mediaRecorderRef.current = null
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop())
    mediaStreamRef.current = null
    recordingChunksRef.current = []
    setIsRecording(false)
  }, [])

  const clearPeerMissingTimer = useCallback(() => {
    if (peerMissingTimerRef.current !== null) {
      window.clearTimeout(peerMissingTimerRef.current)
      peerMissingTimerRef.current = null
    }
  }, [])

  const clearEncryption = useCallback(() => {
    encryptionContextRef.current = null
    encryptionKeyRef.current = null
    encryptionKeyIdRef.current = null
    setEncryptionReady(false)
  }, [])

  const stopTyping = useCallback((notify = true) => {
    typingSentRef.current = false
    lastTypingPingAtRef.current = 0
    if (typingTimerRef.current !== null) {
      window.clearTimeout(typingTimerRef.current)
      typingTimerRef.current = null
    }
    if (notify && roomChannelRef.current) {
      void roomChannelRef.current.send({
        type: 'broadcast',
        event: 'typing',
        payload: { sender: userId, typing: false },
      })
    }
  }, [userId])

  const endCurrentRoom = useCallback(
    async (notifyPeer: boolean) => {
      if (!supabase) return
      const roomId = roomIdRef.current
      const channel = roomChannelRef.current
      roomIdRef.current = null
      roomChannelRef.current = null
      sawPeerRef.current = false
      clearPeerMissingTimer()
      clearEncryption()
      discardVoiceRecording()
      stopTyping(false)
      setPeerTyping(false)

      if (channel && notifyPeer) {
        try {
          await channel.send({
            type: 'broadcast',
            event: 'end',
            payload: { sender: userId },
          })
        } catch {
          // The database update below still ends the room if realtime delivery fails.
        }
      }

      if (roomId) {
        await supabase.rpc('end_room', { p_room_id: roomId }).then(({ error }) => {
          if (error) console.warn('end_room failed', error.message)
        })
      }

      if (channel) await supabase.removeChannel(channel)
    },
    [clearEncryption, clearPeerMissingTimer, discardVoiceRecording, stopTyping, userId],
  )

  const handlePeerLeft = useCallback(() => {
    if (!roomIdRef.current && statusRef.current !== 'matched') return
    const wasEncrypted = Boolean(encryptionKeyRef.current)
    const roomId = roomIdRef.current
    roomIdRef.current = null
    sawPeerRef.current = false
    clearPeerMissingTimer()
    clearEncryption()
    discardVoiceRecording()
    stopTyping(false)
    setPeerTyping(false)

    const channel = roomChannelRef.current
    roomChannelRef.current = null
    if (channel && supabase) void supabase.removeChannel(channel)
    const endRoomPromise =
      roomId && supabase
        ? Promise.resolve(supabase.rpc('end_room', { p_room_id: roomId }))
            .then(({ error }) => {
              if (error) console.warn('end_room failed', error.message)
            })
            .catch((error: unknown) => console.warn('end_room failed', error))
        : Promise.resolve()

    if (!wasEncrypted) {
      updateStatus('waiting')
      setActionMode('idle')
      setHint('Looking for someone…')
      void endRoomPromise.finally(() => {
        window.setTimeout(() => {
          if (activeRef.current && statusRef.current === 'waiting') retryMatchRef.current()
        }, 250)
      })
      return
    }

    updateStatus('ended')
    setActionMode('next')
    setHint('')
    pushMessage('Stranger left the chat.', 'end')
  }, [clearEncryption, clearPeerMissingTimer, discardVoiceRecording, pushMessage, stopTyping, updateStatus])

  const establishEncryption = useCallback(
    async (peerPublicKeyJwk: JsonWebKey) => {
      const context = encryptionContextRef.current
      if (!context || encryptionKeyRef.current) return
      try {
        const { key, keyId } = await deriveRoomKey(context, peerPublicKeyJwk)
        if (encryptionContextRef.current !== context) return
        encryptionKeyRef.current = key
        encryptionKeyIdRef.current = keyId
        setEncryptionReady(true)
      } catch (error) {
        console.warn('encryption setup failed', error)
        updateStatus('error')
        setHint('Could not establish an encrypted chat.')
        setActionMode('idle')
      }
    },
    [updateStatus],
  )

  const inspectPresence = useCallback(
    (channel: RealtimeChannel) => {
      if (roomChannelRef.current !== channel || statusRef.current !== 'matched') return
      const state = channel.presenceState() as Record<string, Array<{ encryption_key?: JsonWebKey }>>
      const peerEntry = Object.entries(state).find(([key]) => key !== userId)
      const peerPresent = Boolean(peerEntry)

      if (peerPresent) {
        sawPeerRef.current = true
        clearPeerMissingTimer()
        const peerPublicKey = peerEntry?.[1]?.[0]?.encryption_key
        if (peerPublicKey) void establishEncryption(peerPublicKey)
        return
      }

      const hasSeenPeer = sawPeerRef.current
      const waitingTooLong = Date.now() - roomJoinedAtRef.current > 8000
      if ((hasSeenPeer || waitingTooLong) && peerMissingTimerRef.current === null) {
        peerMissingTimerRef.current = window.setTimeout(() => {
          peerMissingTimerRef.current = null
          if (statusRef.current === 'matched') handlePeerLeft()
        }, hasSeenPeer ? 1800 : 1000)
      }
    },
    [clearPeerMissingTimer, establishEncryption, handlePeerLeft, userId],
  )

  const showPeerTyping = useCallback(() => {
    setPeerTyping(true)
    if (typingHideTimerRef.current !== null) window.clearTimeout(typingHideTimerRef.current)
    typingHideTimerRef.current = window.setTimeout(() => setPeerTyping(false), 2600)
  }, [])

  const connectRoom = useCallback(
    async (roomId: string) => {
      if (!supabase || !activeRef.current) return
      if (roomIdRef.current === roomId && statusRef.current === 'matched') return

      await endCurrentRoom(false)
      if (!activeRef.current) return

      let encryptionContext: EncryptionContext
      try {
        encryptionContext = await createEncryptionContext()
      } catch (error) {
        console.warn('encryption initialization failed', error)
        updateStatus('error')
        setHint('This browser could not initialize encryption.')
        setActionMode('idle')
        return
      }
      if (!activeRef.current) return
      encryptionContextRef.current = encryptionContext

      roomIdRef.current = roomId
      roomJoinedAtRef.current = Date.now()
      sawPeerRef.current = false
      const generation = ++roomGenerationRef.current

      clearAudioUrls()
      setMessages([])
      setInput('')
      setPeerTyping(false)
      setVoiceError('')
      setHint('')
      setActionMode('skip')
      updateStatus('matched')

      const channel = supabase.channel(`random-talk:room:${roomId}`, {
        config: {
          broadcast: { self: false },
          presence: { key: userId },
        },
      })
      roomChannelRef.current = channel

      channel
        .on('broadcast', { event: 'message' }, ({ payload }) => {
          if (
            !payload ||
            payload.sender === userId ||
            payload.v !== 1 ||
            typeof payload.iv !== 'string' ||
            typeof payload.ciphertext !== 'string' ||
            typeof payload.key_id !== 'string'
          ) {
            return
          }
          const key = encryptionKeyRef.current
          if (!key || payload.key_id !== encryptionKeyIdRef.current) return
          setPeerTyping(false)
          void decryptText(key, {
            v: 1,
            iv: payload.iv,
            ciphertext: payload.ciphertext,
            key_id: payload.key_id,
          })
            .then((text) => pushMessage(text.slice(0, MESSAGE_LIMIT), 'them'))
            .catch(() => pushMessage('[message could not be decrypted]', 'them'))
        })
        .on('broadcast', { event: 'voice' }, ({ payload }) => {
          if (
            !payload ||
            payload.sender === userId ||
            payload.v !== 1 ||
            typeof payload.iv !== 'string' ||
            typeof payload.ciphertext !== 'string' ||
            typeof payload.key_id !== 'string' ||
            typeof payload.mime_type !== 'string' ||
            !payload.mime_type.startsWith('audio/')
          ) {
            return
          }
          const key = encryptionKeyRef.current
          if (!key || payload.key_id !== encryptionKeyIdRef.current) return
          setPeerTyping(false)
          void decryptBytes(key, {
            v: 1,
            iv: payload.iv,
            ciphertext: payload.ciphertext,
            key_id: payload.key_id,
          })
            .then((bytes) => {
              if (!bytes.byteLength || bytes.byteLength > VOICE_NOTE_MAX_BYTES) throw new Error('invalid voice note size')
              const blob = new Blob([bytes], { type: payload.mime_type.slice(0, 100) })
              const url = URL.createObjectURL(blob)
              const durationMs =
                typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms)
                  ? Math.min(Math.max(payload.duration_ms, 0), VOICE_NOTE_LIMIT_MS)
                  : undefined
              pushAudioMessage(url, 'them', durationMs)
            })
            .catch(() => pushMessage('[voice note could not be decrypted]', 'them'))
        })
        .on('broadcast', { event: 'typing' }, ({ payload }) => {
          if (!payload || payload.sender === userId) return
          if (payload.typing) showPeerTyping()
          else setPeerTyping(false)
        })
        .on('broadcast', { event: 'end' }, ({ payload }) => {
          if (!payload || payload.sender === userId) return
          handlePeerLeft()
        })
        .on('presence', { event: 'sync' }, () => inspectPresence(channel))
        .subscribe((subscriptionStatus) => {
          if (
            subscriptionStatus === 'SUBSCRIBED' &&
            activeRef.current &&
            roomGenerationRef.current === generation &&
            roomChannelRef.current === channel
          ) {
            void channel.track({
              joined_at: new Date().toISOString(),
              encryption_key: encryptionContext.publicKeyJwk,
            })
            window.setTimeout(() => inspectPresence(channel), 3000)
            window.setTimeout(() => inspectPresence(channel), 8500)
          }
        })
    },
    [clearAudioUrls, endCurrentRoom, handlePeerLeft, inspectPresence, pushAudioMessage, pushMessage, showPeerTyping, updateStatus, userId],
  )

  const tryMatch = useCallback(async () => {
    if (!supabase || !activeRef.current || matchInFlightRef.current) return
    if (statusRef.current !== 'waiting' && statusRef.current !== 'connecting') return

    matchInFlightRef.current = true
    try {
      const { data, error } = await supabase.rpc('matchmake')
      if (error) throw error
      const result = data as MatchmakeResult | null
      if (result?.state === 'matched' && result.room_id) {
        await connectRoom(result.room_id)
      } else if (statusRef.current === 'connecting') {
        updateStatus('waiting')
        setHint('Looking for someone…')
      }
    } catch (error) {
      console.warn('matchmake failed', error)
      updateStatus('error')
      setHint(error instanceof Error ? error.message : 'Could not find a stranger.')
      setActionMode('idle')
    } finally {
      matchInFlightRef.current = false
    }
  }, [connectRoom, updateStatus])

  useEffect(() => {
    retryMatchRef.current = () => {
      void tryMatch()
    }
  }, [tryMatch])

  const startSearch = useCallback(async () => {
    if (!activeRef.current) return
    await endCurrentRoom(true)
    if (!activeRef.current) return
    clearAudioUrls()
    setMessages([])
    setInput('')
    setPeerTyping(false)
    setVoiceError('')
    setActionMode('idle')
    setHint('Looking for someone…')
    updateStatus('waiting')
    await tryMatch()
  }, [clearAudioUrls, endCurrentRoom, tryMatch, updateStatus])

  useEffect(() => {
    if (!supabase) return
    const client = supabase
    activeRef.current = true

    const participantChannel = client
      .channel(`random-talk:participant:${userId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'participants', filter: `id=eq.${userId}` },
        (payload) => {
          const row = payload.new as { status?: string; room_id?: string | null }
          if (
            activeRef.current &&
            row.status === 'matched' &&
            row.room_id &&
            (statusRef.current === 'waiting' || statusRef.current === 'connecting')
          ) {
            void connectRoom(row.room_id)
          }
        },
      )
      .subscribe()
    participantChannelRef.current = participantChannel

    const lobbyChannel = client.channel(LOBBY_TOPIC, {
      config: { presence: { key: userId } },
    })
    lobbyChannel.on('presence', { event: 'sync' }, () => {
      setOnlineCount(Object.keys(lobbyChannel.presenceState()).length)
    })
    lobbyChannel.subscribe((subscriptionStatus) => {
      if (subscriptionStatus === 'SUBSCRIBED') {
        void lobbyChannel.track({ online_at: new Date().toISOString() })
      }
    })
    lobbyChannelRef.current = lobbyChannel

    void startSearch()
    const matchTimer = window.setInterval(() => {
      if (statusRef.current === 'waiting') void tryMatch()
    }, 2400)

    return () => {
      activeRef.current = false
      window.clearInterval(matchTimer)
      if (typingTimerRef.current !== null) window.clearTimeout(typingTimerRef.current)
      if (typingHideTimerRef.current !== null) window.clearTimeout(typingHideTimerRef.current)
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
      if (recordingTimerRef.current !== null) window.clearTimeout(recordingTimerRef.current)
      clearPeerMissingTimer()
      discardVoiceRecording()
      clearAudioUrls()
      void endCurrentRoom(false)
      void client.rpc('leave_queue').then(({ error }) => {
        if (error) console.warn('leave_queue failed', error.message)
      })
      if (participantChannelRef.current) void client.removeChannel(participantChannelRef.current)
      if (lobbyChannelRef.current) void client.removeChannel(lobbyChannelRef.current)
      participantChannelRef.current = null
      lobbyChannelRef.current = null
    }
  }, [clearAudioUrls, clearPeerMissingTimer, connectRoom, discardVoiceRecording, endCurrentRoom, startSearch, tryMatch, userId])

  useEffect(() => {
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight })
  }, [messages])

  useEffect(() => {
    if (status === 'matched' && encryptionReady) inputRef.current?.focus()
  }, [encryptionReady, status])

  const live = status === 'matched'
  const chatReady = live && encryptionReady
  const actionDisabled = actionMode === 'idle'
  const actionLabel = actionMode === 'next' ? 'Next' : 'Skip'
  const connectedBanner = encryptionReady ? 'Connected to a stranger! Say hi!' : 'Establishing encrypted chat…'

  function sendTyping(typing: boolean) {
    if (!roomChannelRef.current || !chatReady) return
    typingSentRef.current = typing
    lastTypingPingAtRef.current = typing ? Date.now() : 0
    void roomChannelRef.current.send({
      type: 'broadcast',
      event: 'typing',
      payload: { sender: userId, typing },
    })
  }

  function notifyInput(value: string) {
    if (!chatReady) return
    if (!value.trim()) {
      if (typingSentRef.current) stopTyping(true)
      return
    }
    const now = Date.now()
    if (!typingSentRef.current || now - lastTypingPingAtRef.current >= 1500) sendTyping(true)
    if (typingTimerRef.current !== null) window.clearTimeout(typingTimerRef.current)
    typingTimerRef.current = window.setTimeout(() => sendTyping(false), 1400)
  }

  async function sendVoiceNote(blob: Blob, mimeType: string, durationMs: number) {
    const channel = roomChannelRef.current
    const key = encryptionKeyRef.current
    const keyId = encryptionKeyIdRef.current
    if (!channel || !key || !keyId || statusRef.current !== 'matched') return
    if (!blob.size) {
      setVoiceError('That voice note was empty.')
      return
    }
    if (blob.size > VOICE_NOTE_MAX_BYTES) {
      setVoiceError('That voice note is too large to send.')
      return
    }

    try {
      const encrypted = await encryptBytes(key, keyId, await blob.arrayBuffer())
      const url = URL.createObjectURL(blob)
      pushAudioMessage(url, 'me', durationMs)
      setVoiceError('')
      void channel.send({
        type: 'broadcast',
        event: 'voice',
        payload: {
          sender: userId,
          ...encrypted,
          mime_type: mimeType.slice(0, 100),
          duration_ms: Math.min(durationMs, VOICE_NOTE_LIMIT_MS),
        },
      })
    } catch (error) {
      console.warn('voice encryption failed', error)
      setVoiceError('Voice note could not be encrypted.')
    }
  }

  async function toggleVoiceRecording() {
    if (!chatReady) return
    const activeRecorder = mediaRecorderRef.current
    if (activeRecorder?.state === 'recording') {
      activeRecorder.stop()
      return
    }
    if (isRecording) return

    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('MediaRecorder unavailable')
      }
      discardRecordingRef.current = false
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!roomChannelRef.current || !encryptionKeyRef.current || statusRef.current !== 'matched') {
        stream.getTracks().forEach((track) => track.stop())
        return
      }

      mediaStreamRef.current = stream
      const mimeType = supportedAudioMimeType()
      const recorderOptions: MediaRecorderOptions = { audioBitsPerSecond: 24000 }
      if (mimeType) recorderOptions.mimeType = mimeType
      const recorder = new MediaRecorder(stream, recorderOptions)
      recordingChunksRef.current = []
      recordingStartedAtRef.current = Date.now()
      mediaRecorderRef.current = recorder

      recorder.ondataavailable = (event) => {
        if (event.data.size) recordingChunksRef.current.push(event.data)
      }
      recorder.onerror = () => {
        setVoiceError('Voice recording failed.')
        discardVoiceRecording()
      }
      recorder.onstop = () => {
        if (recordingTimerRef.current !== null) {
          window.clearTimeout(recordingTimerRef.current)
          recordingTimerRef.current = null
        }
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop())
        mediaStreamRef.current = null
        mediaRecorderRef.current = null
        setIsRecording(false)

        const chunks = recordingChunksRef.current
        recordingChunksRef.current = []
        const shouldDiscard = discardRecordingRef.current
        discardRecordingRef.current = false
        if (shouldDiscard) return

        const type = recorder.mimeType || mimeType || chunks[0]?.type || 'audio/webm'
        const blob = new Blob(chunks, { type })
        const durationMs = Date.now() - recordingStartedAtRef.current
        void sendVoiceNote(blob, type, durationMs)
      }

      recorder.start(500)
      setVoiceError('')
      setIsRecording(true)
      recordingTimerRef.current = window.setTimeout(() => {
        if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop()
      }, VOICE_NOTE_LIMIT_MS)
    } catch (error) {
      console.warn('microphone unavailable', error)
      discardVoiceRecording()
      setVoiceError('Microphone access is needed to send a voice note.')
    }
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault()
    const text = input.trim().slice(0, MESSAGE_LIMIT)
    const channel = roomChannelRef.current
    const key = encryptionKeyRef.current
    const keyId = encryptionKeyIdRef.current
    if (!text || !chatReady || !channel || !key || !keyId) return

    try {
      const encrypted = await encryptText(key, keyId, text)
      pushMessage(text, 'me')
      setInput('')
      stopTyping(true)
      void channel.send({
        type: 'broadcast',
        event: 'message',
        payload: { sender: userId, ...encrypted },
      })
      inputRef.current?.blur()
    } catch (error) {
      console.warn('message encryption failed', error)
      pushMessage('Message could not be encrypted.', 'end')
    }
  }

  function moveOn() {
    if (actionDisabled) return
    if (actionMode === 'skip' && !confirmingSkip) {
      setConfirmingSkip(true)
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = window.setTimeout(() => setConfirmingSkip(false), 3000)
      return
    }
    setConfirmingSkip(false)
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
    void startSearch()
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.repeat && !actionDisabled) {
        event.preventDefault()
        moveOn()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  function reconnect() {
    updateStatus('connecting')
    setHint('Looking for someone…')
    void startSearch()
  }

  return (
    <div className="chat-page">
      <header className="topbar">
        <div className="topbar__inner">
          <a className="brand" href="/" onClick={(event) => { event.preventDefault(); onHome() }} aria-label="Random Talk home">
            <Logo small />
            <span className="brand__name">Random Talk</span>
          </a>
          {onlineCount !== null && <span className="online">{onlineCount.toLocaleString()} online</span>}
        </div>
      </header>

      <div className="bar">
        <p className="peer" hidden={!live}>{connectedBanner}</p>
      </div>

      <main className="chat">
        <div className="messages" ref={messagesRef}>
          {messages.map((message) => (
            <div key={message.id} className={`msg msg--${message.kind}`}>
              {message.audioUrl ? (
                <span className="voice-note">
                  <span className="voice-note__label">{voiceDurationLabel(message.audioDurationMs)}</span>
                  <audio controls preload="metadata" src={message.audioUrl} />
                </span>
              ) : (
                message.text
              )}
            </div>
          ))}
          {status === 'waiting' && (
            <div className="hint">
              <p className="hint__text">{hint}</p>
            </div>
          )}
          {(status === 'closed' || status === 'error') && (
            <div className="hint hint--interactive">
              <p className="hint__text">{hint || 'Connection lost.'}</p>
              <button className="hint__btn" onClick={reconnect}>Try again</button>
            </div>
          )}
        </div>
      </main>

      <p className={peerTyping || isRecording || voiceError ? 'typing is-on' : 'typing'} aria-live="polite">
        {voiceError ? (
          <span className="voice-error">{voiceError}</span>
        ) : isRecording ? (
          <span className="recording-label">Recording voice note… press Stop to send</span>
        ) : (
          <>
            <span>Stranger is typing</span>
            <span className="typing__dots">
              <span className="typing__dot">.</span>
              <span className="typing__dot">.</span>
              <span className="typing__dot">.</span>
            </span>
          </>
        )}
      </p>

      <form className="composer" onSubmit={sendMessage}>
        <div className="composer__inner">
          <button
            type="button"
            className={confirmingSkip ? 'btn-next btn-next--confirm' : 'btn-next'}
            disabled={actionDisabled}
            onClick={moveOn}
          >
            <span>{confirmingSkip && actionMode === 'skip' ? 'Sure?' : actionLabel}</span>
            <span className="btn-next__key">(Esc)</span>
          </button>
          <input
            ref={inputRef}
            className="composer__input"
            value={input}
            onChange={(event) => {
              setInput(event.target.value)
              notifyInput(event.target.value)
            }}
            onBlur={() => typingSentRef.current && stopTyping(true)}
            maxLength={MESSAGE_LIMIT}
            disabled={!chatReady}
            placeholder={chatReady ? 'Type a message…' : live ? 'Establishing encryption…' : ''}
            autoComplete="off"
          />
          <button
            type="button"
            className={isRecording ? 'composer__voice composer__voice--recording' : 'composer__voice'}
            disabled={!chatReady}
            onClick={() => void toggleVoiceRecording()}
            aria-pressed={isRecording}
            title="Record a voice note up to 15 seconds"
          >
            {isRecording ? 'Stop' : 'Voice'}
          </button>
          <button className="composer__send" disabled={!chatReady || !input.trim()} type="submit">Send</button>
        </div>
      </form>
    </div>
  )
}
