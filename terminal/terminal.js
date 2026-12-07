'use strict';

// 样例巡检终端：持客户端证书，通过 keep-alive 复用同一条 HTTPS 连接，
// 周期性执行 上传(受理) → 收尾(提交) → 取回执。
//
// 重试与账本（ledger.js）：
//   - 拿到上传号立即写入持久账本（open）；
//   - 收尾/取回执遇到网络错误或 5xx 会在本次尝试内重试；
//   - 只有 GET /receipt 成功返回完整回执，才算“收到回执”；
//   - 每次尝试结束（成功/失败/放弃重试）都补记结果；
//   - 重启时由账本把上次遗留的 open 尝试标为 interrupted。
//
// 日志打印对端看到的本地端口 localPort：端口不变即说明连接被复用。

const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { TerminalLedger, fingerprintFile } = require('./ledger');
const { certFingerprint, cnOf } = require('./cert-util');

const TERMINAL_NAME = process.env.TERMINAL_NAME || 'terminal-a';
const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const CERT_FILE = process.env.CERT_FILE || `./certs/${TERMINAL_NAME}.crt`;
const KEY_FILE = process.env.KEY_FILE || `./certs/${TERMINAL_NAME}.key`;
const CA_FILE = process.env.CA_FILE || './certs/ca.crt';
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 3000);
const LEDGER_DIR = process.env.TERMINAL_LEDGER_DIR || './terminal-ledger';
const RECEIPT_RETRIES = Math.max(1, Number(process.env.RECEIPT_RETRIES || 3));
const FINALIZE_RETRIES = Math.max(1, Number(process.env.FINALIZE_RETRIES || RECEIPT_RETRIES));
const RETRY_DELAY_MS = Math.max(0, Number(process.env.RETRY_DELAY_MS || 500));
// 仅测试用：受理后暂停若干毫秒再收尾，便于稳定地制造“上传已受理但未结束”的中断窗口。
const HOLD_OPEN_MS = Math.max(0, Number(process.env.HOLD_OPEN_MS || 0));

const certPem = fs.readFileSync(CERT_FILE);
const keyPem = fs.readFileSync(KEY_FILE);
const caPem = fs.readFileSync(CA_FILE);

const fingerprint = certFingerprint(certPem);
const cn = cnOf(certPem, TERMINAL_NAME);
const ledgerFile = fingerprintFile(LEDGER_DIR, fingerprint);

let ledger;
try {
  ledger = new TerminalLedger({ file: ledgerFile, terminalName: TERMINAL_NAME, cn, fingerprint });
} catch (err) {
  console.error(`[${TERMINAL_NAME}] ${err.message}`);
  process.exit(1);
}

const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 1, // 强制单连接，直观展示“同一连接连续上传”
  cert: certPem,
  key: keyPem,
  ca: caPem,
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path,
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
          resolve({ status: res.statusCode, localPort: sock ? sock.localPort : undefined, json });
        });
      }
    );
    req.on('socket', (s) => { sock = s; });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString()}] [${TERMINAL_NAME}] ${msg}`);

let running = true;
let inCycle = false;

// 重试只针对网络错误或 5xx；4xx 是明确的业务拒绝，直接记录。
async function withRetry(label, fn, retries) {
  let last;
  for (let i = 1; i <= retries; i += 1) {
    try {
      const r = await fn();
      if (r.status >= 500) {
        last = { response: r, error: `HTTP ${r.status}` };
        if (i < retries) {
          log(`${label} 失败 HTTP ${r.status}，第 ${i}/${retries} 次重试`);
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        return last;
      }
      return { response: r };
    } catch (err) {
      last = { error: err.message };
      if (i < retries) {
        log(`${label} 异常 ${err.message}，第 ${i}/${retries} 次重试`);
        await sleep(RETRY_DELAY_MS);
        continue;
      }
    }
  }
  return last || { error: 'unknown' };
}

function payloadFor(seq) {
  return JSON.stringify({
    kind: 'inspection-report',
    terminal: TERMINAL_NAME,
    seq,
    metrics: {
      checkpoint: 'CP-' + (1 + Math.floor(Math.random() * 8)),
      temperature: +(15 + Math.random() * 20).toFixed(1),
      humidity: +(30 + Math.random() * 60).toFixed(1),
      battery: +(60 + Math.random() * 40).toFixed(0),
    },
    ts: new Date().toISOString(),
  });
}

async function runAttempt(seq, payloadRaw) {
  const payloadSha256 = crypto.createHash('sha256').update(payloadRaw).digest('hex');

  const up = await call('POST', '/v1/uploads', payloadRaw);
  if (up.status !== 201 || !up.json.uploadId) {
    log(`上传 #${seq} 被拒绝: HTTP ${up.status} ${up.json.error || ''} (localPort=${up.localPort})`);
    return;
  }

  const uploadId = up.json.uploadId;
  // 拿到上传号立即落账（open），之后无论终端何时重启都能补记中断。
  ledger.createAttempt({ uploadId, seq, payloadSha256, acceptedAt: new Date().toISOString() });
  log(`上传 #${seq} 已受理: id=${uploadId.slice(0, 8)}… 账本已记录 (localPort=${up.localPort})`);
  if (HOLD_OPEN_MS > 0) await sleep(HOLD_OPEN_MS); // 测试用中断窗口

  // ---- 收尾 ----
  let finalizeOutcome;
  try {
    finalizeOutcome = await withRetry(
      '收尾',
      () => call('POST', `/v1/uploads/${uploadId}/finalize`),
      FINALIZE_RETRIES
    );
  } catch (err) {
    finalizeOutcome = { error: err.message };
  }
  const fin = finalizeOutcome.response;
  const finOk = Boolean(fin && fin.status === 200);
  const provisionalReceipt = finOk && fin.json.receipt ? fin.json.receipt : null;
  ledger.updateAttempt(uploadId, {
    finalizeStatus: fin ? fin.status : null,
    finalizeError: fin
      ? finOk ? null : `HTTP ${fin.status} ${fin.json.error || ''}`.trim()
      : finalizeOutcome.error || 'finalize failed',
    finalizedAt: finOk ? (fin.json.receipt ? fin.json.receipt.issuedAt : new Date().toISOString()) : null,
    // 仅为留存备查，不据此认定“收到回执”
    receipt: provisionalReceipt,
    receiptSource: provisionalReceipt ? 'finalize-response' : null,
  });

  if (!finOk) {
    log(`上传 #${seq} (${uploadId.slice(0, 8)}…) 收尾失败: ${fin ? `HTTP ${fin.status} ${fin.json.error || ''}` : finalizeOutcome.error}`);
  }

  // ---- 从查询接口取回执（只有这一步成功才算收到）----
  let receiptOutcome;
  try {
    receiptOutcome = await withRetry(
      '取回执',
      () => call('GET', `/v1/uploads/${uploadId}/receipt`),
      RECEIPT_RETRIES
    );
  } catch (err) {
    receiptOutcome = { error: err.message };
  }
  const rc = receiptOutcome.response;
  const rcOk = Boolean(rc && rc.status === 200 && rc.json.receipt);
  const queriedReceipt = rcOk ? rc.json.receipt : null;
  const receiptMatches = Boolean(queriedReceipt && queriedReceipt.uploadId === uploadId);

  // 尝试结束：补记结果。即使取回执失败，也记为 done（附错误），
  // 而不是中断——中断只用于“进程没走到这一步就没了”的尝试。
  const attempt = ledger.finishAttempt(uploadId, {
    receiptQueryAt: new Date().toISOString(),
    receiptQueryStatus: rc ? rc.status : null,
    receiptQueryError: rc
      ? rcOk ? null : `HTTP ${rc.status} ${rc.json.error || ''}`.trim()
      : receiptOutcome.error || 'receipt query failed',
    receipt: queriedReceipt || provisionalReceipt,
    receiptSource: queriedReceipt ? 'receipt-query' : provisionalReceipt ? 'finalize-response' : null,
    receiptReceived: rcOk && receiptMatches,
    receiptReceivedAt: rcOk && receiptMatches ? new Date().toISOString() : null,
  });

  if (rcOk && receiptMatches) {
    log(
      `上传 #${seq} 完成: id=${uploadId.slice(0, 8)}… 回执=${queriedReceipt.receiptId.slice(0, 8)}… ` +
      `取回执HTTP=200 (localPort=${up.localPort})`
    );
    return;
  }
  if (finOk && !rcOk) {
    log(`上传 #${seq} 已收尾但未从查询接口收齐回执: id=${uploadId.slice(0, 8)}… ` +
      `${rc ? `HTTP ${rc.status}` : receiptOutcome.error}（账本记为未收到）`);
    return;
  }
  log(`上传 #${seq} 失败: id=${uploadId.slice(0, 8)}… ${attempt.lastError || ''}`);
}

async function cycle() {
  inCycle = true;
  try {
    const seq = ledger.nextSeq();
    await runAttempt(seq, payloadFor(seq));
  } catch (err) {
    log(`本轮异常: ${err.message}`);
  } finally {
    inCycle = false;
  }
}

async function loop() {
  const interrupted = ledger.open();
  log(`启动，目标 ${SERVER_URL}，证书 ${CERT_FILE}，每 ${INTERVAL_MS}ms 上传一次（复用同一连接）`);
  log(`账本 ${ledgerFile}；历史尝试 ${Object.keys(ledger.data.attempts).length} 条；本次启动标记中断 ${interrupted.length} 条`);
  if (interrupted.length) {
    log(`已标记中断的上传号: ${interrupted.map((id) => id.slice(0, 8) + '…').join(', ')}`);
  }
  while (running) {
    await cycle();
    await sleep(INTERVAL_MS);
  }
}

process.on('SIGTERM', () => {
  running = false;
  log(inCycle ? '收到 SIGTERM：等本轮尝试结束并补记账本后再退出' : '收到 SIGTERM：退出');
});
process.on('SIGINT', () => {
  running = false;
  log(inCycle ? '收到 SIGINT：等本轮尝试结束并补记账本后再退出' : '收到 SIGINT：退出');
});

loop();
