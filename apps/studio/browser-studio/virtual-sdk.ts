/**
 * Virtual `@napplet/sdk` surface for zero-server browser compilation.
 * Delegates strictly to the runtime-injected `window.napplet` namespace at call time,
 * matching upstream `@napplet/sdk` without ever bundling `@napplet/shim`.
 */
const SDK_PACKAGE_JSON = JSON.stringify({
  name: '@napplet/sdk',
  version: '0.24.4',
  exports: {
    '.': {
      types: './dist/index.d.ts',
      import: './dist/index.js',
    },
  },
  sideEffects: false,
});

const SDK_DTS = `export const IDENTITY_DOMAIN = 'identity';
export const STORAGE_DOMAIN = 'storage';
export const OUTBOX_DOMAIN = 'outbox';
export const RELAY_DOMAIN = 'relay';
export const RESOURCE_DOMAIN = 'resource';
export const NOTIFY_DOMAIN = 'notify';
export const THEME_DOMAIN = 'theme';
export const CONFIG_DOMAIN = 'config';
export const MEDIA_DOMAIN = 'media';
export const CVM_DOMAIN = 'cvm';
export const WEBRTC_DOMAIN = 'webrtc';

export type NostrEvent = {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
};

export type EventTemplate = {
  kind: number;
  created_at?: number;
  tags: string[][];
  content: string;
};

export type Filter = {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  search?: string;
  [tag: \`#\${string}\`]: string[] | undefined;
};

export type Subscription = {
  close(): void;
  on?: (event: string, listener: (...args: any[]) => void) => void;
};

export type Theme = {
  mode?: 'light' | 'dark' | 'auto';
  colors: {
    background: string;
    text: string;
    primary: string;
    [key: string]: string;
  };
  [key: string]: unknown;
};

export type IdentityResult = { pubkey: string | null; [key: string]: unknown };

export declare const identity: {
  get(): Promise<IdentityResult>;
  getPublicKey(): Promise<string | null>;
  onChange(callback: (state: IdentityResult) => void): Subscription | (() => void);
};

export declare const storage: {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
  clear(): Promise<void>;
};

export declare const outbox: {
  query(filters: Filter[], options?: Record<string, unknown>): Promise<{ events: NostrEvent[]; incomplete?: boolean; error?: string }>;
  getEvent(id: string, options?: Record<string, unknown>): Promise<NostrEvent | null>;
  publish(event: EventTemplate, options?: Record<string, unknown>): Promise<unknown>;
  subscribe(filters: Filter[], options?: Record<string, unknown>): Subscription;
};

export declare const relay: {
  query(filters: Filter[], options?: Record<string, unknown>): Promise<{ events: NostrEvent[]; incomplete?: boolean; error?: string }>;
  publish(event: EventTemplate, options?: Record<string, unknown>): Promise<unknown>;
  subscribe(
    filters: Filter[],
    onEvent: (result: { event: NostrEvent }) => void,
    onEose?: () => void,
    options?: Record<string, unknown>,
  ): Subscription;
};

export declare const resource: {
  bytes(url: string, options?: Record<string, unknown>): Promise<Blob>;
  bytesAsObjectURL(url: string, options?: Record<string, unknown>): Promise<{ url: string; revoke(): void }>;
};

export declare const notify: {
  send(input: { title: string; body?: string; [key: string]: unknown }): Promise<void>;
};

export declare const config: {
  readonly schema: Record<string, unknown> | null;
  get(): Promise<Record<string, unknown>>;
  registerSchema(schema: Record<string, unknown>, version?: string): Promise<unknown>;
  subscribe(callback: (values: Record<string, unknown>) => void): Subscription | (() => void);
  openSettings(): Promise<void>;
  onSchemaError(callback: (error: unknown) => void): Subscription | (() => void);
};

export declare const media: {
  createSession(options: Record<string, unknown>): Promise<{ sessionId: string; [key: string]: unknown }>;
  destroySession(sessionId: string): Promise<void>;
  sendCommand(sessionId: string, action: string, value?: unknown): Promise<void>;
  onCommand(sessionId: string, callback: (action: string, value?: unknown) => void): Subscription | (() => void);
  onState(sessionId: string, callback: (state: Record<string, unknown>) => void): Subscription | (() => void);
  onCapabilities(sessionId: string, callback: (caps: string[]) => void): Subscription | (() => void);
  reportState(sessionId: string, state: Record<string, unknown>): Promise<void>;
  reportCapabilities(sessionId: string, caps: string[]): Promise<void>;
};

export declare const cvm: Record<string, (...args: any[]) => any>;
export declare const webrtc: Record<string, (...args: any[]) => any>;

export declare function themeGet(): Promise<Theme>;
export declare function themeOnChanged(callback: (theme: Theme) => void): Subscription | (() => void);

declare global {
  interface Window {
    napplet?: Record<string, any>;
  }
}
`;

const SDK_JS = `export const IDENTITY_DOMAIN = 'identity';
export const STORAGE_DOMAIN = 'storage';
export const OUTBOX_DOMAIN = 'outbox';
export const RELAY_DOMAIN = 'relay';
export const RESOURCE_DOMAIN = 'resource';
export const NOTIFY_DOMAIN = 'notify';
export const THEME_DOMAIN = 'theme';
export const CONFIG_DOMAIN = 'config';
export const MEDIA_DOMAIN = 'media';
export const CVM_DOMAIN = 'cvm';
export const WEBRTC_DOMAIN = 'webrtc';

function domain(name) {
  const api = globalThis.window?.napplet?.[name];
  if (!api) throw new Error(\`NAP domain "\${name}" is not available in this host.\`);
  return api;
}

export const identity = {
  get: () => domain('identity').get(),
  getPublicKey: async () => {
    const api = domain('identity');
    if (typeof api.getPublicKey === 'function') return api.getPublicKey();
    const state = await api.get();
    return state?.pubkey ?? null;
  },
  onChange: (cb) => domain('identity').onChange(cb),
};

export const storage = {
  getItem: (key) => domain('storage').getItem(key),
  setItem: (key, value) => domain('storage').setItem(key, value),
  removeItem: (key) => domain('storage').removeItem(key),
  keys: () => domain('storage').keys(),
  clear: () => domain('storage').clear(),
};

export const outbox = {
  query: (filters, options) => domain('outbox').query(filters, options),
  getEvent: (id, options) => domain('outbox').getEvent(id, options),
  publish: (event, options) => domain('outbox').publish(event, options),
  subscribe: (filters, options) => domain('outbox').subscribe(filters, options),
};

export const relay = {
  query: (filters, options) => domain('relay').query(filters, options),
  publish: (event, options) => domain('relay').publish(event, options),
  subscribe: (filters, onEvent, onEose, options) =>
    domain('relay').subscribe(filters, onEvent, onEose, options),
};

export const resource = {
  bytes: (url, options) => domain('resource').bytes(url, options),
  bytesAsObjectURL: async (url, options) => {
    const api = domain('resource');
    if (typeof api.bytesAsObjectURL === 'function') return api.bytesAsObjectURL(url, options);
    const blob = await api.bytes(url, options);
    const objectUrl = URL.createObjectURL(blob);
    return { url: objectUrl, revoke: () => URL.revokeObjectURL(objectUrl) };
  },
};

export const notify = {
  send: (input) => domain('notify').send(input),
};

export const config = {
  get schema() {
    return globalThis.window?.napplet?.config?.schema ?? null;
  },
  get: () => domain('config').get(),
  registerSchema: (schema, version) => domain('config').registerSchema(schema, version),
  subscribe: (cb) => domain('config').subscribe(cb),
  openSettings: () => domain('config').openSettings(),
  onSchemaError: (cb) => domain('config').onSchemaError(cb),
};

export const media = {
  createSession: (opts) => domain('media').createSession(opts),
  destroySession: (id) => domain('media').destroySession(id),
  sendCommand: (id, action, value) => domain('media').sendCommand(id, action, value),
  onCommand: (id, cb) => domain('media').onCommand(id, cb),
  onState: (id, cb) => domain('media').onState(id, cb),
  onCapabilities: (id, cb) => domain('media').onCapabilities(id, cb),
  reportState: (id, state) => domain('media').reportState(id, state),
  reportCapabilities: (id, caps) => domain('media').reportCapabilities(id, caps),
};

export const cvm = new Proxy(
  {},
  { get: (_, prop) => (...args) => domain('cvm')[prop](...args) },
);

export const webrtc = new Proxy(
  {},
  { get: (_, prop) => (...args) => domain('webrtc')[prop](...args) },
);

export function themeGet() {
  return domain('theme').get();
}

export function themeOnChanged(cb) {
  const api = domain('theme');
  return typeof api.onChanged === 'function' ? api.onChanged(cb) : api.onChange(cb);
}
`;

export const browserVirtualSdkFiles: Readonly<Record<string, string>> = Object.freeze({
  '/node_modules/@napplet/sdk/package.json': SDK_PACKAGE_JSON,
  '/node_modules/@napplet/sdk/dist/index.d.ts': SDK_DTS,
  '/node_modules/@napplet/sdk/dist/index.js': SDK_JS,
});
