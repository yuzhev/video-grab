# 视频下载

贴一个链接，下载抖音、小红书、B 站、微博、X（推特）上的原画视频和原图。自己的电脑上跑一个网站，手机、电脑都能用。

- **单条下载**：贴分享文字或链接就行，视频取最高画质，图文取原图（实况图连视频一起存）。
- **关注的主页**：作者发了新的，自动下。
- **下载整个主页**：把一个作者发过的视频和图文全部下下来。
- **抖音「喜欢」**：配合 Chrome 插件，把自己点过喜欢的视频全部下下来。
- **小红书点赞清理**：把自己点过赞的笔记一条条下载下来，下好、校验过再取消这条的点赞；下失败的保留点赞。可以扫码登录多个小红书账号，各清各的。每条之间随机停几秒，每 30 条歇几分钟，被小红书拒绝就整个停下。
- **存哪**：可以先存手机，满了存外接硬盘，再满了经 ssh 搬到另一台 Windows 电脑。
- **iPhone App**：打开时把网站上下好的视频自动存进相册。

只读平台网页自己加载出来的内容，不破解签名、不绕验证码。需要登录才能看的内容，要在设置里贴你自己账号的 Cookie（建议用小号）。

## 要装的东西

- Node.js 22 以上
- ffmpeg（B 站音视频合成要用；不在 `/opt/homebrew/bin/ffmpeg` 时用环境变量 `FFMPEG` 指过去）
- Chromium：`npx playwright-core install chromium`

```bash
npm install
npx playwright-core install chromium
bin/video-grab start
bin/video-grab link
```

最后一行打出带口令的登录链接，在浏览器里打开。其他命令：`bin/video-grab stop | restart | status`。

## 设置

- **端口、是否要口令**：项目根目录的 `config.json`，例如 `{ "port": 8290, "auth": true }`，也可以用环境变量 `PORT`、`AUTH`。
- **外接硬盘和 Windows**：`data/config.json`

  ```json
  { "disk": "/Volumes/你的硬盘", "winHost": "ssh 里配好的主机名", "winDrives": ["F", "G"] }
  ```

  不写的话，「整个主页」只能选「存手机」。Windows 要能用 `ssh 主机名` 免密登录，并且装了 PowerShell。
- **Cookie**：网页的「设置」里贴。抖音、小红书、微博可以扫码登录。

`data/` 里放着 Cookie、口令和下好的文件，不要传到任何地方。

## Chrome 插件

在 `chrome://extensions` 打开「开发者模式」，点「加载已解压的扩展程序」，选 `chrome-extension` 文件夹。插件只和本机的 `127.0.0.1:8290` 通信，用来读抖音「喜欢」列表和抖音作者主页。

## iPhone App

[Releases](../../releases) 里有编好的不签名安装包。它打开的是示例地址，用来连你自己的网站时，要照下面改了地址重新编。

1. 先把 `ios/VideoGrab/Syncer.swift` 里的 `https://video.example.com` 改成你自己网站的地址。
2. 选一种编译方式：
   - 本机装 Xcode 和 xcodegen，运行 `bin/build-ios-app`，编好的不签名 IPA 放在网站上，App 里能直接更新。
   - 推到 GitHub，Actions 会编出不签名的 IPA，放到 Releases 页面。
3. 用自己的签名工具安装。

## 测试

```bash
npm test
```

## 说明

仅供个人备份自己有权保存的内容。请遵守各平台的用户协议和版权规定。

代码用 [MIT 许可证](LICENSE)。
