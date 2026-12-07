# 巡检终端退役：双向 TLS 接收端 + 证书停用管理台 + 回执对账

巡检终端退役时，网管在网页上停用其客户端证书；终端已接单（已受理）的上传仍可收尾并取回回执，但停用后的新上传一律拒绝——**即使终端复用的是早已建立的 HTTPS 连接**。

终端重启或接收端恢复旧数据卷后，值班员可在网页上选一台终端做**回执对账**：按上传号对照“终端持久账本”与“接收端同一份状态”，列出对不上的回执并标明差异类别。

零第三方 npm 依赖，Node.js ≥ 20 即可运行；交付物含可启动的 Docker Compose。

## 组成

| 部件 | 说明 |
| --- | --- |
| `server/src/server.js` | 入口：拉起 mTLS 接收端（8443）与管理网页（8080） |
| `server/src/mtls-api.js` | 终端侧 API：`POST /v1/uploads`（受理）、`POST /v1/uploads/:id/finalize`（收尾）、`GET /v1/uploads/:id/receipt`（取回执）、`GET /v1/ping` |
| `server/src/admin.js` / `page.js` | 网管网页与 API：证书列表、停用、停用记录、待收尾上传、**回执对账** |
| `server/src/store.js` | JSON 文件持久化（上传、停用记录、已知证书、对账记录），重启不丢 |
| `server/src/reconcile.js` | 对账核心：按上传号对照终端账本与接收端状态，分类差异 |
| `terminal/ledger.js` | 终端持久账本：attempt 状态机（open→done/interrupted），原子写盘 |
| `terminal/terminal.js` | 样例终端：keep-alive 单连接循环 上传→收尾→取回执，并记持久账本 |
| `scripts/gen-certs.sh` | 生成根 CA、服务器证书、terminal-a/b 客户端证书（同一 CA） |
| `test/scenario.js` | 关键操作自测（17 项断言） |
| `test/reconcile-scenario.js` | 回执对账自测（38 项断言：正常/中断/三类差异/未核完/核对期间报送） |
| `Dockerfile` / `docker-compose.yml` | 单一镜像 + 服务（certgen/server/terminal-a/terminal-b/selftest/reconcile-selftest） |

## 关键设计

- **停用按请求判定，而非按连接判定**：TLS 握手只在建连时验证“证书由本 CA 签发”；“是否已停用”在每个请求到达时查停用列表（`mtls-api.js` 中 `POST /v1/uploads` 的 `isRevoked` 检查）。因此复用旧连接照样被拦。
- **两阶段上传**：`受理(accepted)` → `收尾(finalized)` 发回执。停用检查只在“受理新上传”时执行；`finalize`/`receipt` 只校验上传归属同一证书，不做停用检查——所以停用前已受理的上传能收尾并取回回执。
- **回执**：含上传 ID、内容 SHA-256、签发时间，以及用服务端密钥计算的 HMAC 签名。
- **网页展示**：已知证书（可一键停用）、手动按指纹停用、停用记录（含“停用后拦截次数”）、尚未收尾的上传、最近上传、回执对账。3 秒自动刷新。
- **持久化**：状态写 `DATA_FILE`（默认 `./data/state.json`，Compose 中为命名卷），临时文件+改名写入，重启后停用记录保留。

### 终端账本与对账

- **落地时机**：终端一拿到上传号就落账（`open`）；每次尝试结束——无论成功、收尾失败还是取回执失败——都补记结果（`done`，含错误字段）；终端重启时把上次遗留的 `open` 补记为 `interrupted`。
- **“收到回执”的口径**：只有 `GET /v1/uploads/:id/receipt` 成功返回完整回执，账本才记 `receiptReceived=true`。`finalize` 响应里的回执只留存备查，不算收到。
- **账本位置**：`TERMINAL_LEDGER_DIR`（默认 `./terminal-ledger`，Compose 中为命名卷 `terminal-ledger`），按证书 SHA-256 指纹分文件，多台终端可共享同一目录。原子写盘，读取失败时终端拒绝启动/覆盖并在对账中标为「未核完」。
- **对账范围**：以开始核对时刻为准，只核对“该终端当时已结束”的尝试（`done`/`interrupted`）。开始核对时仍为 `open` 的、以及核对期间新结束的尝试都留到下次。接收端状态取开始核对时刻的快照（收尾时间晚于开始时刻的不算）。
- **差异类别**（按上传号逐条列出）：
  - `终端未收齐已签发回执`：接收端已 finalized 且签发回执，终端有该上传记录但 `receiptReceived=false`；
  - `接收端查不到终端已收到的回执`：终端 `receiptReceived=true`，接收端没有对应已签发回执；
  - `两边回执号或摘要不同`：两边都有回执但 `receiptId` 或 `sha256` 不一致（说明中给出两边值）；
  - 其他提示（不计入差异）：接收端查不到该上传号（受理写盘后响应丢失）、接收端尚未收尾且双方一致。
- **未核完**：终端账本或接收端状态任一侧读取失败（文件缺失、JSON 无效、指纹不符）时，结果标为 `complete=false` 并附失败原因，不给出“无差异”结论。管理页的终端下拉框同时列出“接收端见过的证书”和“账本目录里存在的账本”，因此接收端数据卷恢复成旧版本时仍可选终端对账。

## 运行（Docker Compose）

```bash
docker compose up --build          # 起 certgen→server→terminal-a/b
# 打开管理网页 http://localhost:8080/，选“回执对账”里的终端 → 开始核对
docker compose --profile test run --rm selftest            # 17 项关键操作自测
docker compose --profile test run --rm reconcile-selftest  # 38 项回执对账自测
docker compose down -v             # 重置演示数据（含终端账本卷）
```

说明：`reconcile-selftest` 会先由 `gen-test-cert`（test profile）为 `/certs/terminal-test.*` 生成独立客户端证书（已存在则跳过），并在独立的命名卷上跑对账（`test/reconcile-scenario.js`）；账本按证书指纹分文件，与样例终端共用卷但互不覆盖。

证书由 `certgen` 服务一次性生成到 `./certs`（已存在则跳过；`FORCE=1` 重新生成）。

**Compose 中的终端中断演示**：`docker compose restart terminal-a` 时，若上次尝试尚未结束，重启后的终端会把账本里的 `open` 标为 `interrupted`（日志“本次启动标记中断 N 条”），随后在网页对账即可看到该上传号的归类。

## 运行（宿主机，便于调试）

```bash
npm run certs        # 生成证书到 ./certs
npm start            # 起服务（8443 mTLS / 8080 网页）
npm run terminal:a   # 另开终端：样例终端 A 持续上传
npm run terminal:b   # 另开终端：样例终端 B 持续上传
npm test             # 一键自测（自动起服务、跑场景、清理）
npm run test:reconcile  # 对账自测（自动起服务、跑 38 项对账断言）
```

## 实测结果（本机 Node v22.23.4 / OpenSSL 3.0.22 实测）

**1. 关键操作自测 `npm test`：17/17 通过**

```
PASS  A ping 成功且未停用 — cn=terminal-a localPort=56238
PASS  A 基线上传+收尾成功 — localPort=56238
PASS  A 的上传 U1 已受理（待收尾）
PASS  网管停用 A 证书 — HTTP 200
PASS  停用后 A 的 TLS 层仍正常（ping 通、标记已停用） — localPort=56238
PASS  停用后新上传被拒绝 #1 — HTTP 403 localPort=56238
PASS  停用后新上传被拒绝 #2 — HTTP 403 localPort=56238
PASS  全程复用同一条 TCP 连接（localPort 不变） — localPort=56238
PASS  停用前已受理的 U1 收尾成功 — receipt=c93440e6…
PASS  U1 回执可取回
PASS  终端 B 照常上传+收尾
PASS  停用记录已展示（含原因） — 拦截计数=2
PASS  待收尾列表包含 B 的未收尾上传 / 不含已收尾的 U1
结果: 17 通过, 0 失败
```

**2. 实景演示**：两台终端各在一条复用连接上连续上传（localPort 恒定：A=44716，B=44726）；网页/API 停用 A 后——

```
[terminal-a] 上传 #9  被拒绝: HTTP 403 certificate revoked (localPort=44716)   ← 同一旧连接被拦
[terminal-a] 上传 #12 被拒绝: HTTP 403 certificate revoked (localPort=44716)
[terminal-b] 上传 #10 完成: … 回执=cd98efcd… 取回执HTTP=200 (localPort=44726)   ← B 不受影响
```

管理端状态同步显示：`停用记录: terminal-a / 原因“终端退役：巡检终端 A 下线” / 拦截计数 8`（随后续重试继续增长）。

**3. 持久化**：杀掉服务重启后，停用记录（含拦截计数 13、原因）从 `state.json` 完整恢复。

**4. TLS 层负向测试**：无证书连接 → 握手告警 `certificate required`；他用 CA 伪造的 `CN=terminal-a` 证书 → 握手被拒（服务端日志各记录 1 次 `TLS 握手失败`）。

**5. 管理端负向测试**：非法指纹格式 → `400`；重复停用 → `409`。

**6. 回执对账自测 `npm run test:reconcile`：38/38 通过**

```
PASS  正常对账完成 / 正常对账无差异 — matched=3
PASS  中断且接收端已签发回执的尝试标为“终端未收齐已签发回执”
PASS  报出“终端未收齐已签发回执” / “接收端查不到终端已收到的回执” / “两边回执号或摘要不同”
PASS  终端账本不可读 → 未核完 — terminal: 账本文件不存在
PASS  接收端账本不可读 → 未核完 — server: 接收端状态读取失败（模拟）
PASS  未结束的 open 尝试不纳入本次核对范围 — open=2b315f1d… scope=5
PASS  SIGKILL 后留下一条 open 尝试 — open=1 条
PASS  真实重启把被杀时的 open 尝试标为中断 — interruptedAt=2026-12-07T23:00:44.194Z
PASS  核对期间终端照常报送，后续核对纳入更多尝试 — 第一次 5 条 → 第二次 11 条
PASS  期间持续报送不产生凭空差异 — 已知差异=1 条，新增=0 条
结果: 38 通过, 0 失败
```

**7. Compose 文件**：本环境无 Docker，未能实际 `compose up`；已静态核对服务/镜像/卷/依赖引用一致。Compose 内各命令（`node server/src/server.js`、`node terminal/terminal.js`、`node test/scenario.js`、`node test/reconcile-scenario.js`、`bash scripts/gen-certs.sh`）均与上述宿主机实测命令相同，仅主机名换成 `server`（证书 SAN 已含 `server` 与 `localhost`）。新加的 `gen-test-cert` 在容器内用 openssl 生成测试证书，命令与宿主机脚本一致。

## 未完成项 / 已知限制

- **未实机验证 Docker Compose**：构建环境无 docker 命令。compose 语法与引用已静态核对，等效命令已在宿主机实测；首次在有 Docker 的机器上跑 `docker compose up --build` 若有问题请反馈。
- **管理网页无认证**：8080 端口假定位于受信管理网段，生产应加认证/网关。
- **停用列表为应用层实现**：未接 CRL/OCSP；吊销语义等价（按请求实时判定），但未做 CRL 分发。
- **容器内进程以 root 运行**（演示简化）；生产应加非 root USER 并调整卷属主。
- **存储为单文件 JSON**：演示量级够用；高并发/多实例需换数据库。
- **回执为 HMAC 签收**：非证书数字签名；如需对外可验证回执，应改用服务端私钥签名。
- 终端被停用后不会自动换证重注册（退役场景本就如此，未实现续证流程）。
- **账本卷需多容器共享**：Compose 中终端与 server 挂同一命名卷 `terminal-ledger`；若部署成分离主机，需把终端账本同步/集中到 server 可读的位置，否则对账只能看到“账本文件不存在”。
- **对账结果为时刻快照**：核对期间新结束的尝试按设计留到下次，不做增量追平。
- 终端被 SIGKILL 时若恰在 `finalize` 响应已返回、`receipt` 查询前，该上传会被归为“终端未收齐已签发回执”（正是要暴露的差异），不会被自动重试补收。
