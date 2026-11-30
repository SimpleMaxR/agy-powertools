import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCodebuddyChildEnv,
  buildCodebuddyExecArgs,
  buildCodebuddyResumeCommand,
  clearCodebuddyCaches,
  CODEBUDDY_BINARY_CACHE_TTL_MS,
  CODEBUDDY_MODELS_CACHE_TTL_MS,
  detectCodebuddyBinary,
  listCodebuddyModels,
  parseCodebuddySupportedModelsFromHelp,
  readCodebuddyConfigDefaults,
  runCodebuddyExec
} from '../lib/codebuddy-bridge.mjs';

function makeTempDir(prefix = 'agy-codebuddy-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function makeFakeSpawnForNodeScript(scriptPath, expectedBin) {
  return (cmd, args, opts) => {
    assert.equal(cmd, expectedBin);
    assert.equal(opts?.shell, false);
    assert.equal(opts?.windowsHide, true);
    return spawn(process.execPath, [scriptPath, ...args], {
      ...opts,
      shell: false,
      windowsHide: true
    });
  };
}

test('detectCodebuddyBinary probes PATH & fallback locations, enforces exit code 0, and respects TTL cache', async () => {
  clearCodebuddyCaches();
  let clock = 100_000;
  let probeCalls = 0;

  const noneRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/fake/home',
    env: { PATH: '/fake/bin' },
    now: () => clock,
    existsFn: p => p.endsWith('codebuddy'),
    execFn: async (cmd, args) => {
      probeCalls += 1;
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (args[0] === '--version') return { ok: false, exitCode: 1, stdout: 'broken', stderr: 'crash' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.path, '');
  const callsAfterFirst = probeCalls;

  clock += CODEBUDDY_BINARY_CACHE_TTL_MS - 1000;
  const cachedRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/fake/home',
    env: { PATH: '/fake/bin' },
    now: () => clock,
    existsFn: () => true,
    execFn: async () => {
      probeCalls += 1;
      return { ok: true, exitCode: 0, stdout: '2.187.0\n', stderr: '' };
    }
  });
  assert.equal(cachedRes.available, false);
  assert.equal(probeCalls, callsAfterFirst);

  const localBin = '/fake/home/.local/bin/codebuddy';
  const okRes = await detectCodebuddyBinary({
    force: true,
    platform: 'darwin',
    home: '/fake/home',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: p => p === localBin || p === '/fake/home/.codebuddy',
    execFn: async (cmd, args) => {
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (cmd === localBin && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: '2.187.0\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(okRes.available, true);
  assert.equal(okRes.path, localBin);
  assert.equal(okRes.version, '2.187.0');
  assert.equal(okRes.source, 'codebuddy-cli');
  assert.equal(okRes.fromPath, false);
  assert.equal(okRes.hasCodebuddyHome, true);
});

test('parseCodebuddySupportedModelsFromHelp, readCodebuddyConfigDefaults, and listCodebuddyModels discover models & cache results', async () => {
  clearCodebuddyCaches();
  const tmp = makeTempDir();
  try {
    const cbHome = join(tmp.dir, '.codebuddy');
    mkdirSync(cbHome, { recursive: true });
    writeFileSync(join(cbHome, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-5', effort: 'high' }), 'utf8');

    const cfg = readCodebuddyConfigDefaults({ home: tmp.dir });
    assert.equal(cfg.model, 'claude-sonnet-5');
    assert.equal(cfg.reasoningEffort, 'high');

    const sampleHelp = `
Options:
  --model <model>   Model for the current session. Currently supported: (claude-sonnet-5, gemini-4-argon, gpt-6-astra, --bad-flag)
  --effort <level>  Reasoning effort level (minimal, low, medium, high, xhigh, max)
`;
    assert.deepEqual(parseCodebuddySupportedModelsFromHelp(sampleHelp), [
      'claude-sonnet-5',
      'gemini-4-argon',
      'gpt-6-astra'
    ]);

    let clock = 200_000;
    let execCount = 0;
    const bin = '/fake/bin/codebuddy';
    const catalog = await listCodebuddyModels({
      home: tmp.dir,
      env: { PATH: '/fake/bin' },
      now: () => clock,
      detectFn: async () => ({
        available: true,
        path: bin,
        version: '2.187.0',
        source: 'codebuddy-cli',
        fromPath: true,
        hasCodebuddyHome: true
      }),
      execFn: async (cmd, args) => {
        execCount += 1;
        assert.equal(cmd, bin);
        if (args[0] === 'config' && args[1] === 'get' && args[2] === 'model') {
          return { ok: true, exitCode: 0, stdout: 'gemini-4-argon\n', stderr: '' };
        }
        if (args[0] === '--help') {
          return { ok: true, exitCode: 0, stdout: sampleHelp, stderr: '' };
        }
        return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      }
    });

    assert.equal(catalog.available, true);
    assert.equal(catalog.defaultModel, 'gemini-4-argon');
    assert.equal(catalog.defaultEffort, 'high');
    assert.equal(catalog.models.length, 3);
    assert.equal(catalog.models.find(m => m.model === 'gemini-4-argon')?.isDefault, true);
    assert.equal(catalog.models.find(m => m.model === 'claude-sonnet-5')?.isDefault, false);
    assert.ok(catalog.models[0].supportedReasoningEfforts.some(e => e.reasoningEffort === 'max'));

    clock += CODEBUDDY_MODELS_CACHE_TTL_MS - 1000;
    const cached = await listCodebuddyModels({
      home: tmp.dir,
      env: { PATH: '/fake/bin' },
      now: () => clock,
      detectFn: async () => { throw new Error('should not re-detect inside TTL'); },
      execFn: async () => { throw new Error('should not exec inside TTL'); }
    });
    assert.equal(cached.models.length, 3);
    assert.equal(execCount, 2);
  } finally {
    tmp.clean();
  }
});

test('buildCodebuddyExecArgs, buildCodebuddyResumeCommand, and buildCodebuddyChildEnv enforce safe flags and env scrubbing', () => {
  const ro = buildCodebuddyExecArgs({ permission: 'read-only', model: 'gemini-4-argon', reasoningEffort: 'medium' });
  assert.deepEqual(ro, [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'plan',
    '--tools', 'Read,Glob,Grep',
    '--allowedTools', 'Read,Glob,Grep',
    '--model', 'gemini-4-argon',
    '--effort', 'medium'
  ]);

  const ww = buildCodebuddyExecArgs({ permission: 'workspace-write', sessionId: '01a22a81-899e-79ee-9292-4bb6d5401bd8' });
  assert.deepEqual(ww, [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Write,Edit,Glob,Grep',
    '--allowedTools', 'Read,Write,Edit,Glob,Grep',
    '-r', '01a22a81-899e-79ee-9292-4bb6d5401bd8'
  ]);

  const we = buildCodebuddyExecArgs({ permission: 'workspace-exec' });
  assert.deepEqual(we, [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'bypassPermissions', '-y',
    '--tools', 'default'
  ]);

  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/usr/local/bin/codebuddy', fromPath: true, sessionId: 'sess_abc123' }),
    'codebuddy -r sess_abc123'
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/Users/test/.local/bin/codebuddy', fromPath: false, sessionId: 'sess_abc123' }),
    '"/Users/test/.local/bin/codebuddy" -r sess_abc123'
  );
  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', fromPath: true, sessionId: '../bad' }), '');

  const cleanEnv = buildCodebuddyChildEnv({
    PATH: '/usr/bin',
    CODEBUDDY_SESSION_ID: 'leak-1',
    CODEBUDDY_THREAD_ID: 'leak-2',
    CODEBUDDY_API_KEY: 'keep-me'
  });
  assert.equal(cleanEnv.CODEBUDDY_SESSION_ID, undefined);
  assert.equal(cleanEnv.CODEBUDDY_THREAD_ID, undefined);
  assert.equal(cleanEnv.CODEBUDDY_API_KEY, 'keep-me');
  assert.equal(cleanEnv.NO_COLOR, '1');
});

test('runCodebuddyExec parses stream-json events, tool calls, diffs, telemetry, and resume command', async () => {
  const tmp = makeTempDir();
  try {
    const fakeScript = join(tmp.dir, 'fake-codebuddy.mjs');
    writeFileSync(fakeScript, `
      import { readFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      const prompt = readFileSync(0, 'utf8');
      const sid = '01a22a81-899e-79ee-9292-4bb6d5401bd8';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'gemini-4-argon', permissionMode: 'acceptEdits' }));
      console.log(JSON.stringify({
        type: 'assistant',
        session_id: sid,
        message: {
          content: [
            { type: 'thinking', thinking: 'Inspecting package.json first' },
            { type: 'tool_use', id: 'call_read_1', name: 'Read', input: { file_path: process.cwd() + '/package.json' } }
          ],
          usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 40 }
        }
      }));
      console.log(JSON.stringify({
        type: 'user',
        session_id: sid,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_read_1', is_error: false, content: [{ type: 'text', text: '{"version":"2.18.0"}' }] }]
        }
      }));
      console.log(JSON.stringify({
        type: 'assistant',
        session_id: sid,
        message: {
          content: [
            { type: 'tool_use', id: 'call_edit_1', name: 'Edit', input: { file_path: 'src/app.js', old_string: 'const a = 1;', new_string: 'const a = 2;\\nconst b = 3;' } },
            { type: 'tool_use', id: 'call_bash_1', name: 'Bash', input: { command: 'npm test' } }
          ],
          usage: { input_tokens: 1500, cache_read_input_tokens: 1000, output_tokens: 60 }
        }
      }));
      console.log(JSON.stringify({
        type: 'user',
        session_id: sid,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_edit_1', is_error: false, content: 'Edited src/app.js' },
            { type: 'tool_result', tool_use_id: 'call_bash_1', is_error: true, content: 'Command failed with exit code 1' }
          ]
        }
      }));
      console.log(JSON.stringify({
        type: 'assistant',
        session_id: sid,
        message: {
          content: [{ type: 'text', text: 'Done: ' + prompt + ' | args=' + args.join(' ') }],
          usage: { input_tokens: 1600, cache_read_input_tokens: 1200, output_tokens: 50 }
        }
      }));
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done: ' + prompt + ' | args=' + args.join(' '),
        session_id: sid,
        duration_ms: 2000,
        usage: { input_tokens: 4100, cache_read_input_tokens: 2400, output_tokens: 150 },
        modelUsage: { 'gemini-4-argon': { contextWindow: 1000000 } },
        _meta: { 'codebuddy.ai/contextUsed': 1600 }
      }));
    `, 'utf8');

    const updates = [];
    const res = await runCodebuddyExec({
      binPath: '/fake/bin/codebuddy',
      fromPath: true,
      prompt: 'Fix bug',
      cwd: tmp.dir,
      permission: 'workspace-exec',
      model: 'gemini-4-argon',
      reasoningEffort: 'high',
      spawnFn: makeFakeSpawnForNodeScript(fakeScript, '/fake/bin/codebuddy'),
      onStepUpdate: snap => updates.push(snap.eventType)
    });

    assert.equal(res.ok, true);
    assert.equal(res.threadId, '01a22a81-899e-79ee-9292-4bb6d5401bd8');
    assert.equal(res.resumeCommand, 'codebuddy -r 01a22a81-899e-79ee-9292-4bb6d5401bd8');
    assert.match(res.text, /^Done: Fix bug \| args=-p --output-format stream-json --verbose --permission-mode bypassPermissions -y --tools default --model gemini-4-argon --effort high$/);
    assert.equal(res.contextWindow, 1_000_000);
    assert.equal(res.lastInputTokens, 1600);
    assert.equal(res.lastCachedTokens, 1200);
    assert.deepEqual(res.usage, {
      inputTokens: 4100,
      cachedInputTokens: 2400,
      outputTokens: 150,
      totalTokens: 4250
    });
    assert.equal(res.speedTps, 75);
    assert.deepEqual(res.touchedFiles, [{ path: 'src/app.js', added: 2, removed: 1 }]);
    assert.equal(res.totalAdded, 2);
    assert.equal(res.totalRemoved, 1);

    const allCalls = res.steps.flatMap(s => s.toolCalls);
    assert.equal(allCalls.length, 3);
    assert.equal(allCalls[0].name, 'read_file');
    assert.equal(allCalls[0].ok, true);
    assert.equal(allCalls[1].name, 'edit_file');
    assert.equal(allCalls[1].added, 2);
    assert.equal(allCalls[1].removed, 1);
    assert.equal(allCalls[2].name, 'run_command');
    assert.equal(allCalls[2].ok, false);
    assert.match(allCalls[2].output, /exit code 1/);
    assert.ok(updates.includes('system.init'));
    assert.ok(updates.includes('result.success'));
  } finally {
    tmp.clean();
  }
});

test('runCodebuddyExec rejects on error result, non-zero exit, and AbortSignal', async () => {
  const tmp = makeTempDir();
  try {
    const errScript = join(tmp.dir, 'err-codebuddy.mjs');
    writeFileSync(errScript, `
      console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Auth expired', session_id: 'sess_err_1' }));
      process.exit(1);
    `, 'utf8');

    await assert.rejects(
      () => runCodebuddyExec({
        binPath: '/fake/bin/codebuddy',
        prompt: 'Hi',
        cwd: tmp.dir,
        spawnFn: makeFakeSpawnForNodeScript(errScript, '/fake/bin/codebuddy')
      }),
      err => err.code === 'codebuddy-exec-failed' && /Auth expired/.test(err.message)
    );

    const ac = new AbortController();
    ac.abort(new Error('Cancelled by user'));
    await assert.rejects(
      () => runCodebuddyExec({
        binPath: '/fake/bin/codebuddy',
        prompt: 'Hi',
        cwd: tmp.dir,
        signal: ac.signal
      }),
      err => err.code === 'ABORT_ERR'
    );
  } finally {
    tmp.clean();
  }
});
