# 设置 › MCP 服务器与技能：列表与详情分栏

在 nsh Web 中使用同一份隔离样例主机渲染改前（`3d6597b5`）与改后界面，不读取或修改真实用户配置。点击缩略图可查看同尺寸原图。

| 场景                               | 改前                                                                                        | 改后                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 桌面暗色 MCP 服务器，1440 × 900    | [![改前暗色 MCP](before/mcp-1440-dark.png)](before/mcp-1440-dark.png)                       | [![改后暗色 MCP](after/mcp-1440-dark.png)](after/mcp-1440-dark.png)                       |
| 桌面亮色 MCP 服务器，1440 × 900    | [![改前亮色 MCP](before/mcp-1440-light.png)](before/mcp-1440-light.png)                     | [![改后亮色 MCP](after/mcp-1440-light.png)](after/mcp-1440-light.png)                     |
| 桌面暗色技能，1440 × 900           | [![改前暗色技能](before/skills-1440-dark.png)](before/skills-1440-dark.png)                 | [![改后暗色技能](after/skills-1440-dark.png)](after/skills-1440-dark.png)                 |
| 桌面亮色技能，1440 × 900           | [![改前亮色技能](before/skills-1440-light.png)](before/skills-1440-light.png)               | [![改后亮色技能](after/skills-1440-light.png)](after/skills-1440-light.png)               |
| 窄屏暗色 MCP 列表，390 × 844       | [![改前窄屏 MCP 列表](before/mcp-390-dark.png)](before/mcp-390-dark.png)                    | [![改后窄屏 MCP 列表](after/mcp-390-dark.png)](after/mcp-390-dark.png)                    |
| 窄屏暗色 MCP 详情与返回，390 × 844 | [![改前窄屏 MCP 编辑弹窗](before/mcp-detail-390-dark.png)](before/mcp-detail-390-dark.png)  | [![改后窄屏 MCP 详情页](after/mcp-detail-390-dark.png)](after/mcp-detail-390-dark.png)    |
| 窄屏暗色技能列表，390 × 844        | [![改前窄屏技能列表](before/skills-390-dark.png)](before/skills-390-dark.png)               | [![改后窄屏技能列表](after/skills-390-dark.png)](after/skills-390-dark.png)               |
| 窄屏暗色技能详情与返回，390 × 844  | [![改前窄屏技能详情](before/skills-detail-390-dark.png)](before/skills-detail-390-dark.png) | [![改后窄屏技能详情](after/skills-detail-390-dark.png)](after/skills-detail-390-dark.png) |

## 与参考图的对齐及取舍

- **结构对齐**：宽屏采用左三成（`surface` 底、细竖线分隔）紧凑圆角双行列表与右七成独立滚动详情区；左侧展示协议/技能图标、单行名称、异常提示胶囊、协议或来源以及已启用智能体/运行时小图标（未启用写「未启用」）；右侧展示大号图标、粗体标题、状态点与启用统计、右上操作、「定义 / 说明与内容」分区（长命令与内容等宽换行并安全复制）以及逐行右对齐开关的「运行方式 / 智能体」列表。
- **遵循 DESIGN.md §12 的颜色约束**：详情页右上「移除…」入口保持中性 `plain` 按钮，仅在弹出的确认对话框主按钮中使用 `danger` 红色。
- **真实数据与密钥安全**：环境变量与请求头只列出主机已保存的键名和「已保存在主机上」提示，不回传或复制敏感值；MCP 的运行时行展示真实的会话接入方式（共享路由 `yuki-mcp` 或项目目录直启）及安装/登录状态，技能行展示真实的放置目录与链接/冲突状态。
