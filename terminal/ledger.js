'use strict';

// 终端侧持久账本：以“上传号（uploadId）”为主键记录每一次巡检报送尝试。
//
// 状态机：
//   open        尝试进行中（已受理，尚未结束）
//   done        尝试已结束（无论是否从查询接口收齐回执）
//   interrupted 终端重启/异常退出后，启动时把上次遗留的 open 尝试补记为中断
//
// 只有通过 GET /v1/uploads/:id/receipt 成功取回完整回执，receiptReceived 才为 true。
// finalize 响应里的回执会先记下来备查，但不算“收到”，因为要求从查询接口收齐。
//
// 写入使用“临时文件 + 改名”，避免终端在写账本时被杀导致 JSON 半截。

const fs = require('fs');
const path = require('path');

const STATUSES = new Set(['open', 'done', 'interrupted']);

function fingerprintFile(dir, fingerprint) {
  return path.join(dir, fingerprint.replace(/:/g, '').toLowerCase() + '.json');
}

function readJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  return JSON.parse(text);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

class TerminalLedger {
  constructor({ file, terminalName, cn, fingerprint }) {
    this.file = file;
    this.terminalName = terminalName;
    this.cn = cn;
    this.fingerprint = fingerprint;
    this.data = null;
  }

  // 打开（或初始化）账本；启动时把上次遗留的 open 尝试标为中断。
  // 若账本文件已存在，必须先 open() 才能写入；不存在时 open() 会建新账本。
  open() {
    let loaded = null;
    try {
      loaded = readJson(this.file);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new Error(
          `终端账本读取失败（${this.file}）：${err.message}；为避免覆盖旧账本，终端停止启动`
        );
      }
    }

    if (!loaded) {
      this.data = {
        version: 1,
        terminalName: this.terminalName,
        cn: this.cn,
        fingerprint: this.fingerprint,
        createdAt: new Date().toISOString(),
        updatedAt: null,
        lastStartedAt: null,
        restarts: 0,
        nextSeq: 1,
        attempts: {},
      };
    } else {
      if (!loaded || typeof loaded.attempts !== 'object' || Array.isArray(loaded.attempts)) {
        throw new Error(`终端账本格式无效（${this.file}）：缺少 attempts 对象`);
      }
      if (loaded.fingerprint && loaded.fingerprint !== this.fingerprint) {
        throw new Error(
          `终端账本指纹与当前证书不一致（账本 ${loaded.fingerprint}，证书 ${this.fingerprint}）`
        );
      }
      this.data = loaded;
      if (!Number.isInteger(this.data.nextSeq) || this.data.nextSeq < 1) {
        const maxSeq = Object.values(this.data.attempts).reduce(
          (m, a) => Math.max(m, Number.isInteger(a.seq) ? a.seq : 0),
          0
        );
        this.data.nextSeq = maxSeq + 1;
      }
    }

    const now = new Date().toISOString();
    this.data.version = 1;
    this.data.terminalName = this.terminalName;
    this.data.cn = this.cn;
    this.data.fingerprint = this.fingerprint;
    this.data.restarts = (this.data.restarts || 0) + 1;
    this.data.lastStartedAt = now;
    this.data.updatedAt = now;

    const interrupted = [];
    for (const [id, attempt] of Object.entries(this.data.attempts)) {
      if (!STATUSES.has(attempt.status)) {
        throw new Error(`终端账本格式无效（${this.file}）：上传 ${id} 状态非法 ${attempt.status}`);
      }
      if (attempt.status === 'open') {
        attempt.status = 'interrupted';
        attempt.interruptedAt = now;
        attempt.interruptReason = 'terminal restarted while attempt unfinished';
        attempt.updatedAt = now;
        interrupted.push(id);
      }
    }

    this.save();
    return interrupted;
  }

  save() {
    this.data.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.file, this.data);
  }

  nextSeq() {
    const seq = this.data.nextSeq;
    this.data.nextSeq += 1;
    return seq;
  }

  createAttempt({ uploadId, seq, payloadSha256, acceptedAt }) {
    if (!this.data) throw new Error(`账本尚未打开（${this.file}），不能写入`);
    const now = new Date().toISOString();
    const attempt = {
      uploadId,
      seq,
      payloadSha256,
      acceptedAt: acceptedAt || now,
      status: 'open',
      updatedAt: now,
      finalizedAt: null,
      finalizeStatus: null,
      finalizeError: null,
      receiptQueryAt: null,
      receiptQueryStatus: null,
      receiptQueryError: null,
      // finalize 响应里拿到的回执先留存，但 receiptReceived 仍为 false
      receipt: null,
      receiptSource: null,
      receiptReceived: false,
      receiptReceivedAt: null,
      lastError: null,
      interruptedAt: null,
      interruptReason: null,
    };
    this.data.attempts[uploadId] = attempt;
    this.save();
    return attempt;
  }

  updateAttempt(uploadId, patch) {
    if (!this.data) throw new Error(`账本尚未打开（${this.file}），不能写入`);
    const a = this.data.attempts[uploadId];
    if (!a) return null;
    Object.assign(a, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return a;
  }

  // 尝试结束：状态置 done（已收到回执时保留 receiptReceived=true）。
  finishAttempt(uploadId, patch = {}) {
    if (!this.data) throw new Error(`账本尚未打开（${this.file}），不能写入`);
    const a = this.data.attempts[uploadId];
    if (!a) return null;
    Object.assign(a, patch);
    if (a.status !== 'done') a.status = 'done';
    a.updatedAt = new Date().toISOString();
    if (!a.receiptReceived) {
      const errors = [a.finalizeError, a.receiptQueryError].filter(Boolean);
      a.lastError = errors.join('；') || a.lastError || 'attempt finished without receipt';
    }
    this.save();
    return a;
  }
}

module.exports = {
  TerminalLedger,
  fingerprintFile,
  readJson,
  writeJsonAtomic,
  STATUSES,
};
