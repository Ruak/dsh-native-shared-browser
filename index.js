/**
 * Host half of the native shared browser bundle.
 *
 * Keeps a small command queue that the Client half drains into the exact
 * Electron <webview> the user sees. The queue is plain memory: a local
 * single-user control channel, not persisted state.
 *
 * Access. The page drains the queue through DSH's authenticated client↔host
 * RPC (`ctx.connection.rpc`, channel `native-shared-browser`), not through a
 * plugin-owned HTTP route: a page fetch cannot carry DSH 0.3's browser
 * credential, and an anonymous route would expose the queue to any local
 * process. The agent gets the same queue in-process through the
 * `native_shared_browser` tool.
 */

import { randomUUID } from 'node:crypto';

const PENDING = new Map();
const RESULTS = new Map();
const MAX_RESULTS = 200;
const DEFAULT_WAIT_MS = 15000;
const MAX_WAIT_MS = 40000;
const MAX_RENDER_CHARS = 12000;
const HOST_VERSION = '1.2.1';
const ACTIONS = ['open', 'goto', 'eval', 'click', 'type', 'diag'];
let lastCommandsPollAt = 0;
let lastResultPostAt = 0;

function remember(id, payload) {
  RESULTS.set(id, payload);
  while (RESULTS.size > MAX_RESULTS) {
    const oldest = RESULTS.keys().next().value;
    RESULTS.delete(oldest);
  }
}

function enqueue(command) {
  const id = randomUUID();
  const entry = { id, ...command };
  PENDING.set(id, entry);
  return entry;
}

function takeResult(id) {
  const item = RESULTS.get(id);
  if (item === undefined) return undefined;
  RESULTS.delete(id);
  return item;
}

/** One client↔host RPC channel; arguments and results cross as plain JSON. */
async function rpcHandler(endpoint, payload) {
  if (endpoint === 'poll') {
    lastCommandsPollAt = Date.now();
    return { ok: true, value: { commands: [...PENDING.values()] } };
  }
  if (endpoint === 'result') {
    lastResultPostAt = Date.now();
    const body = payload !== null && typeof payload === 'object' ? payload : {};
    const id = String(body.id || '');
    const command = PENDING.get(id);
    if (command !== undefined) PENDING.delete(command.id);
    remember(id || randomUUID(), { ...body, at: new Date().toISOString() });
    return { ok: true, value: { ok: true } };
  }
  return {
    ok: false,
    error: { code: 'UNKNOWN_ENDPOINT', message: `unknown endpoint ${JSON.stringify(endpoint)}`, details: {} },
  };
}

function clip(text) {
  return text.length <= MAX_RENDER_CHARS
    ? text
    : text.slice(0, MAX_RENDER_CHARS) + '\n… truncated ' + (text.length - MAX_RENDER_CHARS) + ' chars';
}

function waitMsFrom(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_WAIT_MS;
  return Math.min(Math.max(Math.trunc(parsed), 1000), MAX_WAIT_MS);
}

function buildCommand(args) {
  const action = String(args.action || '');
  if (!ACTIONS.includes(action)) throw new Error(`unsupported action: ${JSON.stringify(action)}`);
  const command = { action };
  if (action === 'diag') return command;
  if (action === 'open' || action === 'goto') {
    const target = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(target)) throw new Error('url must be an absolute http(s) URL');
    command.url = target;
    return command;
  }
  if (action === 'eval') {
    const js = String(args.js || '');
    if (!js.trim()) throw new Error('js is required for action "eval"');
    command.js = js;
    return command;
  }
  const selector = String(args.selector || '').trim();
  if (!selector) throw new Error('selector is required for action "click" or "type"');
  command.selector = selector;
  if (action === 'type') command.text = String(args.text ?? '');
  return command;
}

/** Resolve with the page's result report, or reject when the page never answers. */
function waitForResult(id, waitMs, signal) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + waitMs;
    let finished = false;
    let timer;
    const cleanup = () => {
      if (timer !== undefined) clearInterval(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const settle = (error, value) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => settle(new Error('cancelled'));
    const tick = () => {
      const item = takeResult(id);
      if (item !== undefined) {
        settle(null, item);
        return;
      }
      if (Date.now() >= deadline) {
        settle(new Error(
          `the shared browser page did not answer within ${waitMs} ms; `
          + 'open the tab first with action "open" and retry',
        ));
      }
    };
    if (signal && signal.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setInterval(tick, 120);
  });
}

function toolDefinition() {
  return {
    name: 'native_shared_browser',
    description:
      'Operate the shared browser tab shown on the right, the page the user can also click. '
      + 'The tab belongs to the Session that opened it: the first "open" selects that Session so '
      + 'the right sidebar shows its own panel, and later calls keep driving that panel even when '
      + 'the user is viewing another Session. '
      + 'Actions: open/goto (url), eval (js), click (selector), type (selector, text), diag. '
      + 'Returns what the page reported for the command. The tab must exist first: call action "open".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'open or goto a URL, evaluate JavaScript, click a selector, or type into one.',
        },
        url: { type: 'string', description: 'Absolute http(s) URL, for action "open" or "goto".' },
        js: { type: 'string', description: 'JavaScript expression to evaluate, for action "eval".' },
        selector: { type: 'string', description: 'CSS selector, for action "click" or "type".' },
        text: { type: 'string', description: 'Text written into the selector, for action "type".' },
        wait_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: MAX_WAIT_MS,
          description: `How long to wait for the page result; default ${DEFAULT_WAIT_MS}.`,
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: clip(JSON.stringify(value, null, 2)) }],
    },
    timeoutMs: MAX_WAIT_MS + 10000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const command = buildCommand(args || {});
      const agent = exec && exec.agent;
      const session = agent && typeof agent.id === 'string' ? agent.id : '';
      if (command.action === 'diag') {
        return {
          action: 'diag',
          id: '',
          session,
          ok: true,
          error: '',
          url: '',
          result: {
            hostVersion: HOST_VERSION,
            pending: PENDING.size,
            results: RESULTS.size,
            lastCommandsPollAt,
            lastResultPostAt,
          },
        };
      }
      const entry = enqueue({ ...command, session });
      const payload = await waitForResult(
        entry.id,
        waitMsFrom((args || {}).wait_ms),
        exec && exec.signal,
      );
      const body = payload.result;
      return {
        action: command.action,
        id: entry.id,
        session,
        ok: payload.ok === true,
        error: typeof payload.error === 'string' ? payload.error : '',
        url: body && typeof body.url === 'string' ? body.url : '',
        result: body === undefined ? null : body,
      };
    },
  };
}

export const inject = ['connection', 'tools'];

export function apply(ctx) {
  ctx.effect(
    () => ctx.connection.rpc.handle('/native-shared-browser', (endpoint, payload) => rpcHandler(endpoint, payload)),
    'native-shared-browser: page RPC',
  );

  ctx.effect(() => ctx.tools.register(toolDefinition()), 'native-shared-browser: agent tool');
}
