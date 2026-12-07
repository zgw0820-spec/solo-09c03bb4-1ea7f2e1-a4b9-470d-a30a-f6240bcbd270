'use strict';

const crypto = require('crypto');

// 与 Node 的 X509Certificate.fingerprint256 格式一致：AA:BB:...（大写、冒号分隔）。
function certFingerprint(pem) {
  const b64 = pem
    .toString('utf8')
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  return crypto
    .createHash('sha256')
    .update(Buffer.from(b64, 'base64'))
    .digest('hex')
    .toUpperCase()
    .match(/../g)
    .join(':');
}

function cnOf(pem, fallback) {
  const subject = new crypto.X509Certificate(pem).subject;
  for (const line of subject.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('CN=')) return trimmed.slice(3);
  }
  return fallback;
}

module.exports = { certFingerprint, cnOf };
