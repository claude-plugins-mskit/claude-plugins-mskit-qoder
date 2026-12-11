import { readFile, writeFile, mkdir, rm, cp, rename, stat, readdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import path from "node:path"

const RESOURCE_URI = "ui://plugin-market/market.html"
const pageScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll("</script", "<\\/script")
const html = (await readFile(new URL("./app.html", import.meta.url), "utf8")).replace("/* APP_SCRIPT */", () => pageScript)

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

const dataDir = process.env.PLUGIN_MARKET_DATA_DIR
  ? path.resolve(process.env.PLUGIN_MARKET_DATA_DIR)
  : path.join(homedir(), ".qoder-plugin-market")
const statePath = path.join(dataDir, "state.json")
const marketCacheDir = path.join(dataDir, "marketplaces")
const pluginRepoCacheDir = path.join(dataDir, "plugin-repos")

function resolveConfigDirs() {
  const env = process.env
  if (env.PLUGIN_MARKET_CONFIG_DIR) return { configDir: path.resolve(env.PLUGIN_MARKET_CONFIG_DIR), reason: "override" }
  if (env.QODER_CONFIG_DIR) return { configDir: path.resolve(env.QODER_CONFIG_DIR), reason: "QODER_CONFIG_DIR" }
  if (env.QODERCN_CONFIG_DIR) return { configDir: path.resolve(env.QODERCN_CONFIG_DIR), reason: "QODERCN_CONFIG_DIR" }
  if (env.QODERCN_CLI_HOME && env.QODERCN_CONFIG_DIR_NAME) {
    return { configDir: path.join(env.QODERCN_CLI_HOME, env.QODERCN_CONFIG_DIR_NAME), reason: "QODERCN_CLI_HOME" }
  }
  return { configDir: path.join(homedir(), ".qoder-cn"), reason: "default" }
}

function normPath(p) {
  return path.resolve(String(p)).replace(/\\/g, "/").replace(/\/+$/, "")
}
function isInside(child, parent) {
  const c = normPath(child).toLowerCase()
  const p = normPath(parent).toLowerCase()
  return c === p || c.startsWith(p + "/")
}
function resolveInside(base, rel) {
  const target = path.resolve(base, rel || ".")
  const nb = path.resolve(base)
  if (target !== nb && !isInside(target, nb)) throw new Error(`路径越界：${rel}`)
  return target
}
function sanitizeVersion(value) {
  const v = String(value ?? "").trim()
  return VERSION_RE.test(v) ? v : "0.0.0"
}
function validName(value) {
  return typeof value === "string" && NAME_RE.test(value) && !value.includes("..")
}

let gitProbePromise = null
function gitProbe() {
  if (!gitProbePromise) {
    gitProbePromise = run("git", ["--version"], 5000).then(r => (r.ok ? r.stdout.trim() : null))
  }
  return gitProbePromise
}
function run(cmd, args, timeout) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        message: error ? String(error.message || error) : "",
      })
    })
  })
}
function shortGitError(result) {
  const text = (result.stderr || result.stdout || result.message || "git 命令失败").trim()
  const tail = text.split(/\r?\n/).filter(Boolean).slice(-3).join(" / ")
  return tail.length > 400 ? tail.slice(0, 400) + "…" : tail
}

// ---- state ----
async function loadState() {
  try {
    const raw = await readFile(statePath, "utf8")
    const doc = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
    return {
      version: 1,
      sources: Array.isArray(doc.sources) ? doc.sources.filter(s => s && typeof s.id === "string") : [],
      managed: doc.managed && typeof doc.managed === "object" && !Array.isArray(doc.managed) ? doc.managed : {},
    }
  } catch {
    return { version: 1, sources: [], managed: {} }
  }
}
async function saveState(state) {
  await mkdir(dataDir, { recursive: true })
  const tmp = statePath + ".tmp-" + Date.now()
  await writeFile(tmp, JSON.stringify(state, null, 2))
  await rename(tmp, statePath)
}

let writeChain = Promise.resolve()
function withLock(fn) {
  const runTask = writeChain.then(fn, fn)
  writeChain = runTask.then(() => {}, () => {})
  return runTask
}

// ---- source helpers ----
function sourceIdOf(kind, location, subPath, ref) {
  return kind + "-" + createHash("sha1").update([kind, location, subPath || "", ref || ""].join("\u0000")).digest("hex").slice(0, 12)
}
function parseLocation(raw, explicitRef) {
  const input = String(raw || "").trim()
  if (!input) throw new Error("请输入市场源地址或本地目录")
  if (/^[A-Za-z]:[\\/]/.test(input) || input.startsWith("\\\\") || input.startsWith("//")) {
    return { kind: "local", location: path.resolve(input) }
  }
  if (existsSync(input)) {
    return { kind: "local", location: path.resolve(input) }
  }
  let loc = input
  let ref = explicitRef ? String(explicitRef).trim() : null
  const hashIdx = loc.indexOf("#")
  if (hashIdx > 0) {
    ref = ref || loc.slice(hashIdx + 1).trim() || null
    loc = loc.slice(0, hashIdx)
  }
  let url
  const shorthand = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:@([^\s#]+))?$/.exec(loc)
  if (shorthand) {
    ref = ref || (shorthand[2] ? shorthand[2].trim() : null)
    const repo = shorthand[1]
    url = "https://github.com/" + repo + (repo.endsWith(".git") ? "" : ".git")
  } else if (/^(https?|ssh|git|file):\/\/\S+$/.test(loc) || /^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:\S+$/.test(loc)) {
    if (loc.startsWith("-")) throw new Error("无效的仓库地址")
    url = loc
  } else {
    throw new Error("无法识别的市场源：既不是本地目录，也不是 Git 地址（支持 owner/repo、https、ssh、git@ 形式）")
  }
  if (ref && !REF_RE.test(ref)) throw new Error("分支 / 标签格式无效")
  return { kind: "git", location: url, ref }
}

async function marketRootOf(source) {
  if (source.kind === "local") return path.resolve(source.location)
  return path.join(marketCacheDir, source.id)
}

function normalizePluginSource(source, pluginRoot) {
  if (typeof source === "string") {
    let rel = source.trim()
    if (rel === "." || rel.startsWith("./")) {
      if (rel.includes("..")) return { kind: "unsupported", reason: "插件路径不能包含 .." }
      return { kind: "relative", relPath: rel }
    }
    if (rel.includes("/") || rel.includes("\\")) {
      return { kind: "unsupported", reason: "相对路径必须以 ./ 开头" }
    }
    const base = typeof pluginRoot === "string" && pluginRoot.trim() ? pluginRoot.trim().replace(/^\.\//, "").replace(/\/+$/, "") : "plugins"
    return { kind: "relative", relPath: "./" + base + "/" + rel }
  }
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const type = source.source
    if (type === "github") {
      if (typeof source.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.repo)) {
        return { kind: "unsupported", reason: "github 源缺少有效的 repo（owner/repo）" }
      }
      return { kind: "github", repo: source.repo, ref: source.ref || null, sha: source.sha || null }
    }
    if (type === "url") {
      if (typeof source.url !== "string" || !source.url.trim() || source.url.startsWith("-")) {
        return { kind: "unsupported", reason: "url 源缺少有效的 url" }
      }
      return { kind: "url", url: source.url.trim(), ref: source.ref || null, sha: source.sha || null }
    }
    if (type === "git-subdir") {
      if (typeof source.url !== "string" || !source.url.trim() || typeof source.path !== "string" || !source.path.trim() || source.path.includes("..")) {
        return { kind: "unsupported", reason: "git-subdir 源缺少有效的 url 或 path" }
      }
      return { kind: "git-subdir", url: source.url.trim(), path: source.path.trim(), ref: source.ref || null, sha: source.sha || null }
    }
    return { kind: "unsupported", reason: `暂不支持的插件源类型：${String(type ?? "(缺少 source.source)")}` }
  }
  return { kind: "unsupported", reason: "缺少 source 字段" }
}

async function readJsonMaybe(file) {
  try {
    let text = await readFile(file, "utf8")
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function readMarket(source) {
  const root0 = await marketRootOf(source)
  let root = root0
  if (source.subPath) root = resolveInside(root0, source.subPath)
  const manifestPath = path.join(root, ".claude-plugin", "marketplace.json")
  let raw
  try {
    raw = await readFile(manifestPath, "utf8")
  } catch {
    throw new Error("未找到 .claude-plugin/marketplace.json，不是有效的市场目录")
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  let doc
  try {
    doc = JSON.parse(raw)
  } catch (error) {
    throw new Error(`marketplace.json 解析失败：${error.message}`)
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.plugins)) {
    throw new Error("marketplace.json 缺少 plugins 数组")
  }
  const marketName = validName(doc.name) ? doc.name : null
  const displayName = typeof doc.displayName === "string" && doc.displayName.trim() ? doc.displayName.trim() : marketName
  const description = [doc.description, doc.metadata?.description].find(v => typeof v === "string" && v.trim()) || null
  const pluginRoot = doc.metadata?.pluginRoot
  const plugins = []
  let warnings = 0
  for (const entry of doc.plugins.slice(0, 2000)) {
    if (!entry || typeof entry !== "object" || !validName(entry.name)) {
      warnings += 1
      continue
    }
    const src = normalizePluginSource(entry.source, pluginRoot)
    const author = typeof entry.author === "string" ? entry.author : (entry.author && typeof entry.author.name === "string" ? entry.author.name : null)
    plugins.push({
      name: entry.name,
      displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : entry.name,
      description: typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : null,
      entryVersion: typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : null,
      author,
      homepage: typeof entry.homepage === "string" ? entry.homepage : null,
      category: typeof entry.category === "string" && entry.category.trim() ? entry.category.trim() : null,
      tags: Array.isArray(entry.tags) ? entry.tags.filter(t => typeof t === "string" && t.trim()).slice(0, 10) : [],
      keywords: Array.isArray(entry.keywords) ? entry.keywords.filter(t => typeof t === "string" && t.trim()).slice(0, 10) : [],
      sourceKind: src.kind,
      src,
      installable: src.kind !== "unsupported",
      blockedReason: src.kind === "unsupported" ? src.reason : null,
    })
  }
  return { root, doc, marketName, displayName, description, plugins, warnings }
}

async function readPluginManifests(dir) {
  return {
    qoder: await readJsonMaybe(path.join(dir, ".qoder-plugin", "plugin.json")),
    claude: await readJsonMaybe(path.join(dir, ".claude-plugin", "plugin.json")),
  }
}

async function subtreeVersions(gitDir, subPath, nameToRel) {
  const out = new Map()
  const names = [...nameToRel.keys()].slice(0, 200)
  if (!names.length) return out
  const repoPaths = []
  for (const name of names) {
    let rel = path.posix.normalize(String(nameToRel.get(name)).replace(/\\/g, "/")).replace(/^\.\//, "")
    if (rel === ".") rel = ""
    const repoPath = [subPath, rel].filter(Boolean).join("/")
    repoPaths.push(repoPath || ".")
  }
  const result = await run("git", ["-C", gitDir, "ls-tree", "HEAD", "--", ...repoPaths], 15000)
  if (!result.ok) return out
  const byPath = new Map()
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\d+\s+\w+\s+([0-9a-f]+)\t(.+)$/.exec(line)
    if (match) byPath.set(match[2].replace(/\\/g, "/").replace(/^\.\//, ""), match[1])
  }
  for (const name of names) {
    let rel = path.posix.normalize(String(nameToRel.get(name)).replace(/\\/g, "/")).replace(/^\.\//, "")
    if (rel === ".") rel = ""
    const repoPath = [subPath, rel].filter(Boolean).join("/") || "."
    const sha = byPath.get(repoPath) || (repoPath === "." ? byPath.get("") : null)
    if (sha) out.set(name, sha.slice(0, 12))
  }
  return out
}

// ---- registration / settings ----
function parseLooseJson(text) {
  let out = ""
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      let j = i + 1
      while (j < n) {
        if (text[j] === "\\") { j += 2; continue }
        if (text[j] === '"') { j += 1; break }
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  out = out.replace(/,\s*([}\]])/g, "$1")
  return JSON.parse(out)
}

async function readRegistrationDoc(configDir) {
  const file = path.join(configDir, "plugins", "installed_plugins_v2.json")
  if (!existsSync(file)) return { file, exists: false, doc: { version: 2, plugins: {} } }
  let doc
  try {
    const raw = await readFile(file, "utf8")
    doc = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
  } catch {
    throw new Error("installed_plugins_v2.json 无法解析，为避免破坏现有配置已中止操作")
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("installed_plugins_v2.json 结构异常，已中止操作")
  }
  if (!doc.plugins || typeof doc.plugins !== "object" || Array.isArray(doc.plugins)) doc.plugins = {}
  return { file, exists: true, doc }
}

async function writeRegistrationDoc(file, doc) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(doc, null, 2) + "\n")
}

async function readSettingsDoc(configDir) {
  const file = path.join(configDir, "settings.json")
  if (!existsSync(file)) return { file, exists: false, doc: {}, parseError: null }
  try {
    const raw = await readFile(file, "utf8")
    const doc = parseLooseJson(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not an object")
    return { file, exists: true, doc, parseError: null }
  } catch (error) {
    return { file, exists: true, doc: null, parseError: error.message }
  }
}

async function setPluginEnabled(configDir, id, enabled) {
  const settings = await readSettingsDoc(configDir)
  if (settings.parseError) {
    return { warning: "settings.json 无法解析，已跳过自动启用 / 停用，请在扩展视图中手动操作" }
  }
  const doc = settings.doc
  if (!doc.enabledPlugins || typeof doc.enabledPlugins !== "object" || Array.isArray(doc.enabledPlugins)) {
    doc.enabledPlugins = {}
  }
  if (enabled) doc.enabledPlugins[id] = true
  else delete doc.enabledPlugins[id]
  await writeFile(settings.file, JSON.stringify(doc, null, 2) + "\n")
  return { warning: null }
}

// ---- capabilities ----
function parseFrontmatter(text) {
  if (!text.startsWith("---")) return {}
  const end = text.indexOf("\n---", 3)
  if (end === -1) return {}
  const meta = {}
  let blockKey = null
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    if (blockKey) {
      if (/^\s+\S/.test(line)) {
        meta[blockKey] += (meta[blockKey] ? " " : "") + line.trim()
        continue
      }
      blockKey = null
    }
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if (value === "|" || value === ">") {
      blockKey = match[1]
      meta[blockKey] = ""
      continue
    }
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    if (value) meta[match[1]] = value
  }
  for (const [key, value] of Object.entries(meta)) {
    if (value === "") delete meta[key]
  }
  return meta
}

async function scanCapabilities(installPath) {
  const caps = { agents: [], skills: [], commands: [], connectors: [] }
  const readText = file => readFile(file, "utf8").catch(() => null)
  const listDir = dir => readdir(dir, { withFileTypes: true }).catch(() => null)

  const agentsDir = await listDir(path.join(installPath, "agents"))
  for (const entry of agentsDir || []) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue
    const raw = await readText(path.join(installPath, "agents", entry.name))
    const meta = raw ? parseFrontmatter(raw) : {}
    caps.agents.push({ name: meta.name || entry.name.replace(/\.md$/, ""), description: meta.description || null })
  }

  const skillsDir = await listDir(path.join(installPath, "skills"))
  for (const entry of skillsDir || []) {
    if (!entry.isDirectory()) continue
    const raw = await readText(path.join(installPath, "skills", entry.name, "SKILL.md"))
    if (!raw) continue
    const meta = parseFrontmatter(raw)
    caps.skills.push({ name: meta.name || entry.name, description: meta.description || null })
  }

  const commandsDir = await listDir(path.join(installPath, "commands"))
  for (const entry of commandsDir || []) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue
    const raw = await readText(path.join(installPath, "commands", entry.name))
    const meta = raw ? parseFrontmatter(raw) : {}
    caps.commands.push({ name: meta.name || entry.name.replace(/\.md$/, ""), description: meta.description || null })
  }

  const mcpRaw = await readText(path.join(installPath, ".mcp.json"))
  if (mcpRaw) {
    try {
      const doc = JSON.parse(mcpRaw)
      for (const [name, cfg] of Object.entries(doc.mcpServers || {})) {
        const kind = cfg && typeof cfg === "object" ? (cfg.url ? "http" : cfg.command ? "stdio" : "other") : "other"
        const description = cfg && typeof cfg === "object" && typeof cfg.description === "string" ? cfg.description : null
        caps.connectors.push({ name, kind, description })
      }
    } catch {}
  }

  caps.agents.sort((a, b) => a.name.localeCompare(b.name))
  caps.skills.sort((a, b) => a.name.localeCompare(b.name))
  caps.commands.sort((a, b) => a.name.localeCompare(b.name))
  caps.connectors.sort((a, b) => a.name.localeCompare(b.name))
  return caps
}

const ICON_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
}

async function readPluginIcon(installPath) {
  for (const rel of [".qoder-plugin/plugin.json", ".claude-plugin/plugin.json"]) {
    const raw = await readFile(path.join(installPath, rel), "utf8").catch(() => null)
    if (!raw) continue
    let doc
    try { doc = JSON.parse(raw) } catch { continue }
    const icon = typeof doc.icon === "string" ? doc.icon.trim() : ""
    if (!icon) continue
    if (/^data:image\//i.test(icon)) return icon
    if (/^https?:\/\//i.test(icon)) return icon
    const file = path.resolve(installPath, icon)
    const relPath = path.relative(installPath, file)
    if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) continue
    const mime = ICON_MIME[path.extname(file).toLowerCase()]
    if (!mime) continue
    const buf = await readFile(file).catch(() => null)
    if (!buf || buf.length > 512 * 1024) continue
    return `data:${mime};base64,${buf.toString("base64")}`
  }
  return null
}

// ---- snapshot ----
async function buildSnapshot() {
  const state = await loadState()
  const gitVersion = await gitProbe()
  const config = resolveConfigDirs()
  const configDirOk = existsSync(config.configDir)
  let registrationDoc = { plugins: {} }
  let registrationError = null
  try {
    registrationDoc = (await readRegistrationDoc(config.configDir)).doc
  } catch (error) {
    registrationError = error.message
  }
  const settings = await readSettingsDoc(config.configDir)

  const installedVersionOf = name => {
    const rec = state.managed[name]
    if (!rec) return null
    const entries = registrationDoc.plugins[name + "@local"]
    const registered = Array.isArray(entries) && entries.some(e => e && typeof e === "object")
    const dirOk = typeof rec.installPath === "string" && existsSync(rec.installPath)
    return registered && dirOk ? rec.version : null
  }

  const sources = []
  const plugins = []
  for (const source of state.sources) {
    const item = {
      id: source.id,
      kind: source.kind,
      location: source.location,
      ref: source.ref || null,
      subPath: source.subPath || null,
      addedAt: source.addedAt || null,
      lastRefreshed: source.lastRefreshed || null,
      lastError: source.lastError || null,
      marketName: source.marketName || null,
      displayName: source.displayName || source.marketName || source.location,
      description: null,
      pluginCount: 0,
      warnings: 0,
      status: "ok",
      error: null,
    }
    try {
      const market = await readMarket(source)
      item.marketName = market.marketName
      item.displayName = market.displayName || source.location
      item.description = market.description
      item.warnings = market.warnings
      item.pluginCount = market.plugins.length

      const relMap = new Map()
      for (const plugin of market.plugins) {
        if (plugin.sourceKind !== "relative") continue
        try {
          const dir = resolveInside(market.root, plugin.src.relPath)
          const dirOk = existsSync(dir)
          plugin.dir = dir
          plugin.dirExists = dirOk
          if (dirOk) {
            const manifests = await readPluginManifests(dir)
            plugin.qoderManifest = manifests.qoder
            plugin.claudeManifest = manifests.claude
            if (manifests.qoder && validName(manifests.qoder.name)) plugin.manifestName = manifests.qoder.name
            const manifestVersion = manifests.qoder?.version || manifests.claude?.version
            if (typeof manifestVersion === "string" && manifestVersion.trim()) plugin.manifestVersion = manifestVersion.trim()
            const manifestDescription = manifests.qoder?.description || manifests.claude?.description
            if (!plugin.description && typeof manifestDescription === "string" && manifestDescription.trim()) plugin.description = manifestDescription.trim()
            relMap.set(plugin.name, plugin.src.relPath)
          } else {
            plugin.installable = false
            plugin.blockedReason = "插件目录不存在，请刷新市场源"
          }
        } catch (error) {
          plugin.installable = false
          plugin.blockedReason = error.message
        }
      }
      let commitVersions = new Map()
      if (source.kind === "git" && relMap.size) {
        try {
          commitVersions = await subtreeVersions(await marketRootOf(source), source.subPath || "", relMap)
        } catch {
          commitVersions = new Map()
        }
      }
      for (const plugin of market.plugins) {
        const fallbackCommit = commitVersions.get(plugin.name) || null
        plugins.push({
          key: source.id + "::" + plugin.name,
          sourceId: source.id,
          marketName: item.marketName,
          marketDisplay: item.displayName,
          name: plugin.name,
          displayName: plugin.qoderManifest && typeof plugin.qoderManifest.displayName === "string" ? plugin.qoderManifest.displayName : plugin.displayName,
          description: plugin.description,
          version: plugin.manifestVersion || plugin.entryVersion || fallbackCommit || null,
          author: plugin.author,
          homepage: plugin.homepage,
          category: plugin.category,
          tags: [...new Set([...plugin.tags, ...plugin.keywords])].slice(0, 10),
          sourceKind: plugin.sourceKind,
          installable: plugin.installable,
          blockedReason: plugin.blockedReason || null,
          installedVersion: installedVersionOf(plugin.manifestName || plugin.name),
          installedFrom: (state.managed[plugin.manifestName || plugin.name]?.sourceId === source.id) ? "this" : (state.managed[plugin.manifestName || plugin.name] ? "other" : null),
        })
      }
    } catch (error) {
      item.status = "error"
      item.error = error.message
    }
    sources.push(item)
  }

  const installed = []
  for (const [name, rec] of Object.entries(state.managed)) {
    if (!rec || typeof rec !== "object") continue
    const entries = registrationDoc.plugins[name + "@local"]
    const registered = Array.isArray(entries) && entries.some(e => e && typeof e === "object")
    const dirOk = typeof rec.installPath === "string" && existsSync(rec.installPath)
    const status = registered && dirOk ? "ok" : registered ? "missing-files" : dirOk ? "missing-registration" : "missing"
    const source = state.sources.find(item => item.id === rec.sourceId)
    const capabilities = status === "ok" && typeof rec.installPath === "string" ? await scanCapabilities(rec.installPath) : null
    const icon = status === "ok" && typeof rec.installPath === "string" ? await readPluginIcon(rec.installPath) : null
    installed.push({
      name,
      version: rec.version || null,
      enabled: Boolean(settings.doc?.enabledPlugins?.[name + "@local"]),
      status,
      installedAt: rec.installedAt || null,
      installPath: rec.installPath || null,
      sourceId: rec.sourceId || null,
      marketName: source?.marketName || null,
      icon,
      capabilities,
    })
  }
  installed.sort((a, b) => a.name.localeCompare(b.name))

  return {
    sources,
    plugins,
    installed,
    environment: {
      gitVersion,
      configDir: config.configDir,
      configDirExists: configDirOk,
      configReason: config.reason,
      dataDir,
      settingsParseError: settings.parseError,
      registrationError,
    },
  }
}

function summarize(snapshot) {
  const bad = snapshot.sources.filter(source => source.status === "error").length
  return `QoderKit：${snapshot.sources.length} 个市场源${bad ? `（${bad} 个异常）` : ""}，${snapshot.plugins.length} 个插件，${snapshot.installed.length} 个已安装。`
}
function snapshotResult(snapshot, text) {
  return { content: [{ type: "text", text: text || summarize(snapshot) }], structuredContent: snapshot }
}
function errorResult(message) {
  return { isError: true, content: [{ type: "text", text: message }] }
}

// ---- git operations ----
async function cloneMarket(source) {
  const git = await gitProbe()
  if (!git) throw new Error("未检测到 Git。请安装 Git，或改用本地目录作为市场源")
  const dir = path.join(marketCacheDir, source.id)
  await rm(dir, { recursive: true, force: true })
  await mkdir(path.dirname(dir), { recursive: true })
  const args = ["clone", "--depth", "1"]
  if (source.ref) args.push("--branch", source.ref)
  args.push("--single-branch", source.location, dir)
  const result = await run("git", args, 180000)
  if (!result.ok) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw new Error(`克隆失败：${shortGitError(result)}`)
  }
}
async function updateMarket(source) {
  const git = await gitProbe()
  if (!git) throw new Error("未检测到 Git")
  const dir = path.join(marketCacheDir, source.id)
  if (!existsSync(path.join(dir, ".git"))) {
    await cloneMarket(source)
    return
  }
  const fetchArgs = ["-C", dir, "fetch", "--depth", "1", "origin"]
  if (source.ref) fetchArgs.push(source.ref)
  const fetched = await run("git", fetchArgs, 120000)
  if (!fetched.ok) throw new Error(`拉取失败：${shortGitError(fetched)}`)
  const reset = await run("git", ["-C", dir, "reset", "--hard", "FETCH_HEAD"], 30000)
  if (!reset.ok) throw new Error(`更新工作区失败：${shortGitError(reset)}`)
}

async function materializePluginDir(source, market, plugin) {
  const src = plugin.src
  if (src.kind === "relative") {
    return resolveInside(market.root, src.relPath)
  }
  const url = src.kind === "github" ? "https://github.com/" + src.repo + (src.repo.endsWith(".git") ? "" : ".git") : src.url
  if (url.startsWith("-")) throw new Error("无效的仓库地址")
  const key = createHash("sha1").update([source.id, plugin.name, url, src.path || ""].join("|")).digest("hex").slice(0, 12)
  const dir = path.join(pluginRepoCacheDir, key)
  await rm(dir, { recursive: true, force: true })
  await mkdir(path.dirname(dir), { recursive: true })
  if (src.sha) {
    const sha = String(src.sha).trim()
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error("插件源 sha 必须是完整的 40 位提交哈希")
    await mkdir(dir, { recursive: true })
    let result = await run("git", ["-C", dir, "init", "-q"], 15000)
    if (result.ok) result = await run("git", ["-C", dir, "remote", "add", "origin", url], 15000)
    if (result.ok) result = await run("git", ["-C", dir, "fetch", "--depth", "1", "origin", sha], 180000)
    if (result.ok) result = await run("git", ["-C", dir, "checkout", "-q", "--detach", "FETCH_HEAD"], 30000)
    if (!result.ok) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw new Error(`拉取插件仓库失败：${shortGitError(result)}`)
    }
  } else {
    const args = ["clone", "--depth", "1"]
    if (src.ref) args.push("--branch", src.ref)
    args.push("--single-branch", url, dir)
    const result = await run("git", args, 180000)
    if (!result.ok) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw new Error(`克隆插件仓库失败：${shortGitError(result)}`)
    }
  }
  if (src.kind === "git-subdir") {
    return resolveInside(dir, src.path)
  }
  return dir
}

async function deriveCommitVersion(source, market, plugin, pluginDir) {
  try {
    if (plugin.src.kind === "relative" && source.kind === "git") {
      let rel = path.posix.normalize(plugin.src.relPath.replace(/\\/g, "/")).replace(/^\.\//, "")
      if (rel === ".") rel = ""
      const repoPath = [source.subPath, rel].filter(Boolean).join("/") || "."
      const result = await run("git", ["-C", await marketRootOf(source), "rev-parse", "HEAD:" + repoPath], 15000)
      if (result.ok && /^[0-9a-f]{40}$/i.test(result.stdout.trim())) return result.stdout.trim().slice(0, 12)
      return null
    }
    if (plugin.src.kind !== "relative") {
      const result = await run("git", ["-C", pluginDir, "rev-parse", "HEAD"], 15000)
      if (result.ok && /^[0-9a-f]{40}$/i.test(result.stdout.trim())) return result.stdout.trim().slice(0, 12)
    }
  } catch {
    return null
  }
  return null
}

// ---- actions ----
async function addSource(args) {
  const state = await loadState()
  const parsed = parseLocation(args?.location, args?.ref)
  let subPath = null
  if (args?.subPath && String(args.subPath).trim()) {
    subPath = String(args.subPath).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
    if (path.isAbsolute(subPath) || /^[A-Za-z]:/.test(subPath) || subPath.split("/").includes("..")) {
      throw new Error("市场子目录必须是相对路径，且不能包含 ..")
    }
  }
  if (parsed.kind === "local") {
    const info = await stat(parsed.location).catch(() => null)
    if (!info || !info.isDirectory()) throw new Error("本地目录不存在： " + parsed.location)
  } else {
    const git = await gitProbe()
    if (!git) throw new Error("未检测到 Git。请安装 Git （git --version），或改用本地目录作为市场源")
  }
  const id = sourceIdOf(parsed.kind, parsed.location, subPath, parsed.ref)
  if (state.sources.some(source => source.id === id)) throw new Error("该市场源已存在，请直接刷新")
  const source = {
    id,
    kind: parsed.kind,
    location: parsed.location,
    ref: parsed.ref || null,
    subPath,
    addedAt: new Date().toISOString(),
    lastRefreshed: null,
    lastError: null,
    marketName: null,
    displayName: null,
  }
  if (source.kind === "git") {
    await cloneMarket(source)
  }
  let market
  try {
    market = await readMarket(source)
  } catch (error) {
    if (source.kind === "git") await rm(path.join(marketCacheDir, id), { recursive: true, force: true }).catch(() => {})
    throw error
  }
  const clash = state.sources.find(other => other.id !== id && other.marketName && market.marketName && other.marketName === market.marketName)
  if (clash) {
    if (source.kind === "git") await rm(path.join(marketCacheDir, id), { recursive: true, force: true }).catch(() => {})
    throw new Error(`已存在同名市场「${market.marketName}」（${clash.location}），请先移除旧市场源`)
  }
  source.marketName = market.marketName
  source.displayName = market.displayName || market.marketName || source.location
  source.lastRefreshed = new Date().toISOString()
  state.sources.push(source)
  await saveState(state)
  return { message: `已添加市场源：${source.displayName}（${market.plugins.length} 个插件）` }
}

async function removeSource(args) {
  const state = await loadState()
  const id = String(args?.sourceId || "")
  const index = state.sources.findIndex(source => source.id === id)
  if (index === -1) throw new Error("市场源不存在，请刷新后重试")
  const [removed] = state.sources.splice(index, 1)
  await saveState(state)
  if (removed.kind === "git") {
    await rm(path.join(marketCacheDir, removed.id), { recursive: true, force: true }).catch(() => {})
  }
  return { message: `已移除市场源：${removed.displayName || removed.location}（已安装的插件保留）` }
}

async function refreshSources(args) {
  const state = await loadState()
  const targets = args?.sourceId ? state.sources.filter(source => source.id === args.sourceId) : state.sources
  if (!targets.length) throw new Error("没有可刷新的市场源")
  const failures = []
  for (const source of targets) {
    try {
      if (source.kind === "git") await updateMarket(source)
      const market = await readMarket(source)
      source.marketName = market.marketName
      source.displayName = market.displayName || market.marketName || source.location
      source.lastRefreshed = new Date().toISOString()
      source.lastError = null
    } catch (error) {
      source.lastError = error.message
      failures.push(`${source.displayName || source.location}：${error.message}`)
    }
  }
  await saveState(state)
  if (failures.length === targets.length) throw new Error("刷新失败：" + failures.join("；"))
  return { message: failures.length ? `部分市场源刷新失败：${failures.join("；")}` : `已刷新 ${targets.length} 个市场源` }
}

function configDirGuard() {
  const config = resolveConfigDirs()
  if (!existsSync(config.configDir)) {
    throw new Error(`未找到 Qoder 配置目录（${config.configDir}）。请确认在 Qoder 中运行，或设置 QODER_CONFIG_DIR`)
  }
  return config.configDir
}

function collectRegistrationEntries(doc, name, configDir) {
  const id = name + "@local"
  const entries = Array.isArray(doc.plugins[id]) ? doc.plugins[id] : []
  const cacheRoot = path.join(configDir, "plugins", "cache", "local", name)
  const foreign = entries.filter(entry => !(entry && typeof entry === "object" && typeof entry.installPath === "string" && isInside(entry.installPath, cacheRoot)))
  return { id, entries, foreign, cacheRoot }
}

async function installPlugin(args) {
  const sourceId = String(args?.sourceId || "")
  const pluginName = String(args?.pluginName || "")
  if (!validName(pluginName)) throw new Error("插件名称无效")
  const state = await loadState()
  const source = state.sources.find(item => item.id === sourceId)
  if (!source) throw new Error("市场源不存在，请刷新后重试")
  const market = await readMarket(source)
  const entry = market.plugins.find(plugin => plugin.name === pluginName)
  if (!entry) throw new Error(`市场清单中未找到插件 ${pluginName}，请刷新市场源`)
  if (!entry.installable) throw new Error(entry.blockedReason || "该插件暂不支持安装")

  const srcDir = await materializePluginDir(source, market, entry)
  const srcStat = await stat(srcDir).catch(() => null)
  if (!srcStat || !srcStat.isDirectory()) throw new Error("插件目录不存在：" + srcDir)
  const manifests = await readPluginManifests(srcDir)
  const qoderManifest = manifests.qoder && typeof manifests.qoder === "object" ? manifests.qoder : null
  const claudeManifest = manifests.claude && typeof manifests.claude === "object" ? manifests.claude : null
  const name = qoderManifest && validName(qoderManifest.name) ? qoderManifest.name : entry.name
  if (!validName(name)) throw new Error("插件清单中的 name 无效")
  let version = [qoderManifest?.version, claudeManifest?.version, entry.entryVersion].find(v => typeof v === "string" && VERSION_RE.test(v.trim()))
  version = version ? version.trim() : (await deriveCommitVersion(source, market, entry, srcDir)) || "0.0.0"

  const configDir = configDirGuard()
  const { id, entries, foreign, cacheRoot } = collectRegistrationEntries(
    (await readRegistrationDoc(configDir)).doc,
    name,
    configDir,
  )
  if (foreign.length) {
    throw new Error("检测到同名插件的其他安装记录（非本市场管理），请先在扩展视图中处理")
  }

  const dst = path.join(cacheRoot, version)
  await rm(dst, { recursive: true, force: true })
  await mkdir(path.dirname(dst), { recursive: true })
  await cp(srcDir, dst, { recursive: true, filter: file => path.basename(file) !== ".git" })
  const hasQoderManifest = existsSync(path.join(dst, ".qoder-plugin", "plugin.json"))
  if (hasQoderManifest) {
    const installedManifestPath = path.join(dst, ".qoder-plugin", "plugin.json")
    const installedManifest = await readJsonMaybe(installedManifestPath)
    if (installedManifest && typeof installedManifest === "object") {
      let changed = false
      if (!validName(installedManifest.name) || installedManifest.name !== name) {
        installedManifest.name = name
        changed = true
      }
      if (!installedManifest.version) {
        installedManifest.version = version
        changed = true
      }
      if (changed) await writeFile(installedManifestPath, JSON.stringify(installedManifest, null, 2) + "\n")
    }
  } else {
    const author = claudeManifest?.author ?? entry.author ?? { name: "unknown" }
    const synthesized = {
      name,
      version,
      description: (claudeManifest?.description || entry.description || "").trim() || `${name}（来自插件市场）`,
      author: typeof author === "string" ? { name: author } : author,
      keywords: [...new Set([...(claudeManifest?.keywords || []), ...entry.keywords].filter(word => typeof word === "string"))].slice(0, 8),
    }
    await mkdir(path.join(dst, ".qoder-plugin"), { recursive: true })
    await writeFile(path.join(dst, ".qoder-plugin", "plugin.json"), JSON.stringify(synthesized, null, 2) + "\n")
  }

  const registration = await readRegistrationDoc(configDir)
  const keep = entries.filter(entry => !(entry && typeof entry === "object" && (entry.scope === "user" || (typeof entry.installPath === "string" && isInside(entry.installPath, cacheRoot)))))
  registration.doc.plugins[id] = [...keep, { scope: "user", installPath: normPath(dst), version }]
  await writeRegistrationDoc(registration.file, registration.doc)

  let warning = null
  try {
    const enableResult = await setPluginEnabled(configDir, id, true)
    warning = enableResult.warning
  } catch (error) {
    warning = `启用插件失败：${error.message}`
  }

  const previous = state.managed[name]
  if (previous && typeof previous.installPath === "string" && path.resolve(previous.installPath) !== path.resolve(dst) && isInside(previous.installPath, cacheRoot)) {
    await rm(previous.installPath, { recursive: true, force: true }).catch(() => {})
  }
  state.managed[name] = { version, sourceId, installPath: normPath(dst), installedAt: new Date().toISOString() }
  await saveState(state)

  const parts = [`已安装插件 ${name} v${version}。`]
  if (warning) parts.push(warning)
  parts.push("如插件未出现在扩展列表中，请在扩展视图中重新加载或重启 Qoder。")
  return { message: parts.join("") }
}

async function uninstallPlugin(args) {
  const name = String(args?.pluginName || "")
  if (!validName(name)) throw new Error("插件名称无效")
  const state = await loadState()
  const configDir = configDirGuard()
  const registration = await readRegistrationDoc(configDir)
  const { id, entries, foreign, cacheRoot } = collectRegistrationEntries(registration.doc, name, configDir)
  const managed = state.managed[name] || null
  const removable = entries.filter(entry => entry && typeof entry === "object" && (entry.scope === "user" || (typeof entry.installPath === "string" && isInside(entry.installPath, cacheRoot))))
  if (!managed && removable.length === 0) throw new Error("未找到该插件的安装记录")
  if (foreign.length && !managed) throw new Error("该插件由其他方式安装，请在扩展视图中卸载")

  const keep = entries.filter(entry => !removable.includes(entry))
  if (keep.length) registration.doc.plugins[id] = keep
  else delete registration.doc.plugins[id]
  await writeRegistrationDoc(registration.file, registration.doc)

  let warning = null
  try {
    const enableResult = await setPluginEnabled(configDir, id, false)
    warning = enableResult.warning
  } catch (error) {
    warning = `停用插件失败：${error.message}`
  }

  await rm(cacheRoot, { recursive: true, force: true }).catch(() => {})
  delete state.managed[name]
  await saveState(state)
  const parts = [`已卸载插件 ${name}。`]
  if (warning) parts.push(warning)
  parts.push("重新加载扩展视图或重启 Qoder 后生效。")
  return { message: parts.join("") }
}

async function setEnabledPlugin(args) {
  const name = String(args?.pluginName || "")
  if (!validName(name)) throw new Error("插件名称无效")
  if (typeof args?.enabled !== "boolean") throw new Error("enabled 必须是布尔值")
  const configDir = configDirGuard()
  const { id, entries } = collectRegistrationEntries((await readRegistrationDoc(configDir)).doc, name, configDir)
  const registered = entries.some(entry => entry && typeof entry === "object")
  const state = await loadState()
  if (!registered && !state.managed[name]) throw new Error("未找到该插件的安装记录")
  const enableResult = await setPluginEnabled(configDir, id, args.enabled)
  if (enableResult.warning) throw new Error(enableResult.warning)
  const parts = [args.enabled ? `已启用插件 ${name}。` : `已禁用插件 ${name}。`]
  parts.push("如未生效，请在扩展视图中重新加载或重启 Qoder。")
  return { message: parts.join("") }
}

// ---- MCP plumbing ----
const emptySchema = { type: "object", properties: {}, additionalProperties: false }
const tools = [
  {
    name: "open_plugin_market",
    title: "QoderKit",
    description: "打开 QoderKit 插件市场侧边栏应用：从 Git 仓库或本地目录拉取市场清单（兼容 Claude Code 市场规范），浏览、安装和管理第三方插件。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: RESOURCE_URI }, "qoder/ui": { entrypoints: [{ type: "global" }] } },
  },
  {
    name: "market_list",
    title: "查看插件市场",
    description: "读取插件市场当前快照：已添加的市场源、市场中的插件、已安装插件及环境信息（只读）。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
  },
  {
    name: "market_add_source",
    title: "添加市场源",
    description: "添加市场源：Git 仓库（owner/repo、https、ssh，可带 #分支）或本地目录，要求包含 .claude-plugin/marketplace.json。",
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", description: "Git 地址或本地目录路径" },
        ref: { type: "string", description: "分支或标签（可选，适用于 Git 源）" },
        subPath: { type: "string", description: "市场在仓库中的子目录（可选）" },
      },
      required: ["location"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "market_remove_source",
    title: "移除市场源",
    description: "移除一个市场源并清理其克隆缓存；已安装的插件保留。",
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string" } },
      required: ["sourceId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "market_refresh",
    title: "刷新市场源",
    description: "拉取 Git 市场源的最新清单并重新扫描本地市场源；不传 sourceId 时刷新全部。",
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "plugin_install",
    title: "安装插件",
    description: "从市场源安装插件到 Qoder 本地插件缓存并启用（写入 Qoder 插件注册表）。",
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string" },
        pluginName: { type: "string" },
      },
      required: ["sourceId", "pluginName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "plugin_uninstall",
    title: "卸载插件",
    description: "卸载由本市场安装的插件：移除注册、停用并删除插件文件。",
    inputSchema: {
      type: "object",
      properties: { pluginName: { type: "string" } },
      required: ["pluginName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "plugin_set_enabled",
    title: "启用 / 禁用插件",
    description: "启用或停用已安装的插件（更新 Qoder 的 enabledPlugins 设置）。",
    inputSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["pluginName", "enabled"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
]

let offersApps = false
const reply = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

async function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } })
    return
  }
  if (request.id === undefined) return
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } })
    return
  }
  const { id, method, params = {} } = request
  const fail = (code, message) => reply({ id, error: { code, message } })
  if (!params || typeof params !== "object" || Array.isArray(params)) return fail(-32602, "Parameters must be an object")
  try {
    switch (method) {
      case "initialize": {
        const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
        offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app")
        return reply({ id, result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "mskit-mcp-qoderkit", version: "0.1.0" },
        } })
      }
      case "ping":
        return reply({ id, result: {} })
      case "tools/list":
        return reply({ id, result: { tools: offersApps ? tools : tools.filter(tool => !tool._meta?.["qoder/ui"]) } })
      case "resources/list":
        return reply({ id, result: { resources: [{ uri: RESOURCE_URI, name: "QoderKit", mimeType: "text/html;profile=mcp-app" }] } })
      case "resources/read": {
        if (params.uri !== RESOURCE_URI) return fail(-32602, "Resource not found")
        return reply({ id, result: { contents: [{ uri: params.uri, mimeType: "text/html;profile=mcp-app", text: html,
          _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } },
        }] } })
      }
      case "tools/call": {
        const args = params.arguments ?? {}
        if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
        const name = params.name
        if (name === "open_plugin_market" || name === "market_list") {
          const snapshot = await buildSnapshot()
          return reply({ id, result: snapshotResult(snapshot) })
        }
        const entrypointGate = ["market_add_source", "market_remove_source", "market_refresh", "plugin_install", "plugin_uninstall", "plugin_set_enabled"]
        if (!entrypointGate.includes(name)) return reply({ id, result: errorResult("未知工具") })
        if (!offersApps) return reply({ id, result: errorResult("该操作仅支持在插件市场页面中执行") })
        try {
          const outcome = await withLock(async () => {
            if (name === "market_add_source") return addSource(args)
            if (name === "market_remove_source") return removeSource(args)
            if (name === "market_refresh") return refreshSources(args)
            if (name === "plugin_install") return installPlugin(args)
            if (name === "plugin_set_enabled") return setEnabledPlugin(args)
            return uninstallPlugin(args)
          })
          const snapshot = await buildSnapshot()
          return reply({ id, result: snapshotResult(snapshot, outcome.message + " " + summarize(snapshot)) })
        } catch (error) {
          return reply({ id, result: errorResult(String(error?.message || error)) })
        }
      }
      default:
        return fail(-32601, "Method not supported")
    }
  } catch (error) {
    return fail(-32603, String(error?.message || error))
  }
}

const maxLineBytes = 64 * 1024 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    if (line.length > maxLineBytes) {
      process.stderr.write("Request exceeds the server budget\n")
      process.exit(1)
    }
    const text = line.toString("utf8").trim()
    if (!text) continue
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } })
      continue
    }
    handle(parsed).catch(error => reply({ id: parsed?.id ?? null, error: { code: -32603, message: String(error?.message || error) } }))
  }
  if (buffer.length > maxLineBytes) {
    process.stderr.write("Request exceeds the server budget\n")
    process.exit(1)
  }
})
