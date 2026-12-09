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
    { name: "beta-skill", version: "0.9.1", enabled: true, status: "ok", installedAt: now(), installPath: "C:/Users/demo/.qoder-cn/plugins/cache/local/beta-skill/0.9.1", sourceId: "git-demo", marketName: "demo-market",
      icon: "data:image/svg+xml;base64," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="#2f5443"/><text x="24" y="31" font-size="22" fill="#fff" text-anchor="middle" font-family="sans-serif">B</text></svg>').toString("base64"),
      capabilities: {
        agents: [
          { name: "beta-scout-agent", description: "区域客户探索子代理：按行业、地区检索并结构化潜在买家线索，输出分级客户清单。" },
          { name: "beta-report-agent", description: "客户背景调查子代理：核实公司资质、经营状态与市场口碑，生成结构化报告。" },
        ],
        skills: [
          { name: "beta-search", description: "按行业与目标市场检索潜在海外客户，构建去重并分级的买家线索列表。" },
          { name: "beta-report", description: "为潜在客户生成单客户报告，核验公司资质与风险。" },
          { name: "beta-send", description: "发送开发信并管理跟进序列。" },
        ],
        commands: [
          { name: "beta-flush", description: "CRM 客户同步快捷命令：筛选、导出并回写 CRM。" },
          { name: "beta-version", description: "查看当前插件版本。" },
        ],
        connectors: [
          { name: "beta-mcp-server", kind: "http", description: "Beta 工作台后端：数据入库、邮件收发与记忆存储。" },
        ],
      } },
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
const noreplay = new URLSearchParams(location.search).has("noreplay")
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
    if (!noreplay) setTimeout(() => notify("ui/notifications/tool-result", { content: [], structuredContent: snapshot }), 30)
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
    } else if (m.params.name === "market_refresh") {
      const source = snapshot.sources.find(x => x.id === m.params.arguments?.sourceId)
      setTimeout(() => {
        if (source) source.lastRefreshed = new Date().toISOString()
        reply(m.id, { content: [{ type: "text", text: "ok" }], structuredContent: snapshot })
      }, 2500)
    } else {
      reply(m.id, { content: [{ type: "text", text: "ok" }], structuredContent: snapshot })
    }
  }
})
</script></body></html>`

const port = Number(process.env.UI_TEST_PORT || 8734)
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://127.0.0.1")
  if (pathname === "/app.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(builtHtml)
  } else if (pathname === "/" || pathname === "/harness.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(harness)
  } else {
    res.writeHead(404).end("not found")
  }
})
server.listen(port, "127.0.0.1", () => console.log(`UI 测试服务器已启动：http://127.0.0.1:${port}/`))
