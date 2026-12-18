import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { connect, executable } from './connection.js'

const runExec = promisify(execFile)
const SIDE_TIMEOUT_MS = 120_000
const CONTROL_TIMEOUT_MS = 15_000
const CLOSE_TIMEOUT_MS = 5_000
const CLEAN_TIMEOUT_MS = 10_000
const HIDDEN_LIMIT = 256

const SIDE_SYSTEM_PROMPT = [
  'SIDE QUESTION MODE: Answer only the side question in the latest user message directly from existing conversation context.',
  'Never call any tools, run commands, read or edit files, write plans, or continue any unfinished task from the parent conversation.',
  'Give one concise text answer; there is no follow-up turn in this auxiliary call.',
].join(' ')

const SAFE_MODES = ['plan', 'default']

const hiddenSideSessions = new Set()

function rememberHidden(sessionId) {
  if (!sessionId) return
  if (hiddenSideSessions.size >= HIDDEN_LIMIT) {
    const oldest = hiddenSideSessions.values().next().value
    if (oldest) hiddenSideSessions.delete(oldest)
  }
  hiddenSideSessions.add(sessionId)
}

export function isHiddenSideSession(sessionId) {
  return Boolean(sessionId && hiddenSideSessions.has(sessionId))
}

function supportsFork(rpc) {
  const caps = rpc?.hello?.agentCapabilities
  return Boolean(caps?.sessionCapabilities?.fork || caps?.session_capabilities?.fork)
}

function isForkUnavailableError(error) {
  if (!error) return false
  if (error.code === -32002 || error.code === -32601) return true
  return /not found|no trajectory|no rollout|unsupported|method not found/i.test(error.message ?? '')
}

function selectSafeMode(modeOption) {
  if (!Array.isArray(modeOption?.options)) return undefined
  for (const candidate of SAFE_MODES) {
    if (modeOption.options.some(o => o.value === candidate)) return candidate
  }
  return undefined
}

function isAuthError(error) {
  return error?.code === -32000 || /unauthenticated|authentication required/i.test(error?.message ?? '')
}

function optionHasValue(configOptions, id, value) {
  if (!value || !Array.isArray(configOptions)) return false
  const option = configOptions.find(o => o.id === id)
  if (!option || option.currentValue === value) return false
  return Array.isArray(option.options) && option.options.some(o => o.value === value)
}

function combineSignals(signals) {
  const active = signals.filter(Boolean)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

function abortableRpc(rpc, method, params, signal, timeoutMs) {
  const combined = combineSignals([signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined])
  if (combined?.aborted) return Promise.reject(combined.reason ?? new Error('aborted'))
  // Do NOT pass `signal` into rpc.request() because connection.js closes the
  // entire shared ACP transport when a request signal aborts. Race locally
  // instead so aborting one side query never tears down the parent session.
  const pending = rpc.request(method, params)
  if (!combined) return pending
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pending.catch(() => {})
      reject(combined.reason ?? new Error('aborted'))
    }
    combined.addEventListener('abort', onAbort, { once: true })
    pending.then(
      value => { combined.removeEventListener('abort', onAbort); resolve(value) },
      error => { combined.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export function createSideQuery(deps) {
  const active = new Set()
  const cleanups = new Set()
  const safeSinks = new Map()
  let closed = false
  let safeRpc
  let safeRpcOpening
  let safeRpcKey = ''

  const safeHandlers = {
    update: p => {
      const sink = p?.sessionId ? safeSinks.get(p.sessionId) : undefined
      sink?.update?.(p.update)
    },
    permission: (p, signal) => {
      const sink = p?.sessionId ? safeSinks.get(p.sessionId) : undefined
      return sink?.permission?.(p, signal) ?? { outcome: { outcome: 'cancelled' } }
    },
    elicit: (p, signal) => {
      const sink = p?.sessionId ? safeSinks.get(p.sessionId) : undefined
      return sink?.elicit?.(p, signal) ?? { action: 'cancel' }
    },
  }

  function closeSafeRpc() {
    const current = safeRpc
    safeRpc = undefined
    safeRpcOpening = undefined
    safeRpcKey = ''
    if (current) void current.close().catch(() => {})
  }

  function cancelAll() {
    for (const controller of [...active]) controller.abort()
    closeSafeRpc()
  }

  async function ensureSafeRpc() {
    const dirs = deps.directories?.() ?? []
    const key = JSON.stringify([deps.cwd, dirs, deps.agent ?? ''])
    if (safeRpc && safeRpcKey === key) return safeRpc
    if (safeRpc && safeRpcKey !== key) closeSafeRpc()
    if (!safeRpcOpening) {
      const opening = (deps.connectSafe
        ? deps.connectSafe(safeHandlers, dirs)
        : connect(deps.cwd, safeHandlers, dirs, deps.agent, { skipPermissions: false })
      ).then(rpc => {
        if (closed || safeRpcOpening !== opening) {
          void rpc.close().catch(() => {})
          throw new Error('Antigravity 会话已关闭。')
        }
        safeRpc = rpc
        safeRpcKey = key
        safeRpcOpening = undefined
        void rpc.closed.then(() => {
          if (safeRpc === rpc) {
            safeRpc = undefined
            safeRpcKey = ''
          }
        })
        return rpc
      }, error => {
        if (safeRpcOpening === opening) safeRpcOpening = undefined
        throw error
      })
      safeRpcOpening = opening
    }
    return safeRpcOpening
  }

  async function acquireRpc(signal) {
    if (!deps.skipPermissions?.()) {
      const mainRpc = deps.rpc?.()
      if (!mainRpc) throw new Error('Antigravity 会话尚未连接。')
      return {
        rpc: mainRpc,
        attach: (sid, sink) => deps.attach(sid, sink),
      }
    }
    const opening = ensureSafeRpc()
    const rpc = signal
      ? await new Promise((resolve, reject) => {
          if (signal.aborted) { reject(signal.reason ?? new Error('aborted')); return }
          const onAbort = () => reject(signal.reason ?? new Error('aborted'))
          signal.addEventListener('abort', onAbort, { once: true })
          opening.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value) },
            error => { signal.removeEventListener('abort', onAbort); reject(error) },
          )
        })
      : await opening
    return {
      rpc,
      attach: (sid, sink) => {
        safeSinks.set(sid, sink)
        return () => safeSinks.delete(sid)
      },
    }
  }

  function scheduleCleanup(rpc, childId, parentId) {
    if (!childId || childId === parentId) return
    const task = (async () => {
      try {
        await abortableRpc(rpc, 'session/close', { sessionId: childId }, undefined, CLOSE_TIMEOUT_MS)
      } catch {}
      try {
        const cleanFn = deps.cleanConversation ?? (id => runExec(executable(), ['conversations', 'clean', '--yes', id], { cwd: deps.cwd, timeout: CLEAN_TIMEOUT_MS }))
        await cleanFn(childId)
      } catch {}
    })().finally(() => cleanups.delete(task))
    cleanups.add(task)
  }

  async function enforceSafeMode(rpc, childId, configOptions, signal) {
    let current = configOptions
    const modeOption = Array.isArray(current) ? current.find(o => o.id === 'mode') : undefined
    if (modeOption) {
      const targetMode = selectSafeMode(modeOption)
      if (!targetMode) {
        if (!SAFE_MODES.includes(modeOption.currentValue)) {
          throw new Error('侧问模式无法降级权限，已中止请求。')
        }
        return current
      }
      if (modeOption.currentValue === targetMode) return current
      let res
      try {
        res = await abortableRpc(
          rpc,
          'session/set_config_option',
          { sessionId: childId, configId: 'mode', value: targetMode },
          signal,
          controller.controlTimeoutMs,
        )
      } catch (error) {
        if (signal.aborted || isAuthError(error)) throw error
        throw new Error('侧问模式权限降级失败，已中止请求：' + (error?.message ?? String(error)))
      }
      if (Array.isArray(res?.configOptions)) {
        current = res.configOptions
        const updated = current.find(o => o.id === 'mode')
        if (!updated || updated.currentValue !== targetMode) {
          throw new Error('侧问模式权限降级未生效，已中止请求。')
        }
      }
      return current
    }

    // If session/fork omitted configOptions while the main session is in a
    // permissive mode (e.g. auto / accept-edits), still fail closed unless we
    // can explicitly downgrade the fork to plan or default.
    const parentMode = deps.mode?.()
    if (!parentMode || SAFE_MODES.includes(parentMode)) return current
    let lastError
    for (const targetMode of SAFE_MODES) {
      if (signal.aborted) return current
      try {
        const res = await abortableRpc(
          rpc,
          'session/set_config_option',
          { sessionId: childId, configId: 'mode', value: targetMode },
          signal,
          controller.controlTimeoutMs,
        )
        if (Array.isArray(res?.configOptions)) {
          const updated = res.configOptions.find(o => o.id === 'mode')
          if (!updated || updated.currentValue !== targetMode) {
            lastError = new Error('侧问模式权限降级未生效，已中止请求。')
            continue
          }
          return res.configOptions
        }
        return current
      } catch (error) {
        if (signal.aborted || isAuthError(error)) throw error
        lastError = error
      }
    }
    throw new Error('侧问模式权限降级失败，已中止请求：' + (lastError?.message ?? '无法切换到受限模式'))
  }

  async function syncOptions(rpc, childId, configOptions, signal) {
    let current = await enforceSafeMode(rpc, childId, configOptions, signal)
    const desired = [
      ['model', deps.model?.()],
      ['thought_level', deps.effort?.()],
    ]
    for (const [id, value] of desired) {
      if (signal.aborted) return
      if (!optionHasValue(current, id, value)) continue
      try {
        const res = await abortableRpc(rpc, 'session/set_config_option', { sessionId: childId, configId: id, value }, signal, controller.controlTimeoutMs)
        if (Array.isArray(res?.configOptions)) current = res.configOptions
      } catch (error) {
        if (signal.aborted || isAuthError(error)) throw error
      }
    }
  }

  const capability = {
    async ask(prompt, options = {}) {
      if (options.signal?.aborted) return { answer: null }
      if (closed || deps.closed?.()) return { answer: null, error: 'Antigravity 会话已关闭或尚未就绪。' }
      const owner = new AbortController()
      active.add(owner)
      const signal = options.signal ? AbortSignal.any([owner.signal, options.signal]) : owner.signal
      const parentId = deps.sessionId?.()
      let rpc
      let childId
      let detach
      let timer
      let timedOut = false
      let toolAttempted = false
      let settled = false
      let streamed = ''

      const cancelChild = () => {
        if (rpc && childId) {
          try { void rpc.notify('session/cancel', { sessionId: childId }) } catch {}
        }
      }

      const onAbort = () => cancelChild()
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        const acquired = await acquireRpc(signal)
        rpc = acquired.rpc
        if (signal.aborted || closed || deps.closed?.()) return { answer: null }

        const meta = { antigravity: { systemPrompt: { append: SIDE_SYSTEM_PROMPT } } }
        const openChild = (method, params) => {
          const timeoutMs = controller.controlTimeoutMs
          const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
          const combined = combineSignals([signal, timeoutSignal])
          if (combined?.aborted) {
            if (timeoutSignal?.aborted && !signal.aborted) {
              return Promise.reject(new Error('创建侧问会话超时。'))
            }
            return Promise.reject(combined.reason ?? new Error('aborted'))
          }
          const raw = rpc.request(method, params)
          if (!combined) return raw
          return new Promise((resolve, reject) => {
            let abandoned = false
            // If the caller aborts OR the control timeout fires while session/fork
            // is in flight, still hide, close, and clean up the late-arriving session.
            const onCancel = () => {
              abandoned = true
              raw.catch(() => {})
              if (timeoutSignal?.aborted && !signal.aborted) {
                reject(new Error('创建侧问会话超时。'))
              } else {
                reject(combined.reason ?? new Error('aborted'))
              }
            }
            combined.addEventListener('abort', onCancel, { once: true })
            raw.then(
              value => {
                combined.removeEventListener('abort', onCancel)
                if (abandoned) {
                  if (value?.sessionId && value.sessionId !== parentId) {
                    rememberHidden(value.sessionId)
                    scheduleCleanup(rpc, value.sessionId, parentId)
                  }
                  return
                }
                resolve(value)
              },
              error => {
                combined.removeEventListener('abort', onCancel)
                if (!abandoned) reject(error)
              },
            )
          })
        }
        if (!parentId) {
          return { answer: null, error: '当前主会话尚未就绪，暂时无法读取对话上下文进行侧问或摘要。' }
        }
        if (!supportsFork(rpc)) {
          return { answer: null, error: '当前 agy 版本不支持 ACP session/fork，无法读取主会话上下文进行侧问或摘要。' }
        }
        let opened
        try {
          opened = await openChild('session/fork', { sessionId: parentId, cwd: deps.cwd, mcpServers: [], _meta: meta })
        } catch (error) {
          if (signal.aborted || closed) return { answer: null }
          if (isForkUnavailableError(error)) {
            return { answer: null, error: '当前主会话上下文暂不可用于分叉，无法执行侧问或摘要。' }
          }
          throw error
        }
        childId = opened?.sessionId
        if (!childId || childId === parentId) throw new Error('Antigravity 未能创建独立的侧问会话。')
        rememberHidden(childId)
        if (signal.aborted || closed || deps.closed?.()) return { answer: null }

        const timeoutController = new AbortController()
        const promptSignal = AbortSignal.any([signal, timeoutController.signal])
        timer = setTimeout(() => {
          timedOut = true
          cancelChild()
          timeoutController.abort(new Error('timeout'))
        }, deps.timeoutMs ?? SIDE_TIMEOUT_MS)

        detach = acquired.attach(childId, {
          update: u => {
            if (settled || promptSignal.aborted || toolAttempted) return
            if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text) {
              streamed += u.content.text
              options.onText?.(u.content.text)
            } else if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
              // Strictly tool-less (Codex parity): cancel immediately if the
              // side fork still attempts to invoke a tool.
              toolAttempted = true
              cancelChild()
            }
          },
          permission: async () => {
            toolAttempted = true
            cancelChild()
            return { outcome: { outcome: 'cancelled' } }
          },
          elicit: async () => ({ action: 'cancel' }),
        })

        await syncOptions(rpc, childId, opened.configOptions, promptSignal)
        if (signal.aborted || closed || deps.closed?.()) return { answer: null }
        if (timedOut) return { answer: null, error: '侧问请求超时。' }

        const result = await abortableRpc(rpc, 'session/prompt', {
          sessionId: childId,
          prompt: [{ type: 'text', text: prompt }],
        }, promptSignal)

        if (signal.aborted || closed) return { answer: null }
        if (toolAttempted) {
          return { answer: null, error: '侧问模式不允许调用工具，请基于当前对话上下文提问。' }
        }
        if (timedOut) return { answer: null, error: '侧问请求超时。' }
        const answer = streamed.trim()
        if (result?.stopReason === 'cancelled' && !answer) return { answer: null }
        if (!answer) return { answer: null, error: '未收到侧问回复。' }
        return { answer }
      } catch (error) {
        if (signal.aborted || closed) return { answer: null }
        if (toolAttempted) return { answer: null, error: '侧问模式不允许调用工具，请基于当前对话上下文提问。' }
        if (timedOut) return { answer: null, error: '侧问请求超时。' }
        if (isAuthError(error)) return { answer: null, error: 'agy 需要重新授权。请运行 /login，然后继续会话。' }
        return { answer: null, error: error?.message ?? String(error) }
      } finally {
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        detach?.()
        active.delete(owner)
        if (rpc && childId) scheduleCleanup(rpc, childId, parentId)
      }
    },
  }

  const controller = {
    capability,
    controlTimeoutMs: deps.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
    reset: cancelAll,
    close() {
      closed = true
      cancelAll()
    },
    flushCleanups() {
      return Promise.allSettled([...cleanups])
    },
  }
  return controller
}
