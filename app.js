// 页面与宿主通信边界：仅接受父容器消息；初始化后按宿主能力启用操作。
const els = {
  status: document.querySelector("#status"),
  search: document.querySelector("#search"),
  refreshAll: document.querySelector("#refreshAll"),
  listView: document.querySelector("#listView"),
  detailView: document.querySelector("#detailView"),
  viewAll: document.querySelector("#view-all"),
  viewInstalled: document.querySelector("#view-installed"),
  countInstalled: document.querySelector("#countInstalled"),
  addBtn: document.querySelector("#addBtn"),
  addMenu: document.querySelector("#addMenu"),
  modal: document.querySelector("#modal"),
}

const pending = new Map()
let sequence = 0
let ready = false
let closed = false
let context = {}
let snapshot = null
let view = "all"
let detail = null
let modal = null
let addMenuOpen = false
let query = ""
const busy = new Set()
const confirmUntil = new Map()
let confirmTimer = null

const plusIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
const checkIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'
const warnIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 7v6.5"/><path d="M12 17v.01"/></svg>'
const refreshIcon = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>'

const send = message => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*")

function request(method, params, timeoutMs = 60000) {
  if (closed || pending.size >= 8) return Promise.reject(new Error("页面不可用，请重新打开 MsKit"))
  const id = `market-${++sequence}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error("操作结果未确认，请刷新后查看状态"))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try {
      send({ id, method, params })
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      reject(new Error("无法连接宿主，请重新打开 MsKit"))
    }
  })
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch])
}

function setStatus(text, error = false) {
  els.status.textContent = text
  els.status.dataset.error = String(error)
}

function hostContext(value) {
  context = { ...context, ...value }
  if (["light", "dark"].includes(context.theme)) document.documentElement.dataset.theme = context.theme
}

function applySnapshot(next) {
  if (!next || typeof next !== "object" || !Array.isArray(next.sources) || !Array.isArray(next.plugins)) {
    throw new Error("无法读取市场数据，请刷新后重试")
  }
  snapshot = next
}

function timeText(iso) {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

function isBusy(key) {
  return busy.has(key)
}

function confirmActive(key) {
  const until = confirmUntil.get(key) || 0
  return until > Date.now()
}

function flashConfirm(key, duration = 4000) {
  confirmUntil.set(key, Date.now() + duration)
  clearTimeout(confirmTimer)
  confirmTimer = setTimeout(() => {
    confirmUntil.clear()
    render()
  }, duration + 50)
}

function pluginByIdentity(sourceId, name) {
  return (snapshot?.plugins || []).find(plugin => plugin.sourceId === sourceId && plugin.name === name) || null
}

function installedByName(name) {
  return (snapshot?.installed || []).find(item => item.name === name) || null
}

function marketSource(sourceId) {
  return (snapshot?.sources || []).find(source => source.id === sourceId) || null
}

function marketPluginFor(item) {
  return pluginByIdentity(item.sourceId, item.name)
    || (snapshot?.plugins || []).find(plugin => plugin.name === item.name) || null
}

function hasUpdate(item) {
  const plugin = marketPluginFor(item)
  return Boolean(plugin && item.status === "ok" && plugin.version && item.version && plugin.version !== item.version)
}

function pendingUpdates() {
  return (snapshot?.installed || []).filter(hasUpdate)
}

function matchedPlugins() {
  if (!snapshot) return []
  const text = query.trim().toLowerCase()
  if (!text) return snapshot.plugins
  return snapshot.plugins.filter(plugin => {
    const haystack = [
      plugin.name, plugin.displayName, plugin.description, plugin.marketDisplay, plugin.category, plugin.author,
      ...(plugin.tags || []),
    ].filter(Boolean).join(" ").toLowerCase()
    return haystack.includes(text)
  })
}

function installKey(plugin) {
  return `install:${plugin.sourceId}::${plugin.name}`
}

function installState(plugin) {
  if (plugin.blockedReason) return { kind: "blocked" }
  if (isBusy(installKey(plugin))) return { kind: "busy" }
  const current = plugin.version && plugin.installedVersion && plugin.version === plugin.installedVersion
  if (current) return { kind: "current" }
  if (plugin.installedVersion) return { kind: "update", label: plugin.installedFrom === "other" ? "覆盖" : "更新" }
  return { kind: "new" }
}

function cornerControl(plugin) {
  const state = installState(plugin)
  const data = `data-act="install" data-source="${esc(plugin.sourceId)}" data-plugin="${esc(plugin.name)}"`
  if (state.kind === "blocked") return ""
  if (state.kind === "busy") return `<span class="corner"><button disabled aria-label="安装中">…</button></span>`
  if (state.kind === "current") return `<span class="corner"><span class="corner-check" title="已安装">${checkIcon}</span></span>`
  if (state.kind === "update") {
    const title = plugin.installedFrom === "other" ? "当前已由其他市场安装，点击覆盖" : "新版本可用，点击更新"
    return `<span class="corner"><button class="text" ${data} title="${esc(title)}">${state.label}</button></span>`
  }
  return `<span class="corner"><button ${data} title="安装" aria-label="安装 ${esc(plugin.displayName || plugin.name)}">${plusIcon}</button></span>`
}

function letterOf(value) {
  return esc(String(value || "?").trim().slice(0, 1).toUpperCase())
}

function piconHtml(icon, name, cls = "") {
  if (icon) return `<span class="picon${cls}" aria-hidden="true"><img src="${esc(icon)}" alt=""></span>`
  return `<span class="picon${cls}" aria-hidden="true">${letterOf(name)}</span>`
}

function installedIcon(name) {
  const item = (snapshot?.installed || []).find(entry => entry.name === name)
  return item?.icon || null
}

function toggleSwitch(item) {
  const name = item.name
  const turning = !item.enabled
  const label = turning ? "启用插件" : "禁用插件"
  return `<button class="switch${item.enabled ? " on" : ""}" role="switch" aria-checked="${item.enabled ? "true" : "false"}" aria-label="${label} ${esc(name)}" title="${label}" data-act="toggle" data-plugin="${esc(name)}" data-enabled="${turning ? "true" : "false"}" ${isBusy(`toggle:${name}`) ? "disabled" : ""}></button>`
}

function pluginCard(plugin) {
  const tags = (plugin.tags || []).slice(0, 3).map(tag => `<span class="tag">#${esc(tag)}</span>`).join("")
  const author = plugin.author ? `<span class="by">by ${esc(plugin.author)}</span>` : ""
  const blocked = plugin.blockedReason ? `<span class="badge">不可安装</span>` : ""
  const ver = plugin.version ? `<span class="ver">v${esc(plugin.version)}</span>` : ""
  const foot = blocked || tags || author ? `<div class="pfoot">${blocked}${tags}${author}</div>` : ""
  return `
  <article class="pcard" role="button" tabindex="0" data-act="open" data-source="${esc(plugin.sourceId)}" data-plugin="${esc(plugin.name)}" aria-label="打开 ${esc(plugin.displayName || plugin.name)}">
    ${piconHtml(installedIcon(plugin.name), plugin.displayName || plugin.name)}
    <div class="pbody">
      <div class="ptitle"><h3>${esc(plugin.displayName || plugin.name)}</h3>${ver}</div>
      <p class="desc">${esc(plugin.description || "暂无描述")}</p>
      ${foot}
    </div>
    ${cornerControl(plugin)}
  </article>`
}

function marketSection(source, items) {
  const kindLabel = source.kind === "git" ? "Git" : "本地"
  const refreshBusy = isBusy(`refresh:${source.id}`) || isBusy("refreshall")
  return `
  <section class="section">
    <div class="section-head">
      <h2>${esc(source.displayName || source.location)}</h2>
      <span class="section-meta">${kindLabel} · ${items.length} 个插件</span>
      <span class="grow"></span>
      <button class="icon" data-act="refresh" data-source="${esc(source.id)}" title="刷新该市场源" aria-label="刷新 ${esc(source.displayName || source.location)}" ${refreshBusy ? "disabled" : ""}>${refreshIcon}</button>
    </div>
    <div class="cards">${items.map(pluginCard).join("")}</div>
  </section>`
}

function updatesBanner(showButton) {
  const count = pendingUpdates().length
  if (!count) return ""
  return `<div class="update-banner"><span class="grow">有 ${count} 个已安装插件有新版本</span>${showButton ? `<button data-act="go" data-tab="installed">查看更新</button>` : ""}</div>`
}

function renderAll() {
  const list = matchedPlugins()
  if (!snapshot.sources.length) {
    els.viewAll.innerHTML = `<div class="empty"><strong>还没有市场源</strong>从 GitHub / Git 仓库拉取市场，或添加一个本地市场目录开始使用。<button class="primary quiet" data-act="open-add">添加市场</button></div>`
    return
  }
  if (!list.length) {
    els.viewAll.innerHTML = updatesBanner(true) + `<div class="empty"><strong>没有匹配的插件</strong>${query.trim() ? "试试更换搜索关键词。" : "市场源暂时没有提供插件。"}</div>`
    return
  }
  const groups = new Map()
  for (const plugin of list) {
    if (!groups.has(plugin.sourceId)) groups.set(plugin.sourceId, [])
    groups.get(plugin.sourceId).push(plugin)
  }
  const sections = []
  for (const source of snapshot.sources) {
    const items = groups.get(source.id)
    if (items?.length) {
      sections.push(marketSection(source, items))
      groups.delete(source.id)
    }
  }
  for (const [sourceId, items] of groups) {
    sections.push(marketSection({ id: sourceId, kind: "local", displayName: items[0]?.marketDisplay || sourceId, location: sourceId }, items))
  }
  els.viewAll.innerHTML = updatesBanner(true) + sections.join("")
}

function installedCard(item) {
  const plugin = marketPluginFor(item)
  const healthy = item.status === "ok"
  const update = hasUpdate(item)
  const name = plugin?.displayName || item.name
  const statusBadge = healthy
    ? `<span class="badge ${item.enabled ? "ok" : ""}">${item.enabled ? "已启用" : "已停用"}</span>`
    : `<span class="badge warn">${esc(statusText[item.status] || item.status || "异常")}</span>`
  const updateBadge = update && plugin ? `<span class="badge warn">可更新至 v${esc(plugin.version)}</span>` : ""
  const market = item.marketName ? `<span class="by">${esc(item.marketName)}</span>` : ""
  let control
  if (update && plugin) {
    control = isBusy(installKey(plugin))
      ? `<span class="corner"><button disabled aria-label="更新中">…</button></span>`
      : `<span class="corner"><button class="text" data-act="install" data-source="${esc(plugin.sourceId)}" data-plugin="${esc(plugin.name)}" title="更新到 v${esc(plugin.version)}">更新</button></span>`
  } else if (healthy) {
    control = `<span class="corner">${toggleSwitch(item)}</span>`
  } else {
    control = `<span class="corner"><span class="corner-check warn" title="需要处理">${warnIcon}</span></span>`
  }
  const openAttrs = plugin
    ? ` role="button" tabindex="0" data-act="open" data-source="${esc(plugin.sourceId)}" data-plugin="${esc(plugin.name)}" aria-label="打开 ${esc(name)}"`
    : ""
  return `
  <article class="pcard"${openAttrs}>
    ${piconHtml(item.icon, name)}
    <div class="pbody">
      <div class="ptitle"><h3>${esc(name)}</h3><span class="ver">v${esc(item.version || "—")}</span></div>
      <div class="pfoot">${statusBadge}${updateBadge}${market}<span class="by">安装于 ${esc(timeText(item.installedAt))}</span></div>
    </div>
    ${control}
  </article>`
}

function renderInstalled() {
  const items = snapshot.installed || []
  if (!items.length) {
    els.viewInstalled.innerHTML = `<div class="empty"><strong>还没有通过市场安装插件</strong>去“全部”页挑选并安装第一个插件吧。<button class="primary quiet" data-act="go" data-tab="all">浏览插件</button></div>`
    return
  }
  const groups = new Map()
  for (const item of items) {
    const key = item.marketName || "其他来源"
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  const sections = [...groups].map(([market, group]) => `
    <section class="section">
      <div class="section-head"><h2>${esc(market)}</h2><span class="section-meta">${group.length} 个已安装插件</span></div>
      <div class="cards">${group.map(installedCard).join("")}</div>
    </section>`).join("")
  els.viewInstalled.innerHTML = updatesBanner(false) + `<p class="note">卡片右侧开关可禁用 / 启用插件；点击卡片查看详情并卸载。更改在重新加载扩展视图或重启 Qoder 后生效。</p>${sections}`
}

const statusText = {
  ok: "生效中",
  "missing-registration": "未登记（可能已在扩展视图中移除）",
  "missing-files": "文件缺失",
  missing: "已失效",
}

function sourceCard(plugin, source) {
  if (!plugin) return `<aside class="side"><h3>来源</h3><p class="dnote">市场数据中已找不到该条目，可能市场源已被移除或清单已更新。</p></aside>`
  const kindLabel = source?.kind === "git" ? "Git 仓库" : source?.kind === "local" ? "本地目录" : "远程来源"
  const rows = [
    ["市场", plugin.marketDisplay || plugin.marketName || "未知市场"],
    ["类型", kindLabel],
    ["条目", plugin.name, true],
    ["版本", plugin.version ? `v${plugin.version}` : "未声明"],
  ]
  return `
  <aside class="side">
    <h3>来源</h3>
    <div class="meta-rows">${rows.map(([k, v, mono]) => `<div class="meta-row"><div class="k">${esc(k)}</div><div class="v${mono ? " mono" : ""}">${esc(v)}</div></div>`).join("")}</div>
  </aside>`
}

function detailInstallControl(plugin) {
  if (!plugin) return ""
  if (plugin.blockedReason) return `<button disabled title="${esc(plugin.blockedReason)}">不可安装</button>`
  const state = installState(plugin)
  const data = `data-act="install" data-source="${esc(plugin.sourceId)}" data-plugin="${esc(plugin.name)}"`
  if (state.kind === "busy") return `<button disabled>安装中…</button>`
  if (state.kind === "current") return `<button class="primary quiet" ${data} title="重新写入并启用当前版本">Update</button>`
  if (state.kind === "update") {
    const label = plugin.installedFrom === "other" ? "覆盖安装" : "更新到最新版"
    const title = plugin.installedFrom === "other" ? "当前已由其他市场安装，点击覆盖" : "将安装市场中的最新版本"
    return `<button class="primary" ${data} title="${esc(title)}">${label}</button>`
  }
  return `<button class="primary" ${data}>安装</button>`
}

function renderDetail() {
  const plugin = detail.sourceId
    ? pluginByIdentity(detail.sourceId, detail.name)
    : (snapshot.plugins || []).find(p => p.name === detail.name) || null
  const installed = installedByName(detail.name)
  if (!plugin && !installed) {
    els.detailView.innerHTML = `<button class="back" data-act="back">← 插件列表</button><div class="empty"><strong>找不到这个插件</strong>市场数据可能已更新，请返回列表重新选择。</div>`
    return
  }
  const source = plugin ? marketSource(plugin.sourceId) : null
  const name = plugin?.displayName || plugin?.name || detail.name
  const version = plugin?.version || installed?.version || null
  const marketLabel = plugin?.marketDisplay || plugin?.marketName || installed?.marketName || "其他来源"
  const badges = []
  if (installed) {
    badges.push(installed.status === "ok"
      ? `<span class="badge ok">${installed.enabled ? "已启用" : "已停用"}</span>`
      : `<span class="badge warn">${esc(statusText[installed.status] || installed.status || "异常")}</span>`)
  }
  if (plugin?.blockedReason) badges.push(`<span class="badge">不可安装</span>`)
  if (plugin && installed && plugin.version && installed.version && plugin.version !== installed.version) {
    badges.push(`<span class="badge warn">可更新至 v${esc(plugin.version)}</span>`)
  }
  const subParts = [`来自 ${esc(marketLabel)}`]
  if (version) subParts.push(`v${esc(version)}`)
  if (plugin?.category) subParts.push(esc(plugin.category))
  if (plugin?.author) subParts.push(`by ${esc(plugin.author)}`)
  const capSource = installed?.capabilities || null
  const capTabs = capSource
    ? [
        { key: "agents", label: "子代理", rows: capSource.agents || [] },
        { key: "commands", label: "命令", rows: capSource.commands || [] },
        { key: "skills", label: "技能", rows: capSource.skills || [] },
        { key: "connectors", label: "连接器", rows: capSource.connectors || [] },
      ].filter(item => item.rows.length > 0)
    : []
  const tab = detail.tab === "install" || capTabs.some(item => item.key === detail.tab) ? detail.tab : "overview"

  const capRowHtml = row => `<div class="cap-row"><span class="cap-name">${esc(row.name)}</span>${row.kind ? `<span class="cap-tag">${esc(row.kind)}</span>` : ""}${row.description ? `<p class="cap-desc">${esc(row.description)}</p>` : ""}</div>`

  let mainBody
  if (tab === "overview") {
    const tags = (plugin?.tags || []).map(tag => `<span class="tag">#${esc(tag)}</span>`).join("")
    mainBody = `
      <div>
        <h4 class="sect-label">简介</h4>
        <p class="ddesc">${esc(plugin?.description || "暂无描述")}</p>
        ${tags ? `<div class="tags-row">${tags}</div>` : ""}
        ${plugin?.homepage ? `<p class="dnote">主页：<span class="mono">${esc(plugin.homepage)}</span></p>` : ""}
      </div>`
  } else if (tab === "install") {
    const uninstallKey = `uninstall:${detail.name}`
    const uninstallBusy = isBusy(uninstallKey)
    if (installed) {
      const rows = [
        ["安装版本", `v${esc(installed.version || "—")}`],
        ["安装时间", esc(timeText(installed.installedAt))],
        ["状态", installed.status === "ok" ? (installed.enabled ? "已启用" : "已停用") : esc(statusText[installed.status] || installed.status || "异常")],
      ]
      mainBody = `
        <div>
          ${plugin?.blockedReason ? `<p class="dalert">${esc(plugin.blockedReason)}</p>` : ""}
          <h4 class="sect-label">安装状态</h4>
          <div class="meta-rows">${rows.map(([k, v]) => `<div class="meta-row"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("")}</div>
          <p class="dnote">卸载会移除注册并删除插件文件，重新加载扩展视图或重启 Qoder 后生效。</p>
          <div class="item-actions detail-actions">
            <button class="danger" data-act="uninstall" data-plugin="${esc(installed.name)}" ${uninstallBusy ? "disabled" : ""}>${uninstallBusy ? "处理中…" : confirmActive(uninstallKey) ? (installed.status === "ok" ? "确认卸载？" : "确认清理？") : (installed.status === "ok" ? "卸载" : "清理记录")}</button>
          </div>
        </div>`
    } else {
      mainBody = `
        <div>
          ${plugin?.blockedReason ? `<p class="dalert">${esc(plugin.blockedReason)}</p>` : ""}
          <h4 class="sect-label">安装状态</h4>
          <p class="ddesc">尚未通过本市场安装。</p>
          <p class="dnote">点击右上角“安装”会把插件写入 Qoder 本地插件缓存并启用；如未生效，请在扩展视图中重新加载或重启 Qoder。</p>
        </div>`
    }
  } else {
    const capTab = capTabs.find(item => item.key === tab)
    mainBody = `<div><div class="cap-list">${capTab.rows.map(capRowHtml).join("")}</div></div>`
  }

  els.detailView.innerHTML = `
  <button class="back" data-act="back">← 插件列表</button>
  <header class="dhead">
    ${piconHtml(installed?.icon, name, " lg")}
    <div class="dhead-main">
      <div class="dtitle"><h1>${esc(name)}</h1>${badges.join("")}</div>
      <p class="sub">${subParts.join(" · ")}</p>
    </div>
    <div class="dactions">${installed && installed.status === "ok" ? toggleSwitch(installed) : ""}${detailInstallControl(plugin)}</div>
  </header>
  <nav class="dtabs" role="tablist" aria-label="插件详情视图">
    <button role="tab" data-act="detailtab" data-tab="overview" class="${tab === "overview" ? "active" : ""}">概览</button>
    <button role="tab" data-act="detailtab" data-tab="install" class="${tab === "install" ? "active" : ""}">安装与来源</button>
    ${capTabs.map(item => `<button role="tab" data-act="detailtab" data-tab="${item.key}" class="${tab === item.key ? "active" : ""}">${item.label} · ${item.rows.length}</button>`).join("")}
  </nav>
  <div class="dbody">
    ${mainBody}
    ${sourceCard(plugin, source)}
  </div>`
}

function manageRow(source) {
  const refreshKey = `refresh:${source.id}`
  const removeKey = `remove:${source.id}`
  const refreshBusy = isBusy(refreshKey) || isBusy("refreshall")
  const menuOpen = modal?.menu === source.id
  return `
  <div class="ms-row">
    <div class="ms-main">
      <strong>${esc(source.displayName || source.marketName || source.location)}</strong>
      <p class="mono">${esc(source.location)}</p>
      <p class="meta">上次更新：${esc(timeText(source.lastRefreshed))}</p>
      ${source.status === "error" ? `<p class="err-text">${esc(source.error || "市场源异常")}</p>` : ""}
      ${source.lastError && source.status !== "error" ? `<p class="err-text">最近一次刷新失败：${esc(source.lastError)}</p>` : ""}
    </div>
    <div class="ms-menu-wrap">
      <button class="icon" data-act="msmenu" data-source="${esc(source.id)}" title="${refreshBusy ? "正在刷新市场源…" : "市场操作"}" aria-label="市场操作" ${refreshBusy ? "disabled" : ""}>${refreshBusy ? `<span class="spinner" aria-hidden="true"></span>` : "…"}</button>
      ${menuOpen ? `<div class="menu">
        <button data-act="refresh" data-source="${esc(source.id)}" ${refreshBusy ? "disabled" : ""}>${refreshBusy ? "刷新中…" : "刷新"}</button>
        <button class="danger" data-act="remove" data-source="${esc(source.id)}" ${refreshBusy || isBusy(removeKey) ? "disabled" : ""}>${confirmActive(removeKey) ? "确认移除？" : "移除"}</button>
      </div>` : ""}
    </div>
  </div>`
}

function addModalHtml() {
  const env = snapshot.environment || {}
  const notes = []
  if (!env.gitVersion) notes.push("未检测到 Git：仅本地目录市场可用")
  if (!env.configDirExists) notes.push(`未找到 Qoder 配置目录（${env.configDir || "未知"}），安装功能不可用`)
  if (env.settingsParseError) notes.push("settings.json 解析异常：自动启用 / 停用会被跳过")
  return `
  <form class="modal" id="addMarketForm">
    <div class="modal-head">
      <h2>添加市场</h2>
      <button type="button" class="modal-x" data-act="closemodal" aria-label="关闭">×</button>
    </div>
    <div class="modal-body">
      <p class="modal-warn">只添加你信任的市场源，因为市场中的插件内容之后可能发生变化。</p>
      <label class="field">市场地址
        <input id="marketUrl" type="text" required placeholder="owner/repo、Git 仓库地址或本地目录">
      </label>
      <p class="meta">支持 GitHub（owner/repo）、任意 Git 仓库地址，或包含 .claude-plugin/marketplace.json 的本地目录。</p>
      ${notes.length ? `<p class="meta">${notes.map(esc).join("<br>")}</p>` : ""}
    </div>
    <div class="modal-actions">
      <button type="button" data-act="closemodal">取消</button>
      <button class="primary" type="submit" ${isBusy("add") ? "disabled" : ""}>${isBusy("add") ? "同步中…" : "同步"}</button>
    </div>
  </form>`
}

function manageModalHtml() {
  const rows = snapshot.sources.length
    ? snapshot.sources.map(manageRow).join("")
    : `<p class="modal-sub">还没有市场源，点击右上角“添加”开始。</p>`
  return `
  <div class="modal" role="dialog" aria-modal="true" aria-label="管理市场">
    <div class="modal-head">
      <h2>管理市场</h2>
      <button class="modal-x" data-act="closemodal" aria-label="关闭">×</button>
    </div>
    <div class="modal-body">
      <p class="modal-sub">已添加的市场源。移除市场源不会卸载已经安装的插件。</p>
      <div class="ms-list">${rows}</div>
    </div>
    <div class="modal-actions"><button class="primary" data-act="closemodal">完成</button></div>
  </div>`
}

function renderModal() {
  if (!modal) {
    els.modal.hidden = true
    els.modal.innerHTML = ""
    return
  }
  const prevUrl = els.modal.querySelector("#marketUrl")?.value || ""
  els.modal.hidden = false
  els.modal.innerHTML = modal.type === "add" ? addModalHtml() : manageModalHtml()
  if (prevUrl) {
    const input = els.modal.querySelector("#marketUrl")
    if (input && !input.value) input.value = prevUrl
  }
}

function showErrorPanel(error) {
  if (closed) return
  const message = error?.message || String(error || "未知错误")
  setStatus(`页面渲染出错：${message}`, true)
  els.detailView.hidden = true
  els.listView.hidden = false
  els.viewInstalled.hidden = true
  els.viewAll.hidden = false
  els.viewAll.innerHTML = `<div class="empty"><strong>页面加载出错</strong>${esc(message)}<br><button class="primary quiet" data-act="reload">重新加载数据</button></div>`
}

function render() {
  if (!snapshot) {
    if (closed) return
    els.listView.hidden = false
    els.detailView.hidden = true
    els.viewInstalled.hidden = true
    els.viewAll.hidden = false
    els.viewAll.innerHTML = `<div class="empty"><strong>正在读取市场数据…</strong>若长时间没有响应，请关闭窗口后重新打开 MsKit。</div>`
    return
  }
  try {
    els.countInstalled.textContent = String((snapshot.installed || []).length)
    const showingDetail = Boolean(detail)
    els.listView.hidden = showingDetail
    els.detailView.hidden = !showingDetail
    document.querySelectorAll("nav.tabs button").forEach(button => {
      button.classList.toggle("active", !showingDetail && button.dataset.tab === view)
    })
    els.viewAll.hidden = view !== "all"
    els.viewInstalled.hidden = view !== "installed"
    if (showingDetail) renderDetail()
    else if (view === "all") renderAll()
    else renderInstalled()
    els.refreshAll.disabled = closed || !ready || isBusy("refreshall") || !snapshot.sources.length
    els.addMenu.hidden = !addMenuOpen
    els.addBtn.setAttribute("aria-expanded", String(addMenuOpen))
    renderModal()
  } catch (error) {
    showErrorPanel(error)
  }
}

async function act(key, toolName, args, options = {}) {
  if (closed || !ready || busy.has(key)) return false
  busy.add(key)
  render()
  setStatus(options.progress || "处理中…")
  try {
    const result = await request("tools/call", { name: toolName, arguments: args }, options.timeout || 60000)
    if (result?.isError) throw new Error(result.content?.[0]?.text || "操作失败")
    applySnapshot(result?.structuredContent)
    render()
    setStatus(options.success || "已完成")
    return true
  } catch (error) {
    if (!closed) setStatus(error.message, true)
    return false
  } finally {
    busy.delete(key)
    render()
  }
}

async function loadSnapshot(retries = 0) {
  try {
    const result = await request("tools/call", { name: "market_list", arguments: {} })
    if (closed) return
    applySnapshot(result?.structuredContent)
    render()
    setStatus("已同步市场数据")
  } catch (error) {
    if (closed) return
    if (retries > 0) setTimeout(() => { if (!closed && !snapshot) void loadSnapshot(retries - 1) }, 1200)
    else setStatus(error.message, true)
  }
}

const actions = {
  tab(button) {
    detail = null
    view = button.dataset.tab
    render()
  },
  go(button) {
    detail = null
    view = button.dataset.tab
    render()
  },
  back() {
    detail = null
    render()
  },
  open(button) {
    detail = { sourceId: button.dataset.source || "", name: button.dataset.plugin, tab: "overview" }
    render()
  },
  detailtab(button) {
    if (!detail) return
    detail.tab = button.dataset.tab
    render()
  },
  addmenu() {
    addMenuOpen = !addMenuOpen
    render()
  },
  "open-add"() {
    addMenuOpen = false
    modal = { type: "add" }
    render()
    els.modal.querySelector("#marketUrl")?.focus()
  },
  "open-manage"() {
    addMenuOpen = false
    modal = { type: "manage", menu: null }
    render()
  },
  closemodal() {
    modal = null
    render()
  },
  msmenu(button) {
    if (!modal) return
    const id = button.dataset.source
    modal.menu = modal.menu === id ? null : id
    render()
  },
  install(button) {
    void act(`install:${button.dataset.source}::${button.dataset.plugin}`, "plugin_install", {
      sourceId: button.dataset.source,
      pluginName: button.dataset.plugin,
    }, {
      timeout: 240000,
      progress: "正在安装插件…",
      success: "安装完成。如插件未生效，请在扩展视图中重新加载或重启 Qoder。",
    })
  },
  uninstall(button) {
    const name = button.dataset.plugin
    const key = `uninstall:${name}`
    if (!confirmActive(key)) {
      flashConfirm(key)
      setStatus(`再次点击“确认卸载”以卸载 ${name}`)
      return
    }
    confirmUntil.delete(key)
    void act(key, "plugin_uninstall", { pluginName: name }, {
      timeout: 60000,
      progress: "正在卸载插件…",
      success: "已卸载。重新加载扩展视图或重启 Qoder 后生效。",
    })
  },
  toggle(button) {
    const name = button.dataset.plugin
    const enabled = button.dataset.enabled === "true"
    void act(`toggle:${name}`, "plugin_set_enabled", { pluginName: name, enabled }, {
      timeout: 30000,
      progress: enabled ? "正在启用插件…" : "正在禁用插件…",
      success: enabled ? "已启用。重新加载扩展视图或重启 Qoder 后生效。" : "已禁用。重新加载扩展视图或重启 Qoder 后生效。",
    })
  },
  remove(button) {
    const id = button.dataset.source
    const key = `remove:${id}`
    if (!confirmActive(key)) {
      flashConfirm(key)
      setStatus("再次点击“确认移除”以移除该市场源（已安装插件保留）")
      return
    }
    confirmUntil.delete(key)
    void act(key, "market_remove_source", { sourceId: id }, {
      timeout: 60000,
      progress: "正在移除市场源…",
      success: "已移除市场源（已安装的插件保留）。",
    })
  },
  refresh(button) {
    const id = button.dataset.source
    if (modal?.type === "manage") modal.menu = null
    void act(`refresh:${id}`, "market_refresh", { sourceId: id }, {
      timeout: 300000,
      progress: "正在刷新市场源…",
      success: "市场源已刷新。",
    })
  },
  refreshall() {
    void act("refreshall", "market_refresh", {}, {
      timeout: 300000,
      progress: "正在刷新全部市场源…",
      success: "全部市场源已刷新。",
    })
  },
  reload() {
    setStatus("正在重新读取市场数据…")
    void loadSnapshot(0)
  },
}

document.addEventListener("click", event => {
  if (addMenuOpen && !event.target.closest(".add-wrap")) {
    addMenuOpen = false
    render()
  }
  if (modal?.type === "manage" && modal.menu && !event.target.closest(".ms-menu-wrap")) {
    modal.menu = null
    render()
  }
  if (event.target === els.modal) {
    modal = null
    render()
    return
  }
  const trigger = event.target.closest("[data-act]")
  if (!trigger || trigger.disabled) return
  const handler = actions[trigger.dataset.act]
  if (handler) handler(trigger)
})

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (modal || addMenuOpen) {
      modal = null
      addMenuOpen = false
      render()
    }
    return
  }
  if (event.key !== "Enter" && event.key !== " ") return
  const card = event.target.closest('.pcard[data-act="open"]')
  if (!card || event.target !== card) return
  event.preventDefault()
  actions.open(card)
})

document.addEventListener("submit", event => {
  if (event.target.id !== "addMarketForm") return
  event.preventDefault()
  const location = document.querySelector("#marketUrl")?.value.trim() || ""
  if (!location) return
  void act("add", "market_add_source", { location }, {
    timeout: 300000,
    progress: "正在拉取市场清单（Git 源需要克隆，请稍候）…",
    success: "市场源已添加。",
  }).then(ok => {
    if (ok) {
      modal = null
      render()
    }
  })
})

els.search.addEventListener("input", () => {
  query = els.search.value
  detail = null
  view = "all"
  render()
})

els.refreshAll.addEventListener("click", () => actions.refreshall())

function receive(event) {
  if (event.source !== window.parent || closed) return
  const message = event.data
  if (!message || message.jsonrpc !== "2.0" || typeof message !== "object") return
  if (!message.method && pending.has(message.id)) {
    const task = pending.get(message.id)
    if (!("error" in message) && !("result" in message)) return
    pending.delete(message.id)
    clearTimeout(task.timer)
    if (message.error) task.reject(new Error("宿主未完成请求，请刷新后确认状态"))
    else task.resolve(message.result)
    return
  }
  if (message.method === "ui/notifications/tool-result") {
    try {
      applySnapshot(message.params?.structuredContent)
      render()
      setStatus("已同步市场数据")
    } catch (error) {
      setStatus(error.message, true)
    }
  } else if (message.method === "ui/notifications/host-context-changed") {
    hostContext(message.params ?? {})
  } else if (message.method === "ui/notifications/tool-cancelled") {
    setStatus("操作已取消")
  } else if (message.id !== undefined) {
    if (message.method === "ping") send({ id: message.id, result: {} })
    else if (message.method === "ui/resource-teardown") {
      send({ id: message.id, result: {} })
      dispose()
    } else send({ id: message.id, error: { code: -32601, message: "Method not supported" } })
  }
}

function dispose() {
  if (closed) return
  closed = true
  for (const task of pending.values()) {
    clearTimeout(task.timer)
    task.reject(new Error("页面已关闭"))
  }
  pending.clear()
  clearTimeout(confirmTimer)
  render()
  setStatus("页面已关闭")
}

window.addEventListener("message", receive)
window.addEventListener("pagehide", dispose)
window.addEventListener("error", event => showErrorPanel(event.error || event.message))
window.addEventListener("unhandledrejection", event => showErrorPanel(event.reason))

if (window.parent === window) {
  setStatus("请在 Qoder 中打开该插件；直接打开 HTML 无法连接宿主。", true)
} else {
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "plugin-market", version: "0.3.4" },
    appCapabilities: { availableDisplayModes: ["fullscreen"] },
  }, 15000).then(result => {
    if (closed) return
    if (result?.protocolVersion !== "2026-01-26") throw new Error("宿主协议版本不匹配，请更新客户端")
    ready = Boolean(result.hostCapabilities?.serverTools)
    hostContext(result.hostContext ?? {})
    send({ method: "ui/notifications/initialized", params: {} })
    render()
    setStatus(ready ? "已连接 MsKit，正在读取数据…" : "当前宿主不支持工具调用，页面为只读")
    if (ready) {
      setTimeout(() => { if (!closed && !snapshot) void loadSnapshot(1) }, 1200)
    }
  }).catch(error => {
    if (!closed) setStatus(error.message, true)
  })
}
