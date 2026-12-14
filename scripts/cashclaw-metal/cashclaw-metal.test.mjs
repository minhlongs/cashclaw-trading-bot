import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeMetalServerPlan } from './hardware-profile.mjs';
import { createMetalGatewayServer } from './metal-gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUSLINE = path.join(__dirname, 'hud', 'cc-statusline.sh');

test('hardware-profile uses ubatch=2048 on 64GB+ cool-fast, mmap, symmetric q8_0, and rejects non-loopback', () => {
  const m1Max = { isAppleSilicon: true, totalRamGb: 64, pCores: 8, eCores: 2, wiredLimitMb: 50000 };
  const plan = computeMetalServerPlan(m1Max, { modelPath: '/tmp/model.gguf', thermalProfile: 'cool-fast' });
  assert.equal(plan.supportedLocal35B, true);
  assert.equal(plan.tier, 'max-resident-64gb+');
  assert.equal(plan.loadMode, 'mmap');
  assert.equal(plan.ubatchSize, 2048);
  assert.equal(plan.args[plan.args.indexOf('--ubatch-size') + 1], '2048');
  assert.equal(plan.args[plan.args.indexOf('--cache-type-k') + 1], 'q8_0');
  assert.equal(plan.args[plan.args.indexOf('--cache-type-v') + 1], 'q8_0');
  assert.equal(plan.args.includes('--reasoning-preserve'), true);
  assert.equal(plan.args[plan.args.indexOf('--slot-prompt-similarity') + 1], '0.1');

  const tier32 = computeMetalServerPlan(
    { isAppleSilicon: true, totalRamGb: 32, pCores: 8, eCores: 2, wiredLimitMb: 0 },
    { modelPath: '/tmp/model.gguf', thermalProfile: 'cool-fast' },
  );
  assert.equal(tier32.ubatchSize, 512);

  assert.throws(
    () => computeMetalServerPlan(m1Max, { host: '0.0.0.0', modelPath: '/tmp/model.gguf' }),
    /Security policy violation/,
  );
});

test('metal-gateway dual-key auth, upstreamKeyMode/gatewayVersion health, and attached concurrency=1 guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gw-test-'));
  const clientKeyFile = path.join(tmpDir, 'client.secret');
  const upstreamKeyFile = path.join(tmpDir, 'upstream.secret');
  fs.writeFileSync(clientKeyFile, 'client-tok-123\n', { mode: 0o600 });
  fs.writeFileSync(upstreamKeyFile, 'polykit-upstream-456\n', { mode: 0o600 });

  let seenUpstreamAuth = '';
  const mockBackend = http.createServer((req, res) => {
    seenUpstreamAuth = String(req.headers.authorization || '');
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => mockBackend.listen(0, '127.0.0.1', resolve));
  const backendPort = mockBackend.address().port;

  const { server, closeAll } = createMetalGatewayServer({
    listenHost: '127.0.0.1',
    backendHost: '127.0.0.1',
    backendPort,
    apiKeyFile: clientKeyFile,
    upstreamApiKeyFile: upstreamKeyFile,
    upstreamKeyMode: 'polykit',
    maxConcurrentMessages: 1,
    stateDir: tmpDir,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const gwPort = server.address().port;

  try {
    // 1. /gateway/health exposes gatewayVersion, upstreamKeyMode, maxConcurrentMessages without leaking secrets
    const healthRes = await fetch(`http://127.0.0.1:${gwPort}/gateway/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.gateway, 'up');
    assert.equal(health.backend, 'up');
    assert.equal(health.upstreamKeyMode, 'polykit');
    assert.equal(health.maxConcurrentMessages, 1);
    assert.ok(typeof health.gatewayVersion === 'string' && health.gatewayVersion.length > 0);
    assert.equal(JSON.stringify(health).includes('client-tok-123'), false);
    assert.equal(JSON.stringify(health).includes('polykit-upstream-456'), false);

    // 2. Wrong client token -> 401
    const badRes = await fetch(`http://127.0.0.1:${gwPort}/v1/models`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(badRes.status, 401);

    // 3. Valid client token -> 200 and forwards UPSTREAM token (not client token)
    const okRes = await fetch(`http://127.0.0.1:${gwPort}/v1/models`, {
      headers: { authorization: 'Bearer client-tok-123' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(seenUpstreamAuth, 'Bearer polykit-upstream-456');
  } finally {
    await closeAll();
    await new Promise((resolve) => mockBackend.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cc-statusline.sh renders fallback, fresh HUD, and STALE / GW STALE detection', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hud-test-'));
  try {
    const fallback = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState },
    });
    assert.match(fallback, /NO HUD/);

    const hudFile = path.join(tmpState, 'hud-status.txt');
    const gwFile = path.join(tmpState, 'gw-hud.txt');
    fs.writeFileSync(hudFile, 'cashclaw GW:up LLM:attach app:up tick:5s d1:ok\n');
    fs.writeFileSync(gwFile, 'KV 94.0% | req 12\n');

    const fresh = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState, CASHCLAW_HUD_STALE_SEC: '120' },
    });
    assert.match(fresh, /GW:up LLM:attach/);
    assert.match(fresh, /KV 94\.0% \| req 12/);
    assert.doesNotMatch(fresh, /STALE/);

    const oldTime = new Date(Date.now() - 300_000);
    fs.utimesSync(hudFile, oldTime, oldTime);
    fs.utimesSync(gwFile, oldTime, oldTime);

    const stale = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState, CASHCLAW_HUD_STALE_SEC: '60' },
    });
    assert.match(stale, /\[STALE \d+s\]/);
    assert.match(stale, /\[GW STALE\]/);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('cashclaw-metal defaults to Terminal-Only (0 local :8787 web server unless --with-app) and supports hud --watch', () => {
  const src = fs.readFileSync(path.join(__dirname, 'cashclaw-metal.mjs'), 'utf8');
  assert.match(src, /function isAppPlaneEnabled\(opts = \{\}\)/);
  assert.match(src, /if \(withApp\)\s*\{\s*await startApp\(cfg\);/);
  assert.match(src, /if \(isAppPlaneEnabled\(\)\)\s*\{\s*await startApp\(cfg, \{ quiet: true \}\);/);
  assert.match(src, /withApp: rest\.includes\('--with-app'\)/);
  assert.match(src, /watch: rest\.includes\('--watch'\)/);
  assert.match(src, /appTag = s\.app\.up \? 'up' : isAppPlaneEnabled\(\) \? 'dn' : 'off'/);
  assert.match(src, /process\.stdin\.removeListener\('data', onData\)/);
  assert.match(src, /finally\s*\{\s*restoreTty\(\);/);
});
