# 276: 原生域解析器按原始字节下标切片导致多字节 UTF-8 输入触发服务端崩溃

2027-01-02 · 本地排查

## 发生了什么

当用户或外部环境输入包含中文、日文或 emoji 等多字节 UTF-8 字符的技能 Git 地址、LayerFS 容量错误信息、项目标记字符串或产物预览 HTTP 报文时，独立 Blood 主机在处理过程中会直接触发 `utf8_boundary` 运行时陷阱崩溃。

## 根因

1. [domain_library_skills_p1.blood](../native/server/domain_library_skills_p1.blood) 的 `lib_dom_skill_parse_git_address` 在逐字节扫描循环中使用原始字节偏移切片 `address[i..(i+6)]` 与 `url[i..(i+3)]`，当扫描位置落入多字节 UTF-8 字符中间时触发 `utf8_boundary`。
2. [layerfs_cli.blood](../native/server/layerfs_cli.blood) 的 `layerfs_is_capacity_detail`（`detail[j..(j+10)]`）、[layerfs_workspace.blood](../native/server/layerfs_workspace.blood) 的 `layerfs_project_mark`（固定截断 `clean[0..8]`）与 [artifact_tests.blood](../native/server/artifact_tests.blood) 中的 `domain_artifacts_preview_handle_http`（`raw[i..(i+4)]`、`head_str[i..(i+2)]`）同样直接按固定字节长度做 `str` 切片，未核对 UTF-8 码点边界。

## 修复

- 全面审计全部 136 个域文件，将上述 4 处原始字节切片全部替换为 UTF-8 安全的查找与截断原语：`str.find`/`str.find_from`、`host_str_eq_at` 以及按码点边界回退的 `host_utf8_prefix`。
- 在 [artifact_tests.blood](../native/server/artifact_tests.blood)、[w3c10_library_tests.blood](../native/server/w3c10_library_tests.blood) 与 [layerfs_v2_tests.blood](../native/server/layerfs_v2_tests.blood) 新增 4 条含多字节 UTF-8 输入的回归测试，撤回修复即以 `utf8_boundary` 崩溃。

## 记住什么

- Blood 字符串 `s[a..b]` 要求两端均为合法 UTF-8 字符边界，在逐字节循环或按最大字节数截断时严禁直接裸切 `str`。
- 子串匹配优先用 `str.find`/`find_from` 或在 `[u8]` 视图上用 `host_str_eq_at` 比较，前缀截断统一调用 `host_utf8_prefix`。
