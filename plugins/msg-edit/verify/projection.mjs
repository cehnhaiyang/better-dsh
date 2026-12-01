// Verify the host half against the REAL session store: the projection contract,
// the record shape, decision folding, and physical round-trip.
import { pathToFileURL } from 'node:url'

const root = 'C:/Users/q1505/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const { Session, appendPluginRecord, foldSurface } = await import(pathToFileURL(`${root}/dsh-session/lib/index.js`).href)
const llm = await import(pathToFileURL(`${root}/dsh-llm/lib/index.js`).href)
const { sessionFormatCatalog } = await import(pathToFileURL(`${root}/dsh-session-format-catalog/lib/index.js`).href)

const host = await import(pathToFileURL('C:/Users/q1505/.dsh/plugins/msg-edit/index.js').href)
const { RECORD_TYPE, apply, installExportView } = host

let passed = 0
const failures = []
const check = (label, condition, detail = '') => {
  if (condition) { passed += 1; return }
  failures.push(`${label}${detail === '' ? '' : ` — ${detail}`}`)
}

// Mount against a stub context so the REAL registered projection is under test.
const registered = []
let route
// `apply` installs the export view from a nested fiber that waits for
// `sessionQuery`, so the stub has to offer `inject` the way Cordis does.
let exportQuery
const stubCtx = {
  get: (name) => (name === 'sessions' ? { registerMessageProjection: (def) => { registered.push(def) } } : name === 'sessionQuery' ? exportQuery : undefined),
  effect: (run) => run(),
  inject: (_names, callback) => callback(stubCtx),
  connection: { fetch: { register: (spec) => { route = spec; return () => {} } } },
  logger: { warn: () => {} },
}
apply(stubCtx)
check('registers exactly one projection', registered.length === 1, `got ${registered.length}`)
const projection = registered[0]
check('projection owns the record type', projection?.type === RECORD_TYPE, String(projection?.type))
check('route serves GET and POST', route?.methods?.includes('GET') === true && route?.methods?.includes('POST') === true)
check('the route is the edit route', route?.path === '/api/session.message', String(route?.path))

// The export view is installed through that nested fiber, not by reaching into
// `ctx` at mount time: a profile without `sessionQuery` must still get the pencil.
{
  const seen = []
  const spy = { readSession: async () => { seen.push('called'); return { events: [] } } }
  const ctx2 = {
    get: (name) => (name === 'sessions' ? { registerMessageProjection: () => () => {} } : name === 'sessionQuery' ? spy : undefined),
    effect: (run) => run(),
    inject: (_names, callback) => callback(ctx2),
    connection: { fetch: { register: () => () => {} } },
    logger: { warn: () => {} },
  }
  apply(ctx2)
  await spy.readSession('x')
  check('apply installs the export view through the nested fiber', seen.length === 1, String(seen.length))
}

const HEADER = (id) => ({ version: 4, id, createdAt: 1_700_000_000_000, isSeeded: false, delegationDepth: 0 })

function build(id, { content, extra } = {}) {
  const session = Session.create(id, [], HEADER(id), 0, [projection])
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('sys') }, { surfaceOp: 'append' })
  session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: llm.createAssistantMessage({
      content: content ?? [{ type: 'text', text: 'answer one' }],
      source: { provider: 'p', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  if (extra !== undefined) extra(session)
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'success' } })
  return session
}

const assistantId = (session) => session.deriveMessages().find((m) => m.role === 'assistant')?.id
const textOf = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text).join('')

function roundTrip(session, projections) {
  const rows = [sessionFormatCatalog.encodeCurrentHeader(session.header, 0)]
  for (const event of session.snapshotEvents()) rows.push(sessionFormatCatalog.encodeCurrentEvent(event))
  const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
  for (const row of rows.slice(1)) restore.decodeRow(row)
  const artifact = restore.finish()
  const fold = foldSurface(artifact.events, projections)
  const messages = []
  for (const seq of fold.nodes) {
    const projected = fold.projectedMessages.get(seq)
    if (projected === null) continue
    const event = artifact.events[seq]
    const message = projected ?? (event.type === 'user/message' ? event.data : event.data.message)
    if (message === undefined || message.content.length === 0) continue
    messages.push(message)
  }
  return messages
}

// 1. Edit rewrites the prose and keeps the identity.
{
  const session = build('e1')
  const before = assistantId(session)
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [before], text: 'REWRITTEN' })
  const after = session.deriveMessages().find((m) => m.role === 'assistant')
  check('edit rewrites the text', textOf(after) === 'REWRITTEN', textOf(after))
  check('edit keeps the identity', after.id === before)
}

// 2. A second edit supersedes the first.
{
  const session = build('e2')
  const id = assistantId(session)
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [id], text: 'FIRST' })
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [id], text: 'SECOND' })
  check('second edit supersedes', textOf(session.deriveMessages().find((m) => m.role === 'assistant')) === 'SECOND')
}

// 3. Editing a message that carries a tool call keeps the call, text first.
{
  const session = build('e3', {
    content: [
      { type: 'text', text: 'let me look' },
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
    ],
    extra: (s) => {
      s.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' })
      s.append('tool/result', { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'body' }], source: { kind: 'tool', callId: 'c1' } } }, { surfaceOp: 'append' })
    },
  })
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [assistantId(session)], text: 'EDITED' })
  const message = session.deriveMessages().find((m) => m.role === 'assistant')
  check('edit keeps the tool call', message.content.some((b) => b.type === 'tool-call'), JSON.stringify(message.content.map((b) => b.type)))
  check('edit puts text first', message.content[0].type === 'text' && message.content[0].text === 'EDITED')
  check('the tool result is untouched', session.deriveMessages().some((m) => m.role === 'tool'))
}

// 4. Physical round-trip preserves the edit.
{
  const session = build('e4')
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [assistantId(session)], text: 'ROUNDTRIP' })
  const messages = roundTrip(session, [projection])
  check('round-trip keeps the edit', textOf(messages.at(-1)) === 'ROUNDTRIP', textOf(messages.at(-1)))
}

// 5. Restoring with NO projection registered still succeeds (plugin uninstalled).
{
  const session = build('e5')
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [assistantId(session)], text: 'X' })
  let ok = true
  try { roundTrip(session, []) } catch (error) { ok = false; failures.push(`uninstalled plugin broke restore — ${error.message}`) }
  check('uninstalled plugin leaves the log restorable', ok)
}

// 6. An unknown target is inert, not fatal.
{
  const session = build('e6')
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: ['does-not-exist'], text: 'X' })
  let ok = true
  let messages
  try { messages = roundTrip(session, [projection]) } catch (error) { ok = false; failures.push(`unknown target broke fold — ${error.message}`) }
  check('an unknown target is inert', ok && messages.some((m) => textOf(m) === 'answer one'))
}

// 7. Deletion is gone: a delete record must not silently empty anything.
{
  const session = build('e7')
  let threw = false
  try {
    appendPluginRecord(session, RECORD_TYPE, { op: 'delete', messageIds: [assistantId(session)] })
  } catch {
    threw = true
  }
  check('a delete record is rejected by the projection', threw)
}

// 8. The Markdown export reads the edited prose.
//
// `dsh-session-log-export` formats `sessionQuery.readSession()` verbatim, so the
// export had to carry the decisions too — the transcript export was the recorded
// text no matter what the browser showed.
{
  /** Build one edited Session and hand back its detached read snapshot. */
  const servedSession = () => {
    const session = build('export')
    appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [assistantId(session)], text: 'EXPORTED' })
    const rows = [sessionFormatCatalog.encodeCurrentHeader(session.header, 0)]
    for (const event of session.snapshotEvents()) rows.push(sessionFormatCatalog.encodeCurrentEvent(event))
    const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
    for (const row of rows.slice(1)) restore.decodeRow(row)
    return restore.finish()
  }
  const plainSession = () => {
    const session = build('export')
    const rows = [sessionFormatCatalog.encodeCurrentHeader(session.header, 0)]
    for (const event of session.snapshotEvents()) rows.push(sessionFormatCatalog.encodeCurrentEvent(event))
    const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
    for (const row of rows.slice(1)) restore.decodeRow(row)
    return restore.finish()
  }
  const assistantText = (events) => events.find((event) => event.type === 'assistant/message')?.data.message.content.find((block) => block.type === 'text')?.text

  // An unedited log is returned exactly as the caller returned it.
  const plain = plainSession()
  const original = async () => plain
  const query = { readSession: original }
  const undo = installExportView(query)
  check('the export view is installed', typeof undo === 'function')
  check('a second install is a no-op', installExportView(query) === undefined)
  check('an unedited log passes through untouched', await query.readSession() === plain)
  undo()
  check('the undo restores the original read', query.readSession === original)
  check('the undo frees the view for a later install', typeof installExportView(query) === 'function')

  // An edited log is rewritten on the way out, with the envelope intact and the
  // stored event object left alone.
  let served
  const query2 = { readSession: async () => (served = servedSession()) }
  const undo2 = installExportView(query2)
  const snapshot = await query2.readSession()
  const rawAssistant = served.events.find((event) => event.type === 'assistant/message')
  const assistant = snapshot.events.find((event) => event.type === 'assistant/message')
  check('the export carries the replacement', assistantText(snapshot.events) === 'EXPORTED', assistantText(snapshot.events))
  check('the rewritten event keeps its type', assistant.type === 'assistant/message')
  check('the rewritten event keeps its surface marker', assistant.surfaceOp === 'append')
  check('the stored event is left unmutated', assistantText([rawAssistant]) === 'answer one', assistantText([rawAssistant]))
  check('the stored event is not the returned one', assistant !== rawAssistant)
  undo2()
  check('the undo restores the recorded text', assistantText((await query2.readSession()).events) === 'answer one')
}

// 9. The live Session applies a projection registered after it was created.
//
// `SessionStore` hands its own `projections` array to every Session it prepares,
// and `registerMessageProjection` pushes into that array; so a plugin loaded
// after the Session was opened still reaches it. That array is what the agent
// loop reads through `deriveMessages()` when it builds the next request, which
// is the whole point of the edit: it has to be in the text the model sees.
{
  const projections = []
  const session = Session.create('live', [], HEADER('live'), 0, projections)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: llm.createAssistantMessage({ content: [{ type: 'text', text: 'answer one' }], source: { provider: 'p', model: 'm' } }),
    stream: [],
  }, { surfaceOp: 'append' })
  // The Session already exists; the plugin registers afterwards.
  projections.push(projection)
  appendPluginRecord(session, RECORD_TYPE, { op: 'edit', messageIds: [session.deriveMessages().find((message) => message.role === 'assistant').id], text: 'LATER' })
  check('a projection registered after creation is applied', textOf(session.deriveMessages().find((message) => message.role === 'assistant')) === 'LATER')
  check('the edit is durable in the log', session.snapshotEvents().some((event) => event.type === RECORD_TYPE))
}

console.log(`\n${passed} checks passed, ${failures.length} failed`)
for (const failure of failures) console.log(`FAIL  ${failure}`)
process.exitCode = failures.length === 0 ? 0 : 1
