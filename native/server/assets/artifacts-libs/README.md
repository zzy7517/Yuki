# 产物离线依赖

这里的压缩包、字体、Markdown 渲染保护、JSX 辅助脚本和相邻的八套模板来自
Magpie 的 `internal/artifact`（`a64573873`）。模板已针对 Yuki 的沙盒、
数据库接口和可用能力修改。Magpie 的 MIT 许可见 [MAGPIE-LICENSE](MAGPIE-LICENSE)，
依赖与字体的版本和授权见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。

`libs.ts` 只读取列入清单的固定名称。JS/CSS 预先压缩，运行时按需解压。
`jsx.js` 提供浏览器内联 JSX 辅助脚本。独立组件和伴生脚本由主机的
`jsx.ts` 使用 esbuild 编译，所有依赖只从内存中的当前版本和本目录取用。
