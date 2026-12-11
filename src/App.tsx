import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { ensureAnonymousUser, supabase, supabaseConfigured } from './supabase'
import { createEncryptionContext, decryptText, deriveRoomKey, encryptText } from './crypto'
import type { EncryptionContext } from './crypto'

type Screen = 'landing' | 'chat'
type ChatStatus = 'connecting' | 'waiting' | 'matched' | 'ended' | 'closed' | 'error'
type ActionMode = 'idle' | 'skip' | 'next'
type MessageKind = 'me' | 'them' | 'end'

type ChatMessage = {
  id: number
  text: string
  kind: MessageKind
}

type MatchmakeResult = {
  state?: 'waiting' | 'matched'
  room_id?: string | null
  partner_id?: string | null
}

const MESSAGE_LIMIT = 1000
const MESSAGE_HISTORY = 400
const LOBBY_TOPIC = 'random-talk:lobby'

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
    document.title = 'Random Talk — anonymous text chat with a stranger'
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
            We’ll pair you with one available person for a private text chat. No profiles or accounts; messages are
            encrypted between your browsers and disappear when the chat ends.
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
              <span>How it works:</span> anonymous pairing, encrypted browser-to-browser messages, no chat history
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

  const activeRef = useRef(false)
  const statusRef = useRef<ChatStatus>('connecting')
  const roomIdRef = useRef<string | null>(null)
  const roomChannelRef = useRef<RealtimeChannel | null>(null)
  const participantChannelRef = useRef<RealtimeChannel | null>(null)
  const lobbyChannelRef = useRef<RealtimeChannel | null>(null)
  const matchInFlightRef = useRef(false)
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
  const messagesRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const updateStatus = useCallback((next: ChatStatus) => {
    statusRef.current = next
    setStatus(next)
  }, [])

  const pushMessage = useCallback((text: string, kind: MessageKind) => {
    setMessages((current) => {
      if (kind === 'end' && current[current.length - 1]?.kind === 'end') return current
      const next = [...current, { id: nextMessageIdRef.current++, text, kind }]
      return next.length > MESSAGE_HISTORY ? next.slice(next.length - MESSAGE_HISTORY) : next
    })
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
    [clearEncryption, clearPeerMissingTimer, stopTyping, userId],
  )

  const handlePeerLeft = useCallback(() => {
    if (!roomIdRef.current && statusRef.current !== 'matched') return
    const roomId = roomIdRef.current
    roomIdRef.current = null
    sawPeerRef.current = false
    clearPeerMissingTimer()
    clearEncryption()
    stopTyping(false)
    setPeerTyping(false)

    const channel = roomChannelRef.current
    roomChannelRef.current = null
    if (channel && supabase) void supabase.removeChannel(channel)
    if (roomId && supabase) void supabase.rpc('end_room', { p_room_id: roomId })

    updateStatus('ended')
    setActionMode('next')
    setHint('')
    pushMessage('Stranger left the chat.', 'end')
  }, [clearEncryption, clearPeerMissingTimer, pushMessage, stopTyping, updateStatus])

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

      setMessages([])
      setInput('')
      setPeerTyping(false)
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
    [endCurrentRoom, handlePeerLeft, inspectPresence, pushMessage, showPeerTyping, updateStatus, userId],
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

  const startSearch = useCallback(async () => {
    if (!activeRef.current) return
    await endCurrentRoom(true)
    if (!activeRef.current) return
    setMessages([])
    setInput('')
    setPeerTyping(false)
    setActionMode('idle')
    setHint('Looking for someone…')
    updateStatus('waiting')
    await tryMatch()
  }, [endCurrentRoom, tryMatch, updateStatus])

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
      clearPeerMissingTimer()
      void endCurrentRoom(false)
      void client.rpc('leave_queue')
      if (participantChannelRef.current) void client.removeChannel(participantChannelRef.current)
      if (lobbyChannelRef.current) void client.removeChannel(lobbyChannelRef.current)
      participantChannelRef.current = null
      lobbyChannelRef.current = null
    }
  }, [clearPeerMissingTimer, connectRoom, endCurrentRoom, startSearch, tryMatch, userId])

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
            <div key={message.id} className={`msg msg--${message.kind}`}>{message.text}</div>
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

      <p className={peerTyping ? 'typing is-on' : 'typing'} aria-live="polite">
        <span>Stranger is typing</span>
        <span className="typing__dots">
          <span className="typing__dot">.</span>
          <span className="typing__dot">.</span>
          <span className="typing__dot">.</span>
        </span>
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
          <button className="composer__send" disabled={!chatReady || !input.trim()} type="submit">Send</button>
        </div>
      </form>
    </div>
  )
}
