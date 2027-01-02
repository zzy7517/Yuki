# Relay 中继

[Blood 原生中继](../../native/server/host_relay_server.blood)适合局域网或放在 TLS 反向代理后（旧版 Node `apps/relay` 已退场）。可选的 [Workers 中继](../../apps/relay-cloudflare/src/worker.ts)将同一主机的连接分配给一个 Durable Object。两者共用[协议](../../packages/relay-contract/src/protocol.ts)、[连接引擎](../../packages/relay-core/src/engine.ts)和 [Blood 传输策略](../../native/transport/relay.blood)。主机负责执行任务。中继校验注册和连接凭据，转发端到端加密的数据帧。主机和手机都能访问中继时，手机连接无需经过 Mac。

## 手机配对

[主机启动](../../native/server/host_boot.blood)时即使没有配置中转，也保留回环控制入口。收到启动请求后才监听局域网端口。[设置服务](../../native/server/domain_relay_devbox.blood)收到中转握手确认后才返回本机地址。Devbox 的启动计划取刚保存的地址，签发邀请仍由在线的中转确认。[旧设置](../../native/server/host_relay_state.blood)兼容 JSON 字符串与明文，JSON 空值表示没有配置。见[冷启动配对测试](../../apps/host/test/blood-w13-08-devbox-relay.test.ts)。

本机支持[手机远程连接设置](client-capabilities.md)并声明 `relay.devboxPair` 时，[手机远程连接](../../apps/client/src/pages/settings/remote-access.tsx)列出已连接的 SSH 主机。点目标旁的「配对手机」才请求邀请，不改本机的中继设置。[机器菜单](../../apps/client/src/pages/settings/ssh/ssh-hosts.tsx)保留同一操作。[主机配对服务](../../native/server/domain_relay_devbox.blood)经已验证的 SSH 主机获取配对链接，使用 [Blood 配对规则](../../native/transport/pairing.blood)核对主机和中继的有效期。二维码和复制入口随较早到期的凭据一起失效。

手机的[已配对主机](../../apps/client/src/pages/settings/paired-hosts.tsx)与首次连接共用扫码和粘贴逻辑。手机使用链接中的目标身份直接配对 Devbox，Mac 不参与后续流量。

手机点[聊天列表顶部的主机名](../../apps/client/src/app/workspace.tsx)可以扫码添加另一台主机，或选择已保存且仍有可用凭据的主机。同名主机用标识末尾八位区分。断线提示为切换入口留出位置。已保存待确认设备凭据的主机可以重试，只有邀请的记录不出现在列表中。列表不探测在线状态。切换时只连接选中的主机，断线时仍重连这一台。每台主机独立配对，跨网访问要求该主机和手机都能到达它的中继。见[手机切换测试](../../apps/client/test/relay-connection.test.tsx)和[远程配对测试](../../apps/client/test/ssh-hosts.test.tsx)。

Node 和 Workers 中继用同一 Blood 模块判断邀请是否过期、已耗尽或仍在冷却期。[账本](../../packages/relay-core/src/ledger.ts)只在允许使用时扣减次数，过期时删除记录。注册密钥不会进入二维码。

独立 Blood Host、Relay 和 Devbox 在同一数据目录复用[设备库](../../native/server/device_store.blood)。独立桥接服务先启动也要执行正式迁移。`pairing.*` 在主库中原子兑换邀请、登记设备及权限，重启后保留剩余次数。旧库归档包含已提交的 WAL；迁移失败保留源库。见[启动顺序与重启测试](../../apps/host/test/blood-n7-relay-devbox.test.ts)。

## 一次连接

1. 主机向 /v1/host/control 发起 WebSocket 请求。[控制握手](../../packages/relay-core/src/control.ts)校验注册密钥、从公钥推导的主机 ID 和签名挑战。Worker 要求查询参数 hostId，Node 同时兼容省略该参数的旧主机。提供的 ID 必须与认证结果一致。
2. 客户端向 /v1/connect/:hostId 发送请求头或首帧认证。引擎核对邀请或恢复凭据后，向主机发送 conn-open，生成一次性连接票据。[等待表](../../packages/relay-core/src/pending-attaches.ts)和活跃集合共同占用主机连接名额。
3. 主机用 /v1/host/data/:connId 接入。connId 由主机 ID、点号和随机后缀组成，Worker 据此前缀选对象。引擎核对票据、控制连接代次、绝对截止时间和两端状态。通过后先返回 relay-hello，再[双向转发](../../packages/relay-core/src/splice.ts)。密文直接在套接字间传递，Wasm 只接收计数、时间和校验结果。
4. 控制连接断开后保留活跃连接 30 秒。持正确恢复密钥且在期限内重连可接管原连接。超时或替换将断开旧连接。设备撤销同时关闭已识别的活跃连接与等待接入的连接。详见[复盘 122](../../postmortem/122-relay-pending-revoke.md)。

主机以 4401 关闭数据连接时，[转发器](../../packages/relay-core/src/splice.ts)通过 `resolveSpliceClose` 仅向客户端传递设备撤销、签名不符、配对码失效和握手摘要不符四种原因，并对未知 Blood 返回码失败关闭。其他关闭按普通断线处理，客户端提供的文本和 SSH 本地回退码不会经中继透传。见[关闭原因测试](../../packages/relay-core/test/splice.test.ts)及 Node/Workers 共享黄金向量测试（[relay-rules.test.ts](../../packages/relay-core/test/relay-rules.test.ts)、[worker.test.ts](../../apps/relay-cloudflare/test/worker.test.ts)）。

## 部署差异

- Node 通过 ws 查看积压量、暂停和恢复读取，限制单方向队列和进程总预算。超额或长时间无法排空时以 4429 断开。
- Worker 使用标准 WebSocket，保持连接期间不休眠。平台接口没有 Node 的 TCP 暂停和发送队列读数。[适配器](../../apps/relay-cloudflare/src/socket.ts)按每条连接入站的字节数和帧数限制突发流量，容量分别为 8.25 MiB 和 4096 帧，每秒补充一桶。超限以 4429 断开。这无法测量下游的实际排空速度。部署前还需在目标环境验证慢客户端、长连接成本和吞吐量。
- 两个实现使用同一套 [SQLite 账本](../../packages/relay-core/src/ledger.ts)表结构，保存主机身份、邀请和恢复凭据的摘要、过期及撤销状态。各部署独立存储。实例重启后，内存里的挑战、票据和数据连接失效，双方需要重连。
- [Wrangler 配置](../../apps/relay-cloudflare/wrangler.jsonc)启用 nodejs_compat、SQLite Durable Objects，并在构建时[解压](../../apps/relay-cloudflare/prepare.mjs)仓库内的预编译 Wasm。部署时通过 Worker secret 配置 JOIN_SECRET，主机使用对应的 --relay-join-secret。缺少密钥时升级请求返回 503。公网使用双方可达的 WSS 地址，测试可以使用 workers.dev。密钥和设备凭据不得写进 URL 或提交到仓库。

## 本地验证

仓库根目录运行 `pnpm exec vitest run packages/relay-core/test apps/relay-cloudflare/test apps/host/test/blood-n7-relay-devbox.test.ts apps/host/test/blood-w13-08-devbox-relay.test.ts`。修改 Blood 后另跑 `pnpm test:native` 与 `node scripts/native.mjs server:test`。

可选的真实 Worker 协议测试使用本机 Wrangler 4.76.0。以下命令在 `apps/relay-cloudflare` 下执行，只使用本地存储和测试密钥。

```sh
wrangler deploy --dry-run --outdir dist/dry
wrangler dev --local --ip 127.0.0.1 --port 8787 --var JOIN_SECRET:lan-secret
```

### 原生中继的在线判定

[Blood 配对引擎](../../native/server/relay_pairing.blood)将主机身份和代次持久化，在线记录只在当前 SQLite 连接内有效。新连接接管必须提高代次。只有在线且处于当前代次的连接可以签发或兑换邀请、授权、验证或撤销设备。迟到的断开通知不会清掉新连接。重开数据库后须重新注册。见[双连接测试](../../native/server/surface_tests.blood)。本约定只覆盖原生引擎，现行 Node 和 Cloudflare 中继的部署方式不变。

### 独立 Blood Host 的 Devbox 配对

[设置页请求](../../native/server/domain_relay_devbox.blood)与 [Devbox WebSocket 隧道](../../native/server/host_boot_devbox_ws.blood)经唯一 SSH 路由 `ssh_resolve_spec_for_host`（携带 `<dataDir>/ssh/known_hosts` 与严格主机密钥检查 `StrictHostKeyChecking=yes`，无需目标主机先建立远端守护进程连接）执行远端 `yuki-devbox offer` / `yuki-devbox pair` / `yuki-devbox connect`，由该命令访问独立 Host 的 [Unix 套接字](../../native/server/host_devbox.blood)。桌面连接用 `/pair`，手机扫码用 `/phone`。手机邀请由已连接中继的 Devbox 签发。更换 SSH 目标后须重新打开配对页。见[复盘 270](../../postmortem/270-blood-ssh-infra-upgrade-devbox-parity.md)。

启用中继时写入的 `devbox.autosetup.*` 是启动计划。远端仍需启动独立 Host，并具备支持 Unix 套接字的 `curl`。计划本身不会发放配对凭据。[离线测试](../../apps/host/test/blood-w13-08-devbox-relay.test.ts)用本地脚本替代 SSH 传输，验证设置页返回的码能在本地 Relay 兑换。
