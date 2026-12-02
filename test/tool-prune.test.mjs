import test from 'node:test'
import assert from 'node:assert/strict'
import { Session, KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { resolveConfig } from '../lib/engine/base.js'
import {
  TOOL_PRUNE_DEFAULTS,
  applyPrunings,
  classifyBashCommand,
  collectStaleScreenResults,
  collectTurnToolResults,
  digestText,
  isPrunableTool,
  resolveToolPruneConfig,
  selectTurnPrunings,
  toolPruneGainOk,
} from '../lib/tool-prune.js'

const header = { version: 4, id: 's', createdAt: Date.now(), cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }

function makeSession(events) {
  const session = Session.create('s', [], header)
  for (const event of events) {
    const { type, data, opts } = event
    session.append(type, data, opts)
  }
  return session
}

function toolResult(seq, text, options = {}) {
  const { toolCallId = 'c1', isError = false, turn = 1 } = options
  const exitCode = Object.hasOwn(options, 'exitCode') ? options.exitCode : 0
  return {
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: toolCallId },
        toolCallId,
        content: [{ type: 'text', text }],
        isError,
        id: `r${seq}`,
      },
      ...(exitCode === undefined ? {} : { meta: { 'dsh-go/companion-result': { exitCode } } }),
    },
    opts: { surfaceOp: 'append' },
  }
}

function assistantCall(toolCallId = 'c1', name = 'bash', command = "python3 -c 'print(1)'") {
  return {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: toolCallId, name, arguments: JSON.stringify({ command }) }],
      },
    },
    opts: { surfaceOp: 'append' },
  }
}

function userMessage() {
  return {
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: '跑一下' }], source: { kind: 'user' } },
    opts: { surfaceOp: 'append' },
  }
}

test('只切成功、明确 exit 0、允许工具且超过阈值的工具结果', () => {
  const events = [
    { type: 'user/message', data: userMessage().data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall().data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(3, 'x'.repeat(12000)).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'write').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(5, 'y'.repeat(12000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c3').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(7, 'z'.repeat(12000), { toolCallId: 'c3', exitCode: 1 }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c4').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(9, 'small', { toolCallId: 'c4' }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c5').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(11, 'q'.repeat(12000), { toolCallId: 'c5', isError: true }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  const out = collectTurnToolResults(session, 1)
  assert.deepEqual(out.map((item) => item.seq), [3])
  assert.equal(out[0].toolName, 'bash')
  assert.equal(out[0].exitCode, 0)
  assert.ok(out[0].saved > 0)
})

test('工具白名单支持前缀，保护名单和未知前缀不切', () => {
  assert.equal(isPrunableTool('bash'), true)
  assert.equal(isPrunableTool('mcp__phone__screen'), true)
  assert.equal(isPrunableTool('mcp__phone__tap'), false)
  assert.equal(isPrunableTool('write'), false)
  assert.equal(isPrunableTool('mem_status'), false)
  assert.equal(isPrunableTool('custom_tool'), false)
})

test('未知 exitCode 的 bash 不切；非 bash 允许由 isError 判断', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(12000), { exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'web_fetch').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(12000), { toolCallId: 'c2', exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  const out = collectTurnToolResults(session, 1)
  assert.deepEqual(out.map((item) => item.seq), [4])
  assert.equal(out[0].toolName, 'web_fetch')
})

test('bash 的读证据命令不切；跑脚本/网络的大输出才切', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1', 'bash', 'cat big.log').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(12000), { toolCallId: 'c1' }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectTurnToolResults(session, 1), [])

  const readEvents = [
    { type: 'assistant/message', data: assistantCall('c2', 'bash', 'grep -R foo .').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(12000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
  ]
  const readSession = makeSession(readEvents)
  assert.deepEqual(collectTurnToolResults(readSession, 1), [])
})

test('指针只留工具、大小、seq 和取回入口，不写命令与内容', () => {
  const text = digestText({ seq: 42, toolName: 'bash', exitCode: 0, tokens: 18200, command: 'grep -RniE "bm25" lib', summary: '80 行' })
  assert.match(text, /^\[tool\] bash/)
  assert.match(text, /seq 42/)
  assert.match(text, /exit 0/)
  assert.match(text, /18200 tokens/)
  assert.doesNotMatch(text, /grep/)
  assert.doesNotMatch(text, /80 行/)
  assert.ok(text.length < 120, `指针过长: ${text.length}`)
})

test('每轮结果数和 token 预算都会封顶', () => {
  const events = []
  for (let i = 0; i < 20; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`).data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(3 + i * 2, 'x'.repeat(12000), { toolCallId: `c${i}` }).data, opts: { surfaceOp: 'append' } })
  }
  const session = makeSession(events)
  const out = selectTurnPrunings(session, 1, { maxResultsPerTurn: 3, maxTokensPerTurn: 1_000_000 })
  assert.equal(out.selected.length, 3)
})

test('替换单条 tool/result：配对、surface 长度、seq 顺序不变，不写 compaction', () => {
  const events = [userMessage(), assistantCall(), toolResult(3, 'x'.repeat(12000))]
  const session = makeSession(events)
  const beforeNodes = [...session.surface.nodes]
  const beforeMessages = session.deriveMessages().length
  const selected = selectTurnPrunings(session, 1).selected
  assert.equal(selected.length, 1)
  const out = applyPrunings(session, selected)
  assert.equal(out.pruned.length, 1)
  assert.equal(out.failed.length, 0)
  assert.equal(session.surface.nodes.length, beforeNodes.length)
  assert.equal(session.surface.nodes.at(-1), out.pruned[0].replacementSeq)
  assert.equal(session.deriveMessages().length, beforeMessages)
  const last = session.deriveMessages().at(-1)
  assert.equal(last.role, 'tool')
  assert.equal(last.toolCallId, 'c1')
  assert.match(last.content[0].text, /seq 3/)
  assert.equal(session.snapshotEvents().some((event) => event.type === 'compaction/start' || event.type === 'compaction/summary'), false)
})

test('单条替换失败只跳过该条，不抛整轮', () => {
  const session = makeSession([assistantCall(), toolResult(2, 'x'.repeat(12000))])
  const selected = selectTurnPrunings(session, 1).selected
  const fakeSession = {
    surface: { nodes: [] },
    append: () => { throw new Error('should not append') },
  }
  const out = applyPrunings(fakeSession, selected)
  assert.equal(out.pruned.length, 0)
  assert.equal(out.failed.length, 1)
  assert.match(out.failed[0].reason, /not on the current surface/)
})


test('引擎配置接受 toolPrune 键，并保留查询门槛/旧屏开关', () => {
  assert.doesNotThrow(() => resolveConfig({ thresholdRatio: 0.5, toolPrune: { mode: 'shadow' } }))
  const prune = resolveToolPruneConfig({ mode: 'shadow', bashQueryMinTokens: 800, staleScreens: false })
  assert.equal(prune.mode, 'shadow')
  assert.equal(prune.bashQueryMinTokens, 800)
  assert.equal(prune.staleScreens, false)
})


test('给回合范围时只扫本回合，结果与全量扫描一致', () => {
  const events = [userMessage(), assistantCall(), toolResult(3, 'x'.repeat(12000))]
  const session = makeSession(events)
  const full = selectTurnPrunings(session, 1)
  const ranged = selectTurnPrunings(session, 1, undefined, { fromSeq: 1, toSeq: 4 })
  assert.deepEqual(ranged.selected.map((item) => item.seq), full.selected.map((item) => item.seq))
  assert.equal(ranged.selected[0].tokens, full.selected[0].tokens)
})

test('默认每轮预算 30k：两条大结果能一起切，不被 20k 挡住', () => {
  const events = []
  for (let i = 0; i < 4; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`).data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(3 + i * 2, 'x'.repeat(40000), { toolCallId: `c${i}` }).data, opts: { surfaceOp: 'append' } })
  }
  const out = selectTurnPrunings(makeSession(events), 1)
  assert.equal(out.selected.length, 2)
  assert.ok(out.savedTotal <= TOOL_PRUNE_DEFAULTS.maxTokensPerTurn)
  assert.ok(out.savedTotal > 20000)
})


test('收益门槛：省得太少或切点太靠前时整轮不切', () => {
  const cfg = { minSaved: 800, minSavedRatio: 0.35, minPrefixShare: 0.5 }
  assert.equal(toolPruneGainOk({ savedTotal: 800, tailTokens: 1000, prefixShare: 0.8 }, cfg), true)
  assert.equal(toolPruneGainOk({ savedTotal: 799, tailTokens: 1000, prefixShare: 0.8 }, cfg), false)
  assert.equal(toolPruneGainOk({ savedTotal: 1000, tailTokens: 4000, prefixShare: 0.8 }, cfg), false)
  assert.equal(toolPruneGainOk({ savedTotal: 2000, tailTokens: 1000, prefixShare: 0.4 }, cfg), false)
})


test('bash 分段：读证据保护，查询命令用更低阈值，普通脚本仍按 1500', () => {
  assert.equal(classifyBashCommand('grep -R foo .'), 'read')
  assert.equal(classifyBashCommand("sed -n '1,20p' a.js"), 'read')
  assert.equal(classifyBashCommand('gh api repos/a/b'), 'query')
  assert.equal(classifyBashCommand("cd /tmp && python3 - <<'PY'\nprint(1)\nPY"), 'query')
  assert.equal(classifyBashCommand('bash build.sh'), 'run')

  const queryEvents = [
    { type: 'assistant/message', data: assistantCall('c1', 'bash', 'gh api repos/a/b').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(3000), { toolCallId: 'c1' }).data, opts: { surfaceOp: 'append' } },
  ]
  const querySession = makeSession(queryEvents)
  assert.deepEqual(collectTurnToolResults(querySession, 1).map((item) => item.seq), [])
  const query = collectTurnToolResults(querySession, 1, { bashQueryMinTokens: 800 })
  assert.deepEqual(query.map((item) => item.seq), [2])
  assert.equal(query[0].commandClass, 'query')

  const runEvents = [
    { type: 'assistant/message', data: assistantCall('c2', 'bash', 'bash build.sh').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(3000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
  ]
  assert.deepEqual(collectTurnToolResults(makeSession(runEvents), 1, { bashQueryMinTokens: 800 }), [])
})

test('旧屏过期：当前回合读到新屏时，更早的屏幕即使不大也能进候选', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'a'.repeat(4000), { toolCallId: 'c1', turn: 1 }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'b'.repeat(4000), { toolCallId: 'c2', turn: 2 }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectStaleScreenResults(session, 2, { staleScreens: false }), [])
  const stale = collectStaleScreenResults(session, 2, { staleScreens: true })
  assert.deepEqual(stale.map((item) => item.seq), [2])
  assert.equal(stale[0].reason, 'stale-screen')
  assert.equal(stale[0].newerSeq, 4)
  assert.match(stale[0].digest, /旧屏/)
  assert.match(stale[0].digest, /seq 4/)
  // 新屏本身不在旧屏候选里
  assert.equal(stale.some((item) => item.seq === 4), false)
  // 当前回合没有读屏时不触发
  assert.deepEqual(collectStaleScreenResults(session, 3, { staleScreens: true }), [])
})


test('旧屏成批：连续读屏后只留最新一屏，旧屏一起进候选', () => {
  const events = []
  for (let i = 1; i <= 10; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`, 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(i * 2, 's'.repeat(2000), { toolCallId: `c${i}`, turn: i }).data, opts: { surfaceOp: 'append' } })
  }
  const session = makeSession(events)
  const out = selectTurnPrunings(session, 10, { staleScreens: true, staleScreenMinTokens: 200 }, { fromSeq: 19, toSeq: 20 })
  assert.equal(out.candidates.length, 9)
  assert.deepEqual(out.candidates.map((item) => item.seq), [2, 4, 6, 8, 10, 12, 14, 16, 18])
  assert.equal(out.candidates.every((item) => item.reason === 'stale-screen'), true)
  assert.equal(out.selected.some((item) => item.seq === 20), false)
})


test('带图/附件的结果永不切，避免摘要丢图', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'c1' },
          toolCallId: 'c1',
          content: [{ type: 'text', text: '屏幕文字'.repeat(3000) }, { type: 'image', attachment: 'sha256:abc' }],
        },
      },
      opts: { surfaceOp: 'append' },
    },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectTurnToolResults(session, 1, { staleScreens: true }), [])
})


function makeTurnSession() {
  const header = { version: 4, id: 's', createdAt: Date.now(), cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const session = Session.create('s', [], header)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: '跑一下' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  const call = assistantCall()
  call.data.message.source = { kind: 'model' }
  session.append('assistant/message', call.data, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: "python3 -c 'print(1)'" }) })
  session.append('tool/result', toolResult(5, 'x'.repeat(12000)).data, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  return session
}

function validateSession(session) {
  restoreReleasedV4Artifact({
    header: session.header,
    events: session.snapshotEvents(),
    inheritedEventCount: 0,
  }, KNOWN_SESSION_EVENT_TYPES)
}

test('替换行必须在 turn 内：turn/end 之前写才合法', () => {
  const before = makeTurnSession()
  const first = selectTurnPrunings(before, 1)
  assert.equal(first.selected.length, 1)
  assert.equal(applyPrunings(before, first.selected).pruned.length, 1)
  before.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.doesNotThrow(() => validateSession(before))

  const after = makeTurnSession()
  const second = selectTurnPrunings(after, 1)
  after.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(applyPrunings(after, second.selected).pruned.length, 1)
  assert.throws(() => validateSession(after), /outside an open turn/)
})
