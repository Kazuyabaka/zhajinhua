# 炸金花 · 好友牌局

朋友间临时组局用的炸金花网页游戏，采用原生 Node.js HTTP 服务，无第三方运行时依赖。

## 部署

仓库根目录的 `render.yaml` 是一份 Render Blueprint 配置：Node.js 运行时、单实例、Health Check 为 `/api/health`。也可以在 Render 手动创建 Web Service：

- Build Command：`npm install --omit=dev --no-audit --no-fund`
- Start Command：`node server.js`
- Health Check Path：`/api/health`
- 端口：无需设置，服务自动读取 Render 注入的 `PORT`

## 本地运行

需要 Node.js 18–24。

```powershell
node server.js
```

默认监听 `0.0.0.0:8787`，可访问 `http://localhost:8787`。可用 `PORT` 环境变量修改端口。

## 注意

- 房间和积分仅保存在进程内存中，服务重启或 Render 免费实例休眠后会被清空。
- 仅支持单个实例，请勿扩容为多实例。
- 房间链接属于私人牌局，请勿公开发布到公共场合。
