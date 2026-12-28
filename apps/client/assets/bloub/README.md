# Bloub 头像

[Bloub Core](https://github.com/meowsora/bloub) 3.0.0 的[许可](LICENSE)随资源保留。[生成脚本](../../scripts/bloub/render.mjs)用官方播放器离线生成平面、毛绒、贴纸和矩阵材质头像，并从动画引擎采样待机、思考和说话的身体动作。应用构建和运行都不需要 Chromium、WebGL 或 npm 上的 Bloub 包。

## 接入边界

[客户端模块](../../src/components/bloub/index.ts)对外提供选择按钮 `BloubButton` 和动画容器 `AvatarMotion`。设置页接收普通图片字符串，沿用既有保存和失败回退流程。调用方通过 `activity` 传入当前活动，省略时保持静止。模块不访问主机或会话数据。

四种材质复用相同的动作。纹理和眼睛固定在 PNG 上，运行时只平移、旋转和缩放。平面沿用原有的 96 像素图片，其他材质用 80 像素。每种新材质的 11 个配色一起[量化](../../scripts/bloub/png.mjs)，把各个配色中位置相同的像素分到同一个索引，再分别保存颜色和透明度。这样可保留毛绒明暗、贴纸折角和矩阵发光效果。

## 更新资源

在仓库根目录运行。先把 npm 发布包 `@meowsora/bloub-core@3.0.0` 解压，传入其中带有 `package.json` 和 `dist` 的目录。发布包的 SHA-256 为 `9d1f796c7cbeb57e356d7a68523298074cc859e71b8b8f215a32f038e423363f`。

```sh
CHROMIUM=/path/to/chromium pnpm exec node apps/client/scripts/bloub/render.mjs /path/to/package
```

脚本只向无头浏览器提供解压目录里的本地模块。每个造型与表情组合保存一份 PNG 像素数据，11 种配色各保存一个调色板。两部分在 Base64 边界拼接。更换浏览器、采样或压缩算法可能改变图片字节。更新时核对生成文件的差异，保留已发布的 PNG 编码，旧头像靠图片内容识别并恢复选择。未识别的图片仍按普通头像显示。
