/**
 * Gemini provider for NanoClaw.
 *
 * Fallback provider for when Claude quota is exhausted.
 * Uses Gemini 2.0 Flash — fast, cheap, with native function calling.
 *
 * Continuations are stored as conversation history in a JSON file.
 * Tools supported: Bash, Read, Write, WebFetch.
 *
 * Config (container.json):
 *   "provider": "gemini"
 *   "model": "gemini-2.0-flash"  (optional, this is the default)
 *
 * Secret: GEMINI_API_KEY must be in OneCLI vault for generativelanguage.googleapis.com
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import axios from 'axios';

import { registerProvider } from './provider-registry.js';
import type { AgentProvider, AgentQuery, ProviderEvent, ProviderOptions, QueryInput } from './types.js';

function log(msg: string): void {
  console.error(`[gemini-provider] ${msg}`);
}

const DEFAULT_MODEL = 'gemini-2.0-flash';
const HISTORY_DIR = '/workspace/agent/.gemini-history';
const MAX_HISTORY_TURNS = 40;
const MAX_TOOL_ITERATIONS = 20;
const BASH_TIMEOUT_MS = 30_000;
const READ_MAX_BYTES = 50_000;

// --- Tool definitions (Gemini function declarations format) ---

const TOOL_DECLARATIONS = [
  {
    name: 'Bash',
    description: 'Execute a bash command and return stdout+stderr. Use for running scripts, checking system state, or any shell operation.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The bash command to run.' },
        timeout: { type: 'number', description: 'Timeout in milliseconds (default 30000).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'Read',
    description: 'Read the contents of a file from the filesystem.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or relative path to the file.' },
        offset: { type: 'number', description: 'Line to start reading from (1-indexed).' },
        limit: { type: 'number', description: 'Maximum number of lines to return.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write',
    description: 'Write content to a file, overwriting it if it exists.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to write to.' },
        content: { type: 'string', description: 'Content to write.' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'WebFetch',
    description: 'Fetch a URL and return its text content.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch.' },
        prompt: { type: 'string', description: 'What to extract or look for in the page.' },
      },
      required: ['url'],
    },
  },
];

// --- Tool execution ---

function executeTool(name: string, args: Record<string, unknown>): string {
  try {
    switch (name) {
      case 'Bash': {
        const cmd = String(args.command ?? '');
        const timeout = Number(args.timeout ?? BASH_TIMEOUT_MS);
        log(`Bash: ${cmd.slice(0, 120)}`);
        try {
          const out = execSync(cmd, { timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
          return out.slice(0, 8000);
        } catch (err: unknown) {
          const e = err as { stdout?: string; stderr?: string; message?: string };
          const combined = [e.stdout, e.stderr].filter(Boolean).join('\n') || e.message || String(err);
          return `Error: ${combined.slice(0, 4000)}`;
        }
      }

      case 'Read': {
        const filePath = String(args.file_path ?? '');
        if (!fs.existsSync(filePath)) return `Error: file not found: ${filePath}`;
        const raw = fs.readFileSync(filePath, 'utf8');
        const lines = raw.split('\n');
        const offset = Math.max(0, Number(args.offset ?? 1) - 1);
        const limit = Number(args.limit ?? lines.length);
        const slice = lines.slice(offset, offset + limit);
        const text = slice.map((l, i) => `${offset + i + 1}\t${l}`).join('\n');
        return text.length > READ_MAX_BYTES ? text.slice(0, READ_MAX_BYTES) + '\n... (truncated)' : text;
      }

      case 'Write': {
        const filePath = String(args.file_path ?? '');
        const content = String(args.content ?? '');
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf8');
        log(`Write: ${filePath}`);
        return `Written ${content.length} bytes to ${filePath}`;
      }

      case 'WebFetch': {
        // Synchronous via child_process to avoid async complexity in tool loop
        const url = String(args.url ?? '');
        log(`WebFetch: ${url}`);
        try {
          const result = execSync(
            `curl -sL --max-time 15 --max-filesize 500000 -A "NanoClaw/1.0" "${url.replace(/"/g, '\\"')}"`,
            { timeout: 20_000, encoding: 'utf8' }
          );
          // Strip HTML tags for readability
          const stripped = result.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim();
          return stripped.slice(0, 10_000);
        } catch {
          return `Error: failed to fetch ${url}`;
        }
      }

      default:
        return `Error: unknown tool ${name}`;
    }
  } catch (err) {
    return `Error executing ${name}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// --- History persistence ---

interface HistoryEntry {
  role: 'user' | 'model';
  parts: Array<{ text?: string; functionCall?: unknown; functionResponse?: unknown }>;
}

function historyPath(continuation: string): string {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  return path.join(HISTORY_DIR, `${continuation}.json`);
}

function loadHistory(continuation: string): HistoryEntry[] {
  const p = historyPath(continuation);
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as HistoryEntry[];
  } catch {
    return [];
  }
}

function saveHistory(continuation: string, history: HistoryEntry[]): void {
  // Keep last N turns to avoid runaway file size
  const trimmed = history.slice(-MAX_HISTORY_TURNS * 2);
  fs.writeFileSync(historyPath(continuation), JSON.stringify(trimmed), 'utf8');
}

// --- Gemini REST client (avoids adding a heavy SDK dep) ---

interface GeminiRequest {
  contents: HistoryEntry[];
  tools?: Array<{ functionDeclarations: typeof TOOL_DECLARATIONS }>;
  systemInstruction?: { parts: Array<{ text: string }> };
  generationConfig?: { maxOutputTokens?: number };
}

interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  functionCall?: GeminiFunctionCall;
}

interface GeminiCandidate {
  content: { parts: GeminiPart[]; role: string };
  finishReason?: string;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  error?: { message: string; code?: number };
}

async function callGemini(
  apiKey: string,
  model: string,
  req: GeminiRequest
): Promise<GeminiResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const resp = await axios.post<GeminiResponse>(url, req, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 60_000,
  });
  return resp.data;
}

// --- Provider implementation ---

class GeminiProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;

  private model: string;
  private systemInstructions: string | undefined;

  constructor(options: ProviderOptions) {
    this.model = options.model || DEFAULT_MODEL;
    this.systemInstructions = options.env?.['GEMINI_SYSTEM_PROMPT'];
  }

  isSessionInvalid(_err: unknown): boolean {
    return false;
  }

  query(input: QueryInput): AgentQuery {
    let aborted = false;
    const resolvers: Array<() => void> = [];

    const events: AsyncIterable<ProviderEvent> = {
      [Symbol.asyncIterator]: () => this.runQuery(input, () => aborted, resolvers),
    };

    return {
      push(_msg: string) {
        // Gemini provider processes one turn at a time; pushed messages are queued
        // in the poll loop and will arrive as a new query. No-op here.
      },
      end() {},
      events,
      abort() {
        aborted = true;
        resolvers.forEach((r) => r());
      },
    };
  }

  private async *runQuery(
    input: QueryInput,
    isAborted: () => boolean,
    _resolvers: Array<() => void>
  ): AsyncGenerator<ProviderEvent> {
    yield { type: 'activity' };

    // Resolve API key from environment (OneCLI injects it)
    const apiKey = process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];
    if (!apiKey) {
      yield {
        type: 'error',
        message: 'Gemini API key not found. Add GEMINI_API_KEY to OneCLI vault for generativelanguage.googleapis.com',
        retryable: false,
      };
      return;
    }

    // Load or create session
    const sessionId = input.continuation ?? `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    yield { type: 'init', continuation: sessionId };

    const history = loadHistory(sessionId);

    // Add user message
    history.push({ role: 'user', parts: [{ text: input.prompt }] });

    const systemText = [
      input.systemContext?.instructions,
      this.systemInstructions,
    ].filter(Boolean).join('\n\n');

    let iterations = 0;

    try {
      while (!isAborted() && iterations < MAX_TOOL_ITERATIONS) {
        iterations++;
        yield { type: 'activity' };

        const req: GeminiRequest = {
          contents: history,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          generationConfig: { maxOutputTokens: 8192 },
        };

        if (systemText) {
          req.systemInstruction = { parts: [{ text: systemText }] };
        }

        let resp: GeminiResponse;
        try {
          resp = await callGemini(apiKey, this.model, req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isQuota = msg.includes('429') || msg.toLowerCase().includes('quota');
          yield { type: 'error', message: `Gemini API error: ${msg}`, retryable: isQuota };
          return;
        }

        if (resp.error) {
          const isQuota = resp.error.code === 429;
          yield { type: 'error', message: `Gemini error: ${resp.error.message}`, retryable: isQuota };
          return;
        }

        const candidate = resp.candidates?.[0];
        if (!candidate) {
          yield { type: 'error', message: 'Gemini returned no candidates', retryable: true };
          return;
        }

        const parts = candidate.content.parts;
        history.push({ role: 'model', parts });

        // Check for function calls
        const calls = parts.filter((p): p is GeminiPart & { functionCall: GeminiFunctionCall } => !!p.functionCall);

        if (calls.length > 0) {
          // Execute all tool calls and emit progress events
          const toolParts: HistoryEntry['parts'] = [];
          for (const c of calls) {
            yield { type: 'progress', message: `Tool: ${c.functionCall.name}` };
            const result = executeTool(c.functionCall.name, c.functionCall.args);
            toolParts.push({
              functionResponse: {
                name: c.functionCall.name,
                response: { content: result },
              },
            });
          }

          history.push({ role: 'user', parts: toolParts });
          saveHistory(sessionId, history);
          continue;
        }

        // Text response — we're done
        const text = parts.map((p) => p.text ?? '').join('');
        saveHistory(sessionId, history);
        yield { type: 'result', text: text || null };
        return;
      }

      if (iterations >= MAX_TOOL_ITERATIONS) {
        yield { type: 'error', message: 'Gemini: tool iteration limit reached', retryable: false };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`Unexpected error: ${msg}`);
      yield { type: 'error', message: `Gemini provider error: ${msg}`, retryable: false };
    }
  }
}

registerProvider('gemini', (opts) => new GeminiProvider(opts));
