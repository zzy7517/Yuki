# 277: 产物预览服务存在 HTTP 请求走私、随机数失败降级全零 CSP nonce 与文件读取软链 TOCTOU

2027-01-02 · 本地排查

## 发生了什么

产物（Artifact）预览服务与文件读取链路在安全与大文件访问上存在四类隐患：HTTP 解析器接受含歧义的 `Transfer-Encoding` 或重复/畸形 `Content-Length` 且未按声明长度截断流水线正文，形成请求走私风险；当系统 CSPRNG 失败时，预览壳页面退化为可预测的全零 CSP nonce；5 处产物/资源读取先 `lstat` 再整文件读入，既存在软链接替换/大小变化 TOCTOU，又在每次 512 KiB 分块读取时反复读入高达 64 MiB 的整文件；MCP 引用查询未转义 SQL `LIKE` 通配符导致带 `_`/`%` 的产物 ID 在 `LIMIT 20` 下可被伪造记录遮蔽。

## 根因

1. [domain_artifacts_preview.blood](../native/server/domain_artifacts_preview.blood) 的 `art_prev_handle_http` 与 `art_prev_compute_expected_total` 手写宽松请求头解析，未拒绝 `Transfer-Encoding` 与重复 `Content-Length`，超长正文未返回 `413`；`art_viewer_shell` 在 `std.sys.Random.bytes` 失败时静默回退全零字节生成 nonce。
2. [domain_artifacts.blood](../native/server/domain_artifacts.blood)、[domain_artifacts_p0.blood](../native/server/domain_artifacts_p0.blood) 与 [domain_artifacts_p1.blood](../native/server/domain_artifacts_p1.blood) 的 5 处读取入口分别执行独立 `lstat` 与整文件读取，未在同一 `O_NOFOLLOW` 文件描述符上原子校验并按偏移 `pread`。
3. [domain_artifacts_mcp.blood](../native/server/domain_artifacts_mcp.blood) 的 `art_mcp_conv_has_citation` 直接把 `artifactId` 拼进 `LIKE` 模式，未调用 `host_escape_like_literal`。

## 修复

- 在 [domain_artifacts_preview.blood](../native/server/domain_artifacts_preview.blood) 实施严格 RFC 9112 HTTP/1.1 分帧（拒绝 `Transfer-Encoding`、重复/非法/截断 `Content-Length`，超过 16 KiB 返回 `413`，按精确长度切片流水线正文），并在 `Random.bytes` 失败时 fail-closed 返回 `503`。
- 抽出单一安全读取原语 `art_dom_read_safe_range`（单次 `Fs.open(.ReadNonBlockNoFollow)` + `defer Fs.close_quiet` + `Fs.stat_fd` + `Fs.read_at`）统一覆盖全部 5 处产物/资产/资源读取入口；在 [domain_artifacts_mcp.blood](../native/server/domain_artifacts_mcp.blood) 用 `host_escape_like_literal` + `ESCAPE '\'` 转义 `LIKE` 模式。
- 在 [w3c4_artifacts_tests.blood](../native/server/w3c4_artifacts_tests.blood) 新增请求走私/413/流水线测试、`ArtFailingRandom` 效果层测试及软链与分块读取回归测试。

## 记住什么

- 安全随机数生成失败必须 fail-closed 拒绝服务（如 `503`），绝不允许降级为固定值或全零密钥/nonce。
- 面向受限目录的文件校验与读取必须在同一个 `O_NOFOLLOW` 打开的文件描述符上完成 `fstat` 与 `read_at`（`pread`），消除 `lstat -> read` TOCTOU 并避免为分块读取整文件。
- 所有拼接标识符进 SQL `LIKE` 的查询必须统一经过 `host_escape_like_literal` 并声明 `ESCAPE '\'`。
