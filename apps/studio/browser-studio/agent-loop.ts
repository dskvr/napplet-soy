import {
  DiagnosticError,
  diagnose,
  redactDiagnostic,
  type Diagnostic,
} from '../../../packages/diagnostics/src';
import { gitLimits, gitPath } from '../browser-git-contract';
import type { BrowserCompiledArtifact } from './compiler';
import {
  scrubSecret,
  type LlmClient,
  type LlmMessage,
  type LlmToolCall,
  type LlmToolDefinition,
} from './llm-providers';

export type AgentWorkspace = {
  listFiles(prefix?: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<unknown>;
  editFile(
    path: string,
    oldText: string,
    newText: string,
    options?: { replaceAll?: boolean },
  ): Promise<{ replacements: number }>;
  deleteFile(path: string): Promise<unknown>;
  compile(
    signal?: AbortSignal,
  ): Promise<{ ok: true; artifact: BrowserCompiledArtifact } | { ok: false; error: string }>;
};

export type AgentToolRecord = {
  step: number;
  callId: string;
  name: string;
  path?: string;
  ok: boolean;
  summary: string;
};

export type AgentLoopEvent =
  | { type: 'step'; step: number; maxSteps: number }
  | { type: 'assistant'; step: number; text: string }
  | { type: 'tool_start'; step: number; callId: string; name: string; path?: string }
  | { type: 'tool_result'; record: AgentToolRecord }
  | { type: 'compiled'; artifact: BrowserCompiledArtifact }
  | { type: 'compile_error'; error: string };

export type AgentLoopResult = {
  status: 'completed' | 'step_limit' | 'cancelled' | 'error';
  reply: string;
  steps: number;
  toolCalls: AgentToolRecord[];
  changedFiles: string[];
  lastArtifact?: BrowserCompiledArtifact;
  diagnostic?: Diagnostic;
  messages: LlmMessage[];
};

const MAX_TOOL_OUTPUT_CHARS = 32_000;
const HARD_MAX_STEPS = 25;
const DEFAULT_MAX_STEPS = 12;
const MAX_TOOL_CALLS_PER_STEP = 16;

export const BROWSER_AGENT_SYSTEM_PROMPT = `You are a coding assistant running inside Zero-Server Browser Studio for NIP-5D napplets.

Hard environment & NIP-5D constraints:
- All project files live in a local browser Git repository and compile in the browser via TypeScript + esbuild-wasm into one self-contained HTML artifact.
- Napplets run inside an opaque sandbox="allow-scripts" iframe with strict CSP (connect-src 'none', no external scripts, no external CSS/fonts/images, no fetch/WebSocket/localStorage).
- Keep all code inside index.html (with one <script type="module" src="/src/main.ts"></script>) and src/* (.ts, .tsx, .js, .css, .json). Do not add external npm packages beyond @napplet/sdk or create a public/ directory.
- Never reference window.nostr or bundle @napplet/shim; guard optional host domains with window.napplet?.<domain>.
- Make the app compact, responsive from 200x160 to full-screen, with no unnecessary page chrome/masthead.

Workflow:
1. Inspect files with list_files / read_file before editing.
2. Apply focused changes with edit_file or write_file (or delete_file to remove unused files).
3. Always run compile_and_check after edits to verify TypeScript types and the bundled single-file HTML artifact. Fix any compiler errors before finishing.
4. Keep your final reply concise and accurate about what changed and what compiled.`;

export const BROWSER_AGENT_TOOLS: readonly LlmToolDefinition[] = Object.freeze([
  {
    name: 'list_files',
    description: 'List source files in the browser workspace, optionally filtered by a relative directory prefix.',
    parameters: {
      type: 'object',
      properties: {
        prefix: { type: 'string', description: 'Optional relative folder prefix such as "src".' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file from the workspace, optionally sliced by 1-based line numbers.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative workspace file path (e.g. "src/main.ts").' },
        start_line: { type: 'integer', minimum: 1, description: 'Optional 1-based starting line.' },
        end_line: { type: 'integer', minimum: 1, description: 'Optional 1-based ending line (inclusive).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a UTF-8 text source file in the workspace (up to 256 KiB).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative workspace file path (e.g. "src/game.ts").' },
        content: { type: 'string', description: 'Complete UTF-8 file contents.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact text snippet inside an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative workspace file path.' },
        old_text: { type: 'string', description: 'Exact text currently in the file.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a single match.' },
      },
      required: ['path', 'old_text', 'new_text'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a source file from the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative workspace file path to delete.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'compile_and_check',
    description: 'Type-check and bundle the workspace directly in the browser to verify there are no errors and refresh the live preview.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]);

function truncateOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return (
    text.slice(0, MAX_TOOL_OUTPUT_CHARS) +
    `\n…[truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} characters]`
  );
}

function expectString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`Argument "${key}" must be a string.`);
  return value;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`Argument "${key}" must be a positive integer.`);
  }
  return value;
}

/**
 * Bounded, browser-native BYOK agent tool-calling loop.
 * Enforces strict path-traversal/size/step bounds, cancellation via AbortSignal,
 * and redacted diagnostics.
 */
export async function runBrowserAgentLoop(input: {
  prompt: string;
  client: LlmClient;
  workspace: AgentWorkspace;
  history?: LlmMessage[];
  systemPrompt?: string;
  maxSteps?: number;
  maxToolCallsPerStep?: number;
  secretToRedact?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentLoopEvent) => void;
}): Promise<AgentLoopResult> {
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new DiagnosticError('AGENT_PROMPT', 'Enter an instruction for the browser agent.', {
      operation: 'run browser agent',
    });
  }
  const maxSteps = Math.max(1, Math.min(HARD_MAX_STEPS, Math.trunc(input.maxSteps ?? DEFAULT_MAX_STEPS)));
  const maxToolCallsPerStep = Math.max(
    1,
    Math.min(MAX_TOOL_CALLS_PER_STEP, Math.trunc(input.maxToolCallsPerStep ?? MAX_TOOL_CALLS_PER_STEP)),
  );
  const systemPrompt = input.systemPrompt ?? BROWSER_AGENT_SYSTEM_PROMPT;
  const prior = (input.history ?? []).filter((m) => m.role !== 'system');
  const messages: LlmMessage[] = [
    { role: 'system', content: systemPrompt },
    ...prior,
    { role: 'user', content: prompt },
  ];

  const toolCalls: AgentToolRecord[] = [];
  const changedFiles = new Set<string>();
  let lastArtifact: BrowserCompiledArtifact | undefined;
  let lastReply = '';
  let steps = 0;

  const isAborted = () => Boolean(input.signal?.aborted);
  const sanitize = (text: string) => scrubSecret(text, input.secretToRedact, 2000);

  const executeTool = async (
    step: number,
    call: LlmToolCall,
  ): Promise<{ output: string; isError: boolean; record: AgentToolRecord }> => {
    const args = call.arguments ?? {};
    const rawPath = typeof args.path === 'string' ? args.path : undefined;
    input.onEvent?.({ type: 'tool_start', step, callId: call.id, name: call.name, path: rawPath });

    try {
      input.signal?.throwIfAborted();
      let output: string;
      let summary: string;

      switch (call.name) {
        case 'list_files': {
          const prefix =
            typeof args.prefix === 'string' && args.prefix.trim()
              ? gitPath(args.prefix.trim().replace(/\/+$/, ''))
              : undefined;
          const files = await input.workspace.listFiles(prefix);
          output = files.length ? files.join('\n') : '(no files)';
          summary = `Listed ${files.length} file${files.length === 1 ? '' : 's'}`;
          break;
        }
        case 'read_file': {
          const path = gitPath(expectString(args, 'path'));
          const startLine = optionalPositiveInt(args, 'start_line');
          const endLine = optionalPositiveInt(args, 'end_line');
          const text = await input.workspace.readFile(path);
          if (startLine !== undefined || endLine !== undefined) {
            const lines = text.split('\n');
            const from = Math.max(1, startLine ?? 1);
            const to = Math.min(lines.length, endLine ?? lines.length);
            output = lines
              .slice(from - 1, to)
              .map((line, index) => `${from + index}: ${line}`)
              .join('\n');
            summary = `Read ${path} (lines ${from}-${to})`;
          } else {
            output = text;
            summary = `Read ${path} (${text.length} chars)`;
          }
          break;
        }
        case 'write_file': {
          const path = gitPath(expectString(args, 'path'));
          const content = expectString(args, 'content');
          const byteLength = new TextEncoder().encode(content).length;
          if (byteLength > gitLimits.editBytes) {
            throw new Error(`File exceeds ${gitLimits.editBytes} byte limit.`);
          }
          await input.workspace.writeFile(path, content);
          changedFiles.add(path);
          output = `Wrote ${path} (${byteLength} bytes).`;
          summary = `Wrote ${path} (${byteLength} B)`;
          break;
        }
        case 'edit_file': {
          const path = gitPath(expectString(args, 'path'));
          const oldText = expectString(args, 'old_text');
          const newText = expectString(args, 'new_text');
          if (new TextEncoder().encode(newText).length > gitLimits.editBytes) {
            throw new Error(`Replacement text exceeds ${gitLimits.editBytes} byte limit.`);
          }
          const replaceAll = Boolean(args.replace_all);
          const result = await input.workspace.editFile(path, oldText, newText, { replaceAll });
          changedFiles.add(path);
          output = `Updated ${path} (${result.replacements} replacement${result.replacements === 1 ? '' : 's'}).`;
          summary = `Edited ${path} (${result.replacements}x)`;
          break;
        }
        case 'delete_file': {
          const path = gitPath(expectString(args, 'path'));
          await input.workspace.deleteFile(path);
          changedFiles.add(path);
          output = `Deleted ${path}.`;
          summary = `Deleted ${path}`;
          break;
        }
        case 'compile_and_check': {
          const compiled = await input.workspace.compile(input.signal);
          if (compiled.ok) {
            lastArtifact = compiled.artifact;
            input.onEvent?.({ type: 'compiled', artifact: compiled.artifact });
            output = JSON.stringify({
              ok: true,
              bytes: compiled.artifact.bytes,
              artifactHash: compiled.artifact.artifactHash,
              typecheckMs: Math.round(compiled.artifact.typecheckMs),
              buildMs: Math.round(compiled.artifact.buildMs),
            });
            summary = `Build passed (${Math.ceil(compiled.artifact.bytes / 1024)} KiB)`;
          } else {
            const safeError = redactDiagnostic(compiled.error, 8000);
            input.onEvent?.({ type: 'compile_error', error: safeError });
            const record: AgentToolRecord = {
              step,
              callId: call.id,
              name: call.name,
              ok: false,
              summary: 'Build failed (diagnostics returned to agent)',
            };
            input.onEvent?.({ type: 'tool_result', record });
            return {
              output: truncateOutput(`Compilation failed:\n${safeError}`),
              isError: true,
              record,
            };
          }
          break;
        }
        default:
          throw new Error(`Unknown tool "${call.name}".`);
      }

      const record: AgentToolRecord = {
        step,
        callId: call.id,
        name: call.name,
        ...(rawPath ? { path: rawPath } : {}),
        ok: true,
        summary,
      };
      input.onEvent?.({ type: 'tool_result', record });
      return { output: truncateOutput(output), isError: false, record };
    } catch (error) {
      if (isAborted()) throw error;
      const safeMessage = sanitize(error instanceof Error ? error.message : String(error));
      const record: AgentToolRecord = {
        step,
        callId: call.id,
        name: call.name,
        ...(rawPath ? { path: rawPath } : {}),
        ok: false,
        summary: safeMessage.slice(0, 160),
      };
      input.onEvent?.({ type: 'tool_result', record });
      return { output: truncateOutput(safeMessage), isError: true, record };
    }
  };

  let stepStartMessageCount = messages.length;
  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      stepStartMessageCount = messages.length;
      if (isAborted()) {
        return {
          status: 'cancelled',
          reply: lastReply || 'Agent run cancelled.',
          steps,
          toolCalls,
          changedFiles: [...changedFiles],
          lastArtifact,
          messages,
        };
      }
      steps = step;
      input.onEvent?.({ type: 'step', step, maxSteps });

      const turn = await input.client.complete({
        messages,
        tools: [...BROWSER_AGENT_TOOLS],
        signal: input.signal,
      });

      if (isAborted()) {
        messages.length = stepStartMessageCount;
        return {
          status: 'cancelled',
          reply: lastReply || 'Agent run cancelled.',
          steps,
          toolCalls,
          changedFiles: [...changedFiles],
          lastArtifact,
          messages,
        };
      }

      const safeText = input.secretToRedact
        ? scrubSecret(turn.text, input.secretToRedact, 32_000)
        : turn.text;
      if (safeText) {
        lastReply = safeText;
        input.onEvent?.({ type: 'assistant', step, text: safeText });
      }

      const calls = turn.toolCalls.slice(0, maxToolCallsPerStep);
      messages.push({
        role: 'assistant',
        content: safeText,
        ...(calls.length ? { toolCalls: calls } : {}),
      });

      if (!calls.length) {
        return {
          status: 'completed',
          reply: lastReply || 'Completed.',
          steps,
          toolCalls,
          changedFiles: [...changedFiles],
          lastArtifact,
          messages,
        };
      }

      for (const call of calls) {
        if (isAborted()) {
          // Roll back the incomplete tool-call turn so subsequent LLM requests stay balanced.
          messages.length = stepStartMessageCount;
          return {
            status: 'cancelled',
            reply: lastReply || 'Agent run cancelled.',
            steps,
            toolCalls,
            changedFiles: [...changedFiles],
            lastArtifact,
            messages,
          };
        }
        const executed = await executeTool(step, call);
        toolCalls.push(executed.record);
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: executed.output,
          isError: executed.isError,
        });
      }
    }

    const limitDiagnostic = diagnose(
      new DiagnosticError(
        'AGENT_STEP_LIMIT',
        `Browser agent stopped after reaching the ${maxSteps}-step safety cap.`,
        {
          operation: 'run browser agent',
          recovery: 'Review the workspace changes and send a follow-up instruction if more work is needed.',
        },
      ),
      'run browser agent',
    );
    return {
      status: 'step_limit',
      reply: lastReply || limitDiagnostic.message,
      steps,
      toolCalls,
      changedFiles: [...changedFiles],
      lastArtifact,
      diagnostic: limitDiagnostic,
      messages,
    };
  } catch (error) {
    if (isAborted() || (error instanceof DiagnosticError && error.code === 'CANCELLED')) {
      messages.length = stepStartMessageCount;
      return {
        status: 'cancelled',
        reply: lastReply || 'Agent run cancelled.',
        steps,
        toolCalls,
        changedFiles: [...changedFiles],
        lastArtifact,
        messages,
      };
    }
    const diag = diagnose(error, 'run browser agent');
    if (input.secretToRedact) {
      diag.message = scrubSecret(diag.message, input.secretToRedact);
      diag.recovery = scrubSecret(diag.recovery, input.secretToRedact);
      if (diag.details) {
        diag.details = diag.details.map((d) => scrubSecret(d, input.secretToRedact));
      }
    }
    return {
      status: 'error',
      reply: lastReply || diag.message,
      steps,
      toolCalls,
      changedFiles: [...changedFiles],
      lastArtifact,
      diagnostic: diag,
      messages,
    };
  }
}
