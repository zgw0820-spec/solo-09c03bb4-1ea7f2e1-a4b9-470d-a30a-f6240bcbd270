'use strict';

// 回执对账自测（可通过 test/run-reconcile-local.sh 或 compose 的 reconcile-selftest 运行）。
//
// 覆盖：
//   1. 正常对账：终端完整跑若干轮，核对应无差异；
//   2. 终端中断后的对账：open 尝试在终端“重启”时标为中断，再核对；
//   3. 三类差异：终端未收齐已签发回执、接收端查不到终端已收到的回执、两边回执号/摘要不同；
//   4. 任一侧账本读取失败 → 未核完；
//   5. 核对期间终端照常报送：核对范围只含开始核对时已结束的尝试。
//
// 退出码：0 = 全部通过；1 = 有失败项。

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const ADMIN_URL = process.env.ADMIN_URL || 'http://127.0.0.1:8080';
const CERT_DIR = process.env.CERT_DIR || './certs';
const LEDGER_DIR = process.env.TERMINAL_LEDGER_DIR || './test-ledger';
const TEST_NAME = process.env.TEST_CERT_NAME || 'terminal-test';

const { TerminalLedger, fingerprintFile } = require('../terminal/ledger');
const { certFingerprint } = require('../terminal/cert-util');
const { reconcile } = require('../server/src/reconcile');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function makeAgent(name) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    cert: fs.readFileSync(`${CERT_DIR}/${name}.crt`),
    key: fs.readFileSync(`${CERT_DIR}/${name}.key`),
    ca: fs.readFileSync(`${CERT_DIR}/ca.crt`),
  });
}

function mtlsCall(agent, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: requestPath,
        method,
        agent,
        headers: { 'content-type': 'application/json' },
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function adminCall(method, requestPath, body) {
  const r = await fetch(ADMIN_URL + requestPath, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await r.json(); } catch { /* 忽略 */ }
  return { status: r.status, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const payload = (tag) => ({ kind: 'inspection-report', tag, ts: new Date().toISOString() });

function readLedger(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function parseFpFileName(fp) {
  return fp.replace(/:/g, '').toLowerCase() + '.json';
}

function doneAttempts(ledger) {
  return Object.values(ledger.attempts).filter((a) => a.status === 'done');
}

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

function startTerminal(extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'terminal', 'terminal.js')], {
    env: {
      ...process.env,
      TERMINAL_NAME: TEST_NAME,
      SERVER_URL,
      CERT_FILE: `${CERT_DIR}/${TEST_NAME}.crt`,
      KEY_FILE: `${CERT_DIR}/${TEST_NAME}.key`,
      CA_FILE: `${CERT_DIR}/ca.crt`,
      TERMINAL_LEDGER_DIR: LEDGER_DIR,
      RECEIPT_RETRIES: '3',
      RETRY_DELAY_MS: '200',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  child.stdout.on('data', (d) => {
    for (const line of String(d).trim().split('\n')) {
      if (line) { lines.push(line); console.log('    ' + line); }
    }
  });
  child.stderr.on('data', (d) => console.log('    [stderr] ' + String(d).trim()));
  return { child, lines };
}

function stopTerminal(t, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (t.child.exitCode != null) return resolve();
    t.child.once('exit', () => resolve());
    t.child.kill(signal);
    setTimeout(() => { try { t.child.kill('SIGKILL'); } catch { /* 忽略 */ } }, 5000).unref();
  });
}

async function reconcileFp(fp) {
  const r = await adminCall('POST', '/api/reconcile', { fingerprint: fp });
  if (r.status !== 200) throw new Error(`核对失败 HTTP ${r.status}: ${r.json.error || ''}`);
  return r.json.result;
}

// 模拟终端重启：直接调用账本 open()，把遗留的 open 尝试标为 interrupted。
function simulateRestart(fingerprint, cn) {
  const file = fingerprintFile(LEDGER_DIR, fingerprint);
  const l = new TerminalLedger({ file, terminalName: TEST_NAME, cn, fingerprint });
  return l.open();
}

async function main() {
  const certPem = fs.readFileSync(`${CERT_DIR}/${TEST_NAME}.crt`);
  const fp = certFingerprint(certPem);
  const ledgerFile = fingerprintFile(LEDGER_DIR, fp);
  const agent = makeAgent(TEST_NAME);
  fs.mkdirSync(LEDGER_DIR, { recursive: true });
  fs.rmSync(ledgerFile, { force: true });

  console.log(`对账自测: mTLS=${SERVER_URL} admin=${ADMIN_URL} certs=${CERT_DIR} ledger=${LEDGER_DIR}\n`);

  const hz = await adminCall('GET', '/healthz');
  check('管理端健康检查', hz.status === 200 && hz.json.ok === true);

  // ---- 1. 正常对账 ----
  console.log('\n[1] 正常对账：终端完整跑若干轮');
  const t1 = startTerminal({ INTERVAL_MS: '600' });
  await waitFor(() => fs.existsSync(ledgerFile) && doneAttempts(readLedger(ledgerFile)).filter((a) => a.receiptReceived).length >= 3,
    20000, '终端完成 3 轮');
  await stopTerminal(t1);
  const l1 = readLedger(ledgerFile);
  const done1 = doneAttempts(l1);
  const good1 = done1.filter((a) => a.receiptReceived === true);
  check('终端账本记录了已结束且收到回执的尝试', good1.length >= 3, `done=${done1.length} received=${good1.length}`);
  const r1 = await reconcileFp(fp);
  check('正常对账完成', r1.summary.complete === true);
  check('正常对账无差异', r1.summary.differences === 0, `matched=${r1.summary.matched}`);
  check('正常对账的一致性条目数覆盖账本内全部已结束尝试',
    r1.scope.terminalAttemptsInScope === done1.length && r1.summary.matched === done1.length,
    `scope=${r1.scope.terminalAttemptsInScope} matched=${r1.summary.matched}`);

  // ---- 2. 终端中断后的对账 ----
  console.log('\n[2] 终端中断后的对账');
  // 2a. 受理后、收尾前中断：接收端只有 accepted
  const upAccepted = await mtlsCall(agent, 'POST', '/v1/uploads', payload('interrupted-accepted'));
  const idAccepted = upAccepted.json.uploadId;
  // 2b. 接收端已收尾、终端尚未从查询接口取到回执就中断
  const upFinalized = await mtlsCall(agent, 'POST', '/v1/uploads', payload('interrupted-finalized'));
  const idFinalized = upFinalized.json.uploadId;
  const fin = await mtlsCall(agent, 'POST', `/v1/uploads/${idFinalized}/finalize`);

  // 两者都以 open 状态落在账本里，模拟 uploadId 落账后进程被杀
  const l2 = new TerminalLedger({ file: ledgerFile, terminalName: TEST_NAME, cn: TEST_NAME, fingerprint: fp });
  l2.open();
  l2.createAttempt({ uploadId: idAccepted, seq: 9001, payloadSha256: 'aa' });
  l2.createAttempt({ uploadId: idFinalized, seq: 9002, payloadSha256: 'bb' });
  check('接收端已为 2b 签发回执', fin.status === 200 && !!fin.json.receipt);
  const interruptedIds = simulateRestart(fp, TEST_NAME);
  check('终端重启把两条 open 尝试标为中断',
    interruptedIds.includes(idAccepted) && interruptedIds.includes(idFinalized),
    interruptedIds.map((x) => x.slice(0, 8) + '…').join(', '));
  const l2b = readLedger(ledgerFile);
  check('账本状态确实为 interrupted',
    l2b.attempts[idAccepted].status === 'interrupted' && l2b.attempts[idFinalized].status === 'interrupted');

  const r2 = await reconcileFp(fp);
  const rowAccepted = r2.rows.find((x) => x.uploadId === idAccepted);
  const rowFinalized = r2.rows.find((x) => x.uploadId === idFinalized);
  check('中断且接收端未收尾的尝试被纳入核对（非差异）',
    !!rowAccepted && rowAccepted.result === 'server_not_finalized' && rowAccepted.severity !== 'error');
  check('中断且接收端已签发回执的尝试标为“终端未收齐已签发回执”',
    !!rowFinalized && rowFinalized.result === 'terminal_missing_receipt' && rowFinalized.severity === 'error',
    rowFinalized ? rowFinalized.message : '无该行');
  check('中断后的对账完成且报告差异',
    r2.summary.complete === true && r2.summary.differences >= 1,
    `differences=${r2.summary.differences}`);

  // ---- 3. 三类差异（在账本副本上构造，完成后还原）----
  console.log('\n[3] 三类差异分类');
  const backup = fs.readFileSync(ledgerFile, 'utf8');
  const l3 = JSON.parse(backup);
  const satisfied = Object.values(l3.attempts).find(
    (a) => a.status === 'done' && a.receiptReceived === true && a.receipt
  );
  check('存在可构造差异的正常回执条目', !!satisfied);
  // 3a. 终端未收齐：把已收到回执的条目改成“未收到”
  satisfied.receiptReceived = false;
  const missingUpload = satisfied.uploadId;
  // 3b. 接收端查不到：终端声称收到某不存在上传的回执
  const ghostId = crypto.randomUUID();
  const now = new Date().toISOString();
  l3.attempts[ghostId] = {
    uploadId: ghostId, seq: 9901, payloadSha256: 'cc', acceptedAt: now,
    status: 'done', updatedAt: now, finalizedAt: now,
    receipt: { receiptId: crypto.randomUUID(), uploadId: ghostId, sha256: 'dd', bytes: 1, issuedAt: now },
    receiptReceived: true, receiptReceivedAt: now,
  };
  // 3c. 两边回执号不同：复用一份真实接收端回执对应的上传号，但回执号不同、摘要相同
  const mismatchId = [idFinalized, missingUpload].find((id) => l3.attempts[id]);
  const serverUpload = (await adminCall('GET', '/api/state')).json.recentUploads.find((u) => u.id === mismatchId);
  check('找到用于回执号不一致的上传', !!serverUpload && !!serverUpload.receipt);
  l3.attempts[mismatchId] = {
    ...l3.attempts[mismatchId],
    status: 'done',
    receiptReceived: true,
    receipt: { ...serverUpload.receipt, receiptId: crypto.randomUUID() },
    updatedAt: now,
  };
  fs.writeFileSync(ledgerFile, JSON.stringify(l3, null, 2));
  const r3 = await reconcileFp(fp);
  const kinds = (r3.differences || []).map((d) => d.result);
  check('报出“终端未收齐已签发回执”', kinds.includes('terminal_missing_receipt'));
  check('报出“接收端查不到终端已收到的回执”', kinds.includes('server_missing_receipt'));
  check('报出“两边回执号或摘要不同”', kinds.includes('receipt_mismatch'),
    (r3.differences.find((d) => d.result === 'receipt_mismatch') || {}).message || '');
  check('差异按上传号逐条列出', (r3.differences || []).every((d) => typeof d.uploadId === 'string' && d.uploadId.length > 0));
  const mismatchRow = r3.differences.find((d) => d.result === 'receipt_mismatch');
  check('回执号不一致的说明具体到回执号', !!mismatchRow && mismatchRow.message.includes('回执号不同'));
  fs.writeFileSync(ledgerFile, backup);

  // ---- 4. 任一侧账本读取失败 → 未核完 ----
  console.log('\n[4] 账本读取失败标为未核完');
  const saved = fs.readFileSync(ledgerFile, 'utf8');
  fs.rmSync(ledgerFile, { force: true });
  const r4 = await reconcileFp(fp);
  check('终端账本不可读 → 未核完', r4.summary.complete === false && (r4.unreadable || []).some((u) => u.side === 'terminal'),
    (r4.unreadable || []).map((u) => u.side + ': ' + u.error).join('；'));
  check('未核完时不给出“无差异”结论', r4.summary.differences === 0 && (r4.differences || []).length === 0);
  fs.writeFileSync(ledgerFile, saved);

  // 接收端账本不可读：用抛错的假 store 直接调用核对函数
  const brokenStore = { readForReconcile() { throw new Error('接收端状态读取失败（模拟）'); } };
  const r4b = reconcile(brokenStore, { fingerprint: fp, ledgerDir: LEDGER_DIR, startedAt: new Date().toISOString() });
  check('接收端账本不可读 → 未核完', r4b.summary.complete === false && (r4b.unreadable || []).some((u) => u.side === 'server'),
    (r4b.unreadable || []).map((u) => u.side + ': ' + u.error).join('；'));

  // 真实中断：用 HOLD_OPEN_MS 让终端在“上传已受理、尚未收尾”窗口内停留，
  // 此时 SIGKILL 终端，再重启，账本应把遗留的 open 尝试标为 interrupted。
  const t5 = startTerminal({ INTERVAL_MS: '250', HOLD_OPEN_MS: '8000' });
  await waitFor(() => Object.values(readLedger(ledgerFile).attempts).some((a) => a.status === 'open'),
    15000, '终端进入未结束窗口');
  const openId = Object.values(readLedger(ledgerFile).attempts).find((a) => a.status === 'open').uploadId;
  const r5a = await reconcileFp(fp);
  check('核对期间第一次核对完成', r5a.summary.complete === true);
  check('未结束的 open 尝试不纳入本次核对范围',
    !r5a.rows.some((row) => row.uploadId === openId),
    `open=${openId.slice(0, 8)}… scope=${r5a.scope.terminalAttemptsInScope}`);
  // 结果中每条终端尝试的结束时间都不晚于核对开始时刻
  const withinScope = r5a.rows.every((row) => !row.terminal || row.terminal.endedAt <= r5a.scope.startedAt);
  check('核对范围只含开始核对时已结束的尝试', withinScope,
    `startedAt=${r5a.scope.startedAt} rows=${r5a.rows.length}`);
  const afterFirst = readLedger(ledgerFile).attempts;
  const lateIds = Object.values(afterFirst)
    .filter((a) => a.status === 'done' && a.updatedAt > r5a.scope.startedAt)
    .map((a) => a.uploadId);
  check('核对开始后新结束的尝试未混入本次结果', r5a.rows.every((row) => !lateIds.includes(row.uploadId)),
    `新结束=${lateIds.length} 条`);

  // 核对期间终端照常报送：杀死在 open 窗口中的进程 → 重启补记中断，再继续上传。
  await stopTerminal(t5, 'SIGKILL');
  await sleep(200);
  const ledgerAfterKill = readLedger(ledgerFile);
  check('SIGKILL 后留下一条 open 尝试', Object.values(ledgerAfterKill.attempts).filter((a) => a.status === 'open').length === 1,
    `open=${Object.values(ledgerAfterKill.attempts).filter((a) => a.status === 'open').length} 条`);

  const t6 = startTerminal({ INTERVAL_MS: '250' });
  await waitFor(() => readLedger(ledgerFile).attempts[openId] && readLedger(ledgerFile).attempts[openId].status === 'interrupted'
    && doneAttempts(readLedger(ledgerFile)).length > doneAttempts(ledgerAfterKill).length,
    15000, '重启后补记中断并继续报送');
  const ledgerAfterRestart = readLedger(ledgerFile);
  check('真实重启把被杀时的 open 尝试标为中断',
    ledgerAfterRestart.attempts[openId].status === 'interrupted',
    `interruptedAt=${ledgerAfterRestart.attempts[openId].interruptedAt}`);
  check('重启日志记录“标记中断”条数与账本一致',
    t6.lines.some((line) => line.includes('本次启动标记中断 1 条')),
    t6.lines.find((line) => line.includes('标记中断')) || '无该日志');
  await sleep(1200); // 让重启后的终端完成更多正常报送
  await stopTerminal(t6);

  const r5b = await reconcileFp(fp);
  check('核对期间终端照常报送，后续核对纳入更多尝试',
    r5b.scope.terminalAttemptsInScope > r5a.scope.terminalAttemptsInScope,
    `第一次 ${r5a.scope.terminalAttemptsInScope} 条 → 第二次 ${r5b.scope.terminalAttemptsInScope} 条`);
  check('第二次核对仍能正常完成', r5b.summary.complete === true);
  check('第二次核对覆盖全部已结束尝试（含期间新结束的）',
    r5b.rows.length === r5b.summary.matched + r5b.summary.differences + r5b.rows.filter((r) => r.severity === 'info').length &&
    r5b.rows.length >= r5b.scope.terminalAttemptsInScope,
    `rows=${r5b.rows.length} matched=${r5b.summary.matched} diff=${r5b.summary.differences} info=${r5b.rows.filter((r) => r.severity === 'info').length} scope=${r5b.scope.terminalAttemptsInScope}`);
  // 第 2 步人为构造的差异 + 本次真实中断（接收端未收尾）之外的差异不应出现。
  const knownDiffIds = new Set((r2.differences || []).map((d) => d.uploadId));
  const freshDiffs = (r5b.differences || []).filter((d) => !knownDiffIds.has(d.uploadId));
  check('期间持续报送不产生凭空差异', freshDiffs.length === 0,
    `已知差异=${knownDiffIds.size} 条，新增=${freshDiffs.length} 条`);

  const r6 = await reconcileFp(fp);
  check('真实中断后的对账能完成', r6.summary.complete === true);
  const interruptedRow = r6.rows.find((row) => row.uploadId === openId);
  check('真实中断的上传号在核对结果中有明确归类',
    !!interruptedRow && interruptedRow.terminal.status === 'interrupted' && interruptedRow.result !== 'match',
    interruptedRow ? `${interruptedRow.result}: ${interruptedRow.message}` : '无该行');
  check('真实中断期间完成的正常报送仍一致（无新增差异）',
    (r6.differences || []).every((d) => knownDiffIds.has(d.uploadId)),
    `differences=${r6.summary.differences}`);

  // ---- 6. 对账记录可查 ----
  const hist = await adminCall('GET', '/api/reconciliations');
  check('对账结果留有记录', hist.status === 200 && (hist.json.reconciliations || []).length >= 5);

  // ---- 7. 管理页可选终端：账本存在但接收端状态是旧卷/为空时仍能选中并核对 ----
  // 直接用带临时账本目录与临时状态文件的假 store 验证终端列表逻辑。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-ledger-'));
  const tmpState = path.join(tmpDir, 'empty-state.json');
  fs.writeFileSync(tmpState, JSON.stringify({ uploads: {}, revocations: {}, knownCerts: {}, serverSecret: 'x' }));
  fs.writeFileSync(path.join(tmpDir, parseFpFileName(fp)),
    JSON.stringify({ version: 1, terminalName: TEST_NAME, cn: TEST_NAME, fingerprint: fp,
      createdAt: now, attempts: {} }));
  process.env.TERMINAL_LEDGER_DIR = tmpDir;
  const { Store } = require('../server/src/store');
  const { createAdminServer } = require('../server/src/admin');
  const fakeStore = new Store(tmpState);
  const admin = createAdminServer(fakeStore);
  await new Promise((resolve) => admin.listen(0, '127.0.0.1', resolve));
  const port = admin.address().port;
  const st = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  check('接收端状态为空时，管理页仍从账本目录列出终端',
    (st.terminals || []).some((t) => t.fingerprint === fp && t.ledgerPresent === true),
    (st.terminals || []).map((t) => `${t.cn}/${t.source}`).join(', '));
  const rr = await (await fetch(`http://127.0.0.1:${port}/api/reconcile`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fingerprint: fp }),
  })).json();
  check('接收端状态为空（旧卷恢复）时对账仍可完成，但无上传可对照',
    rr.ok === true && rr.result.summary.complete === true && rr.result.summary.differences === 0,
    `rows=${rr.result.rows.length}`);
  await new Promise((resolve) => admin.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('对账自测执行异常:', err.stack || err.message);
  process.exit(1);
});
