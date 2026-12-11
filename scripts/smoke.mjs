import { spawn } from "node:child_process"
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "server.mjs")
const base = await mkdtemp(path.join(tmpdir(), "plugin-market-smoke-"))
const dataDir = path.join(base, "data")
const configDir = path.join(base, "config")
const marketDir = path.join(base, "demo-market")
const demoIconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4" fill="#2f5443"/></svg>'

let step = 0
const pass = message => console.log(`  ✔ ${++step}. ${message}`)

async function setupFixtures() {
  await mkdir(path.join(marketDir, ".claude-plugin"), { recursive: true })
  await writeFile(path.join(marketDir, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "demo-market",
    owner: { name: "Demo Team" },
    description: "测试用市场",
    plugins: [
      { name: "demo-qoder", source: "./plugins/demo-qoder", description: "自带 Qoder 清单的插件" },
      { name: "demo-claude", source: "./plugins/demo-claude", description: "仅 Claude 清单的插件", version: "1.2.3" },
      { name: "evil", source: "./../evil" },
      { name: "bad name", source: "./plugins/x" },
      { name: "npm-plugin", source: { source: "npm", package: "some-pkg" } },
    ],
  }, null, 2))

  await mkdir(path.join(marketDir, "plugins", "demo-qoder", ".qoder-plugin"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", ".qoder-plugin", "plugin.json"), JSON.stringify({
    name: "demo-qoder",
    version: "1.0.0",
    description: "Qoder 原生插件",
    author: { name: "Demo" },
    icon: "./assets/icon.svg",
  }, null, 2))
  await mkdir(path.join(marketDir, "plugins", "demo-qoder", "assets"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", "assets", "icon.svg"), demoIconSvg)
  await mkdir(path.join(marketDir, "plugins", "demo-qoder", "agents"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", "agents", "demo-agent.md"), "---\nname: demo-agent\ndescription: 演示子代理\nmaxTurns: 10\nskills:\n  - demo-skill\n---\n\n正文\n")
  await mkdir(path.join(marketDir, "plugins", "demo-qoder", "skills", "demo-skill"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: 演示技能\nuser-invocable: true\n---\n\n正文\n")
  await mkdir(path.join(marketDir, "plugins", "demo-qoder", "commands"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", "commands", "demo-command.md"), "---\nname: demo-command\ndescription: |\n  演示命令描述\n---\n\n正文\n")
  await writeFile(path.join(marketDir, "plugins", "demo-qoder", ".mcp.json"), JSON.stringify({
    mcpServers: { "demo-server": { type: "http", url: "http://localhost/mcp", description: "演示后端" } },
  }, null, 2))

  await mkdir(path.join(marketDir, "plugins", "demo-claude", ".claude-plugin"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-claude", ".claude-plugin", "plugin.json"), JSON.stringify({
    name: "demo-claude",
    version: "1.2.3",
    description: "Claude 格式插件",
    author: { name: "Claude Author" },
  }, null, 2))
  await mkdir(path.join(marketDir, "plugins", "demo-claude", "commands"), { recursive: true })
  await writeFile(path.join(marketDir, "plugins", "demo-claude", "commands", "hello.md"), "# hello\n")

  await mkdir(configDir, { recursive: true })
  await writeFile(path.join(configDir, "settings.json"), `{
  // 保留注释也应可解析
  "theme": "dark",
  "enabledPlugins": { "keep@local": true },
}
`)
}

function startServer() {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PLUGIN_MARKET_DATA_DIR: dataDir, PLUGIN_MARKET_CONFIG_DIR: configDir },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  let seq = 0
  const waiters = new Map()
  child.stdout.on("data", chunk => {
    stdout += chunk.toString("utf8")
    let index
    while ((index = stdout.indexOf("\n")) !== -1) {
      const line = stdout.slice(0, index).trim()
      stdout = stdout.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && waiters.has(message.id)) {
        const waiter = waiters.get(message.id)
        waiters.delete(message.id)
        clearTimeout(waiter.timer)
        waiter.resolve(message)
      }
    }
  })
  child.stderr.on("data", chunk => { stderr += chunk.toString("utf8") })
  const call = (method, params = {}, timeoutMs = 60000) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => {
      waiters.delete(id)
      reject(new Error(`RPC 超时：${method}${stderr ? "\nstderr: " + stderr : ""}`))
    }, timeoutMs)
    waiters.set(id, { resolve, timer })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
  return { child, call, stderrText: () => stderr }
}

const toolCall = async (call, name, args = {}) => {
  const response = await call("tools/call", { name, arguments: args }, 120000)
  if (response.error) throw new Error(`RPC 错误：${response.error.message}`)
  return response.result
}

try {
  await setupFixtures()
  const { child, call } = startServer()
  try {
    const init = await call("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
      clientInfo: { name: "smoke", version: "0.0.0" },
    })
    assert.equal(init.result.serverInfo.name, "mskit-mcp-qoderkit")
    pass("initialize 握手成功")

    const list = await call("tools/list", {})
    const names = list.result.tools.map(tool => tool.name)
    for (const name of ["open_plugin_market", "market_list", "market_add_source", "market_remove_source", "market_refresh", "plugin_install", "plugin_uninstall"]) {
      assert.ok(names.includes(name), `缺少工具 ${name}`)
    }
    const openTool = list.result.tools.find(tool => tool.name === "open_plugin_market")
    assert.deepEqual(openTool._meta["qoder/ui"].entrypoints, [{ type: "global" }])
    const installTool = list.result.tools.find(tool => tool.name === "plugin_install")
    assert.deepEqual(installTool._meta.ui.visibility, ["app"])
    pass("工具列表与入口声明正确")

    const resource = await call("resources/read", { uri: "ui://plugin-market/market.html" })
    const html = resource.result.contents[0]
    assert.equal(html.mimeType, "text/html;profile=mcp-app")
    assert.ok(html.text.includes("QoderKit"))
    assert.equal(html._meta["qoder/ui"].preferredDisplayMode, "fullscreen")
    pass("UI 资源可读取")

    const badResource = await call("resources/read", { uri: "ui://plugin-market/other.html" })
    assert.ok(badResource.error)
    pass("未知资源被拒绝")

    let snapshot = (await toolCall(call, "market_list")).structuredContent
    assert.equal(snapshot.sources.length, 0)
    assert.equal(snapshot.plugins.length, 0)
    pass("初始快照为空")

    snapshot = (await toolCall(call, "market_add_source", { location: marketDir })).structuredContent
    assert.equal(snapshot.sources.length, 1)
    assert.equal(snapshot.sources[0].marketName, "demo-market")
    const byName = name => snapshot.plugins.find(plugin => plugin.name === name)
    assert.equal(byName("demo-qoder").version, "1.0.0")
    assert.equal(byName("demo-claude").version, "1.2.3")
    assert.equal(byName("evil").installable, false)
    assert.equal(byName("npm-plugin").installable, false)
    assert.equal(byName("bad name"), undefined)
    assert.equal(snapshot.sources[0].warnings, 1)
    pass("本地市场添加成功，非法条目被跳过或标记")

    const badSubPath = await toolCall(call, "market_add_source", { location: marketDir, subPath: "../x" })
    assert.ok(badSubPath.isError)
    pass("越界子目录被拒绝")

    const sourceId = snapshot.sources[0].id
    const installEvil = await toolCall(call, "plugin_install", { sourceId, pluginName: "evil" })
    assert.ok(installEvil.isError)
    pass("不可安装插件被拒绝")

    let install = await toolCall(call, "plugin_install", { sourceId, pluginName: "demo-claude" })
    assert.ok(!install.isError, install.content?.[0]?.text)
    const installedManifest = JSON.parse(await readFile(path.join(configDir, "plugins", "cache", "local", "demo-claude", "1.2.3", ".qoder-plugin", "plugin.json"), "utf8"))
    assert.equal(installedManifest.name, "demo-claude")
    assert.equal(installedManifest.version, "1.2.3")
    assert.ok(existsSync(path.join(configDir, "plugins", "cache", "local", "demo-claude", "1.2.3", "commands", "hello.md")))
    const registration = JSON.parse(await readFile(path.join(configDir, "plugins", "installed_plugins_v2.json"), "utf8"))
    assert.equal(registration.plugins["demo-claude@local"][0].version, "1.2.3")
    assert.equal(registration.plugins["demo-claude@local"][0].scope, "user")
    const settings = JSON.parse((await readFile(path.join(configDir, "settings.json"), "utf8")).replace(/\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1"))
    assert.equal(settings.enabledPlugins["demo-claude@local"], true)
    assert.equal(settings.enabledPlugins["keep@local"], true)
    assert.equal(settings.theme, "dark")
    snapshot = install.structuredContent
    assert.ok(snapshot.installed.some(item => item.name === "demo-claude" && item.status === "ok" && item.enabled))
    pass("Claude 格式插件安装成功（生成 Qoder 清单、注册并启用）")

    install = await toolCall(call, "plugin_install", { sourceId, pluginName: "demo-qoder" })
    assert.ok(!install.isError, install.content?.[0]?.text)
    assert.ok(existsSync(path.join(configDir, "plugins", "cache", "local", "demo-qoder", "1.0.0", ".qoder-plugin", "plugin.json")))
    const capsItem = install.structuredContent.installed.find(item => item.name === "demo-qoder")
    assert.deepEqual(capsItem.capabilities, {
      agents: [{ name: "demo-agent", description: "演示子代理" }],
      skills: [{ name: "demo-skill", description: "演示技能" }],
      commands: [{ name: "demo-command", description: "演示命令描述" }],
      connectors: [{ name: "demo-server", kind: "http", description: "演示后端" }],
    })
    assert.equal(capsItem.icon, "data:image/svg+xml;base64," + Buffer.from(demoIconSvg).toString("base64"))
    pass("Qoder 原生插件安装成功，能力清单（子代理 / 技能 / 连接器 / 图标）随快照输出")

    let toggle = await toolCall(call, "plugin_set_enabled", { pluginName: "demo-qoder", enabled: false })
    assert.ok(!toggle.isError, toggle.content?.[0]?.text)
    let toggledSettings = JSON.parse((await readFile(path.join(configDir, "settings.json"), "utf8")).replace(/\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1"))
    assert.equal(toggledSettings.enabledPlugins["demo-qoder@local"], undefined)
    assert.ok(toggle.structuredContent.installed.some(item => item.name === "demo-qoder" && item.enabled === false))
    toggle = await toolCall(call, "plugin_set_enabled", { pluginName: "demo-qoder", enabled: true })
    assert.ok(!toggle.isError, toggle.content?.[0]?.text)
    toggledSettings = JSON.parse((await readFile(path.join(configDir, "settings.json"), "utf8")).replace(/\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1"))
    assert.equal(toggledSettings.enabledPlugins["demo-qoder@local"], true)
    const toggleUnknown = await toolCall(call, "plugin_set_enabled", { pluginName: "no-such", enabled: false })
    assert.ok(toggleUnknown.isError)
    pass("插件禁用 / 启用成功")

    const refresh = await toolCall(call, "market_refresh", {})
    assert.ok(!refresh.isError)
    pass("市场刷新成功")

    const uninstall = await toolCall(call, "plugin_uninstall", { pluginName: "demo-claude" })
    assert.ok(!uninstall.isError, uninstall.content?.[0]?.text)
    assert.ok(!existsSync(path.join(configDir, "plugins", "cache", "local", "demo-claude")))
    const registrationAfter = JSON.parse(await readFile(path.join(configDir, "plugins", "installed_plugins_v2.json"), "utf8"))
    assert.equal(registrationAfter.plugins["demo-claude@local"], undefined)
    const settingsAfter = JSON.parse((await readFile(path.join(configDir, "settings.json"), "utf8")).replace(/\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1"))
    assert.equal(settingsAfter.enabledPlugins["demo-claude@local"], undefined)
    assert.equal(settingsAfter.enabledPlugins["keep@local"], true)
    pass("插件卸载成功，其他插件不受影响")

    const remove = await toolCall(call, "market_remove_source", { sourceId })
    assert.ok(!remove.isError)
    assert.equal(remove.structuredContent.sources.length, 0)
    assert.ok(remove.structuredContent.installed.some(item => item.name === "demo-qoder"))
    pass("市场源移除后已安装插件保留")

    console.log("\n✔ 冒烟测试全部通过")
  } finally {
    child.kill()
  }
} finally {
  await rm(base, { recursive: true, force: true }).catch(() => {})
}
