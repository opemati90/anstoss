import { act, renderHook, waitFor } from '@testing-library/react-native'
import { normalizeChatMessage, useChat, type ChatMessage } from './useChat'

type Handler = (...args: any[]) => void
type AckHandler = (...args: any[]) => void

type MockSocket = {
  auth?: { token: string }
  connected: boolean
  handlers: Map<string, Handler>
  ioHandlers: Map<string, Handler>
  emitted: Array<{ event: string; payload: any }>
  on: jest.Mock
  io: { on: jest.Mock }
  emit: jest.Mock
  timeout: jest.Mock
  disconnect: jest.Mock
  trigger: (event: string, ...args: any[]) => void
  triggerIo: (event: string, ...args: any[]) => void
}

const mockIo = jest.fn()

jest.mock('socket.io-client', () => ({
  io: (...args: any[]) => mockIo(...args),
}))

const makeMessage = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: overrides.id ?? 'msg-1',
  teamId: overrides.teamId ?? 'team-1',
  channelId: overrides.channelId ?? null,
  clientMessageId: overrides.clientMessageId ?? null,
  senderId: overrides.senderId ?? 'user-2',
  senderName: overrides.senderName ?? 'Mina',
  content: overrides.content ?? 'Hello',
  createdAt: overrides.createdAt ?? '2026-04-17T10:00:00.000Z',
  isAnnouncement: overrides.isAnnouncement,
  isPinned: overrides.isPinned,
})

function createSocket(): MockSocket {
  const socket: MockSocket = {
    connected: false,
    handlers: new Map(),
    ioHandlers: new Map(),
    emitted: [],
    on: jest.fn((event: string, handler: Handler) => {
      socket.handlers.set(event, handler)
      return socket
    }),
    io: {
      on: jest.fn((event: string, handler: Handler) => {
        socket.ioHandlers.set(event, handler)
        return socket
      }),
    },
    emit: jest.fn((event: string, payload: any, ack?: AckHandler) => {
      socket.emitted.push({ event, payload })
      if (event === 'history' && ack) {
        ack({
          data: {
            messages: [makeMessage({ id: payload?.cursor ? 'older' : 'initial' })],
            hasMore: !payload?.cursor,
          },
        })
      }
      if (event === 'search' && ack) {
        ack({ data: [makeMessage({ id: 'search-result', content: payload.query })] })
      }
      if (event === 'message' && ack) {
        ack(null, { data: {} })
      }
      return socket
    }),
    timeout: jest.fn(() => socket),
    disconnect: jest.fn(() => {
      socket.connected = false
    }),
    trigger: (event: string, ...args: any[]) => {
      socket.handlers.get(event)?.(...args)
    },
    triggerIo: (event: string, ...args: any[]) => {
      socket.ioHandlers.get(event)?.(...args)
    },
  }
  return socket
}

describe('useChat', () => {
  it('uses the nested history sender name without overwriting live sender names', () => {
    expect(normalizeChatMessage({ ...makeMessage(), senderName: null, sender: { name: 'QA Coach' } }).senderName).toBe('QA Coach')
    expect(normalizeChatMessage({ ...makeMessage(), senderName: 'Live Coach', sender: { name: 'Older Name' } }).senderName).toBe('Live Coach')
    expect(normalizeChatMessage({ ...makeMessage(), senderName: null, sender: null }).senderName).toBeNull()
  })

  let socket: MockSocket
  const originalFetch = global.fetch

  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    socket = createSocket()
    mockIo.mockReturnValue(socket)
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeMessage({ id: 'pinned', isPinned: true, channelId: 'ch-1' })),
      }),
    ) as jest.Mock
  })

  afterEach(() => {
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    global.fetch = originalFetch
  })

  it('connects, loads history, fetches pinned message, and cleans up', async () => {
    const { result, unmount } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    expect(result.current.connectionState).toBe('connecting')
    expect(mockIo).toHaveBeenCalledWith(
      'http://api.test/chat',
      expect.objectContaining({
        auth: { token: 'token-1' },
        transports: ['websocket'],
      }),
    )

    act(() => {
      socket.connected = true
      socket.trigger('connect')
    })

    await waitFor(() => {
      expect(result.current.connectionState).toBe('connected')
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.pinnedMessage?.id).toBe('pinned')
    })

    expect(socket.emitted).toEqual(
      expect.arrayContaining([
        { event: 'join', payload: { teamId: 'team-1' } },
        { event: 'history', payload: { teamId: 'team-1', channelId: 'ch-1' } },
      ]),
    )
    expect(global.fetch).toHaveBeenCalledWith(
      // M5: the pin is asked for one channel.
      'http://api.test/clubs/club-1/teams/team-1/messages/pinned?channelId=ch-1',
      expect.objectContaining({
        headers: { Authorization: 'Bearer token-1' },
      }),
    )

    unmount()

    expect(socket.emitted).toEqual(
      expect.arrayContaining([{ event: 'leave', payload: { teamId: 'team-1' } }]),
    )
    expect(socket.disconnect).toHaveBeenCalled()
  })

  it('tracks unread messages and typing indicators', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    act(() => {
      result.current.setIsAtBottom(false)
      socket.trigger('message', makeMessage({ id: 'incoming', senderId: 'user-2' }))
      socket.trigger('typing', { userId: 'user-2', userName: 'Mina' })
    })

    expect(result.current.unreadCount).toBe(1)
    expect(result.current.typingUsers).toEqual(['Mina'])

    act(() => socket.trigger('message', makeMessage({ id: 'typing-finished', senderId: 'user-2' })))
    expect(result.current.typingUsers).toEqual([])
    act(() => socket.trigger('typing', { userId: 'user-2', userName: 'Mina' }))

    act(() => {
      jest.runOnlyPendingTimers()
    })

    expect(result.current.typingUsers).toEqual([])
    act(() => socket.trigger('typing', { userId: 'user-2', userName: 'Mina' }))
    act(() => socket.trigger('disconnect', 'transport close'))
    expect(result.current.typingUsers).toEqual([])

    act(() => {
      result.current.setIsAtBottom(true)
    })

    expect(result.current.unreadCount).toBe(0)
  })

  it('treats a self echo as delivery even when the ack says failed', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    act(() => {
      socket.connected = true
    })

    socket.timeout.mockReturnValueOnce({
      emit: (_event: string, payload: any, ack: (...args: unknown[]) => void) => {
        socket.trigger(
          'message',
          makeMessage({
            id: 'self-msg',
            senderId: 'user-1',
            content: 'Hi team',
            clientMessageId: payload.clientMessageId,
          }),
        )
        ack(new Error('timeout'))
      },
    })

    let delivered = false
    await act(async () => {
      delivered = await result.current.sendMessage('Hi team', 'club-1')
    })

    expect(delivered).toBe(true)
    expect(result.current.lastError).toBeNull()
  })

  it('promotes an optimistic message to the server id when send ack succeeds without a room echo', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    act(() => {
      socket.connected = true
    })

    socket.timeout.mockReturnValueOnce({
      emit: (_event: string, payload: any, ack: (...args: unknown[]) => void) => {
        ack(null, { id: 'server-msg-1', clientMessageId: payload.clientMessageId })
      },
    })

    let delivered = false
    await act(async () => {
      delivered = await result.current.sendMessage('No echo path', 'club-1')
    })

    expect(delivered).toBe(true)
    expect(result.current.lastError).toBeNull()
    expect(result.current.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'server-msg-1',
          senderId: 'user-1',
          content: 'No echo path',
        }),
      ]),
    )
    expect(result.current.messages.some((message) => message.id.startsWith('pending:'))).toBe(false)
  })

  it('sends, searches, refreshes, and loads older history through the socket', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    act(() => {
      socket.connected = true
      socket.trigger('connect')
    })

    await waitFor(() => expect(result.current.messages[0]?.id).toBe('initial'))

    await expect(result.current.sendMessage('  Hi team  ', 'club-1')).resolves.toBe(true)
    await waitFor(() =>
      expect(result.current.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: expect.stringMatching(/^pending:cm_/),
            senderId: 'user-1',
            content: 'Hi team',
            clientMessageId: expect.any(String),
          }),
        ]),
      ),
    )
    expect(socket.timeout).toHaveBeenCalledWith(5000)
    expect(socket.emitted).toEqual(
      expect.arrayContaining([
        {
          event: 'message',
          payload: expect.objectContaining({
            teamId: 'team-1',
            clubId: 'club-1',
            content: 'Hi team',
            channelId: 'ch-1',
            clientMessageId: expect.any(String),
          }),
        },
      ]),
    )

    await expect(result.current.searchMessages('  goal  ')).resolves.toEqual([
      expect.objectContaining({ id: 'search-result', content: 'goal' }),
    ])

    act(() => {
      result.current.loadMore()
    })

    await waitFor(() => {
      expect(result.current.messages[0]?.id).toBe('older')
      expect(result.current.hasMore).toBe(false)
    })

    act(() => {
      result.current.refreshHistory()
    })

    await waitFor(() => expect(result.current.messages[0]?.id).toBe('initial'))
  })

  it('keeps the thread on screen when the server refuses history for pace', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )
    act(() => {
      socket.connected = true
      socket.trigger('connect')
    })
    await waitFor(() => expect(result.current.messages[0]?.id).toBe('initial'))

    // From here on the server answers every history request with a refusal.
    const emit = socket.emit.getMockImplementation()!
    socket.emit.mockImplementation((event: string, payload?: any, ack?: AckHandler) => {
      if (event === 'history' && ack) {
        ack({ event: 'error', data: { message: 'Too fast' } })
        return socket
      }
      return emit(event, payload, ack)
    })

    // Loading older messages must not throw on a payload with no messages.
    expect(() => act(() => result.current.loadMore())).not.toThrow()
    await waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['initial']))

    // A refresh that is refused keeps the thread and reports no error.
    act(() => result.current.refreshHistory())
    await waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['initial']))
    expect(result.current.lastError).toBeNull()
  })

  it('surfaces connection and send failures without throwing', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        channelId: 'ch-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )

    act(() => {
      socket.trigger('connect_error', new Error('nope'))
    })

    expect(result.current.connectionState).toBe('offline')
    expect(result.current.lastError).toBe('connect_error')

    let offlineSendResult = true
    await act(async () => {
      offlineSendResult = await result.current.sendMessage('hello', 'club-1')
    })
    expect(offlineSendResult).toBe(false)
    expect(result.current.lastError).toBe('offline')

    socket.emit.mockImplementationOnce((event: string, payload: any, ack?: AckHandler) => {
      socket.emitted.push({ event, payload })
      ack?.(null, { event: 'error', data: { message: 'Blocked' } })
      return socket
    })

    act(() => {
      socket.connected = true
    })

    let blockedSendResult = true
    await act(async () => {
      blockedSendResult = await result.current.sendMessage('hello', 'club-1')
    })
    expect(blockedSendResult).toBe(false)
    expect(result.current.lastError).toBe('send_error')
    expect(result.current.messages.some((message) => message.content === 'hello')).toBe(false)
    warnSpy.mockRestore()
  })

  it('L3: never sends or loads the legacy channel-less stream', async () => {
    const { result } = renderHook(() =>
      useChat({
        clubId: 'club-1',
        teamId: 'team-1',
        token: 'token-1',
        userId: 'user-1',
        apiUrl: 'http://api.test',
      }),
    )
    act(() => {
      socket.connected = true
      socket.trigger('connect')
    })
    let sent = true
    await act(async () => {
      sent = await result.current.sendMessage('hello', 'club-1')
    })
    expect(sent).toBe(false)
    expect(socket.emitted.some((e: { event: string }) => e.event === 'message')).toBe(false)
    expect(socket.emitted.some((e: { event: string }) => e.event === 'history')).toBe(false)
  })

  const guardedOptions = {
    clubId: 'club-guard', teamId: 'team-guard', channelId: 'channel-guard',
    token: 'token-guard', userId: 'user-guard', apiUrl: 'http://api.test',
  }
  const closeSocket = () => {
    socket.connected = false
    socket.trigger('disconnect', 'io server disconnect')
  }

  it.each(['loadMore', 'refreshHistory'] as const)('rejects delayed %s history after group closure', async (method) => {
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    let finish!: AckHandler
    socket.emit.mockImplementationOnce((_event, _payload, ack) => { finish = ack; return socket })
    act(() => result.current[method]())
    act(() => {
      closeSocket()
      finish({ data: { messages: [makeMessage({ id: 'forbidden-old-history' })], hasMore: true } })
      socket.trigger('message', makeMessage({ id: 'queued-after-close' }))
      socket.trigger('chat:event', { kind: 'media', message: makeMessage({ id: 'queued-media-after-close' }) })
    })
    expect(result.current.messages).toEqual([])
    expect(result.current.pinnedMessage).toBeNull()
    expect(result.current.loadingHistory).toBe(false)
  })

  it('rejects delayed history and search results across a reconnect', async () => {
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    let history!: AckHandler
    let search!: AckHandler
    socket.emit.mockImplementationOnce((_event, _payload, ack) => { history = ack; return socket })
    act(() => result.current.refreshHistory())
    socket.emit.mockImplementationOnce((_event, _payload, ack) => { search = ack; return socket })
    const pendingSearch = result.current.searchMessages('private')
    act(() => {
      socket.trigger('disconnect', 'transport close')
      socket.trigger('connect')
      history({ data: { messages: [makeMessage({ id: 'old-connection' })] } })
      search({ data: { messages: [makeMessage({ id: 'old-search' })] } })
    })
    await expect(pendingSearch).resolves.toEqual([])
    expect(result.current.messages.some(row => row.id === 'old-connection')).toBe(false)
  })

  it('rejects an old send acknowledgement and child post callback after closure/reconnect', async () => {
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    const appendFromOldRender = result.current.appendMessage
    let acknowledge!: AckHandler
    socket.timeout.mockReturnValueOnce({ emit: (_event: string, _payload: unknown, ack: AckHandler) => { acknowledge = ack } })
    let pending!: Promise<boolean>
    act(() => { pending = result.current.sendMessage('test', 'club-guard') })
    act(() => closeSocket())
    act(() => {
      socket.connected = true
      socket.trigger('connect')
      appendFromOldRender(makeMessage({ id: 'old-child-response' }))
      acknowledge(null, { id: 'old-send' })
    })
    await expect(pending).resolves.toBe(false)
    expect(result.current.messages.some(row => row.id === 'old-child-response' || row.id === 'old-send')).toBe(false)
  })

  it('does not restore a pin when its initial read finishes after closure', async () => {
    let finish!: (value: unknown) => void
    global.fetch = jest.fn(() => new Promise(resolve => { finish = resolve })) as jest.Mock
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    act(() => closeSocket())
    await act(async () => finish({ ok: true, json: async () => makeMessage({ id: 'old-pin', channelId: guardedOptions.channelId }) }))
    expect(result.current.pinnedMessage).toBeNull()
  })

  it.each(['media', 'pin', 'poll'] as const)('rejects a delayed %s REST response after closure', async (operation) => {
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    let finish!: (value: unknown) => void
    global.fetch = jest.fn(() => new Promise(resolve => { finish = resolve })) as jest.Mock
    let pending!: Promise<unknown>
    act(() => {
      pending = operation === 'media'
        ? result.current.sendMediaMessage({ messageType: 'IMAGE', attachmentUrl: 'https://test.invalid/image' })
        : operation === 'pin'
          ? result.current.pinMessage(makeMessage({ id: 'pin-me' }))
          : result.current.fetchPoll('old-poll')
    })
    act(() => closeSocket())
    await act(async () => {
      finish({ ok: true, json: async () => makeMessage({ id: 'old-rest', channelId: guardedOptions.channelId }) })
      await pending
    })
    expect(result.current.messages).toEqual([])
    expect(result.current.pinnedMessage).toBeNull()
    if (operation === 'media') await expect(pending).resolves.toBe(false)
    if (operation === 'poll') await expect(pending).resolves.toBeNull()
  })

  it('rejects old session callbacks while a replacement session uses the same channel', async () => {
    const { result, rerender } = renderHook<ReturnType<typeof useChat>, { token: string }>(({ token }) => useChat({ ...guardedOptions, token }), {
      initialProps: { token: 'old-session' },
    })
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    let finish!: (value: unknown) => void
    global.fetch = jest.fn(() => new Promise(resolve => { finish = resolve })) as jest.Mock
    let pending!: Promise<boolean>
    act(() => { pending = result.current.sendMediaMessage({ messageType: 'IMAGE', attachmentUrl: 'https://test.invalid/image' }) })
    const finishOldMedia = finish
    const oldSocket = socket
    socket = createSocket()
    mockIo.mockReturnValue(socket)
    rerender({ token: 'new-session' })
    await act(async () => {
      socket.connected = true
      socket.trigger('connect')
      oldSocket.trigger('message', makeMessage({ id: 'old-session-event' }))
      finishOldMedia({ ok: true, json: async () => makeMessage({ id: 'old-session-media' }) })
      await pending
    })
    expect(result.current.messages.some(row => row.id.startsWith('old-session'))).toBe(false)
    await expect(pending).resolves.toBe(false)
  })


  it('re-fetches the pin after an authorized reconnect', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => makeMessage({ id: 'current-pin', channelId: guardedOptions.channelId }) })
    const { result } = renderHook(() => useChat(guardedOptions))
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    expect(result.current.pinnedMessage?.id).toBe('current-pin')
    act(() => closeSocket())
    expect(result.current.pinnedMessage).toBeNull()
    await act(async () => { socket.connected = true; socket.trigger('connect') })
    expect(result.current.pinnedMessage?.id).toBe('current-pin')
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

})
