# 炸金花 · 好友牌局

朋友间临时组局用的炸金花网页游戏，采用原生 Node.js HTTP 服务，无第三方运行时依赖。

## 在线部署

当前在线实例部署在 Railway（Free / 新账户 Trial 计划），由 Railway CLI 上传本目录并构建启动：

```powershell
railway up
railway domain --service zhajinhua --json
```

- 构建由 Railpack 自动识别 Node.js 项目；`.node-version` 固定 Node.js 24，`package.json` 的 `start` 为 `node server.js`。
- 服务监听 `0.0.0.0`，自动读取平台注入的 `PORT`。
- Health Check 路径为 `/api/health`。
- 仓库中的 `render.yaml` 是备选的 Render Blueprint 配置，当前线上实例未使用它。

## 本地运行

需要 Node.js 18–24。

```powershell
node server.js
```

默认监听 `0.0.0.0:8787`，可访问 `http://localhost:8787`。可用 `PORT` 环境变量修改端口。

## 注意

- 房间和积分仅保存在进程内存中，服务重启、重新部署或休眠后会被清空。
- 仅支持单个实例，请勿扩容为多实例。
- Railway Free 计划在没有外部流量一段时间后会让服务休眠，下一个请求会自动唤醒；新账户的 Trial 结束后需要确认工作区使用 Free 计划或升级。
- 房间链接属于私人牌局，请勿公开发布到公共场合。
