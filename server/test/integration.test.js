const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

function startServer(dataDir) {
  return new Promise((resolve, reject) => {
    const serverPath = path.resolve(__dirname, '..', 'src', 'index.js');
    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        PORT: '0',
        UDP_PORT: '0',
        HOST: '127.0.0.1',
        NEWRDP_DATA_DIR: dataDir,
        NEWRDP_ADMIN_USER: 'supporter1',
        NEWRDP_ADMIN_PASS: 'TestPass123!',
        NEWRDP_AGENT_KEY: 'test-agent-secret-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. Output: ${output}`));
    }, 8000);

    child.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\s+\(UDP rendezvous port (\d+)\)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]), udpPort: Number(match[2]) });
      }
    });

    child.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited prematurely with code ${code}. Output: ${output}`));
    });
  });
}

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMsg = (data, isBinary) => {
      cleanup();
      resolve({ data, isBinary });
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

function udpProbe(udpPort, token) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('UDP probe timeout'));
    }, 3000);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      resolve(JSON.parse(msg.toString('utf8')));
    });
    const payload = Buffer.from(JSON.stringify({ type: 'probe', token }), 'utf8');
    sock.send(payload, udpPort, '127.0.0.1');
  });
}

test('NewRDP v2 auth gate, UDP rendezvous, consent flow, P2P signaling & E2EE relay', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'newrdp-test-'));
  const { child, port, udpPort } = await startServer(tmpData);
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}/ws`;

  let agentWs;
  let badCtrlWs;
  let ctrlWs;

  try {
    // 1. Unauthenticated access must be blocked (API + downloads)
    const unauthAgents = await fetch(`${baseHttp}/api/agents`);
    assert.equal(unauthAgents.status, 401);

    const unauthDl = await fetch(`${baseHttp}/download/start-agent.bat`);
    assert.equal(unauthDl.status, 401);

    const unauthAgentPy = await fetch(`${baseHttp}/download/agent.py`);
    assert.equal(unauthAgentPy.status, 401);

    // 2. Login failure & success
    const badLogin = await fetch(`${baseHttp}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'supporter1', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseHttp}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'supporter1', password: 'TestPass123!' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginBody = await goodLogin.json();
    assert.equal(loginBody.ok, true);
    assert.ok(loginBody.token);

    // 3. Reject unauthenticated WebSocket controller
    badCtrlWs = new WebSocket(baseWs);
    await new Promise((res) => badCtrlWs.once('open', res));
    const badCtrlRespP = nextMessage(badCtrlWs);
    badCtrlWs.send(JSON.stringify({ type: 'controller_auth', token: 'invalid.token.sig' }));
    const badCtrlResp = JSON.parse((await badCtrlRespP).data.toString('utf8'));
    assert.equal(badCtrlResp.code, 'UNAUTHORIZED');
    badCtrlWs.close();

    // 3b. Reject Agent without valid agentKey
    const badAgentWs = new WebSocket(baseWs);
    await new Promise((res) => badAgentWs.once('open', res));
    const badAgentP = nextMessage(badAgentWs);
    badAgentWs.send(JSON.stringify({ type: 'agent_register', hostname: 'rogue-pc' }));
    const badAgentResp = JSON.parse((await badAgentP).data.toString('utf8'));
    assert.equal(badAgentResp.code, 'UNAUTHORIZED_AGENT');
    badAgentWs.close();

    // 4. Register Agent with valid agentKey + UDP probe
    agentWs = new WebSocket(baseWs);
    await new Promise((res) => agentWs.once('open', res));
    const regP = nextMessage(agentWs);
    agentWs.send(
      JSON.stringify({
        type: 'agent_register',
        agentKey: 'test-agent-secret-key',
        hostname: 'client-pc',
        os: 'Windows 11',
        localEndpoints: [{ ip: '127.0.0.1', port: 45001 }],
      })
    );
    const regMsg = JSON.parse((await regP).data.toString('utf8'));
    assert.equal(regMsg.type, 'agent_registered');
    assert.match(regMsg.id, /^\d{9}$/);
    assert.equal(regMsg.udpPort, udpPort);

    const agentProbeAck = await udpProbe(udpPort, regMsg.probeToken);
    assert.equal(agentProbeAck.type, 'probe_ack');
    assert.equal(agentProbeAck.publicIp, '127.0.0.1');

    // 5. Authenticate Controller + list agents
    ctrlWs = new WebSocket(baseWs);
    await new Promise((res) => ctrlWs.once('open', res));
    const ctrlReadyP = nextMessage(ctrlWs);
    ctrlWs.send(JSON.stringify({ type: 'controller_auth', token: loginBody.token }));
    const ctrlReady = JSON.parse((await ctrlReadyP).data.toString('utf8'));
    assert.equal(ctrlReady.type, 'controller_ready');
    assert.equal(ctrlReady.username, 'supporter1');
    assert.equal(ctrlReady.agents.length, 1);
    assert.equal(ctrlReady.agents[0].hasP2pEndpoint, true);

    await udpProbe(udpPort, ctrlReady.probeToken);

    // 6. Consent flow: Agent rejects first request
    const pend1P = nextMessage(ctrlWs);
    const inv1P = nextMessage(agentWs);
    ctrlWs.send(JSON.stringify({ type: 'session_request', targetId: regMsg.id, pubKey: 'CTRL_KEY_1' }));
    const pend1 = JSON.parse((await pend1P).data.toString('utf8'));
    const inv1 = JSON.parse((await inv1P).data.toString('utf8'));
    assert.equal(inv1.supporterName, 'supporter1');

    const rejP = nextMessage(ctrlWs);
    agentWs.send(JSON.stringify({ type: 'session_reject', sessionId: pend1.sessionId, reason: 'Denied by user' }));
    const rej = JSON.parse((await rejP).data.toString('utf8'));
    assert.equal(rej.type, 'session_rejected');

    // 7. Consent flow: Agent accepts second request -> p2p_start sent to both
    const pend2P = nextMessage(ctrlWs);
    const inv2P = nextMessage(agentWs);
    ctrlWs.send(JSON.stringify({ type: 'session_request', targetId: regMsg.id, pubKey: 'CTRL_PUBKEY' }));
    const pend2 = JSON.parse((await pend2P).data.toString('utf8'));
    await inv2P;

    const ctrlP2pP = nextMessage(ctrlWs);
    const agentP2pP = nextMessage(agentWs);
    agentWs.send(
      JSON.stringify({
        type: 'session_accept',
        sessionId: pend2.sessionId,
        pubKey: 'AGENT_PUBKEY',
        permissions: { input: true, clipboard: true, files: true },
      })
    );

    const ctrlP2p = JSON.parse((await ctrlP2pP).data.toString('utf8'));
    const agentP2p = JSON.parse((await agentP2pP).data.toString('utf8'));
    assert.equal(ctrlP2p.type, 'p2p_start');
    assert.equal(ctrlP2p.peerPubKey, 'AGENT_PUBKEY');
    assert.equal(agentP2p.type, 'p2p_start');
    assert.equal(agentP2p.peerPubKey, 'CTRL_PUBKEY');

    // 8. Opaque E2EE relay binary packet routing
    const sidBuf = Buffer.from(pend2.sessionId, 'utf8');
    const relayPayload = Buffer.concat([Buffer.from([sidBuf.length]), sidBuf, Buffer.from('OPAQUE_ENCRYPTED_NRP2')]);
    const ctrlRelayP = nextMessage(ctrlWs);
    agentWs.send(relayPayload, { binary: true });
    const receivedRelay = await ctrlRelayP;
    assert.equal(receivedRelay.isBinary, true);
    assert.deepEqual(Buffer.from(receivedRelay.data), relayPayload);
  } finally {
    if (ctrlWs && ctrlWs.readyState === WebSocket.OPEN) ctrlWs.close();
    if (badCtrlWs && badCtrlWs.readyState === WebSocket.OPEN) badCtrlWs.close();
    if (agentWs && agentWs.readyState === WebSocket.OPEN) agentWs.close();
    child.kill();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
