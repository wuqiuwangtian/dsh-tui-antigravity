#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const identities = process.env.AGY_FIXTURE_IDENTITIES
const account = identities && existsSync(identities) ? readFileSync(identities, 'utf8') : undefined
if (process.argv.includes('--version') || process.argv.includes('--help')) {
  console.log('Fixture ACP 1')
  process.exit(0)
}
if (process.argv[2] === 'remote-control') {
  const args = process.argv.slice(3)
  appendFileSync(process.env.AGY_FIXTURE_REMOTE_LOG, args.join(' ') + '\n')
  if (args[0] === 'status') console.log('Daemon status: inactive')
  process.exit(0)
}
if (process.argv[2] === 'conversations') {
  const args = process.argv.slice(3)
  if (process.env.AGY_FIXTURE_CLEAN_LOG) appendFileSync(process.env.AGY_FIXTURE_CLEAN_LOG, args.join(' ') + '\n')
  console.log('Deleted conversation(s).')
  process.exit(0)
}
if (process.argv.includes('--login')) {
  console.log('https://accounts.google.com/o/oauth2/auth?test=1')
  if (process.env.AGY_FIXTURE_CALLBACK) setTimeout(() => process.exit(process.env.AGY_FIXTURE_CALLBACK === 'failed' ? 1 : 0), 100)
  for await (const code of createInterface({ input: process.stdin })) {
    if (identities && ['code-A', 'code-B'].includes(code)) {
      writeFileSync(identities, code.slice(-1))
      process.exit(0)
    }
    process.exit(code === 'fixture-code' ? 0 : 1)
  }
  process.exit(1)
}
if (process.argv.includes('-p')) {
  console.log(JSON.stringify({ event: 'command_result', command: { name: 'usage', data: { groups: [
    { name: 'Example', buckets: [{ name: 'Week', remaining_fraction: 0.75 }] }] } } }))
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', num_turns: 0 } }))
  process.exit(0)
}
let sessionId = account ? 'fixture-account-' + account : 'fixture-session'
const listedSessionId = sessionId
const initialConfigOptions = process.env.AGY_FIXTURE_CONFIG ? JSON.parse(process.env.AGY_FIXTURE_CONFIG) : undefined
const configOptions = initialConfigOptions ? structuredClone(initialConfigOptions) : undefined
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
const update = (u, sid = sessionId) => send({ method: 'session/update', params: { sessionId: sid, update: u } })
let prompting
let cancelDelayMs = 0
let cancelAuthError = false
let mainOpened = false
let forkSeq = 0
const sideSessions = new Map()
const sidePrompting = new Map()
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(line)
  if (method && process.env.AGY_FIXTURE_RPC_LOG) {
    appendFileSync(process.env.AGY_FIXTURE_RPC_LOG, JSON.stringify({
      pid: process.pid, method, cwd: process.cwd(),
      skipPermissions: process.argv.includes('--dangerously-skip-permissions'),
      ...(params?.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params?.configId ? { configId: params.configId, value: params.value } : {}),
      ...(params?._meta?.antigravity?.systemPrompt?.append ? { hasSideSystemPrompt: true } : {}),
    }) + '\n')
  }
  switch (method) {
    case 'initialize': send({ id, result: {
      protocolVersion: 1,
      agentCapabilities: process.env.AGY_FIXTURE_NO_FORK ? {} : { sessionCapabilities: { fork: {}, close: {}, list: {} } },
      authMethods: [],
    } }); break
    case 'session/list':
      if (process.env.AGY_FIXTURE_HANG_LIST) break
      if (process.env.AGY_FIXTURE_WORKSPACE) {
        if (process.env.AGY_FIXTURE_STRICT_LIST && params?.cwd && params.cwd !== process.env.AGY_FIXTURE_WORKSPACE) {
          send({ id, result: { sessions: [] } })
          break
        }
        send({ id, result: params.cursor ? { sessions: [] } : {
          sessions: [{ sessionId, cwd: process.env.AGY_FIXTURE_WORKSPACE, title: 'catalog fixture' }], nextCursor: 'second',
        } })
        break
      }
      if (process.env.AGY_FIXTURE_EMPTY_CATALOG || (identities && !account)) { send({ id, result: { sessions: [] } }); break }
      send({ id, result: { sessions: [
        { sessionId: listedSessionId, cwd: process.cwd(), title: 'fixture' },
        ...[...sideSessions.keys()].map(sid => ({ sessionId: sid, cwd: process.cwd(), title: 'side ' + sid })),
        { sessionId: 'foreign', cwd: '/another-project', title: 'other' },
      ] } })
      break
    case 'session/load': mainOpened = true; send({ id, result: { sessionId, ...(configOptions ? { configOptions } : {}) } }); break
    case 'session/new': {
      if (process.env.AGY_FIXTURE_SIGNIN || (identities && !account)) { send({ id, error: { code: -32000, message: 'Authentication required' } }); break }
      if (mainOpened && params?._meta?.antigravity?.systemPrompt?.append) {
        const sid = 'side-new-' + (++forkSeq)
        const opts = configOptions ? structuredClone(configOptions) : undefined
        sideSessions.set(sid, { configOptions: opts })
        send({ id, result: { sessionId: sid, ...(opts ? { configOptions: opts } : {}) } })
        break
      }
      mainOpened = true
      if (process.env.AGY_FIXTURE_FRESH_ID) sessionId = 'fresh-session'
      if (process.env.AGY_FIXTURE_GUIDE) update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'antigravity-guide', description: 'Fixture guide' }],
      })
      send({ id, result: { sessionId, ...(configOptions ? { configOptions } : {}) } })
      break
    }
    case 'session/fork': {
      if (process.env.AGY_FIXTURE_FORK_MISSING) {
        send({ id, error: { code: -32002, message: 'trajectory not found' } })
        break
      }
      const sid = 'fork-' + (++forkSeq)
      const opts = initialConfigOptions ? structuredClone(initialConfigOptions) : undefined
      sideSessions.set(sid, { configOptions: opts, parentId: params.sessionId })
      const reply = () => send({ id, result: { sessionId: sid, ...(opts ? { configOptions: opts } : {}) } })
      if (process.env.AGY_FIXTURE_SLOW_FORK) setTimeout(reply, 120)
      else reply()
      break
    }
    case 'session/close':
      send({ id, result: {} })
      break
    case 'session/set_config_option': {
      const isSide = Boolean(params?.sessionId && sideSessions.has(params.sessionId))
      const targetOpts = isSide
        ? sideSessions.get(params.sessionId).configOptions
        : configOptions
      const option = targetOpts?.find(o => o.id === params.configId)
      if (!option) { send({ id, error: { code: -32602, message: 'Unknown option' } }); break }
      if (isSide && params.configId === 'mode') {
        if (process.env.AGY_FIXTURE_FAIL_SIDE_MODE === 'error') {
          send({ id, error: { code: -32603, message: 'mode switch denied' } })
          break
        }
        if (process.env.AGY_FIXTURE_FAIL_SIDE_MODE === 'noop') {
          send({ id, result: { configOptions: targetOpts } })
          break
        }
      }
      option.currentValue = params.value
      send({ id, result: { configOptions: targetOpts } })
      break
    }
    case 'session/prompt': {
      const targetSid = params.sessionId
      const text = params.prompt[0].text
      if (targetSid && sideSessions.has(targetSid)) {
        if (text.includes('side-slow')) {
          sidePrompting.set(targetSid, id)
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HALF' } }, targetSid)
          break
        }
        if (text.includes('side-tool-then-answer')) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BEFORE_TOOL' } }, targetSid)
          update({ sessionUpdate: 'tool_call', toolCallId: 'side-tc-fast', kind: 'read', name: 'read_file', title: 'Read fast', status: 'completed' }, targetSid)
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_TOOL' } }, targetSid)
          send({ id, result: { stopReason: 'end_turn' } })
          break
        }
        if (text.includes('side-tool-call')) {
          sidePrompting.set(targetSid, id)
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking...' } }, targetSid)
          update({ sessionUpdate: 'tool_call', toolCallId: 'side-tc-1', kind: 'read', name: 'read_file', title: 'Read secret', status: 'in_progress' }, targetSid)
          break
        }
        if (text.includes('side-perm')) {
          sidePrompting.set(targetSid, id)
          send({ id: 'side-perm-' + targetSid, method: 'session/request_permission', params: { sessionId: targetSid,
            toolCall: { toolCallId: 'side-exec', title: 'Run rm' },
            options: [{ optionId: 'no', kind: 'reject_once', name: 'Deny' }, { optionId: 'yes', kind: 'allow_once', name: 'Allow' }] } })
          break
        }
        if (text.includes('side-empty')) {
          send({ id, result: { stopReason: 'end_turn' } })
          break
        }
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'INTERNAL_THOUGHT' } }, targetSid)
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SIDE_' } }, targetSid)
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ANSWER:' + targetSid } }, targetSid)
        send({ id, result: { stopReason: 'end_turn' } })
        break
      }
      if (text === 'steer-hang' && prompting !== undefined) break
      if (text === 'steer-fail' && prompting !== undefined) { send({ id, error: { code: -32603, message: 'busy' } }); break }
      if (text === 'steer-ok') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED' } })
        send({ id, result: { stopReason: 'end_turn' } })
        break
      }
      if (text.startsWith('steer-handoff') && prompting !== undefined) {
        // Real agy acp protocol: resolve the previous in-flight session/prompt
        // immediately and transfer turn-completion ownership to the new steer.
        const prevId = prompting
        prompting = id
        send({ id: prevId, result: { stopReason: 'end_turn' } })
        if (text === 'steer-handoff-finish') {
          const activeId = id
          setTimeout(() => {
            if (prompting !== activeId) return
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'step-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'STEP1_OK' } }] })
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HANDOFF_REPLY' } })
            prompting = undefined
            send({ id: activeId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 12, cachedReadTokens: 50 } } })
          }, 120)
        } else if (text === 'steer-handoff-partial-error') {
          const activeId = id
          setTimeout(() => {
            if (prompting !== activeId) return
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL_TEXT' } })
            setTimeout(() => {
              if (prompting !== activeId) return
              prompting = undefined
              send({ id: activeId, error: { code: -32001, message: 'connection interrupted' } })
            }, 30)
          }, 40)
        } else if (text === 'steer-handoff-slow-cancel') {
          cancelDelayMs = 300
        } else if (text === 'steer-handoff-streaming') {
          const activeId = id
          setTimeout(() => {
            if (prompting !== activeId) return
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STREAM_PART_1' } })
          }, 20)
        }
        break
      }
      if (text === 'steer-reject-after-chunk' && prompting !== undefined) {
        // First steer emits another chunk while still owning the turn, then rejects
        // this second steer with busy, and finally completes cleanly.
        const activeId = prompting
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STREAM_PART_2' } })
        setTimeout(() => {
          send({ id, error: { code: -32603, message: 'busy' } })
          setTimeout(() => {
            if (prompting !== activeId) return
            prompting = undefined
            send({ id: activeId, result: { stopReason: 'end_turn' } })
          }, 30)
        }, 20)
        break
      }
      prompting = id
      if (text === 'exit') process.exit(1)
      if (text === 'wait') break
      if (text === 'wait-auth-error') {
        cancelAuthError = true
        break
      }
      if (text === 'slow-ok') {
        const activeId = id
        setTimeout(() => {
          if (prompting !== activeId) return
          prompting = undefined
          send({ id: activeId, result: { stopReason: 'end_turn' } })
        }, 40)
        break
      }
      if (text === 'step-tool') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'step-1', kind: 'execute', name: 'run_command', title: 'sleep 3', status: 'in_progress' })
        break
      }
      if (text === 'edit') {
        send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
          toolCall: { toolCallId: 'edit', title: 'Edit file' },
          options: [{ optionId: 'no', kind: 'reject_once', name: 'Deny' }, { optionId: 'yes', kind: 'allow_once', name: 'Allow' }] } })
        break
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: account ? 'CONFIRMED-ACCOUNT-' + account : 'OK' } })
      prompting = undefined
      send({ id, result: { stopReason: 'end_turn' } })
      break
    }
    case 'session/cancel':
      if (params?.sessionId && sidePrompting.has(params.sessionId)) {
        const activeSideId = sidePrompting.get(params.sessionId)
        sidePrompting.delete(params.sessionId)
        send({ id: activeSideId, result: { stopReason: 'cancelled' } })
        break
      }
      if (prompting !== undefined) {
        const activeId = prompting
        const delay = cancelDelayMs
        const authErr = cancelAuthError
        cancelDelayMs = 0
        cancelAuthError = false
        if (authErr) {
          prompting = undefined
          send({ id: activeId, error: { code: -32000, message: 'Authentication required' } })
        } else if (delay > 0) {
          setTimeout(() => {
            if (prompting !== activeId) return
            prompting = undefined
            send({ id: activeId, result: { stopReason: 'cancelled' } })
          }, delay)
        } else {
          prompting = undefined
          send({ id: activeId, result: { stopReason: 'cancelled' } })
        }
      }
      break
    default:
      if (typeof id === 'string' && id.startsWith('side-perm-')) {
        const targetSid = id.slice('side-perm-'.length)
        const activeSideId = sidePrompting.get(targetSid)
        sidePrompting.delete(targetSid)
        if (activeSideId !== undefined) send({ id: activeSideId, result: { stopReason: 'cancelled' } })
      } else if (id === 'permission') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.outcome.optionId ?? 'cancelled' } })
        const activeId = prompting
        prompting = undefined
        send({ id: activeId, result: { stopReason: 'end_turn' } })
      }
  }
}
