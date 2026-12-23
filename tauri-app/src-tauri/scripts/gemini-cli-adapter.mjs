#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const nowMs = () => Date.now();
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const DEFAULT_GEMINI_MODELS = [
  {
    id: 'gemini-2.5-pro',
    cliModelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'gemini',
    family: 'gemini-2.5-pro',
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    isDefault: true,
  },
  {
    id: 'gemini-2.5-flash',
    cliModelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'gemini',
    family: 'gemini-2.5-flash',
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    isDefault: false,
  },
];

function parseArgs(argv) {
  const opts = {
    geminiBin: null,
    listModels: false,
    readinessCheck: false,
    model: null,
    effort: null,
    permissionMode: 'full-access',
    providerThreadId: null,
    prompt: '',
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--gemini-bin' && i + 1 < argv.length) {
      opts.geminiBin = argv[++i];
    } else if (arg === '--list-models') {
      opts.listModels = true;
    } else if (arg === '--readiness-check') {
      opts.readinessCheck = true;
    } else if (arg === '--model' && i + 1 < argv.length) {
      opts.model = argv[++i];
    } else if ((arg === '--reasoning-effort' || arg === '--effort') && i + 1 < argv.length) {
      opts.effort = argv[++i];
    } else if (arg === '--permission-mode' && i + 1 < argv.length) {
      opts.permissionMode = argv[++i];
    } else if (arg === '--provider-thread-id' && i + 1 < argv.length) {
      opts.providerThreadId = argv[++i];
    } else if (
      (arg === '--variant' ||
        arg === '--node-id' ||
        arg === '--target-node-id' ||
        arg === '--input-artifacts-json' ||
        arg === '--prompt' ||
        arg === '-p') &&
      i + 1 < argv.length
    ) {
      const val = argv[++i];
      if (arg === '--prompt' || arg === '-p') {
        positional.push(val);
      }
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }

  opts.prompt = positional.join(' ').trim();
  return opts;
}

function findAgyBinary(hintBin) {
  const candidates = [];
  if (hintBin && /agy(\.exe)?$/i.test(hintBin)) {
    candidates.push(hintBin);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable paths.
    }
  }
  return null;
}

function runListModels() {
  emit({
    type: 'model_catalog',
    provider: 'gemini',
    checkedAt: nowMs(),
    sourceVersion: 'agy',
    models: DEFAULT_GEMINI_MODELS,
  });
  process.exit(0);
}

function runReadinessCheck(hintBin) {
  const agyBin = findAgyBinary(hintBin);
  if (agyBin) {
    emit({
      status: 'ready',
      message: 'Antigravity CLI (agy) is ready (Google / Antigravity subscription).',
      planType: 'antigravity_subscription',
    });
    process.exit(0);
  }

  emit({
    status: 'auth_required',
    message:
      'Antigravity CLI (agy) is not installed. Install it with `irm https://antigravity.google/cli/install.ps1 | iex` and sign in once.',
  });
  process.exit(0);
}

function runWithAgy(agyBin, opts) {
  const cliArgs = ['--no-server', '-p', opts.prompt, '--output-format', 'stream-json'];
  if (opts.permissionMode === 'full-access') {
    cliArgs.push('--dangerously-skip-permissions');
  } else if (opts.permissionMode === 'safe-write') {
    cliArgs.push('--mode', 'accept-edits');
  }
  if (opts.effort && ['low', 'medium', 'high'].includes(String(opts.effort).toLowerCase())) {
    cliArgs.push('--effort', String(opts.effort).toLowerCase());
  }
  if (opts.providerThreadId) {
    cliArgs.push('--conversation', opts.providerThreadId);
  }

  const child = spawn(agyBin, cliArgs, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  let sessionId = opts.providerThreadId || null;
  let fullContent = '';
  let lastUsage = null;
  let stderrBuffer = '';
  let finishedFromResult = false;
  const startedTools = new Set();

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    const eventKind = String(parsed.event || '');

    if (eventKind === 'init') {
      sessionId = parsed.conversation_id || sessionId || `agy-${nowMs()}`;
      emit({
        type: 'session',
        session_id: sessionId,
        provider: 'gemini',
        timestamp: nowMs(),
      });
      emit({
        type: 'provider_meta',
        meta: {
          provider_thread_id: sessionId,
          provider_model: parsed.init?.model || opts.model || 'antigravity',
        },
        timestamp: nowMs(),
      });
      return;
    }

    if (eventKind === 'step_update' && parsed.step_update) {
      const step = parsed.step_update;
      const stepType = String(step.step_type || '');
      const stepIdx = step.step_index ?? 0;

      if (stepType === 'agent_response') {
        if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
          fullContent += step.text_delta;
          emit({
            type: 'message_delta',
            delta: step.text_delta,
            provider_item_id: `agy-msg-${stepIdx}`,
            timestamp: nowMs(),
          });
        }
        if (step.usage) {
          lastUsage = {
            input_tokens: step.usage.input_tokens ?? 0,
            output_tokens: step.usage.output_tokens ?? 0,
            total_tokens: step.usage.total_tokens ?? 0,
          };
        }
        return;
      }

      if (stepType === 'tool') {
        const toolId = `agy-tool-${stepIdx}`;
        const toolName = step.tool_name || step.tool_info?.name || 'tool';
        if (!startedTools.has(toolId)) {
          startedTools.add(toolId);
          emit({
            type: 'tool_use',
            toolName,
            toolInput: step.tool_info?.parameters || {},
            toolUseId: toolId,
            timestamp: nowMs(),
          });
        }
        if (step.state === 'DONE') {
          const rawOut = step.tool_info?.output;
          const output =
            typeof rawOut === 'string'
              ? rawOut
              : rawOut != null
                ? JSON.stringify(rawOut)
                : '';
          emit({
            type: 'tool_result',
            toolName,
            toolUseId: toolId,
            toolOutput: output,
            isError: Boolean(step.tool_info?.is_error),
            timestamp: nowMs(),
          });
        }
      }
      return;
    }

    if (eventKind === 'result' && parsed.result) {
      const res = parsed.result;
      sessionId = res.conversation_id || sessionId;
      if (!fullContent && typeof res.response === 'string' && res.response) {
        fullContent = res.response;
        emit({
          type: 'message_delta',
          delta: res.response,
          provider_item_id: 'agy-msg-final',
          timestamp: nowMs(),
        });
      }
      if (res.usage) {
        lastUsage = {
          input_tokens: res.usage.input_tokens ?? 0,
          output_tokens: res.usage.output_tokens ?? 0,
          total_tokens: res.usage.total_tokens ?? 0,
        };
        emit({ type: 'usage', usage: lastUsage, timestamp: nowMs() });
      }
      const ok = String(res.status || '').toUpperCase() === 'SUCCESS';
      if (!ok && res.error) {
        emit({ type: 'error', content: String(res.error), timestamp: nowMs() });
      }
      if (fullContent) {
        emit({
          type: 'message_completed',
          content: fullContent,
          provider_item_id: 'agy-msg-final',
          timestamp: nowMs(),
        });
      }
      finishedFromResult = true;
      emit({
        type: 'provider_stop',
        provider_stop_reason: ok ? 'end_turn' : 'error',
        provider_status: ok ? 'completed' : 'failed',
        final_content: fullContent,
        provider_thread_id: sessionId,
        usage: lastUsage,
        timestamp: nowMs(),
      });
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString('utf8');
  });

  child.on('error', (err) => {
    emit({ type: 'error', content: `Failed to launch agy: ${err.message}`, timestamp: nowMs() });
    emit({
      type: 'provider_stop',
      provider_stop_reason: 'error',
      provider_status: 'failed',
      final_content: fullContent,
      provider_thread_id: sessionId,
      usage: lastUsage,
      timestamp: nowMs(),
    });
    process.exit(1);
  });

  child.on('close', (code) => {
    if (!finishedFromResult) {
      const ok = code === 0;
      if (!ok && stderrBuffer.trim()) {
        emit({ type: 'error', content: stderrBuffer.trim(), timestamp: nowMs() });
      }
      if (fullContent) {
        emit({
          type: 'message_completed',
          content: fullContent,
          provider_item_id: 'agy-msg-final',
          timestamp: nowMs(),
        });
      }
      emit({
        type: 'provider_stop',
        provider_stop_reason: ok ? 'end_turn' : 'error',
        provider_status: ok ? 'completed' : 'failed',
        final_content: fullContent,
        provider_thread_id: sessionId,
        usage: lastUsage,
        timestamp: nowMs(),
      });
    }
    process.exit(code === 0 ? 0 : 1);
  });
}

function runAgent(opts) {
  if (!opts.prompt) {
    emit({ type: 'error', content: 'No prompt provided to Antigravity adapter.', timestamp: nowMs() });
    emit({
      type: 'provider_stop',
      provider_stop_reason: 'error',
      provider_status: 'failed',
      final_content: '',
      timestamp: nowMs(),
    });
    process.exit(1);
  }

  const agyBin = findAgyBinary(opts.geminiBin);
  if (!agyBin) {
    emit({
      type: 'error',
      content: 'Antigravity CLI (agy) is not installed. Install it with `irm https://antigravity.google/cli/install.ps1 | iex`.',
      timestamp: nowMs(),
    });
    emit({
      type: 'provider_stop',
      provider_stop_reason: 'error',
      provider_status: 'failed',
      final_content: '',
      timestamp: nowMs(),
    });
    process.exit(1);
  }

  runWithAgy(agyBin, opts);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.listModels) {
  runListModels();
} else if (opts.readinessCheck) {
  runReadinessCheck(opts.geminiBin);
} else {
  runAgent(opts);
}
