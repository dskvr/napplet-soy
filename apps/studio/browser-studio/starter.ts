import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';
import { blossomBytes } from '../../../packages/client/src/bytes';
import { MAX_ARTIFACT_BYTES } from '../../../packages/protocol/src/artifact';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

export type StarterOptions = {
  title?: string;
  description?: string;
  identifier?: string;
  license?: string;
  topics?: string[];
  remix?: {
    parent?: string;
    origin?: string;
    revision?: string;
  };
};

export function slugifyIdentifier(value: string, fallback = 'my-napplet'): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 13)
    .replace(/-+$/, '');
  return cleaned || fallback;
}

const STARTER_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      useDefineForClassFields: true,
      module: 'ESNext',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      skipLibCheck: true,
      moduleResolution: 'bundler',
      allowImportingTsExtensions: false,
      resolveJsonModule: true,
      isolatedModules: true,
      noEmit: true,
      strict: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      noFallthroughCasesInSwitch: true,
      verbatimModuleSyntax: true,
    },
    include: ['src', 'vite.config.ts'],
  },
  null,
  2,
);

const STARTER_VITE_CONFIG = `import { defineConfig } from 'vite';
import { nip5aManifest } from '@napplet/vite-plugin';

export default defineConfig({
  build: {
    modulePreload: { polyfill: false },
  },
  plugins: [
    nip5aManifest({
      nappletType: 'my-napplet',
      artifactMode: 'single-file',
    }),
  ],
});
`;

const STARTER_CONFIG_SCHEMA = JSON.stringify(
  {
    type: 'object',
    properties: {
      accentHue: {
        type: 'number',
        title: 'Accent Hue',
        default: 215,
        minimum: 0,
        maximum: 360,
      },
    },
    additionalProperties: false,
  },
  null,
  2,
);

const STARTER_INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>My Napplet</title>
  </head>
  <body>
    <main id="app" class="app">
      <div class="toolbar" role="toolbar" aria-label="Controls">
        <button id="stepButton" type="button">Pulse</button>
        <button id="saveButton" type="button">Save</button>
        <output id="status" class="status" aria-live="polite">Ready</output>
      </div>
      <section class="stage" aria-label="Interactive canvas">
        <canvas id="canvas" width="640" height="360"></canvas>
      </section>
    </main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`;

const STARTER_STYLES_CSS = `:root {
  --bg: #0f131a;
  --surface: #171d27;
  --fg: #eef2f8;
  --muted: #98a4b8;
  --border: #2a3444;
  --primary: #4ea1ff;
}

* {
  box-sizing: border-box;
}

html,
body,
#app {
  width: 100%;
  height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  font-size: 13px;
}

.app {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 8px;
  padding: 8px;
  container-type: inline-size;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.toolbar button {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--fg);
  font: inherit;
  cursor: pointer;
}

.toolbar button:hover {
  border-color: var(--primary);
}

.status {
  margin-left: auto;
  color: var(--muted);
  font-size: 12px;
}

.stage {
  min-height: 0;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  overflow: hidden;
}

canvas {
  width: 100%;
  height: 100%;
  display: block;
}
`;

const STARTER_MAIN_TS = `import { storage, themeGet, themeOnChanged, type Theme } from '@napplet/sdk';
import './styles.css';

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const ctx = canvas.getContext('2d')!;
const status = document.querySelector<HTMLOutputElement>('#status')!;
const stepButton = document.querySelector<HTMLButtonElement>('#stepButton')!;
const saveButton = document.querySelector<HTMLButtonElement>('#saveButton')!;

let pulses = 1;
let phase = 0;

function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme.colors?.background) root.style.setProperty('--bg', theme.colors.background);
  if (theme.colors?.text) root.style.setProperty('--fg', theme.colors.text);
  if (theme.colors?.primary) root.style.setProperty('--primary', theme.colors.primary);
}

if (window.napplet?.theme) {
  void themeGet().then(applyTheme).catch(() => {});
  try {
    themeOnChanged(applyTheme);
  } catch {
    // Optional live theme listener unavailable.
  }
}

async function restore(): Promise<void> {
  if (!window.napplet?.storage) return;
  try {
    const saved = await storage.getItem('pulses');
    if (saved) {
      const parsed = Number.parseInt(saved, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        pulses = parsed;
        status.textContent = \`Restored \${pulses} pulses\`;
      }
    }
  } catch {
    status.textContent = 'Storage unavailable';
  }
}

stepButton.addEventListener('click', () => {
  pulses += 1;
  status.textContent = \`Pulses: \${pulses}\`;
});

saveButton.addEventListener('click', async () => {
  if (!window.napplet?.storage) {
    status.textContent = 'Local session only (no host storage)';
    return;
  }
  try {
    await storage.setItem('pulses', String(pulses));
    status.textContent = \`Saved (\${pulses})\`;
  } catch {
    status.textContent = 'Could not save state';
  }
});

function render(): void {
  phase += 0.03;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  const cx = width / 2;
  const cy = height / 2;
  const count = Math.min(pulses + 3, 24);
  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2 + phase;
    const radius = 50 + Math.sin(phase * 1.5 + i) * 32;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, 8, 0, Math.PI * 2);
    ctx.fillStyle = \`hsl(\${(i * 360) / count}, 78%, 62%)\`;
    ctx.fill();
  }
  requestAnimationFrame(render);
}

void restore();
render();
`;

function createBaseManifest(options: StarterOptions) {
  const title = (options.title ?? 'My Napplet').trim() || 'My Napplet';
  const identifier = slugifyIdentifier(options.identifier ?? title);
  return {
    schema: 'space-local-project/v1',
    name: identifier,
    title,
    description:
      (options.description ?? 'Created in Zero-Server Browser Studio.').trim() ||
      'Created in Zero-Server Browser Studio.',
    entry: 'dist/index.html',
    previewId: crypto.randomUUID(),
    identifier,
    template: 'browser-studio-starter',
    license: options.license ?? 'MIT',
    requires: [],
    topics: options.topics ?? [],
    relays: [],
    servers: [],
    ...(options.remix?.revision && options.remix?.origin
      ? { remix: options.remix }
      : {}),
  };
}

/** Generate a complete zero-server starter workspace matching `browser-compiler.ts` and `soyli`. */
export function createStarterProjectFiles(options: StarterOptions = {}): Record<string, string> {
  const manifest = createBaseManifest(options);
  const packageJson = JSON.stringify(
    {
      name: manifest.identifier,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite --host 127.0.0.1',
        build: 'vite build',
        'type-check': 'tsc --noEmit',
      },
      dependencies: {
        '@napplet/sdk': '^0.24.4',
      },
      devDependencies: {
        '@napplet/vite-plugin': '^0.11.2',
        typescript: '^5.9.3',
        vite: '^6.4.2',
      },
      packageManager: 'pnpm@10.8.0',
      license: manifest.license,
    },
    null,
    2,
  );
  const indexHtml = STARTER_INDEX_HTML.replace(
    '<title>My Napplet</title>',
    `<title>${escapeHtml(manifest.title)}</title>`,
  );
  return {
    '.gitignore': 'node_modules/\ndist/\n.napplet-space/\n',
    'package.json': packageJson + '\n',
    'tsconfig.json': STARTER_TSCONFIG + '\n',
    'vite.config.ts': STARTER_VITE_CONFIG,
    'config.schema.json': STARTER_CONFIG_SCHEMA + '\n',
    'napplet.json': JSON.stringify(manifest, null, 2) + '\n',
    'index.html': indexHtml,
    'src/styles.css': STARTER_STYLES_CSS,
    'src/main.ts': STARTER_MAIN_TS,
  };
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function walkElements(node: Node, found: Element[] = []): Element[] {
  if ('tagName' in node) found.push(node as Element);
  if ('childNodes' in node) {
    for (const child of node.childNodes) walkElements(child, found);
  }
  return found;
}

function attrValue(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;
}

function textContent(node: Node): string {
  if (node.nodeName === '#text' && 'value' in node) return node.value;
  if ('childNodes' in node) return node.childNodes.map(textContent).join('');
  return '';
}

function removeNode(node: Element) {
  if (node.parentNode && 'childNodes' in node.parentNode) {
    node.parentNode.childNodes = node.parentNode.childNodes.filter((n) => n !== node);
  }
}

/**
 * Import a standalone NIP-5D HTML artifact into a Browser Studio workspace so it can be
 * edited by the user or BYOK agent and recompiled directly in `browser-compiler.ts`.
 */
export function createHtmlImportFiles(
  rawHtml: string,
  options: StarterOptions = {},
): Record<string, string> {
  const bytes = new TextEncoder().encode(rawHtml);
  if (!bytes.length) throw new Error('Imported HTML document is empty.');
  if (bytes.length > MAX_ARTIFACT_BYTES)
    throw new Error('Imported HTML exceeds the 25 MiB napplet budget.');

  const document = parse(rawHtml);
  const all = walkElements(document);
  const head = all.find((el) => el.tagName === 'head');
  const body = all.find((el) => el.tagName === 'body');
  const titleEl = all.find((el) => el.tagName === 'title');
  const extractedTitle = textContent(titleEl ?? ({ nodeName: '#text', value: '' } as any)).trim();
  const styles: string[] = [];
  const scripts: string[] = [];

  for (const el of all) {
    // Strip any host-injected CSP or shim prelude if importing from a captured srcdoc.
    if (
      el.tagName === 'meta' &&
      (attrValue(el, 'http-equiv')?.toLowerCase() === 'content-security-policy' ||
        attrValue(el, 'name') === 'napplet-type')
    ) {
      removeNode(el);
      continue;
    }
    if (el.tagName === 'style') {
      const css = textContent(el).trim();
      if (css) styles.push(css);
      removeNode(el);
      continue;
    }
    if (el.tagName === 'script') {
      const src = attrValue(el, 'src');
      const code = textContent(el).trim();
      if (src) {
        // External scripts are disallowed in single-file NIP-5D napplets.
        removeNode(el);
        continue;
      }
      if (code.includes('NappletShimPrelude') || code.includes('window.napplet=Object.freeze({})')) {
        removeNode(el);
        continue;
      }
      if (code) scripts.push(code);
      removeNode(el);
    }
  }

  // Extract optional napplet-config-schema meta if present.
  let configSchemaText: string | undefined;
  for (const el of walkElements(document)) {
    if (el.tagName === 'meta' && attrValue(el, 'name') === 'napplet-config-schema') {
      const content = attrValue(el, 'content');
      if (content) {
        try {
          configSchemaText = JSON.stringify(JSON.parse(content), null, 2) + '\n';
        } catch {
          // Ignore malformed schema tag.
        }
      }
      removeNode(el);
    }
  }

  const targetParent = body ?? head ?? document;
  const scriptEl: Element = {
    nodeName: 'script',
    tagName: 'script',
    attrs: [
      { name: 'type', value: 'module' },
      { name: 'src', value: '/src/main.ts' },
    ],
    namespaceURI: 'http://www.w3.org/1999/xhtml' as any,
    childNodes: [],
    parentNode: targetParent,
  };
  targetParent.childNodes.push(scriptEl);

  const starter = createStarterProjectFiles({
    ...options,
    title: options.title ?? (extractedTitle || 'Imported Napplet'),
    description:
      options.description ?? 'Imported standalone HTML napplet in Zero-Server Browser Studio.',
  });

  // Imported HTML scripts are often vanilla JS; relax strict unused checks while preserving TS checking.
  const relaxedTsconfig = JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        skipLibCheck: true,
        moduleResolution: 'bundler',
        allowJs: true,
        noEmit: true,
        strict: false,
      },
      include: ['src'],
    },
    null,
    2,
  );

  const cssContent = styles.join('\n\n') || '/* Imported styles */\n';
  const mainLines = ["import './styles.css';"];
  if (scripts.length) {
    mainLines.push('', ...scripts);
  }

  const files: Record<string, string> = {
    ...starter,
    'tsconfig.json': relaxedTsconfig + '\n',
    'index.html': serialize(document),
    'src/styles.css': cssContent.endsWith('\n') ? cssContent : cssContent + '\n',
    'src/main.ts': mainLines.join('\n') + '\n',
  };
  if (configSchemaText) {
    files['config.schema.json'] = configSchemaText;
  } else {
    delete files['config.schema.json'];
  }
  return files;
}

/** Download and SHA-256 verify a standalone HTML napplet directly from Blossom in the browser. */
export async function importBlossomHtmlFiles(input: {
  hash: string;
  servers: string[];
  title?: string;
  description?: string;
  identifier?: string;
  local?: string[];
  signal?: AbortSignal;
}): Promise<{ files: Record<string, string>; artifactHash: string; bytes: number }> {
  const signal = input.signal ?? AbortSignal.timeout(30000);
  const bytes = await blossomBytes(
    input.hash,
    input.servers,
    signal,
    MAX_ARTIFACT_BYTES,
    input.local ?? [],
  );
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const files = createHtmlImportFiles(html, {
    title: input.title,
    description: input.description,
    identifier: input.identifier,
  });
  return { files, artifactHash: input.hash, bytes: bytes.byteLength };
}
