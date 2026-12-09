import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pageScript = (await readFile(path.join(root, "app.js"), "utf8")).replaceAll("</script", "<\\/script")
const builtHtml = (await readFile(path.join(root, "app.html"), "utf8")).replace("/* APP_SCRIPT */", () => pageScript)

const now = () => new Date().toISOString()
const snapshot = {
  sources: [
    { id: "git-demo", kind: "git", location: "https://github.com/demo/market", ref: "main", subPath: null, addedAt: now(), lastRefreshed: now(), lastError: null, marketName: "demo-market", displayName: "演示市场", description: "演示用市场", pluginCount: 4, warnings: 1, status: "ok", error: null },
    { id: "local-demo", kind: "local", location: "D:\\markets\\internal", ref: null, subPath: null, addedAt: now(), lastRefreshed: null, lastError: null, marketName: null, displayName: "D:\\markets\\internal", description: null, pluginCount: 0, warnings: 0, status: "error", error: "未找到 .claude-plugin/marketplace.json，不是有效的市场目录" },
  ],
  plugins: [
    { key: "git-demo::alpha-tool", sourceId: "git-demo", marketName: "demo-market", marketDisplay: "演示市场", name: "alpha-tool", displayName: "Alpha 工具箱", description: "一组高效的日常工作流命令，覆盖代码审查与文档生成。", version: "1.2.0", author: "Demo Team", homepage: null, category: "development", tags: ["review", "docs"], sourceKind: "relative", installable: true, blockedReason: null, installedVersion: null, installedFrom: null },
    { key: "git-demo::beta-skill", sourceId: "git-demo", marketName: "demo-market", marketDisplay: "演示市场", name: "beta-skill", displayName: "Beta 技能包", description: "领域知识技能集合。", version: "0.9.1", author: null, homepage: null, category: "skills", tags: ["knowledge"], sourceKind: "github", installable: true, blockedReason: null, installedVersion: "0.9.1", installedFrom: "this" },
    { key: "git-demo::gamma-remote", sourceId: "git-demo", marketName: "demo-market", marketDisplay: "演示市场", name: "gamma-remote", displayName: "Gamma 远程插件", description: "来自独立仓库的插件。", version: null, author: "Other", homepage: null, category: null, tags: [], sourceKind: "git-subdir", installable: true, blockedReason: null, installedVersion: null, installedFrom: null },
    { key: "git-demo::delta-npm", sourceId: "git-demo", marketName: "demo-market", marketDisplay: "演示市场", name: "delta-npm", displayName: "Delta (npm)", description: "", version: null, author: null, homepage: null, category: null, tags: [], sourceKind: "unsupported", installable: false, blockedReason: "暂不支持的插件源类型：npm", installedVersion: null, installedFrom: null },
  ],
  installed: [
    { name: "beta-skill", version: "0.8.0", enabled: true, status: "ok", installedAt: now(), installPath: "C:/Users/demo/.qoder-cn/plugins/cache/local/beta-skill/0.8.0", sourceId: "git-demo", marketName: "demo-market" },
  ],
  environment: { gitVersion: "git version 2.43.0", configDir: "C:\\Users\\demo\\.qoder-cn", configDirExists: true, configReason: "default", dataDir: "C:\\Users\\demo\\.qoder-plugin-market", settingsParseError: null, registrationError: null },
}

const harness = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>插件市场宿主模拟</title>
<style>html,body{height:100%;margin:0}iframe{border:0;width:100%;height:100vh;display:block}</style>
</head><body>
<iframe id="app" src="/app.html"></iframe>
<script>
window.__log = []
const snapshot = ${JSON.stringify(snapshot)}
let theme = "light"
const iframe = document.querySelector("#app")
function reply(id, result) { iframe.contentWindow.postMessage({ jsonrpc: "2.0", id, result }, "*") }
function notify(method, params) { iframe.contentWindow.postMessage({ jsonrpc: "2.0", method, params }, "*") }
window.__setTheme = t => { theme = t; notify("ui/notifications/host-context-changed", { theme: t }) }
window.addEventListener("message", event => {
  if (event.source !== iframe.contentWindow) return
  const m = event.data
  if (!m || m.jsonrpc !== "2.0") return
  if (m.method === "ui/initialize") {
    reply(m.id, { protocolVersion: "2026-01-26", hostCapabilities: { serverTools: {} }, hostContext: { theme, displayMode: "fullscreen" } })
    setTimeout(() => notify("ui/notifications/tool-result", { content: [], structuredContent: snapshot }), 30)
  } else if (m.method === "ui/notifications/initialized") {
    window.__log.push("initialized")
  } else if (m.method === "tools/call") {
    window.__log.push({ tool: m.params.name, args: m.params.arguments })
    if (m.params.name === "plugin_install") {
      const plugin = snapshot.plugins.find(p => p.name === m.params.arguments.pluginName)
      plugin.installedVersion = plugin.version || "0.0.0"
      plugin.installedFrom = "this"
      const record = { name: plugin.name, version: plugin.installedVersion, enabled: true, status: "ok", installedAt: new Date().toISOString(), installPath: "C:\\\\Users\\\\demo\\\\.qoder-cn\\\\plugins\\\\cache\\\\local\\\\" + plugin.name, sourceId: plugin.sourceId, marketName: "demo-market" }
      const index = snapshot.installed.findIndex(item => item.name === plugin.name)
      if (index === -1) snapshot.installed.push(record)
      else snapshot.installed[index] = record
      reply(m.id, { content: [{ type: "text", text: "已安装 " + plugin.name }], structuredContent: snapshot })
    } else if (m.params.name === "market_add_source") {
      snapshot.sources.push({ id: "local-added", kind: "local", location: m.params.arguments.location, ref: null, subPath: null, addedAt: new Date().toISOString(), lastRefreshed: new Date().toISOString(), lastError: null, marketName: "added-market", displayName: m.params.arguments.location, description: null, pluginCount: 0, warnings: 0, status: "ok", error: null })
      reply(m.id, { content: [{ type: "text", text: "已添加" }], structuredContent: snapshot })
    } else if (m.params.name === "plugin_set_enabled") {
      const target = snapshot.installed.find(x => x.name === m.params.arguments.pluginName)
      if (target) target.enabled = Boolean(m.params.arguments.enabled)
      reply(m.id, { content: [{ type: "text", text: "ok" }], structuredContent: snapshot })
    } else {
      reply(m.id, { content: [{ type: "text", text: "ok" }], structuredContent: snapshot })
    }
  }
})
</script></body></html>`

const port = Number(process.env.UI_TEST_PORT || 8734)
const server = createServer((req, res) => {
  if (req.url === "/app.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(builtHtml)
  } else if (req.url === "/" || req.url === "/harness.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(harness)
  } else {
    res.writeHead(404).end("not found")
  }
})
server.listen(port, "127.0.0.1", () => console.log(`UI 测试服务器已启动：http://127.0.0.1:${port}/`))
