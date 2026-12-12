# How it works

The bundle has two halves:

- **Client half** (`client.js`) registers a right-sidebar tab type
  `native-shared-browser` and renders a real Electron `<webview>`. It acquires
  the guest through `globalThis.dshDesktop.browser.acquire(...)`, the same
  lease/partition carrier the shipped Browser tab uses, loads the pending URL
  once on `dom-ready`, and reports readiness on `did-finish-load`. A poller reads
  the Host command queue every 1.2 s, executes commands with
  `webview.executeJavaScript`, and posts the result back.
- **Host half** (`index.js`) keeps the command queue, registers one
  client↔host RPC handler on channel `/native-shared-browser` (`poll`,
  `result`), and registers the `native_shared_browser` tool for the agent.

The page belongs to the user: clicks and typing are native. The agent side is
plain JavaScript evaluation in the same guest, reached through an in-process
tool; the HTTP routes accept only this deployment's authenticated browser, so
the security boundary is "this DSH profile's own page", not "any local
process".

## Session binding

The right Sidebar is per Session: `@deepseek-ai/dsh-client-ui-sidebar-right`
keeps one docking surface per Session id, and its navigation controller
(`ctx.sidebarRight.openTab`) acts on the Session currently on screen. A page
opened by an agent therefore has to name the Session that asked for it, or it
lands in whichever panel the user happens to be looking at.

The Host attaches the calling agent's Session (`exec.agent.id`) to every queued
command. The client remembers the on-screen Session from
`ctx.sidebarRight.mounted`; on `open` it selects `command.session` through
`ctx.uiWorkspace.openSession` when that Session is not on screen, waits for the
selection to settle, and only then opens the tab, so the tab lands in the
panel's own Session surface. Each Session's tab body registers its
`<webview>` under its Session id (the slot is session-scoped and receives
`sessionId`), and later commands run against the webview of their own Session —
mounted Sessions keep their page alive while the user views another one.

A command for a Session whose tab was never opened fails with "call action
`open` first" rather than touching another Session's page.

## Agent tool

`native_shared_browser` queues one command and waits for the page to report it:

| Action | Arguments | Effect |
| --- | --- | --- |
| `open` | `url` | Open the shared tab (or navigate it). |
| `goto` | `url` | Navigate the mounted tab. |
| `eval` | `js` | Evaluate JavaScript in the page. |
| `click` | `selector` | Click the first match. |
| `type` | `selector`, `text` | Write text into the match. |

`wait_ms` bounds how long the call waits (1 s–40 s, default 15 s). A tab must
exist first: call `open` once. Commands the page never answers stay queued;
results are kept in a 200-entry ring.

## Transport

The page and the Host half talk over DSH's authenticated client↔host RPC
(`ctx.connection.rpc`), not over plugin-owned HTTP routes. DSH 0.3.0 removed
`ctx.connection.requestRejection`, and a page `fetch` does not carry the
deployment's browser credential; the old `commands`/`result` routes therefore
answered `503`/`401` and the page's poll retried forever. The RPC carrier is the
same authenticated connection DSH's own client uses, so the queue is reachable
only from this deployment's page.

## Why not the shipped Browser tab?

The shipped `@deepseek-ai/dsh-client-ui-sidebar-browser` owns its `<webview>`
inside its own React tree and exposes no toolbar slot or CDP/tool surface to
other plugins, so a community plugin cannot add a Share button to it or drive
it. The proper upstream fix would be a toolbar slot plus an explicit Share
action backed by a Host Remote (the same shape VS Code uses for its integrated
browser). This bundle is the community workaround: its own tab, same lease
carrier, local command queue.
