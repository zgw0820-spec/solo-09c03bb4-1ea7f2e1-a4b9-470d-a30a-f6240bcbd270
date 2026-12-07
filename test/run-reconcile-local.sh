#!/usr/bin/env bash
# 回执对账自测：生成证书 → 起服务 → 跑对账场景（正常/中断/三类差异/未核完/核对期间报送）→ 清理。
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/gen-certs.sh ./certs

# 用 terminal-a 的证书做测试终端，但账本目录独立，避免动到样例终端账本
FORCE=0 ./scripts/gen-certs.sh ./certs >/dev/null 2>&1 || true
if [[ ! -f ./certs/terminal-test.crt ]]; then
  echo "[selftest] 生成测试终端证书 terminal-test"
  TMP_EXT=$(mktemp)
  cat > "$TMP_EXT" <<'EOF'
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=clientAuth
EOF
  openssl genrsa -out ./certs/terminal-test.key 2048 2>/dev/null
  openssl req -new -key ./certs/terminal-test.key -out ./certs/terminal-test.csr -subj "/O=Inspection Demo/CN=terminal-test"
  openssl x509 -req -in ./certs/terminal-test.csr -CA ./certs/ca.crt -CAkey ./certs/ca.key \
    -CAcreateserial -out ./certs/terminal-test.crt -days 825 -sha256 -extfile "$TMP_EXT" >/dev/null
  rm -f ./certs/terminal-test.csr "$TMP_EXT"
fi

mkdir -p data
rm -f ./data/reconcile-state.json
rm -rf ./test-ledger

export CA_FILE=./certs/ca.crt \
       SERVER_CERT_FILE=./certs/server.crt \
       SERVER_KEY_FILE=./certs/server.key \
       DATA_FILE=./data/reconcile-state.json \
       TERMINAL_LEDGER_DIR=./test-ledger \
       MTLS_PORT=8443 ADMIN_PORT=8080

node server/src/server.js >/tmp/reconcile-server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true; wait $SERVER_PID 2>/dev/null || true' EXIT

node -e '
  const url = "http://127.0.0.1:8080/healthz";
  const t0 = Date.now();
  (function poll() {
    fetch(url).then((r) => {
      if (r.ok) process.exit(0);
      throw new Error("not ready");
    }).catch(() => {
      if (Date.now() - t0 > 15000) { console.error("服务启动超时"); process.exit(1); }
      setTimeout(poll, 200);
    });
  })();
'

SERVER_URL=https://localhost:8443 ADMIN_URL=http://127.0.0.1:8080 CERT_DIR=./certs \
  TERMINAL_LEDGER_DIR=./test-ledger TEST_CERT_NAME=terminal-test \
  node test/reconcile-scenario.js
