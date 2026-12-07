'use strict';

// 网管操作端：网页 + 管理 API（HTTP，独立于 mTLS 端口）。

const http = require('http');
const fs = require('fs');
const path = require('path');
const { sendJson, readBody } = require('./util');
const { renderPage } = require('./page');
const { reconcile, safeReadLedger } = require('./reconcile');

const FP_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/; // SHA-256 指纹 AA:BB:...

function fingerprintFromFile(name) {
  const m = name.match(/^([0-9a-f]{64})\.json$/i);
  if (!m) return null;
  return m[1].toUpperCase().match(/../g).join(':');
}

function createAdminServer(store) {
  const ledgerDir =
    process.env.TERMINAL_LEDGER_DIR || path.join(__dirname, '..', '..', 'terminal-ledger');

  // 可选终端列表：接收端见过的证书 + 账本目录里的账本文件。
  // 接收端状态卷被恢复成旧版本时，账本目录仍能提示“该终端可对账”，
  // 且读取失败的账本也会列出（核对时标为未核完）。
  function terminals() {
    const byFp = new Map();
    for (const c of Object.values(store.state.knownCerts || {})) {
      byFp.set(c.fingerprint, {
        fingerprint: c.fingerprint,
        cn: c.cn || null,
        revoked: store.isRevoked(c.fingerprint),
        firstSeen: c.firstSeen || null,
        lastSeen: c.lastSeen || null,
        ledgerPresent: false,
        ledgerReadable: null,
        source: 'server',
      });
    }

    let files = [];
    try {
      files = fs.readdirSync(ledgerDir);
    } catch {
      // 账本目录尚不存在：只用接收端已知证书
    }
    for (const name of files) {
      const fp = fingerprintFromFile(name);
      if (!fp || !FP_RE.test(fp)) continue;
      const file = path.join(ledgerDir, name);
      const side = safeReadLedger(file, fp);
      const prev = byFp.get(fp);
      if (prev) {
        prev.ledgerPresent = true;
        prev.ledgerReadable = side.ok;
        if (side.ok && side.ledger.cn) prev.cn = side.ledger.cn;
      } else {
        byFp.set(fp, {
          fingerprint: fp,
          cn: side.ok ? side.ledger.cn || null : null,
          revoked: store.isRevoked(fp),
          firstSeen: side.ok ? side.ledger.createdAt || null : null,
          lastSeen: side.ok ? side.ledger.updatedAt || null : null,
          ledgerPresent: true,
          ledgerReadable: side.ok,
          ledgerError: side.ok ? null : side.error,
          source: 'ledger',
        });
      }
    }

    return [...byFp.values()].sort(
      (a, b) => String(a.cn || '').localeCompare(String(b.cn || ''))
    );
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const html = renderPage();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, { ...store.publicState(), terminals: terminals() });
      }

      if (req.method === 'POST' && url.pathname === '/api/revoke') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const fingerprint = String(body.fingerprint || '').trim().toUpperCase();
        if (!FP_RE.test(fingerprint)) {
          return sendJson(res, 400, {
            error: 'fingerprint 必须是 SHA-256 格式（AA:BB:... 共 32 字节）',
          });
        }
        if (store.isRevoked(fingerprint)) {
          return sendJson(res, 409, { error: '该证书已处于停用状态' });
        }
        const reason = String(body.reason || '').slice(0, 200);
        const rec = store.revoke(fingerprint, reason);
        return sendJson(res, 200, { ok: true, revocation: rec });
      }

      // 对账：POST /api/reconcile { fingerprint }，核对开始时刻由服务端取。
      if (req.method === 'POST' && url.pathname === '/api/reconcile') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const fingerprint = String(body.fingerprint || '').trim().toUpperCase();
        if (!FP_RE.test(fingerprint)) {
          return sendJson(res, 400, {
            error: 'fingerprint 必须是 SHA-256 格式（AA:BB:... 共 32 字节）',
          });
        }
        const startedAt = new Date().toISOString();
        const result = reconcile(store, { fingerprint, ledgerDir, startedAt });
        const rec = store.recordReconciliation(result);
        return sendJson(res, 200, { ok: true, id: rec.id, createdAt: rec.createdAt, result });
      }

      if (req.method === 'GET' && url.pathname === '/api/reconciliations') {
        return sendJson(res, 200, { reconciliations: store.reconciliations(20) });
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || 'internal error' });
    }
  });
}

module.exports = { createAdminServer };
