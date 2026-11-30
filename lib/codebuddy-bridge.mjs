import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const CODEBUDDY_BINARY_CACHE_TTL_MS = 120_000;
export const CODEBUDDY_MODELS_CACHE_TTL_MS = 300_000;

export const CODEBUDDY_REASONING_EFFORTS = Object.freeze([
  { reasoningEffort: 'minimal', description: 'Minimal reasoning effort' },
  { reasoningEffort: 'low', description: 'Low reasoning effort' },
  { reasoningEffort: 'medium', description: 'Medium reasoning effort' },
  { reasoningEffort: 'high', description: 'High reasoning effort' },
  { reasoningEffort: 'xhigh', description: 'Extra-high reasoning effort' },
  { reasoningEffort: 'max', description: 'Maximum reasoning effort' }
]);

const CODEBUDDY_PROBE_TIMEOUT_MS = 2_000;
const CODEBUDDY_HELP_TIMEOUT_MS = 2_500;
const CODEBUDDY_SHUTDOWN_GRACE_MS = 300;
const KILL_ESCALATION_MS = 2_000;
const MAX_PROBE_BYTES = 512 * 1024;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_EFFORT_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;

const binaryCache = new Map();
const modelsCache = new Map();

export function clearCodebuddyCaches() {
  binaryCache.clear();
  modelsCache.clear();
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

export function isValidCodebuddyModel(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  return Boolean(trimmed)
    && trimmed.length <= 200
    && !trimmed.startsWith('-')
    && !CONTROL_CHARS_RE.test(trimmed);
}

export function isValidCodebuddyEffort(effort) {
  if (typeof effort !== 'string') return false;
  return SAFE_EFFORT_RE.test(effort.trim());
}

export function isValidCodebuddySessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  return SAFE_SESSION_ID_RE.test(sessionId.trim());
}

export function buildCodebuddyChildEnv(baseEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (upper === 'CODEBUDDY_SESSION_ID' || upper === 'CODEBUDDY_THREAD_ID') continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  return out;
}

function resolveCodebuddyHome({ home = homedir(), env = process.env } = {}) {
  const fromEnv = typeof env?.CODEBUDDY_HOME === 'string'
    ? env.CODEBUDDY_HOME.trim()
    : (typeof env?.CODEBUDDY_CONFIG_DIR === 'string' ? env.CODEBUDDY_CONFIG_DIR.trim() : '');
  return fromEnv || join(home, '.codebuddy');
}

function buildCacheKey({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const pathVal = env?.PATH || env?.Path || '';
  const localAppData = env?.LOCALAPPDATA || '';
  const cbHome = env?.CODEBUDDY_HOME || env?.CODEBUDDY_CONFIG_DIR || '';
  return `${platform}\0${home}\0${cbHome}\0${localAppData}\0${pathVal}`;
}

function safeExists(existsFn, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(existsFn(targetPath));
  } catch {
    return false;
  }
}

function parseVersionString(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const firstLine = combined
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  const match = SEMVER_RE.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 64);
}

function execProcess(cmd, args, { env = process.env, cwd, timeoutMs = CODEBUDDY_PROBE_TIMEOUT_MS, maxBytes = MAX_PROBE_BYTES, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    let child;
    try {
      child = spawnFn(cmd, args, {
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, error: err?.message || String(err) });
      return;
    }

    const terminate = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, CODEBUDDY_SHUTDOWN_GRACE_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < maxBytes) {
          stdout += chunk.slice(0, maxBytes - stdout.length);
        }
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
        }
      });
    }

    child.once('error', err => {
      finish({
        ok: false,
        exitCode: -1,
        stdout,
        stderr,
        timedOut,
        error: err?.message || String(err)
      });
    });

    child.once('close', code => {
      const exitCode = typeof code === 'number' ? code : -1;
      finish({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? `Timed out after ${timeoutMs}ms` : ''
      });
    });
  });
}

export function readCodebuddyConfigDefaults({
  home = homedir(),
  env = process.env,
  existsFn = existsSync,
  readFileFn = readFileSync
} = {}) {
  const result = {
    model: '',
    reasoningEffort: ''
  };
  const cbHome = resolveCodebuddyHome({ home, env });
  for (const fileName of ['settings.json', 'config.json']) {
    const configPath = join(cbHome, fileName);
    if (!safeExists(existsFn, configPath)) continue;
    try {
      const parsed = JSON.parse(String(readFileFn(configPath, 'utf8') || '{}'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (!result.model && typeof parsed.model === 'string') {
        const cleanModel = parsed.model.trim();
        if (isValidCodebuddyModel(cleanModel)) result.model = cleanModel;
      }
      const rawEffort = parsed.effort ?? parsed.reasoningEffort ?? parsed.reasoning_effort;
      if (!result.reasoningEffort && typeof rawEffort === 'string') {
        const cleanEffort = rawEffort.trim();
        if (isValidCodebuddyEffort(cleanEffort)) result.reasoningEffort = cleanEffort;
      }
    } catch {
      // Ignore malformed user config
    }
  }
  return result;
}

export async function detectCodebuddyBinary(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    existsFn = existsSync,
    execFn = execProcess,
    spawnFn = spawn,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, home, env });
  if (!force) {
    const cached = binaryCache.get(cacheKey);
    if (cached && now() - cached.at < CODEBUDDY_BINARY_CACHE_TTL_MS) {
      return { ...cached.value };
    }
  }

  const cbHome = resolveCodebuddyHome({ home, env });
  const hasCodebuddyHome = safeExists(existsFn, cbHome);
  const runCmd = (cmd, args, cmdOpts = {}) => execFn(cmd, args, {
    env: buildCodebuddyChildEnv(env),
    timeoutMs: CODEBUDDY_PROBE_TIMEOUT_MS,
    spawnFn,
    ...cmdOpts
  });

  const candidates = [];
  const seen = new Set();
  const addCandidate = (binPath, fromPath = false) => {
    const clean = typeof binPath === 'string' ? binPath.trim() : '';
    if (!clean || CONTROL_CHARS_RE.test(clean)) return;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ binPath: clean, fromPath });
  };

  if (platform === 'win32') {
    for (const cmdName of ['codebuddy.exe', 'codebuddy.cmd', 'cbc.exe', 'cbc.cmd']) {
      const whereRes = await runCmd('where.exe', [cmdName]);
      if (whereRes?.ok && whereRes.stdout) {
        for (const line of whereRes.stdout.split(/\r?\n/)) {
          const p = line.trim();
          if (p) addCandidate(p, true);
        }
      }
    }
    const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    addCandidate(join(home, '.local', 'bin', 'codebuddy.exe'), false);
    addCandidate(join(home, '.local', 'bin', 'cbc.exe'), false);
    addCandidate(join(localAppData, 'Programs', 'codebuddy', 'codebuddy.exe'), false);
    addCandidate(join(localAppData, 'Programs', 'CodeBuddy', 'codebuddy.exe'), false);
    addCandidate(join(appData, 'npm', 'codebuddy.cmd'), false);
  } else {
    const pathEnv = env?.PATH || '';
    for (const dir of pathEnv.split(':')) {
      const cleanDir = dir.trim();
      if (!cleanDir) continue;
      for (const binName of ['codebuddy', 'cbc']) {
        const full = join(cleanDir, binName);
        if (safeExists(existsFn, full)) {
          addCandidate(full, true);
        }
      }
    }
    for (const whichName of ['codebuddy', 'cbc']) {
      const whichRes = await runCmd('which', [whichName]);
      if (whichRes?.ok && whichRes.stdout) {
        for (const line of whichRes.stdout.split(/\r?\n/)) {
          const p = line.trim();
          if (p) addCandidate(p, true);
        }
      }
    }
    addCandidate(join(home, '.local', 'bin', 'codebuddy'), false);
    addCandidate(join(home, '.local', 'bin', 'cbc'), false);
    addCandidate('/opt/homebrew/bin/codebuddy', false);
    addCandidate('/usr/local/bin/codebuddy', false);
    addCandidate(join(home, '.npm-global', 'bin', 'codebuddy'), false);
  }

  let detected = {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    hasCodebuddyHome
  };

  for (const cand of candidates) {
    if (!safeExists(existsFn, cand.binPath)) continue;
    const verRes = await runCmd(cand.binPath, ['--version']);
    if (!verRes?.ok || verRes.exitCode !== 0) continue;
    const version = parseVersionString(verRes.stdout, verRes.stderr);
    detected = {
      available: true,
      path: cand.binPath,
      version,
      source: 'codebuddy-cli',
      fromPath: cand.fromPath,
      hasCodebuddyHome
    };
    break;
  }

  binaryCache.set(cacheKey, { at: now(), value: detected });
  return { ...detected };
}

export function parseCodebuddySupportedModelsFromHelp(helpText) {
  if (typeof helpText !== 'string' || !helpText) return [];
  const modelsIdx = helpText.indexOf('--model');
  const slice = modelsIdx >= 0 ? helpText.slice(modelsIdx, modelsIdx + 2500) : helpText;
  const match = /Currently supported:\s*\(([^)]+)\)/i.exec(slice);
  if (!match) return [];
  const out = [];
  const seen = new Set();
  for (const part of match[1].split(',')) {
    const clean = part.trim();
    if (!clean || !isValidCodebuddyModel(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeCodebuddyModelEntry(raw, defaultModel = '', defaultEffort = '') {
  const model = typeof raw === 'string' ? raw.trim() : String(raw?.model || raw?.id || '').trim();
  if (!isValidCodebuddyModel(model)) return null;
  const isDefault = Boolean(raw?.isDefault) || (Boolean(defaultModel) && model === defaultModel);
  const efforts = CODEBUDDY_REASONING_EFFORTS.map(e => ({ ...e }));
  return {
    model,
    displayName: (typeof raw?.displayName === 'string' && raw.displayName.trim()) ? raw.displayName.trim() : model,
    description: typeof raw?.description === 'string' ? raw.description.trim() : '',
    isDefault,
    defaultReasoningEffort: defaultEffort || '',
    supportedReasoningEfforts: efforts,
    contextWindow: typeof raw?.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
      ? Math.floor(raw.contextWindow)
      : null
  };
}

export async function listCodebuddyModels(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    existsFn = existsSync,
    readFileFn = readFileSync,
    execFn = execProcess,
    spawnFn = spawn,
    detectFn,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, home, env });
  if (!force) {
    const cached = modelsCache.get(cacheKey);
    if (cached && now() - cached.at < CODEBUDDY_MODELS_CACHE_TTL_MS) {
      return structuredClone(cached.value);
    }
  }

  const detected = typeof detectFn === 'function'
    ? await detectFn({ force, home, env, platform, existsFn, execFn, spawnFn, now })
    : await detectCodebuddyBinary({ force, home, env, platform, existsFn, execFn, spawnFn, now });

  if (!detected?.available) {
    const unavailable = {
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      hasCodebuddyHome: Boolean(detected?.hasCodebuddyHome),
      defaultModel: '',
      defaultEffort: '',
      defaultContextWindow: null,
      models: []
    };
    modelsCache.set(cacheKey, { at: now(), value: unavailable });
    return structuredClone(unavailable);
  }

  const configDefaults = readCodebuddyConfigDefaults({ home, env, existsFn, readFileFn });
  const childEnv = buildCodebuddyChildEnv(env);

  let cliDefaultModel = '';
  const cfgRes = await execFn(detected.path, ['config', 'get', 'model'], {
    env: childEnv,
    timeoutMs: CODEBUDDY_PROBE_TIMEOUT_MS,
    spawnFn
  });
  if (cfgRes?.ok && cfgRes.stdout) {
    const firstLine = cfgRes.stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
    if (isValidCodebuddyModel(firstLine) && !/^undefined$/i.test(firstLine) && !/^null$/i.test(firstLine)) {
      cliDefaultModel = firstLine;
    }
  }

  const defaultModel = cliDefaultModel || configDefaults.model || '';
  const defaultEffort = configDefaults.reasoningEffort || '';

  const helpRes = await execFn(detected.path, ['--help'], {
    env: childEnv,
    timeoutMs: CODEBUDDY_HELP_TIMEOUT_MS,
    spawnFn
  });
  const helpModels = helpRes?.ok && helpRes.stdout
    ? parseCodebuddySupportedModelsFromHelp(helpRes.stdout)
    : [];

  const models = [];
  const seen = new Set();
  const addModel = slug => {
    const entry = normalizeCodebuddyModelEntry(slug, defaultModel, defaultEffort);
    if (!entry || seen.has(entry.model)) return;
    seen.add(entry.model);
    models.push(entry);
  };

  if (defaultModel) addModel(defaultModel);
  for (const slug of helpModels) addModel(slug);

  const payload = {
    available: true,
    path: detected.path,
    version: detected.version,
    source: detected.source,
    fromPath: Boolean(detected.fromPath),
    hasCodebuddyHome: Boolean(detected.hasCodebuddyHome),
    defaultModel,
    defaultEffort,
    defaultContextWindow: null,
    models
  };
  modelsCache.set(cacheKey, { at: now(), value: payload });
  return structuredClone(payload);
}

export function buildCodebuddyResumeCommand({ binPath = '', fromPath = false, sessionId = '' } = {}) {
  const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanId || !isValidCodebuddySessionId(cleanId)) return '';
  if (fromPath) {
    return `codebuddy -r ${cleanId}`;
  }
  const cleanBin = typeof binPath === 'string' ? binPath.trim() : '';
  if (!cleanBin) {
    return `codebuddy -r ${cleanId}`;
  }
  return `"${cleanBin.replaceAll('"', '\\"')}" -r ${cleanId}`;
}

export function buildCodebuddyExecArgs({
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = ''
} = {}) {
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';

  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (permission === 'workspace-exec') {
    args.push('--permission-mode', 'bypassPermissions', '-y', '--tools', 'default');
  } else if (permission === 'workspace-write') {
    args.push(
      '--permission-mode', 'acceptEdits',
      '--tools', 'Read,Write,Edit,Glob,Grep',
      '--allowedTools', 'Read,Write,Edit,Glob,Grep'
    );
  } else {
    args.push(
      '--permission-mode', 'plan',
      '--tools', 'Read,Glob,Grep',
      '--allowedTools', 'Read,Glob,Grep'
    );
  }

  if (cleanModel) args.push('--model', cleanModel);
  if (cleanEffort) args.push('--effort', cleanEffort);
  if (cleanSessionId) args.push('-r', cleanSessionId);

  return args;
}

function normalizeRelativeFilePath(cwd, filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  if (isAbsolute(raw) && cwd) {
    try {
      const rel = relative(resolve(cwd), resolve(raw)).replaceAll('\\', '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
    } catch {}
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

function countLines(text) {
  if (typeof text !== 'string' || !text) return 0;
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

function computeEditDiffCounts(input) {
  if (!input || typeof input !== 'object') return { added: 0, removed: 0 };
  if (Array.isArray(input.edits)) {
    let added = 0;
    let removed = 0;
    for (const e of input.edits) {
      if (!e || typeof e !== 'object') continue;
      added += countLines(e.new_string ?? e.newText ?? '');
      removed += countLines(e.old_string ?? e.oldText ?? '');
    }
    return { added, removed };
  }
  const hasEditFields = typeof input.old_string === 'string' || typeof input.new_string === 'string'
    || typeof input.oldText === 'string' || typeof input.newText === 'string';
  if (hasEditFields) {
    return {
      added: countLines(input.new_string ?? input.newText ?? ''),
      removed: countLines(input.old_string ?? input.oldText ?? '')
    };
  }
  if (typeof input.content === 'string') {
    return { added: countLines(input.content), removed: 0 };
  }
  return { added: 0, removed: 0 };
}

function mapCodebuddyToolCall(block, cwd) {
  const rawName = typeof block?.name === 'string' ? block.name.trim() : 'tool';
  const input = (block?.input && typeof block.input === 'object' && !Array.isArray(block.input))
    ? block.input
    : {};
  const lower = rawName.toLowerCase();

  let name = rawName;
  let relPath = '';
  let added = 0;
  let removed = 0;
  let summary = rawName;
  let mappedArgs = input;

  if (lower === 'read' || lower === 'view_file') {
    name = 'read_file';
    relPath = normalizeRelativeFilePath(cwd, input.file_path ?? input.path ?? '');
    summary = relPath || rawName;
    mappedArgs = relPath ? { ...input, path: relPath } : input;
  } else if (lower === 'glob') {
    name = 'glob_files';
    summary = input.pattern ? String(input.pattern) : rawName;
  } else if (lower === 'grep') {
    name = 'search_files';
    summary = input.pattern ? String(input.pattern) : rawName;
  } else if (lower === 'edit' || lower === 'multiedit') {
    name = 'edit_file';
    relPath = normalizeRelativeFilePath(cwd, input.file_path ?? input.path ?? '');
    const counts = computeEditDiffCounts(input);
    added = counts.added;
    removed = counts.removed;
    summary = `${relPath || 'file'} (+${added} -${removed})`;
    mappedArgs = relPath ? { path: relPath } : input;
  } else if (lower === 'write') {
    name = 'write_file';
    relPath = normalizeRelativeFilePath(cwd, input.file_path ?? input.path ?? '');
    const counts = computeEditDiffCounts(input);
    added = counts.added;
    removed = counts.removed;
    summary = `${relPath || 'file'} (+${added} -${removed})`;
    mappedArgs = relPath ? { path: relPath } : input;
  } else if (lower === 'bash' || lower === 'powershell') {
    name = 'run_command';
    const cmd = typeof input.command === 'string' ? input.command : '';
    summary = cmd ? truncateText(cmd, 120) : rawName;
    mappedArgs = { command: truncateText(cmd, 4096) };
  }

  return {
    id: String(block?.id || ''),
    name,
    args: mappedArgs,
    ok: true,
    summary: truncateText(summary, 200),
    output: '',
    path: relPath,
    added,
    removed,
    durationMs: 0
  };
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return content !== undefined && content !== null ? JSON.stringify(content) : '';
}

function extractContextWindowFromResult(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.modelUsage && typeof ev.modelUsage === 'object') {
    for (const entry of Object.values(ev.modelUsage)) {
      const cw = entry?.contextWindow ?? entry?.context_window;
      if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
        return Math.floor(cw);
      }
    }
  }
  return null;
}

export async function runCodebuddyExec({
  binPath,
  fromPath = false,
  prompt,
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  timeoutMs = 300_000,
  signal,
  onStepUpdate,
  env = process.env,
  spawnFn = spawn,
  now = () => Date.now()
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS_RE.test(binPath)) {
    throw makeCodedError('invalid-codebuddy-binary', 'Valid CodeBuddy binary path is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const cleanBin = binPath.trim();
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !isValidCodebuddyModel(cleanModel)) {
    throw makeCodedError('invalid-model', `Invalid CodeBuddy model slug: ${cleanModel}`);
  }

  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanEffort && !isValidCodebuddyEffort(cleanEffort)) {
    throw makeCodedError('invalid-reasoning-effort', `Invalid reasoning effort: ${cleanEffort}`);
  }

  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (cleanSessionId && !isValidCodebuddySessionId(cleanSessionId)) {
    throw makeCodedError('invalid-session-id', `Invalid CodeBuddy session ID: ${cleanSessionId}`);
  }

  const args = buildCodebuddyExecArgs({
    permission,
    model: cleanModel,
    reasoningEffort: cleanEffort,
    sessionId: cleanSessionId
  });

  return await new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal.reason));
      return;
    }

    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    let killTimer = null;
    let stdinWriteError = null;
    let stdoutBuf = '';
    let stderrText = '';

    let threadId = cleanSessionId;
    let resumeCommand = threadId ? buildCodebuddyResumeCommand({ binPath: cleanBin, fromPath, sessionId: threadId }) : '';
    let finalText = '';
    let phase = 'starting';
    let turnCompleted = false;
    let turnFailedError = '';
    const nonFatalWarnings = [];
    let contextWindow = null;
    let lastInputTokens = 0;
    let lastCachedTokens = 0;
    let speedTps = null;
    let usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };

    const steps = [];
    const touchedMap = new Map();
    const toolCallById = new Map();
    let toolCounter = 0;

    const getOrCreateStep = ({ startNew = false } = {}) => {
      if (startNew || steps.length === 0) {
        const next = { index: steps.length + 1, thinking: '', text: '', toolCalls: [] };
        steps.push(next);
        return next;
      }
      return steps[steps.length - 1];
    };

    const recordTouched = (relPath, added = 0, removed = 0) => {
      if (!relPath) return;
      const prev = touchedMap.get(relPath) || { path: relPath, added: 0, removed: 0 };
      touchedMap.set(relPath, {
        path: relPath,
        added: prev.added + (Number(added) || 0),
        removed: prev.removed + (Number(removed) || 0)
      });
    };

    const buildTouchedSummary = () => {
      const touchedFiles = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of touchedMap.values()) {
        touchedFiles.push({ ...entry });
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }
      return { touchedFiles, totalAdded, totalRemoved };
    };

    const emitUpdate = eventType => {
      if (typeof onStepUpdate !== 'function') return;
      const touch = buildTouchedSummary();
      try {
        onStepUpdate({
          eventType,
          threadId,
          resumeCommand,
          phase,
          steps: steps.map(s => ({
            index: s.index,
            thinking: s.thinking,
            text: s.text,
            toolCalls: s.toolCalls.map(tc => ({ ...tc }))
          })),
          finalText,
          usage: { ...usage },
          lastInputTokens,
          lastCachedTokens,
          contextWindow,
          speedTps,
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs: Math.max(0, now() - startedAt)
        });
      } catch {}
    };

    const captureSessionId = rawId => {
      if (typeof rawId === 'string' && isValidCodebuddySessionId(rawId)) {
        threadId = rawId.trim();
        resumeCommand = buildCodebuddyResumeCommand({ binPath: cleanBin, fromPath, sessionId: threadId });
      }
    };

    const handleEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
      const evType = typeof ev.type === 'string' ? ev.type : '';
      captureSessionId(ev.session_id || ev.sessionId);

      if (evType === 'system') {
        const subtype = typeof ev.subtype === 'string' ? ev.subtype : '';
        if (subtype === 'init') {
          phase = 'thinking';
          emitUpdate('system.init');
          return;
        }
        if (subtype === 'usage_update') {
          const ctxUsed = Number(ev._meta?.['codebuddy.ai/contextUsed']);
          if (Number.isFinite(ctxUsed) && ctxUsed > 0) {
            lastInputTokens = Math.floor(ctxUsed);
          }
          const stageUsage = ev._meta?.['codebuddy.ai/turnUsage']?.total?.usage;
          if (stageUsage && typeof stageUsage === 'object') {
            const inTok = Math.max(0, Number(stageUsage.input_tokens) || 0);
            const cachedTok = Math.max(0, Number(stageUsage.cache_read_input_tokens) || 0);
            const outTok = Math.max(0, Number(stageUsage.output_tokens) || 0);
            usage = {
              inputTokens: inTok,
              cachedInputTokens: cachedTok,
              outputTokens: outTok,
              totalTokens: inTok + outTok
            };
            if (cachedTok > 0) lastCachedTokens = cachedTok;
          }
          emitUpdate('system.usage_update');
        }
        return;
      }

      if (evType === 'assistant') {
        const msg = ev.message && typeof ev.message === 'object' ? ev.message : {};
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        let touchedAssistantUsage = false;

        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'thinking') {
            const t = typeof block.thinking === 'string' ? block.thinking : (typeof block.text === 'string' ? block.text : '');
            if (t.trim()) {
              const prev = steps[steps.length - 1];
              const step = getOrCreateStep({ startNew: Boolean(prev && (prev.toolCalls.length > 0 || prev.text)) });
              step.thinking = truncateText(step.thinking ? `${step.thinking}\n\n${t}` : t, MAX_THINKING_CHARS);
              phase = 'thinking';
            }
          } else if (block.type === 'tool_use') {
            toolCounter += 1;
            const tc = mapCodebuddyToolCall(block, cwd);
            if (!tc.id) tc.id = `cb_tool_${toolCounter}`;
            const prev = steps[steps.length - 1];
            const step = getOrCreateStep({ startNew: Boolean(prev && prev.text) });
            step.toolCalls.push(tc);
            toolCallById.set(tc.id, tc);
            if (tc.path && (tc.name === 'edit_file' || tc.name === 'write_file')) {
              recordTouched(tc.path, tc.added, tc.removed);
            }
            phase = 'tool';
          } else if (block.type === 'text') {
            const txt = typeof block.text === 'string' ? block.text : '';
            if (txt) {
              finalText = txt;
              const prev = steps[steps.length - 1];
              const step = getOrCreateStep({ startNew: Boolean(prev && prev.text) });
              step.text = truncateText(txt, MAX_STEP_TEXT_CHARS);
            }
          }
        }

        if (msg.usage && typeof msg.usage === 'object') {
          const inTok = Math.max(0, Number(msg.usage.input_tokens) || 0);
          const cachedTok = Math.max(0, Number(msg.usage.cache_read_input_tokens) || 0);
          if (inTok > 0) {
            lastInputTokens = inTok;
            lastCachedTokens = cachedTok;
            touchedAssistantUsage = true;
          }
        }
        if (blocks.length > 0 || touchedAssistantUsage) {
          emitUpdate('assistant');
        }
        return;
      }

      if (evType === 'user') {
        const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
        let updated = false;
        for (const block of blocks) {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
          const tc = block.tool_use_id ? toolCallById.get(String(block.tool_use_id)) : null;
          if (!tc) continue;
          const ok = !block.is_error;
          const outText = extractToolResultText(block.content);
          tc.ok = ok;
          tc.output = truncateText(outText, MAX_TOOL_OUTPUT_PREVIEW_CHARS);
          if (!ok) {
            tc.summary = truncateText(outText || `${tc.name} failed`, 200);
          }
          updated = true;
        }
        if (updated) emitUpdate('user.tool_result');
        return;
      }

      if (evType === 'result') {
        const cw = extractContextWindowFromResult(ev);
        if (cw !== null) contextWindow = cw;

        const ctxUsed = Number(ev._meta?.['codebuddy.ai/contextUsed']);
        if (Number.isFinite(ctxUsed) && ctxUsed > 0) {
          lastInputTokens = Math.floor(ctxUsed);
        }

        if (ev.usage && typeof ev.usage === 'object') {
          const inTok = Math.max(0, Number(ev.usage.input_tokens) || 0);
          const cachedTok = Math.max(0, Number(ev.usage.cache_read_input_tokens) || 0);
          const outTok = Math.max(0, Number(ev.usage.output_tokens) || 0);
          usage = {
            inputTokens: inTok,
            cachedInputTokens: cachedTok,
            outputTokens: outTok,
            totalTokens: inTok + outTok
          };
          if (!lastCachedTokens && cachedTok > 0) lastCachedTokens = cachedTok;
          if (!lastInputTokens && inTok > 0) lastInputTokens = inTok;
        }

        if (typeof ev.result === 'string' && ev.result.trim()) {
          finalText = ev.result;
          if (steps.length === 0 || !steps.some(s => s.text)) {
            const step = getOrCreateStep({ startNew: false });
            step.text = truncateText(ev.result, MAX_STEP_TEXT_CHARS);
          }
        }

        const durationMs = Math.max(0, Number(ev.duration_ms) || (now() - startedAt));
        speedTps = durationMs > 0 && usage.outputTokens > 0
          ? Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10
          : null;

        if (ev.is_error === true || ev.subtype === 'error') {
          const errMsg = (typeof ev.error === 'string' && ev.error)
            || ev.error?.message
            || (typeof ev.result === 'string' && ev.result)
            || 'CodeBuddy execution failed';
          turnFailedError = String(errMsg);
          phase = 'failed';
          emitUpdate('result.error');
        } else {
          turnCompleted = true;
          phase = 'completed';
          emitUpdate('result.success');
        }
        return;
      }

      if (evType === 'error') {
        const errMsg = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : 'CodeBuddy error');
        nonFatalWarnings.push(String(errMsg));
        emitUpdate('error');
      }
    };

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    let child;
    try {
      child = spawnFn(cleanBin, args, {
        cwd,
        env: buildCodebuddyChildEnv(env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish(makeCodedError(err?.code || 'codebuddy-spawn-failed', `Failed to spawn CodeBuddy: ${err?.message || err}`));
      return;
    }

    const terminate = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, KILL_ESCALATION_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    if (child.stdin) {
      child.stdin.on('error', err => {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') terminate();
      });
      try {
        child.stdin.end(String(prompt), 'utf8', err => {
          if (err && !stdinWriteError) {
            stdinWriteError = err;
            if (err.code !== 'EPIPE') terminate();
          }
        });
      } catch (err) {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') terminate();
      }
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // Ignore non-JSON log lines
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
      }
    });

    child.once('error', err => {
      finish(makeCodedError(err?.code || 'codebuddy-spawn-failed', `CodeBuddy process error: ${err?.message || err}`));
    });

    child.once('close', code => {
      const trailing = stdoutBuf.trim();
      if (trailing) {
        try {
          handleEvent(JSON.parse(trailing));
        } catch {}
      }

      const durationMs = Math.max(0, now() - startedAt);
      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `CodeBuddy timed out after ${timeoutMs}ms`));
        return;
      }

      const exitCode = typeof code === 'number' ? code : 1;
      if (stdinWriteError && !(stdinWriteError.code === 'EPIPE' && exitCode === 0)) {
        finish(makeCodedError(
          stdinWriteError.code || 'STDIN_WRITE_ERROR',
          `Failed writing prompt to CodeBuddy stdin: ${stdinWriteError.message || stdinWriteError}`
        ));
        return;
      }

      const succeeded = exitCode === 0
        && !turnFailedError
        && (turnCompleted || Boolean(finalText.trim()) || nonFatalWarnings.length === 0);
      if (!succeeded) {
        const detail = turnFailedError
          || nonFatalWarnings[nonFatalWarnings.length - 1]
          || stderrText.trim()
          || `CodeBuddy exited with code ${exitCode}`;
        finish(makeCodedError('codebuddy-exec-failed', truncateText(detail, 500), { exitCode }));
        return;
      }

      if (speedTps === null && durationMs > 0 && usage.outputTokens > 0) {
        speedTps = Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10;
      }

      const touch = buildTouchedSummary();
      finish(null, {
        ok: true,
        threadId,
        resumeCommand,
        text: finalText.trim(),
        steps,
        usage,
        lastInputTokens,
        lastCachedTokens,
        contextWindow,
        speedTps,
        touchedFiles: touch.touchedFiles,
        totalAdded: touch.totalAdded,
        totalRemoved: touch.totalRemoved,
        warnings: nonFatalWarnings,
        durationMs
      });
    });
  });
}
