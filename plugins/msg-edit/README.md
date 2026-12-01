# dsh-msg-edit

Edit the model's own output in a Session, **in place**.

Clicking the pencil in a reply's action row takes that reply's row out of layout
and inserts a `contenteditable` area in its place, in the document flow — same
column width, same typography — with save and cancel beside it. Saving changes
both the transcript and the model context.

The durable log is never rewritten. What changes is the decision the next
request is built from.

## Why it works this way

The Session log is append-only, so an edit cannot be a rewrite. Each edit
appends one `plugin:msg-edit/revise` record carrying the decision, and a message
projection registered by the Host half turns that record into the model-visible
history.

Three findings drove that design, each verified against the shipped Harness
rather than read from documentation:

1. **An `assistant/message` cannot be a surface replacement.** It embeds its
   provider stream and is rejected when it carries `sourceEventSeqs`:
   `assistant/message embeds its source stream and cannot carry sourceEventSeqs`.
   So the compaction-style "shadow a range" trick is unavailable for the exact
   node that needs replacing.

2. **A `system/message` or `developer/message` replacement *can* shadow an
   assistant node**, but it cannot express "rewrite this text", and an empty
   replacement is a new node with its own `turn`/`step` requirements — it fails
   to restore unless the log happens to have that exact turn open.

3. **A message projection can rewrite a message in place.** It receives the
   history preceding the decision and returns the messages that changed, so an
   edit is a first-class projection outcome.

## Why editing is in place

There is no "assistant content" slot to contribute to. The only slot inside a
reply is its action row, and replacing the whole node renderer would take over
tool rows too.

**The action row is not inside the reply's row.** The Chat view renders a
reply's actions in the *Turn footer* — a separate `turn-tail` node — while the
text lives in an `assistant-step` node. An earlier version located the text by
walking up from the clicked button with
`button.closest('[data-chat-node-key]')`; that reaches the footer, which holds no
text, so **every** click reported "cannot be edited". The reply is now resolved
by identity first, then its rendered row by key:

```text
snapshot.order → node.data.finalNode.messageId === messageId   → the reply's node key
document.querySelectorAll('[data-chat-node-key="<key>"]')      → the rendered row
```

**The editor is not a floating box.** A second attempt drew a `position: fixed`
overlay measured against the viewport. It was not the message body, and it could
land off screen. The editor is now mounted *in the document flow*: a sibling
inserted directly after the row, with the row taken out of layout via
`display: none`. Because the editor is a normal child of the transcript column it
inherits that column's width — there is no measurement to get wrong and no
coordinate that can fall outside the viewport.

```text
row.parentElement.insertBefore(editor, row.nextSibling)
row.style.display = 'none'          → restored on cancel, save, and unload
```

The typography is copied from the row with `getComputedStyle`, so the editable
text looks like the text it replaces rather than like a form field. The editor is
plain DOM, not a React subtree: mounting it inside a React-managed list would
fight reconciliation, and a portal into the row would put a second editable
surface inside the node the Chat view owns.

**The body is `contenteditable`, not a `textarea`.** A textarea has no intrinsic
height: it must be measured and pinned with `scrollHeight`, and any mistake —
reading the height before layout, or clipping the overflow — leaves only the last
few lines visible. A third attempt did exactly that. A contenteditable block
grows with its content by itself, so the whole reply is always on screen and
there is no height formula left to get wrong. The draft is kept as literal text
(`textContent`, never Markdown re-interpretation), line breaks survive through
`white-space: pre-wrap`, and paste inserts the plain-text form.

Two other details matter:

- **The source text comes from the Chat snapshot, not the DOM.** The DOM holds
  rendered Markdown — syntax stripped, links rewritten — so comparing it against
  the source would fail for any formatted reply, and saving it back would turn
  formatting into literal characters.
- **The area is borderless and grows with its content**, so the whole reply stays
  visible while it is being edited.

## Addressing

Decisions name `messageId`, not a log position:

- it is what the browser has — the action row is handed exactly that;
- it survives a fork and a compaction, where a seq does not.

## Why there is exactly one editor

The two halves live in slots of **different scopes**, and that decides the shape
of the controller:

| Slot | Scope | `inject` receives |
|---|---|---|
| `conversation.chat.assistant-actions` | `session` | the Session id |
| `shell.overlay` | `root` | nothing |

An earlier version kept a `Map<sessionId, controller>` and resolved both slots
through it. The action row got its Session id, but the overlay — being
root-scoped — called `inject()` with no argument, so it keyed the map on
`undefined` and built a **second** controller. The button wrote to one store and
the editor rendered another, so a click did nothing at all.

The fix is not a lookup change: one editor can be open at a time, so a second
draft is unreachable state by construction. There is now **one** editor for the
frame, and the Session id travels with the click (`open({ sessionId, ... })`)
instead of with the registration.

## What an edit may change

Only `text` blocks are replaced; every other block keeps its position. Dropping
a `tool-call` block would orphan its result and the provider would reject the
next request, so an edit is scoped to the prose a human can see. A message with
no text block is not editable for the same reason.

**A truncated reply is a target, not an exception.** When a model call fails
after it has already streamed text — a content filter, a dropped connection, a
cut-off response — the Harness settles that delivered prefix as a durable
`assistant/message` carrying `interrupted: true`. The Chat view renders it with
the same action row as any other reply, so the pencil appears on it. Refusing
the save there ("this reply cannot be edited") was a bug: the row was offered
and then always rejected, and the reply a human most wants to repair is exactly
the one that got cut off. The edit stays honest in the only sense the design
promises — the durable prefix is still in the log, untouched, and the decision
is an appended record that disabling the plugin drops.

## What an edit reaches

An edit is one appended decision. Four readers consult it, and all four had to be
told about it — each was shipped broken once:

| Reader | How it sees the decision | Was broken because |
|---|---|---|
| Transcript row | the Chat builder is wrapped | — |
| Copy button | the footer's `closing` blocks are rewritten too | the copy text lives in the `turn-tail` node, not the row that renders the prose |
| Markdown export | `sessionQuery.readSession()` is wrapped | the export formats the raw log and consults no projection |
| Next model request | the projection runs inside the Session's own surface fold — what `deriveMessages()` reads | never broken |

The client-side readers are also *eager*: decisions are fetched as soon as this
page retains a Session, not on interaction. Fetching lazily made a page refresh
look like it undid the edit — the decision was still in the log, the page had
simply never asked.

The durable log is untouched by all four: the record is append-only and the
decision is the source of truth for every reader here.

## Known limitations

- **A step that settled no message has nothing to edit.** A call that failed
  before any text was delivered records an `assistant/attempt`, not an
  `assistant/message`, so there is no identity to address and no model-visible
  history to rewrite; the Chat view shows such a step without an action row.
  This is the Harness's own boundary, not a decision of this plugin.
- **Only model output.** User messages are not targets; `/rewind` already owns
  withdrawing a human prompt and refilling the composer.
- **A later compaction wins.** If a compaction shadows an edited message, the
  record becomes inert. That is deliberate: a decision about history the model
  no longer sees must never make the Session unreadable.
- **Decisions are loaded when this page holds the Session.** The client fetches
  decisions for the Sessions it retains as soon as the retained set changes, so a
  page load and a later session switch both pick them up. A change made in a
  *second* tab still waits for this page's retained set to change or a rebuild —
  a fetch storm on every list ping is not worth closing that hole.
- **Trajectory, waterfall and request-inspection views are unaffected** — they
  read the durable events, which still hold the original text.
- **The original is always recoverable.** Disabling the plugin restores the
  original text everywhere, because nothing was rewritten.

## Layout

| File | Role |
|---|---|
| `index.js` | Host half: the message projection, decision folding, and the `/api/session.message` route |
| `client.js` | Browser half: the pencil, the in-place editable area, and the transcript overlay |
| `package.json` | The `dsh.client` declaration the loader reads to find the browser half |
| `locale/*.json` | Metadata titles for the plugin list |
| `verify/` | The suites below |

## Installing it

Two lines, no bundle:

| Where | What | Why |
|---|---|---|
| `~/.dsh/profiles/web/cordis.patch.yml` | `- id: msg-edit`, `name: file:///C:/Users/q1505/.dsh/plugins/msg-edit/index.js` | The row itself. The browser half is found by walking up from this file to the nearest `package.json`, so the row does not have to name the package. |
| `~/.dsh/profiles/web/package.json` | `"dsh-msg-edit": "link:C:/Users/q1505/.dsh/plugins/msg-edit"` | The host half imports `@deepseek-ai/dsh-session`. A bare `@deepseek-ai/*` specifier is intercepted only for an importer inside the profiles tree, or inside a **linked root** whose own manifest declares that package as a peer (`dsh-app-boot`: `findInterceptionLayer` / `routeLinked`). The link is what puts this directory in that set. |

There is no `dsh.bundle` and no bundle patch: nothing installs, lists, enables or
removes it. The cost is reloading — a bundle can be reconciled with
`setBundle(enabled)`, a plain row cannot, so a change to `index.js` needs a DSH
restart (a change to `client.js` still only needs a rebuild).

## Verification

Run from this directory.

```sh
node --check index.js && node --check client.js

# The projection contract against the REAL session store: edit, supersession,
# tool-call preservation, physical round-trip, the "plugin uninstalled" case,
# the "unknown target" case, a delete record being rejected, the Markdown export
# carrying the replacement, and a projection registered after a Session exists
# still reaching it. 28 checks.
node --import ./verify/register-hook.mjs verify/projection.mjs

# The client half's static contract: loader envelope, dictionary parity, every
# requested label defined, the overlay's derive logic for BOTH node shapes that
# carry prose, that decisions are loaded on arrival rather than on interaction,
# that the editor is in flow rather than floating, and that no trace of deletion
# remains. 73 checks.
node verify/client.mjs

# The two halves wired together with a stub loader and a stub context: does
# apply() throw, does the pencil carry its Session, are decisions fetched for the
# retained Session only (and re-fetched when the retained set changes), is an
# editor inserted beside the row, does the row leave the layout, does cancelling
# restore it, and does a second open leave exactly one editor. 25 checks.
node verify/repro.mjs

# The in-place editor's DOM logic, extracted from the shipped bundle and run
# against a structure faithful to what the Chat view renders — including the
# separate footer row that broke the first version, the floating overlay that
# broke the second, and the measured textarea that broke the third. 39 checks.
node verify/inline.mjs

# The route against the RUNNING server, using the same signed browser-session
# cookie the browser holds. 11 checks.
node verify/route.mjs

# A real edit through the running server, folded back to prove the model context
# changed, then reverted with its records removed. 15 checks.
node --import ./verify/register-hook.mjs verify/end-to-end.mjs

# The truncated-reply regression: a call that fails after streaming text settles
# an interrupted message, which must be editable. Offline against the REAL
# session store and route, then a live write that reverts itself. 21 checks.
node --import ./verify/register-hook.mjs verify/interrupted.mjs

# The served client chunk equals the local file. Needs the running server.
node verify/client-graph.mjs
```

`verify/register-hook.mjs` exists because the DSH loader resolves a plugin's
bare `@deepseek-ai/*` imports through the profile's peer-dependency layer, which
plain `node` has no part in. It redirects exactly the declared peers onto the
installed Harness, so the suites exercise the real packages.

`verify/log-file.mjs` owns the one thing a suite must get right when it writes a
probe record into a **real** Session and then removes it again: the log is a
container of concatenated zstd frames, and a frame is not a unit of ownership —
the Host batches whatever it has buffered into one frame, so a probe record can
share a frame with events the Host appended around it. An earlier version of these
suites dropped whole frames, which deleted real history from a real Session and
left the log dense up to the hole and off by one after it: unloadable. Trimming is
now by line, and only when the records to drop form a contiguous tail; anything
else leaves the file untouched and reports a skip. Two inert ignorable records in
a log are a blemish, a seq gap is a broken Session.

### What each suite proves

- **projection.mjs** — an edit keeps the message identity and rewrites only the
  prose; a second edit supersedes the first; a tool call survives and its result
  is untouched; a physical round-trip preserves the decision; a log with records
  still restores when the plugin is absent; an unknown target is inert; a delete
  record is refused. Then the two readers that used to disagree with the
  transcript: the Markdown export returns the replacement for an edited log and
  the caller's own snapshot object for an unedited one, and a projection
  registered *after* its Session was created still reaches that Session's derived
  history — which is what the agent loop sends.
- **client.mjs** — the loader envelope and slot ids; all eight dictionaries have
  identical key sets; every label the code requests exists; the overlay rewrites
  an edited row's text, leaves a tool-only row alone, and preserves the tool
  call; the Turn footer's `closing` blocks — the copy text — are rewritten too,
  and the two node shapes go through one rewriter so they cannot disagree;
  decisions are fetched for retained Sessions on arrival and not on every list
  ping; the edited row leaves the layout and is restored afterwards; nothing
  about deletion remains in either half.
- **repro.mjs** — the plugin loads and exports an API; `apply()` does not throw;
  the action row is the only slot registered; the pencil carries its Session and
  can reach the Chat snapshot; decisions are loaded for the retained Session and
  never for an unretained one, and a change to the retained set loads again while
  a change to a retained row's own fields does not; a click inserts an editor
  beside the row and takes the row out of layout; the draft starts from the source
  text; the editor has no `position` and no viewport offset; cancelling restores
  the row and removes the editor; opening twice leaves exactly one editor; an
  unaddressable reply reports instead of opening. It also asserts the loader
  produced an API, because a loader that never ran would make every later
  assertion pass vacuously.
- **inline.mjs** — the first regression: walking up from the pencil reaches the
  Turn footer, which is not the row holding the text. The second: the editor is
  in document flow, so it has no position and no viewport rect, and it is
  inserted as a sibling with the row removed from layout and restored afterwards.
  Then the real logic: the reply resolves to its `assistant-step` node by identity
  and yields the raw Markdown; an unknown message, a tool-only message, and a
  missing binding resolve to nothing; the rendered row resolves by node key,
  tolerating a quote in the key and preferring a laid-out duplicate. It also
  guards against a false pass: if the plugin's module constants were not bound,
  every lookup would return nothing and the "resolves to nothing" checks would
  pass vacuously, so one check asserts the resolver is not vacuous.
- **route.mjs** — authorized GET returns `revision`/`edited` and no `deleted`;
  a missing session, a missing message id, a missing text, an unknown message,
  oversized text, and a non-JSON body each return their documented status.
- **end-to-end.mjs** — a real edit is accepted, read back, and folded into
  derived history; the identity survives; the durable log still holds the
  original; without the projection the original returns; the probe records are
  removed when they form a tail, and the log still restores strictly either way.
- **interrupted.mjs** — the regression this plugin shipped with: a reply settled
  with `interrupted: true` (a call that failed after streaming text) is accepted
  and rewritten, keeps its identity, keeps its tool calls, and leaves the durable
  prefix untouched; a second edit supersedes the first; a reply with no text block
  is still refused with 409, and an unknown identity is still 404; the physical
  round-trip keeps the decision and the no-projection fold returns the prefix.
  Then the same edit is sent to the running server through the real signed
  browser-session cookie, read back, reverted, and its records removed so the log
  still restores strictly — through `log-file.mjs`, which refuses to trim anything
  that would renumber a surviving event.
- **client-graph.mjs** — the running Host serves this plugin's client chunk
  byte-for-byte, with only its own source-map reference appended.
