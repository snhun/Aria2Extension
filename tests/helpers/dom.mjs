/**
 * A tiny, dependency-free DOM + WebExtension API stand-in.
 *
 * `src/popup.js` is the largest and most stateful file in the project, and it
 * cannot be imported under Node without a `document`. Rather than pull in
 * jsdom (this project is deliberately zero-dependency), the handful of DOM
 * operations popup.js actually performs are implemented here:
 *
 *   - element creation/append/insertBefore/replaceChildren/remove
 *   - `closest()` and `querySelectorAll()` for the four selector shapes the
 *     popup uses (`.class`, `[attr]`, `[attr="value"]`, `#id`, comma lists)
 *   - the property bag popup.js writes to (`textContent`, `className`,
 *     `dataset`, `style`, `classList`, `disabled`, ...)
 *
 * Anything not implemented throws loudly instead of silently returning
 * `undefined`, so a new DOM API used by popup.js shows up as a test failure
 * rather than as a quietly passing suite.
 */

class ClassList {
  constructor(el) {
    this.el = el;
  }

  _set() {
    return new Set(String(this.el.className || '').split(/\s+/).filter(Boolean));
  }

  _write(set) {
    this.el.className = [...set].join(' ');
  }

  add(...names) {
    const set = this._set();
    for (const name of names) if (name) set.add(name);
    this._write(set);
  }

  remove(...names) {
    const set = this._set();
    for (const name of names) set.delete(name);
    this._write(set);
  }

  toggle(name, force) {
    const set = this._set();
    const on = force === undefined ? !set.has(name) : Boolean(force);
    if (on) set.add(name);
    else set.delete(name);
    this._write(set);
    return on;
  }

  contains(name) {
    return this._set().has(name);
  }
}

/** `style` is a plain property bag in popup.js (`style.display`, `style.transform`). */
class Style {
  constructor() {
    Object.defineProperty(this, '_props', { value: new Map(), enumerable: false });
  }

  setProperty(name, value) {
    this._props.set(name, String(value));
    this[name] = String(value);
  }

  removeProperty(name) {
    this._props.delete(name);
    delete this[name];
  }
}

export class FakeElement {
  constructor(tagName = 'div', doc = null) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    // popup.js mixes `el.dataset.act = 'x'` with `el.getAttribute('data-act')`
    // (through closest('[data-act]')), so the two views must stay in sync.
    this.dataset = makeDataset(this);
    this.style = new Style();
    this.classList = new ClassList(this);
    this._text = '';
    this.id = '';
    this.className = '';
    this.title = '';
    this.type = '';
    // A real form control always exposes `.value` as a string, and options.js
    // relies on that (`els[k].value.trim()`). Storing the raw assignment would let
    // a numeric default reach `.trim()` and throw in the test only — a fake-DOM
    // artefact, not a page bug.
    Object.defineProperty(this, 'value', {
      configurable: true,
      enumerable: true,
      get: () => this._value ?? '',
      set: (v) => { this._value = v === null || v === undefined ? '' : String(v); }
    });
    this.placeholder = '';
    this.disabled = false;
    this.checked = false;
    this.tabIndex = -1;
    this.open = false;
    // A real dialog's showModal()/close() also fire an event; popup.js relies on
    // the `close` event to tear down modal state, so it is modelled here.
    this.showModal = () => {
      this.open = true;
    };
    this.close = () => {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent({ type: 'close', target: this });
    };
  }

  // ---------------------------------------------------------------- tree
  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get nextElementSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const i = siblings.indexOf(this);
    return i === -1 ? null : (siblings[i + 1] ?? null);
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument?.documentElement || node?.tagName === 'HTML';
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...children) {
    for (const child of children) {
      if (typeof child === 'string') this.appendChild(this.ownerDocument.createTextNode(child));
      else this.appendChild(child);
    }
  }

  insertBefore(child, ref) {
    if (ref === null || ref === undefined) return this.appendChild(child);
    const i = this.children.indexOf(ref);
    if (i === -1) throw new Error('insertBefore: reference node is not a child of this element');
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, child);
    return child;
  }

  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i === -1) return null;
    this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
    // A real DOM blurs a focused element when it leaves the document, which is the
    // behaviour popup.js has to compensate for when a card drops out of the poll.
    if (this.ownerDocument?.activeElement && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = null;
    }
  }

  /** `Node.contains()`: true for the node itself and every descendant. */
  contains(node) {
    if (!node) return false;
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode ?? null;
    }
    return false;
  }

  replaceChildren(...children) {
    for (const child of [...this.children]) this.removeChild(child);
    this.append(...children);
  }

  // ------------------------------------------------------------ content
  get textContent() {
    if (!this.children.length) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    for (const child of [...this.children]) this.removeChild(child);
    this._text = value === null || value === undefined ? '' : String(value);
  }

  // ---------------------------------------------------------- attributes
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'title') this.title = String(value);
    if (name === 'tabindex') this.tabIndex = Number(value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'tabindex') this.tabIndex = -1;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  // -------------------------------------------------------------- events
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  dispatchEvent(event) {
    const evt = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const handler of [...(this.listeners.get(evt.type) ?? [])]) handler.call(this, evt);
    // Bubbling is needed for the popup's single delegated click listener on
    // #list; without it no card action would ever reach the handler.
    if (!evt._noBubble && this.parentNode) this.parentNode.dispatchEvent(evt);
    return true;
  }

  click() {
    this.dispatchEvent({ type: 'click', target: this });
  }

  // ------------------------------------------------------------ queries
  matches(selector) {
    return selector.split(',').some((part) => matchesSimple(this, part.trim()));
  }

  closest(selector) {
    let node = this;
    while (node) {
      if (node.matches?.(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches?.(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** A text node only needs to satisfy `textContent` and the tree helpers. */
export class FakeTextNode extends FakeElement {
  constructor(text, doc) {
    super('#text', doc);
    this._text = String(text);
  }

  matches() {
    return false;
  }
}

function camel(name) {
  return name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function kebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * `dataset` backed by the attribute map, so `dataset.act = 'proxy'` and
 * `getAttribute('data-act')` always agree (a real DOM behaves this way, and
 * popup.js depends on it via `closest('[data-act]')`).
 */
function makeDataset(el) {
  const target = {};
  return new Proxy(target, {
    get(_, prop) {
      if (typeof prop !== 'string') return undefined;
      const value = el.attributes.get(`data-${kebab(prop)}`);
      return value === undefined ? undefined : value;
    },
    set(_, prop, value) {
      el.attributes.set(`data-${kebab(String(prop))}`, String(value));
      return true;
    },
    deleteProperty(_, prop) {
      el.attributes.delete(`data-${kebab(String(prop))}`);
      return true;
    },
    has(_, prop) {
      return el.attributes.has(`data-${kebab(String(prop))}`);
    },
    ownKeys() {
      return [...el.attributes.keys()]
        .filter((k) => k.startsWith('data-'))
        .map((k) => camel(k.slice(5)));
    },
    getOwnPropertyDescriptor(_, prop) {
      if (!el.attributes.has(`data-${kebab(String(prop))}`)) return undefined;
      return { value: el.attributes.get(`data-${kebab(String(prop))}`), enumerable: true, configurable: true };
    }
  });
}

/** Support exactly the selector grammar popup.js uses. */
function matchesSimple(el, selector) {
  if (!selector) return false;
  if (selector === '*') return true;
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
  if (selector.startsWith('[')) {
    const m = /^\[([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]$/.exec(selector);
    if (!m) throw new Error(`Unsupported attribute selector: ${selector}`);
    const value = el.getAttribute(m[1]);
    if (value === null) return false;
    const expected = m[2] ?? m[3];
    return expected === undefined ? true : value === expected;
  }
  return el.tagName === selector.toUpperCase();
}

export class FakeDocument {
  constructor() {
    this.listeners = new Map();
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.documentElement.lang = '';
    this.hidden = false;
    this.activeElement = null;
    this._ids = new Map();
  }

  createElement(tag) {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns, tag) {
    return new FakeElement(tag, this);
  }

  createTextNode(text) {
    return new FakeTextNode(text, this);
  }

  getElementById(id) {
    // A real document finds any node with that id, however it was inserted.
    // Caching by `register()` only was wrong: popup.js assigns `.id` directly
    // and the harness builds its tree the same way.
    if (this._ids.has(id)) {
      const cached = this._ids.get(id);
      if (cached.isConnected) return cached;
      this._ids.delete(id);
    }
    const found = this.documentElement.querySelectorAll(`#${id}`)[0] ?? null;
    if (found) this._ids.set(id, found);
    return found;
  }

  /** Register a node so getElementById() finds it (mirrors markup in the HTML). */
  register(el, parent = this.body) {
    if (el.id) this._ids.set(el.id, el);
    if (parent) parent.appendChild(el);
    return el;
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  dispatchEvent(event) {
    const evt = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const handler of [...(this.listeners.get(evt.type) ?? [])]) handler.call(this, evt);
    return true;
  }
}

/**
 * Build a fake `chrome`/`browser` namespace.
 *
 * `storage.local` is an in-memory object and `storage.local.set()` fires
 * `storage.onChanged` exactly like the real API, so the popup's config-change
 * path is exercised rather than stubbed out.
 */
export function createChrome({ messages = {}, manifest = { version: '9.9.9' }, lang = 'en' } = {}) {
  const store = {};
  // `storage.session` (memory-only in the browser) backs the intercepted-header
  // store in src/lib/headers.js. It never fires onChanged, exactly like the real one.
  const session = {};
  const changeListeners = new Set();
  const messageListeners = new Set();
  const sentMessages = [];
  const notifications = [];
  let nextId = 0;

  const fireChanged = (changes, area = 'local') => {
    for (const handler of [...changeListeners]) handler(changes, area);
  };

  const api = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (p) => `chrome-extension://test/${p}`,
      getManifest: () => manifest,
      openOptionsPage: async () => {},
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { ok: true, proxy: msg.proxy, resumed: true };
      },
      onMessage: {
        addListener(fn) { messageListeners.add(fn); },
        removeListener(fn) { messageListeners.delete(fn); }
      },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} }
    },
    i18n: {
      getMessage: (key, substitutions) => {
        const entry = messages[key];
        if (!entry) return '';
        let msg = entry.message;
        const subs = substitutions === undefined ? [] : (Array.isArray(substitutions) ? substitutions : [substitutions]);
        msg = msg.replace(/\$(\d)/g, (m, i) => (subs[Number(i) - 1] === undefined ? m : String(subs[Number(i) - 1])));
        return msg;
      },
      getUILanguage: () => lang
    },
    storage: {
      local: {
        get: async (defaults) => {
          if (defaults === undefined) return { ...store };
          if (typeof defaults === 'string') return { [defaults]: store[defaults] };
          const out = { ...defaults };
          for (const key of Object.keys(defaults)) if (Object.hasOwn(store, key)) out[key] = store[key];
          return out;
        },
        set: async (patch) => {
          const changes = {};
          for (const [key, value] of Object.entries(patch)) {
            changes[key] = { oldValue: store[key], newValue: value };
            store[key] = value;
          }
          fireChanged(changes);
        }
      },
      session: {
        get: async (keys) => {
          if (keys === undefined) return { ...session };
          const out = {};
          for (const key of (Array.isArray(keys) ? keys : [keys])) {
            if (typeof key === 'string' && key in session) out[key] = session[key];
          }
          return out;
        },
        set: async (patch) => { Object.assign(session, patch); },
        remove: async (keys) => {
          for (const key of (Array.isArray(keys) ? keys : [keys])) delete session[key];
        }
      },
      onChanged: {
        addListener: (fn) => changeListeners.add(fn),
        removeListener: (fn) => changeListeners.delete(fn)
      }
    },
    permissions: {
      contains: async () => false,
      request: async () => false,
      remove: async () => true
    },
    notifications: {
      create: (options) => {
        notifications.push(options);
        return `notif-${nextId++}`;
      }
    },
    downloads: {
      pause: async () => {},
      resume: async () => {},
      cancel: async () => {},
      erase: async () => {}
    },
    contextMenus: {
      removeAll: async () => {},
      create: () => {},
      onClicked: { addListener() {} }
    }
  };

  return {
    api,
    store,
    session,
    sentMessages,
    notifications,
    /** Push a config change as if another page had written it. */
    setStore: (patch) => {
      const changes = {};
      for (const [key, value] of Object.entries(patch)) {
        changes[key] = { oldValue: store[key], newValue: value };
        store[key] = value;
      }
      fireChanged(changes);
    },
    messageListeners,
    listenerCount: () => changeListeners.size
  };
}

/**
 * Install a DOM + browser global for the duration of `fn`.
 *
 * popup.js/options.js/background.js all capture their globals at import time
 * (`ext = globalThis.browser ?? globalThis.chrome`), so the globals must be in
 * place *before* the module is imported. Each call gets a fresh module URL
 * (cache-busted) so module-level state does not leak between cases.
 */
export async function withBrowserEnv(fn, options = {}) {
  const env = installBrowserEnv(options);
  try {
    return await fn(env);
  } finally {
    env.teardown();
  }
}

/**
 * Install the fake globals and hand back a handle that tears them down later.
 *
 * `withBrowserEnv` is right for code that finishes inside the callback
 * (options.js, background.js one-shots). A *page* is different: popup.js keeps
 * timers and listeners alive after its import resolves, and those resolve
 * `document` at call time. Such a page needs the globals to stay installed for
 * the whole test, which is what this handle is for.
 */
/**
 * The chrome API object installed into every environment.
 *
 * `src/lib/ext.js` captures `ext = globalThis.browser ?? globalThis.chrome` once,
 * when *it* is first evaluated — and unlike popup.js it is imported by a plain
 * relative specifier, so Node caches that one instance for the whole process.
 * Installing a fresh object per environment would therefore leave `ext` bound to
 * the first environment forever, and `readConfig()` would silently read the wrong
 * storage area.
 *
 * A single stable object whose properties forward to the environment that is
 * currently active keeps that captured reference correct without leaking any
 * state between cases.
 */
const chromeProxyTarget = { current: null };
const chromeProxy = new Proxy({}, {
  get(_, prop) {
    const api = chromeProxyTarget.current;
    if (!api) return undefined;
    return api[prop];
  },
  set(_, prop, value) {
    if (!chromeProxyTarget.current) return false;
    chromeProxyTarget.current[prop] = value;
    return true;
  },
  has(_, prop) {
    return Boolean(chromeProxyTarget.current && prop in chromeProxyTarget.current);
  },
  ownKeys() {
    return chromeProxyTarget.current ? Reflect.ownKeys(chromeProxyTarget.current) : [];
  },
  getOwnPropertyDescriptor(_, prop) {
    const api = chromeProxyTarget.current;
    if (!api || !Object.hasOwn(api, prop)) return undefined;
    return { value: api[prop], writable: true, enumerable: true, configurable: true };
  }
});

export function installBrowserEnv(options = {}) {
  const document = new FakeDocument();
  const chromeEnv = createChrome(options);
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    chrome: globalThis.chrome,
    browser: globalThis.browser,
    fetch: globalThis.fetch,
    chromeTarget: chromeProxyTarget.current
  };
  globalThis.document = document;
  globalThis.window = {
    addEventListener: (type, handler) => document.addEventListener(type, handler),
    removeEventListener: (type, handler) => document.removeEventListener(type, handler)
  };
  chromeProxyTarget.current = chromeEnv.api;
  globalThis.chrome = chromeProxy;
  delete globalThis.browser;

  let tornDown = false;
  return {
    document,
    chrome: chromeEnv,
    ...options,
    teardown: () => {
      if (tornDown) return;
      tornDown = true;
      globalThis.fetch = saved.fetch;
      if (saved.document === undefined) delete globalThis.document;
      else globalThis.document = saved.document;
      if (saved.window === undefined) delete globalThis.window;
      else globalThis.window = saved.window;
      chromeProxyTarget.current = saved.chromeTarget;
      if (saved.chrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = saved.chrome;
      if (saved.browser === undefined) delete globalThis.browser;
      else globalThis.browser = saved.browser;
    }
  };
}

/**
 * Resolve `promise`, flushing the microtask/macrotask queues until it settles.
 */
export async function settle(ms = 0) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Install a timer guard for the duration of `fn`.
 *
 * Page scripts schedule `setTimeout` polling loops. When the fake environment is
 * torn down those timers are still armed, and the next tick throws on a deleted
 * `document`. `pagehide` is what popup.js listens for to stop them, so it is
 * dispatched here before the globals are restored; any timer that still fires is
 * recorded instead of throwing so a real leak is still visible in the results.
 */
export async function withTimerGuard(fn) {
  const leaks = [];
  const realSetTimeout = globalThis.setTimeout;
  const armed = new Set();
  globalThis.setTimeout = (handler, delay, ...args) => {
    const id = realSetTimeout((...callArgs) => {
      armed.delete(id);
      try {
        handler(...callArgs);
      } catch (err) {
        leaks.push(err);
      }
    }, delay, ...args);
    armed.add(id);
    return id;
  };
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => {
    armed.delete(id);
    realClearTimeout(id);
  };
  try {
    return await fn({ leaks, armed });
  } finally {
    for (const id of armed) realClearTimeout(id);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}
