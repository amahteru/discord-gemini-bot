# Discord Gemini Bot

基于 Cloudflare Workers 和 Google Gemini API 构建的 Discord 聊天机器人。

## 部署

需要 Node.js 和 Cloudflare 账号。

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，记下 Application ID、Public Key 和 Bot Token。
2. 安装依赖并创建 KV 命名空间，然后把输出的 `id` 填到 `wrangler.toml` 的 `kv_namespaces` 里：

```bash
npm install
npx wrangler kv namespace create MEMORY_KV
```

3. 按下方「配置」设置环境变量。密钥类变量用 `npx wrangler secret put 变量名` 写入。
4. 运行 `npm run deploy` 部署，记下输出的 Workers 地址。
5. 回到 Developer Portal，在 General Information 页面把 Interactions Endpoint URL 设为这个地址。
6. 注册命令。Bot Token 只在这一步本地使用，不用写入 Workers：

```bash
DISCORD_TOKEN=你的Token DISCORD_APPLICATION_ID=你的ID npm run register
```

## 配置

| 环境变量名 | 描述 | 是否必须 | 默认值 |
| --- | --- | --- | --- |
| `DISCORD_APPLICATION_ID` | Discord 应用的 Application ID | 是 | - |
| `DISCORD_PUBLIC_KEY` | Discord 应用的 Public Key | 是 | - |
| `GEMINI_API_KEY` | Google Gemini API 密钥 | 使用 Gemini 时 | - |
| `GEMINI_MODEL` | 使用的 Gemini 模型版本 | 否 | `gemini-3.1-flash` |
| `OPENROUTER_API_KEY` | OpenRouter API 密钥 | 使用 OpenRouter 时 | - |
| `OPENROUTER_MODEL` | 使用的 OpenRouter 模型版本 | 使用 OpenRouter 时 | - |
| `API_PROVIDER` | 控制使用哪个 API，可选 `OPENROUTER` 或 `GEMINI` | 否 | OPENROUTER |
| `SYSTEM_PROMPT` | 机器人行为设定 (System Prompt) | 否 | - |

## 使用

在部署并完成 Endpoint 配置后，将机器人邀请至您的 Discord 服务器。

- **斜杠命令**：输入 `/ask`，填写「问题」，可选附带一张「图片」。
- **Ask Bot**：右键（手机上长按）一条消息，选择「应用」→「Ask Bot」，把这条消息作为问题发送。
- **Quote & Ask**：同样在消息的「应用」菜单中选择，引用这条消息后再输入你的问题。

## 协议

本项目采用 [MIT 许可证](./LICENSE) 开源。