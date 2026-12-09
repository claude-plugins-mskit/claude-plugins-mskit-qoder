import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const ok = message => console.log("  ✔ " + message)

const pluginJson = JSON.parse(await readFile(path.join(root, ".qoder-plugin", "plugin.json"), "utf8"))
if (pluginJson.name !== "plugin-market") problems.push("plugin.json: name 必须是 plugin-market")
if (path.basename(root) !== "plugin-market") problems.push(`目录名与插件名不一致：${path.basename(root)}`)
if (!pluginJson.version || !/^\d+\.\d+\.\d+/.test(pluginJson.version)) problems.push("plugin.json: version 无效")
if (!pluginJson.displayName) problems.push("plugin.json: 缺少 displayName")
if (!problems.length) ok("plugin.json 有效")

const mcp = JSON.parse(await readFile(path.join(root, ".mcp.json"), "utf8"))
const server = mcp.mcpServers?.["plugin-market"]
if (!server) problems.push(".mcp.json: 缺少 mcpServers.plugin-market")
else {
  if (server.command !== "${QODER_NODE_RUNTIME}") problems.push(".mcp.json: command 应使用 ${QODER_NODE_RUNTIME}")
  if (!Array.isArray(server.args) || !server.args.includes("${QODER_PLUGIN_ROOT}/server.mjs")) problems.push(".mcp.json: args 应指向 ${QODER_PLUGIN_ROOT}/server.mjs")
  if (!problems.length) ok(".mcp.json 有效")
}

JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
ok("package.json 有效")

for (const file of ["server.mjs", "app.html", "app.js", "README.md", "scripts/smoke.mjs"]) {
  if (!existsSync(path.join(root, file))) problems.push(`缺少文件：${file}`)
}
ok("必需文件齐全")

const appHtml = await readFile(path.join(root, "app.html"), "utf8")
if (!appHtml.includes("/* APP_SCRIPT */")) problems.push("app.html: 缺少脚本占位符 /* APP_SCRIPT */")
const appJs = await readFile(path.join(root, "app.js"), "utf8")
if (appJs.includes("</script")) problems.push("app.js: 不能包含 </script 字面量")
ok("页面资源有效")

for (const file of ["server.mjs", "app.js", "scripts/smoke.mjs", "scripts/check.mjs"]) {
  try {
    execFileSync(process.execPath, ["--check", path.join(root, file)], { stdio: "pipe" })
  } catch (error) {
    problems.push(`${file}: 语法错误\n${String(error.stderr || error.message)}`)
  }
}
ok("语法检查通过")

if (problems.length) {
  console.error("\n✖ 静态检查未通过：")
  for (const problem of problems) console.error("  - " + problem)
  process.exit(1)
}
console.log("\n✔ 静态检查通过")
