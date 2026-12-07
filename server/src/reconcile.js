'use strict';

// 网管对账：把【一台终端的账本】与【接收端同一份状态】按上传号对照。
//
// 范围：以开始核对时刻为准，只核对“该终端已结束”的尝试：
//   done / interrupted。核对期间终端照常报送，新变为 done 的尝试留到下次。
//
// 差异分类（任一侧读不出账本时整体标为 incomplete）：
//   terminal_missing_receipt  终端没从查询接口收齐已签发的回执
//                             （接收端已 finalized 且已发回执，终端有记录但 receiptReceived=false）
//   server_missing_receipt    接收端查不到终端已收到的回执
//                             （终端 receiptReceived=true，接收端无 finalized 回执）
//   receipt_mismatch          两边都有回执，但回执号或摘要不同
//
// 另附 non-difference 信息项（不计入差异）：
//   terminal_never_accepted   终端记为已受理/中断，但接收端完全查不到该上传
//   server_not_finalized      接收端仅受理未收尾，且终端也未收到回执（双方一致）

const fs = require('fs');
const { fingerprintFile } = require('../../terminal/ledger');

const KIND_LABELS = {
  terminal_missing_receipt: '终端未收齐已签发回执',
  server_missing_receipt: '接收端查不到终端已收到的回执',
  receipt_mismatch: '两边回执号或摘要不同',
  incomplete: '对账未完成（账本读取失败）',
};

// 接收端对某上传的“已签发回执”：只有 finalized 且确实带 receipt 才算。
function serverReceiptOf(upload) {
  if (!upload) return null;
  if (upload.status !== 'finalized' || !upload.receipt) return null;
  return upload.receipt;
}

function safeReadLedger(file, fingerprint) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('账本格式无效：顶层不是对象');
    }
    if (!parsed.attempts || typeof parsed.attempts !== 'object' || Array.isArray(parsed.attempts)) {
      throw new Error('账本格式无效：缺少 attempts 对象');
    }
    if (!parsed.fingerprint || String(parsed.fingerprint).toUpperCase() !== fingerprint.toUpperCase()) {
      throw new Error(`账本指纹与所选终端不一致（账本 ${parsed.fingerprint || '-'}）`);
    }
    return { ok: true, ledger: parsed };
  } catch (err) {
    return { ok: false, error: err.code === 'ENOENT' ? '账本文件不存在' : err.message };
  }
}

// 从接收端快照取该证书关联的上传：按 cn 或 fingerprint 匹配。
function serverUploadsFor(snapshot, { fingerprint, cn }) {
  const all = Object.values(snapshot.uploads);
  return all.filter(
    (u) => (fingerprint && u.fingerprint === fingerprint) || (cn && !fingerprint && u.cn === cn)
  );
}

function ledgerTerminalName(snapshot, { fingerprint, cn }) {
  if (cn) return cn;
  const cert = snapshot.knownCerts[fingerprint];
  return cert && cert.cn ? cert.cn : null;
}

function compareSide({ ledgerAttempt, serverUpload }) {
  const terminalHasReceipt = Boolean(
    ledgerAttempt && ledgerAttempt.receiptReceived === true && ledgerAttempt.receipt
  );
  const terminalReceipt = terminalHasReceipt ? ledgerAttempt.receipt : null;
  const serverReceipt = serverReceiptOf(serverUpload);

  if (terminalHasReceipt && !serverReceipt) {
    return {
      kind: 'server_missing_receipt',
      severity: 'error',
      message: '终端已从查询接口收到回执，但接收端查不到该上传的已签发回执',
    };
  }

  if (serverReceipt && !terminalHasReceipt) {
    return {
      kind: 'terminal_missing_receipt',
      severity: 'error',
      message:
        ledgerAttempt.status === 'interrupted'
          ? '接收端已签发回执，但终端在收齐回执前中断'
          : '接收端已签发回执，但终端未从查询接口收齐',
    };
  }

  if (terminalHasReceipt && serverReceipt) {
    const receiptIdSame = terminalReceipt.receiptId === serverReceipt.receiptId;
    const sha256Same = terminalReceipt.sha256 === serverReceipt.sha256;
    if (receiptIdSame && sha256Same) {
      return { kind: 'match', severity: 'ok', message: '回执一致' };
    }
    return {
      kind: 'receipt_mismatch',
      severity: 'error',
      message: [
        receiptIdSame ? null : `回执号不同（终端 ${short(terminalReceipt.receiptId)} / 接收端 ${short(serverReceipt.receiptId)}）`,
        sha256Same ? null : `摘要不同（终端 ${short(terminalReceipt.sha256)} / 接收端 ${short(serverReceipt.sha256)}）`,
      ].filter(Boolean).join('；'),
    };
  }

  // 双方都没有回执
  if (!serverUpload) {
    return {
      kind: 'terminal_never_accepted',
      severity: 'info',
      message: '终端账本记为已受理/中断，但接收端查不到该上传号（例如受理写盘后才收到 201 的响应丢失）',
    };
  }
  return {
    kind: 'server_not_finalized',
    severity: 'info',
    message: '接收端尚未收尾，终端也未收到回执，双方一致',
  };
}

function short(value) {
  return value ? String(value).slice(0, 12) + '…' : '-';
}

// 主入口：按上传号对账。
// 范围 = 开始核对时该终端账本里已结束的尝试（done / interrupted）。
// 接收端只取 scopeAt 当时的状态（收尾时间晚于 scopeAt 的视为“当时尚未收尾”），
// 因此核对期间新结束的尝试与新的收尾都留到下次。
// 返回 { terminal, scope, summary, rows, differences, unreadable }
function reconcile(store, { fingerprint, cn, ledgerDir, startedAt }) {
  const scopeAt = startedAt || new Date().toISOString();
  const file = fingerprintFile(ledgerDir, fingerprint);
  const unreadable = [];

  // 接收端账本：重新从磁盘读一份快照，读失败即“未核完”。
  let snapshot = null;
  try {
    snapshot = store.readForReconcile();
  } catch (err) {
    unreadable.push({ side: 'server', error: err.message });
  }

  const terminalCn = cn || (snapshot ? ledgerTerminalName(snapshot, { fingerprint }) : null);
  const side = safeReadLedger(file, fingerprint);
  const terminal = {
    fingerprint,
    cn: terminalCn || (side.ok ? side.ledger.cn : null),
    ledgerFile: file,
    readable: side.ok,
    error: side.ok ? null : side.error,
  };
  if (!side.ok) unreadable.push({ side: 'terminal', error: side.error });

  if (unreadable.length) {
    return {
      terminal,
      scope: {
        startedAt: scopeAt,
        basis: 'attempt-ended-at-or-before-startedAt',
        terminalAttemptsInScope: null,
        serverUploadsInScope: null,
      },
      summary: {
        matched: 0,
        differences: 0,
        byKind: {},
        complete: false,
      },
      rows: [],
      differences: [],
      unreadable,
    };
  }

  const ledger = side.ledger;
  // 历史账本里的旧记录若没有 receiptReceived 字段，回执只可能来自 finalize 响应
  // （旧终端也做过 GET /receipt，但没留查询证据）。只有明确 receiptReceived=true
  // 才认定“终端已收到”，避免把旧数据的 finalize 回执误判为已收到。
  const attempts = Object.values(ledger.attempts);
  const serverUploads = serverUploadsFor(snapshot, { fingerprint, cn: terminal.cn });

  // 账本级“结束时间”：done 取 updatedAt（尝试结束即写入），
  // interrupted 取 interruptedAt（由下次启动补写，必然早于本次核对）。
  const endTimeOf = (a) => {
    if (a.status === 'done') return a.updatedAt || a.finalizedAt || a.acceptedAt;
    if (a.status === 'interrupted') return a.interruptedAt || a.updatedAt || a.acceptedAt;
    return null;
  };

  const scopeAttempts = attempts.filter((a) => {
    const end = endTimeOf(a);
    return Boolean(end) && end <= scopeAt;
  });

  const serverById = new Map(serverUploads.map((u) => [u.id, u]));
  // 快照：wasFinalizedAtStart = 收尾时间不晚于核对开始时刻。
  const serverAtStart = (u) => {
    if (!u) return null;
    if (u.status === 'finalized' && (u.finalizedAt || u.createdAt) <= scopeAt) return u;
    return { ...u, status: 'accepted', receipt: null, finalizedAt: null };
  };

  const rows = [];
  for (const attempt of [...scopeAttempts].sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt))) {
    const id = attempt.uploadId;
    const upload = serverAtStart(serverById.get(id) || null);
    const cmp = compareSide({ ledgerAttempt: attempt, serverUpload: upload });
    rows.push({
      uploadId: id,
      terminal: {
        seq: attempt.seq,
        status: attempt.status,
        receiptReceived: attempt.receiptReceived === true && Boolean(attempt.receipt),
        receiptId: attempt.receipt ? attempt.receipt.receiptId : null,
        sha256: attempt.receipt ? attempt.receipt.sha256 : null,
        acceptedAt: attempt.acceptedAt,
        endedAt: endTimeOf(attempt),
        error: attempt.lastError || null,
      },
      server: upload
        ? {
            status: upload.status,
            finalizedAt: upload.finalizedAt,
            receiptId: upload.receipt ? upload.receipt.receiptId : null,
            sha256: upload.receipt ? upload.receipt.sha256 : null,
          }
        : null,
      result: cmp.kind,
      severity: cmp.severity,
      message: cmp.message,
    });
  }

  const differences = rows.filter((r) => r.severity === 'error');
  const byKind = {};
  for (const d of differences) byKind[d.result] = (byKind[d.result] || 0) + 1;

  return {
    terminal,
    scope: {
      startedAt: scopeAt,
      basis: 'attempt-ended-at-or-before-startedAt',
      terminalAttemptsInScope: scopeAttempts.length,
      serverUploadsInScope: scopeAttempts.filter(
        (a) => serverAtStart(serverById.get(a.uploadId) || null)?.status === 'finalized'
      ).length,
    },
    summary: {
      matched: rows.filter((r) => r.result === 'match').length,
      differences: differences.length,
      byKind,
      complete: true,
    },
    rows,
    differences,
    unreadable: [],
  };
}

module.exports = { reconcile, KIND_LABELS, serverReceiptOf, safeReadLedger };
