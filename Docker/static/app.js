const STATE_KEY = "wsl-docker-states";
const ALERT_KEY = "wsl-docker-alerts";

const state = {
  snapshot: null,
  stats: new Map(),
  volumes: [],
  volumeError: "",
  tab: "containers",
  filter: "all",
  query: "",
  pending: new Map(),
  logsId: "",
  logsTimer: 0,
  detailId: "",
  knownStates: null,
  alerts: [],
  quietIds: new Set(),
  quietNames: new Set(),
};

const STATE_LABEL = {
  running: "运行中",
  exited: "已退出",
  created: "已创建",
  paused: "已暂停",
  restarting: "重启中",
  dead: "已终止",
  removing: "删除中",
};

const HEALTH_LABEL = {
  healthy: "健康",
  unhealthy: "异常",
  starting: "检查中",
};

const ACTION_CONFIRM = {
  stop: ["停止容器", "容器里的进程会收到停止信号，外部连接会断开。", "停止"],
  restart: ["重启容器", "容器会先停止再启动，中间的连接会中断一会儿。", "重启"],
  remove: ["删除容器", "容器会立刻停止并删除。命名数据卷会保留。", "删除"],
};

const ACTION_DONE = {
  start: "容器已启动",
  stop: "容器已停止",
  restart: "容器已重启",
  remove: "容器已删除",
};

const MIRROR_KEY = "wsl-docker-mirror";
const MIRRORS = [
  { id: "1ms", label: "毫秒镜像", host: "docker.1ms.run" },
  { id: "1panel", label: "1Panel", host: "docker.1panel.live" },
  { id: "daocloud", label: "DaoCloud", host: "docker.m.daocloud.io" },
  { id: "xuanyuan", label: "轩辕镜像", host: "docker.xuanyuan.me" },
  { id: "rat", label: "耗子面板", host: "hub.rat.dev" },
  { id: "hub", label: "Docker Hub（官方）", host: "" },
];
const OFFICIAL_REGISTRIES = new Set([
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
  "registry.hub.docker.com",
]);

const listEl = document.getElementById("list");
const metricsEl = document.getElementById("metrics");
const bannerEl = document.getElementById("banner");
const toastEl = document.getElementById("toast");

function el(tag, attrs = {}, kids = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "disabled") node.disabled = true;
    else node.setAttribute(key, String(value));
  }
  for (const kid of kids) {
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function toast(message, kind = "ok") {
  toastEl.textContent = message;
  toastEl.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toastEl.classList.remove("show"), 3400);
}

function shortText(text) {
  const value = (text || "").trim();
  if (!value) return "操作没有完成";
  return value.length > 220 ? `${value.slice(0, 220)}…` : value;
}

function formatTime(iso) {
  if (!iso || iso.startsWith("0001")) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function parsePorts(ports) {
  if (!ports) return [];
  const seen = new Set();
  for (const part of ports.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const mapped = item.match(/:(\d+)->(\d+)(?:\/(\w+))?/);
    if (mapped) {
      const proto = mapped[3] && mapped[3] !== "tcp" ? `/${mapped[3]}` : "";
      seen.add(`${mapped[1]} → ${mapped[2]}${proto}`);
    } else {
      seen.add(item);
    }
  }
  return [...seen];
}

function diskOf(type) {
  return (state.snapshot?.disk || []).find((row) => row.type === type);
}

function containerById(id) {
  return (state.snapshot?.containers || []).find((row) => row.id === id);
}

function imageById(id) {
  return (state.snapshot?.images || []).find((row) => row.id === id);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    cache: "no-store",
    ...options,
    headers: {
      "X-Docker-UI": "1",
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "请求失败");
    error.status = response.status;
    throw error;
  }
  return data;
}

function renderMeta() {
  const data = state.snapshot;
  if (!data) return;
  document.getElementById("engine-line").textContent = `${data.distro} · Docker ${data.version || "未知版本"}`;
  document.getElementById("foot").textContent =
    `仅监听 127.0.0.1。当前连接的是 WSL ${data.distro} 里的 Docker ${data.version}。`;
  document.getElementById("updated").textContent = `更新于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
  const containers = data.containers || [];
  const images = data.images || [];
  document.getElementById("tab-containers").textContent = `容器 ${containers.length}`;
  document.getElementById("tab-images").textContent = `镜像 ${images.length}`;
  document.getElementById("tab-volumes").textContent = state.volumes.length ? `数据卷 ${state.volumes.length}` : "数据卷";
  document.getElementById("filters").hidden = state.tab !== "containers";
  document.querySelector(".search").hidden = state.tab === "deploy";
  document.getElementById("search").placeholder = state.tab === "volumes" ? "搜索卷名或容器" : "搜索名称、镜像或端口";
}

function renderMetrics() {
  const data = state.snapshot;
  metricsEl.replaceChildren();
  if (!data) return;
  const containers = data.containers || [];
  const running = containers.filter((row) => row.state === "running").length;
  const images = diskOf("Images");
  const volumes = diskOf("Local Volumes");
  const cards = [
    ["运行中的容器", String(running), `共 ${containers.length} 个，${containers.length - running} 个未运行`],
    ["镜像占用", images?.size || "—", `${(data.images || []).length} 个镜像`],
    ["数据卷", volumes?.size || "—", volumes ? `可回收 ${volumes.reclaimable}` : "还没有数据卷信息"],
    ["引擎", data.version || "—", data.distro],
  ];
  for (const [label, value, sub] of cards) {
    metricsEl.append(el("article", { class: "metric" }, [
      el("div", { class: "label" }, [label]),
      el("div", { class: "value" }, [value]),
      el("div", { class: "sub" }, [sub]),
    ]));
  }
}

function statusPills(container) {
  const wrap = el("div", { class: "badges" });
  const label = STATE_LABEL[container.state] || container.state || "未知";
  wrap.append(el("span", { class: `pill ${container.state}` }, [label]));
  const health = HEALTH_LABEL[container.health];
  if (health) wrap.append(el("span", { class: `pill ${container.health}` }, [health]));
  return wrap;
}

function portNodes(ports) {
  const wrap = el("div", { class: "ports" });
  const chips = parsePorts(ports);
  if (!chips.length) {
    wrap.append(el("span", { class: "status-raw" }, ["没有端口映射"]));
    return wrap;
  }
  for (const chip of chips) wrap.append(el("span", { class: "port" }, [chip]));
  return wrap;
}

function resourceLine(container) {
  const wrap = el("div", { class: "resources" });
  if (container.state !== "running") {
    wrap.append(el("span", {}, [container.status || "当前没有运行"]));
    return wrap;
  }
  const stat = state.stats.get(container.id);
  if (!stat) {
    wrap.append(el("span", {}, ["正在采样 CPU 和内存…"]));
    return wrap;
  }
  const bits = [
    ["CPU", stat.cpu],
    ["内存", stat.mem],
    ["网络", stat.net],
  ];
  for (const [label, value] of bits) {
    wrap.append(el("span", {}, [label + " ", el("b", {}, [value || "—"])]));
  }
  return wrap;
}

function actionButton(label, action, id, className) {
  const pendingAction = state.pending.get(id);
  return el("button", {
    type: "button",
    class: `btn ${className || ""}`,
    "data-action": action,
    "data-id": id,
    disabled: pendingAction ? true : null,
  }, [pendingAction === action ? "处理中…" : label]);
}

function renderContainers() {
  const containers = [...(state.snapshot?.containers || [])];
  const query = state.query.trim().toLowerCase();
  const filtered = containers.filter((row) => {
    if (state.filter === "running" && row.state !== "running") return false;
    if (state.filter === "stopped" && row.state === "running") return false;
    if (!query) return true;
    return [row.name, row.image, row.ports, row.status, row.id].join(" ").toLowerCase().includes(query);
  });
  filtered.sort((a, b) => {
    const rank = (row) => (row.state === "running" ? 0 : 1);
    const byState = rank(a) - rank(b);
    if (byState) return byState;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  if (!filtered.length) {
    const title = containers.length ? "没有匹配的容器" : "WSL 里还没有容器";
    const sub = containers.length ? "换一个筛选条件，或者清空搜索。" : "可以在「部署」里从镜像启动一个容器。";
    listEl.replaceChildren(el("div", { class: "empty" }, [el("strong", {}, [title]), el("p", {}, [sub])]));
    return;
  }

  const cards = el("div", { class: "cards" });
  for (const container of filtered) {
    const running = container.state === "running";
    const actions = el("div", { class: "actions" });
    if (running) {
      actions.append(
        actionButton("停止", "stop", container.id, "warn"),
        actionButton("重启", "restart", container.id, ""),
      );
    } else {
      actions.append(actionButton("启动", "start", container.id, "primary"));
    }
    actions.append(
      actionButton("日志", "logs", container.id, ""),
      actionButton("详情", "detail", container.id, ""),
      actionButton("删除", "remove", container.id, "danger ghost"),
    );
    cards.append(el("article", { class: `card ${container.state}` }, [
      el("div", { class: "card-top" }, [
        el("div", {}, [
          el("button", { type: "button", class: "name-btn", "data-action": "detail", "data-id": container.id }, [container.name || container.id]),
          el("div", { class: "image-line" }, [container.image]),
        ]),
        statusPills(container),
      ]),
      portNodes(container.ports),
      resourceLine(container),
      actions,
    ]));
  }
  listEl.replaceChildren(cards);
}

function renderImages() {
  const images = [...(state.snapshot?.images || [])];
  const query = state.query.trim().toLowerCase();
  const filtered = images.filter((row) => {
    if (!query) return true;
    return [row.repository, row.tag, row.id, row.size].join(" ").toLowerCase().includes(query);
  });
  filtered.sort((a, b) => `${a.repository}:${a.tag}`.localeCompare(`${b.repository}:${b.tag}`, "zh-CN"));

  if (!filtered.length) {
    const title = images.length ? "没有匹配的镜像" : "WSL 里还没有镜像";
    listEl.replaceChildren(el("div", { class: "empty" }, [
      el("strong", {}, [title]),
      el("p", {}, [images.length ? "换一个关键词再试。" : "拉取镜像之后，这里会列出仓库、标签和大小。"]),
    ]));
    return;
  }

  const table = el("table");
  table.append(el("thead", {}, [
    el("tr", {}, ["仓库", "标签", "镜像 ID", "大小", "创建", "容器", ""].map((text) => el("th", {}, [text]))),
  ]));
  const body = el("tbody");
  for (const image of filtered) {
    const inUse = image.containers !== "0";
    body.append(el("tr", {}, [
      el("td", {}, [image.repository]),
      el("td", {}, [image.tag]),
      el("td", { class: "mono" }, [image.id]),
      el("td", {}, [image.size]),
      el("td", {}, [image.created]),
      el("td", {}, [inUse ? `${image.containers} 个使用中` : "空闲"]),
      el("td", {}, [el("div", { class: "row-actions" }, [
        actionButton("部署", "deploy-image", image.id, "primary"),
        actionButton("删除", "remove-image", image.id, "danger"),
      ])]),
    ]));
  }
  table.append(body);
  listEl.replaceChildren(el("div", { class: "table-wrap" }, [table]));
}

function imageRef(image) {
  if (!image || image.repository === "<none>") return "";
  return `${image.repository}:${image.tag}`;
}

function refreshImageOptions() {
  const list = document.getElementById("image-list");
  const options = (state.snapshot?.images || []).map(imageRef).filter(Boolean);
  const current = [...list.options].map((option) => option.value).join("\n");
  const next = options.join("\n");
  if (current === next) return;
  list.replaceChildren(...options.map((value) => el("option", { value })));
}

function renderVolumes() {
  if (state.volumeLoading && !state.volumes.length) {
    listEl.replaceChildren(el("div", { class: "empty" }, [el("strong", {}, ["正在读取数据卷…"])]));
    return;
  }
  const query = state.query.trim().toLowerCase();
  const volumes = (state.volumes || []).filter((volume) => {
    if (!query) return true;
    const users = volume.containers.map((item) => item.name).join(" ");
    return `${volume.name} ${users}`.toLowerCase().includes(query);
  });
  if (state.volumeError) {
    listEl.replaceChildren(el("div", { class: "empty" }, [
      el("strong", {}, ["没有读到数据卷"]),
      el("p", {}, [state.volumeError]),
    ]));
    return;
  }
  if (!volumes.length) {
    listEl.replaceChildren(el("div", { class: "empty" }, [
      el("strong", {}, [state.volumes.length ? "没有匹配的数据卷" : "还没有数据卷"]),
      el("p", {}, [state.volumes.length ? "换一个关键词再试。" : "容器挂载命名卷之后，会列在这里。"]),
    ]));
    return;
  }
  const table = el("table");
  table.append(el("thead", {}, [
    el("tr", {}, ["名称", "大小", "使用者", "驱动", ""].map((text) => el("th", {}, [text]))),
  ]));
  const body = el("tbody");
  for (const volume of volumes) {
    const label = volume.anonymous ? `${volume.name.slice(0, 12)}…` : volume.name;
    const users = volume.containers.length
      ? volume.containers.map((item) => item.name || item.id).join("、")
      : "未使用";
    const remove = actionButton("删除", "remove-volume", volume.name, "danger");
    if (volume.inUse) {
      remove.disabled = true;
      remove.title = "正在被容器使用";
    }
    body.append(el("tr", {}, [
      el("td", { class: "vol-name", title: volume.name }, [label]),
      el("td", {}, [volume.size]),
      el("td", {}, [users]),
      el("td", {}, [volume.driver || "local"]),
      el("td", {}, [el("div", { class: "row-actions" }, [remove])]),
    ]));
  }
  table.append(body);
  listEl.replaceChildren(el("div", { class: "table-wrap" }, [table]));
}

function render() {
  renderMeta();
  renderMetrics();
  const deploying = state.tab === "deploy";
  document.getElementById("deploy").hidden = !deploying;
  listEl.hidden = deploying;
  if (deploying) {
    refreshImageOptions();
    return;
  }
  if (state.tab === "images") renderImages();
  else if (state.tab === "volumes") renderVolumes();
  else renderContainers();
}

function setTab(name) {
  state.tab = name;
  for (const tab of document.querySelectorAll(".tab")) {
    const selected = tab.dataset.tab === name;
    tab.classList.toggle("on", selected);
    tab.setAttribute("aria-selected", selected ? "true" : "false");
  }
  if (name === "volumes") loadVolumes(true);
  render();
}

function persistWatch() {
  sessionStorage.setItem(STATE_KEY, JSON.stringify(state.knownStates || {}));
  sessionStorage.setItem(ALERT_KEY, JSON.stringify(state.alerts));
}

function noticeStateChanges(containers) {
  const next = {};
  for (const container of containers) {
    next[container.id] = { name: container.name, state: container.state };
  }
  const previous = state.knownStates;
  if (previous) {
    for (const container of containers) {
      const old = previous[container.id];
      if (!old || old.state !== "running" || container.state === "running") continue;
      if (state.quietIds.has(container.id) || state.quietNames.has(container.name)) continue;
      pushAlert(container.id, container.name, container.state);
    }
    for (const [id, old] of Object.entries(previous)) {
      if (next[id] || old.state !== "running") continue;
      if (state.quietIds.has(id) || state.quietNames.has(old.name)) continue;
      pushAlert(id, old.name, "removed");
    }
  }
  for (const id of [...state.quietIds]) {
    const current = next[id];
    if (!current || current.state !== "running") state.quietIds.delete(id);
  }
  for (const name of [...state.quietNames]) {
    const running = Object.values(next).some((item) => item.name === name && item.state === "running");
    const present = Object.values(next).some((item) => item.name === name);
    if (!present || running) state.quietNames.delete(name);
  }
  state.knownStates = next;
  persistWatch();
}

function pushAlert(id, name, containerState) {
  const key = `${id}:${containerState}:${Date.now()}`;
  state.alerts.unshift({ key, id, name, state: containerState });
  state.alerts = state.alerts.slice(0, 8);
  renderAlerts();
}

function renderAlerts() {
  const root = document.getElementById("alerts");
  root.replaceChildren();
  if (!state.alerts.length) {
    root.hidden = true;
    return;
  }
  root.hidden = false;
  for (const item of state.alerts) {
    const text = item.state === "removed"
      ? `${item.name} 已从列表中消失。`
      : `${item.name} 不再运行，当前状态是${STATE_LABEL[item.state] || "已停止"}。`;
    root.append(el("div", { class: "alert" }, [
      el("span", {}, [text]),
      el("button", { type: "button", class: "btn", "data-dismiss": item.key }, ["知道了"]),
    ]));
  }
}

async function loadVolumes(shouldRender = true) {
  state.volumeLoading = true;
  if (shouldRender && state.tab === "volumes") render();
  try {
    const data = await api("/api/volumes");
    state.volumes = data.volumes || [];
    state.volumeError = "";
  } catch (error) {
    state.volumeError = error.message || "无法读取数据卷";
  } finally {
    state.volumeLoading = false;
  }
  if (shouldRender && state.tab === "volumes") render();
}

function openDeploy(image) {
  clearDeployForm();
  if (image) document.getElementById("deploy-image").value = image;
  setTab("deploy");
  document.getElementById("deploy-name").focus();
}

function showBanner(message) {
  bannerEl.hidden = false;
  bannerEl.textContent = message;
}

function hideBanner() {
  bannerEl.hidden = true;
  bannerEl.textContent = "";
}

let snapshotLock = false;
async function loadSnapshot() {
  if (snapshotLock || document.hidden) return;
  snapshotLock = true;
  try {
    state.snapshot = await api("/api/snapshot");
    hideBanner();
    noticeStateChanges(state.snapshot.containers || []);
    if (state.tab === "volumes") await loadVolumes(false);
    render();
  } catch (error) {
    showBanner(error.message || "无法连接 WSL 中的 Docker。请确认发行版正在运行。");
  } finally {
    snapshotLock = false;
  }
}

let statsLock = false;
async function loadStats() {
  if (statsLock || document.hidden) return;
  statsLock = true;
  try {
    const data = await api("/api/stats");
    state.stats = new Map((data.stats || []).map((row) => [row.id, row]));
    if (state.tab === "containers" && state.snapshot) renderContainers();
  } catch {
    // 资源采样失败时保留上一份容器列表。
  } finally {
    statsLock = false;
  }
}

function confirmBox(title, body, okLabel) {
  const dialog = document.getElementById("confirm-dialog");
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-body").textContent = body;
  document.getElementById("confirm-ok").textContent = okLabel;
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
    dialog.showModal();
  });
}

async function runAction(action, id) {
  const container = containerById(id);
  const name = container?.name || id;
  const confirm = ACTION_CONFIRM[action];
  if (confirm) {
    const accepted = await confirmBox(`${confirm[0]} ${name}`, confirm[1], confirm[2]);
    if (!accepted) return;
  }
  state.pending.set(id, action);
  state.quietIds.add(id);
  if (container?.name) state.quietNames.add(container.name);
  render();
  try {
    await api(`/api/containers/${id}/${action}`, { method: "POST" });
    toast(`${name}：${ACTION_DONE[action]}`);
    await loadSnapshot();
    loadStats();
  } catch (error) {
    toast(shortText(error.message), "bad");
  } finally {
    state.pending.delete(id);
    render();
  }
}

async function removeImage(id) {
  const image = imageById(id);
  const label = image ? `${image.repository}:${image.tag}` : id;
  const used = image && image.containers !== "0";
  const body = used
    ? `有 ${image.containers} 个容器正在使用它，删除可能会失败。`
    : "删除后需要重新拉取才能再使用。";
  const accepted = await confirmBox(`删除镜像 ${label}`, body, "删除");
  if (!accepted) return;
  state.pending.set(id, "remove-image");
  render();
  try {
    await api(`/api/images/${id}/remove`, { method: "POST" });
    toast(`${label} 已删除`);
    await loadSnapshot();
  } catch (error) {
    toast(shortText(error.message), "bad");
  } finally {
    state.pending.delete(id);
    render();
  }
}

async function loadLogs(id, silent = false) {
  const pre = document.getElementById("logs-body");
  const follow = document.getElementById("logs-follow").checked;
  const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48;
  const previousScroll = pre.scrollTop;
  if (!silent) pre.textContent = "正在读取…";
  try {
    const data = await api(`/api/containers/${id}/logs?tail=300`);
    pre.textContent = data.text?.trim() ? data.text : "这个容器还没有日志。";
    if (follow && (nearBottom || !silent)) pre.scrollTop = pre.scrollHeight;
    else pre.scrollTop = previousScroll;
  } catch (error) {
    if (!silent) pre.textContent = shortText(error.message);
  }
}

function stopLogFollow() {
  clearInterval(state.logsTimer);
  state.logsTimer = 0;
}

function openLogs(id) {
  const container = containerById(id);
  state.logsId = id;
  document.getElementById("logs-title").textContent = `${container?.name || id} 的日志`;
  document.getElementById("logs-sub").textContent = "每 2 秒读取最近 300 行";
  const dialog = document.getElementById("logs-dialog");
  if (!dialog.open) dialog.showModal();
  loadLogs(id);
  stopLogFollow();
  state.logsTimer = setInterval(() => {
    if (!dialog.open || state.logsId !== id) {
      stopLogFollow();
      return;
    }
    loadLogs(id, true);
  }, 2000);
}

function commandText(detail) {
  const entry = Array.isArray(detail.entrypoint) ? detail.entrypoint.join(" ") : "";
  const cmd = Array.isArray(detail.cmd) ? detail.cmd.join(" ") : "";
  return [entry, cmd].filter(Boolean).join(" ") || "—";
}

function fillDetail(detail) {
  const body = document.getElementById("detail-body");
  const rows = [
    ["状态", STATE_LABEL[detail.status] || detail.status || "—"],
    ["镜像", detail.image || "—"],
    ["启动时间", formatTime(detail.startedAt)],
    ["退出时间", formatTime(detail.finishedAt)],
    ["退出码", detail.exitCode == null ? "—" : String(detail.exitCode)],
    ["重启策略", detail.restart || "no"],
    ["网络", (detail.networks || []).join("、") || "—"],
    ["命令", commandText(detail)],
    ["容器 ID", detail.id || "—"],
  ];
  const kv = el("div", { class: "kv" });
  for (const [key, value] of rows) {
    kv.append(el("div", { class: "k" }, [key]), el("div", { class: "v" }, [value]));
  }

  const ports = el("div", { class: "block" }, [el("h4", {}, ["端口映射"])]);
  const mappings = Object.entries(detail.ports || {});
  if (!mappings.length) {
    ports.append(el("div", { class: "status-raw" }, ["没有声明端口"]));
  } else {
    const wrap = el("div", { class: "ports" });
    for (const [containerPort, hosts] of mappings) {
      if (!hosts || !hosts.length) {
        wrap.append(el("span", { class: "port" }, [`${containerPort} 未映射`]));
      } else {
        for (const host of hosts) {
          wrap.append(el("span", { class: "port" }, [`${host.HostIp || "0.0.0.0"}:${host.HostPort} → ${containerPort}`]));
        }
      }
    }
    ports.append(wrap);
  }

  const mounts = el("div", { class: "block" }, [el("h4", {}, ["挂载"])]);
  if (!detail.mounts?.length) {
    mounts.append(el("div", { class: "status-raw" }, ["没有挂载"]));
  } else {
    for (const mount of detail.mounts) {
      const source = mount.name || mount.source || "匿名卷";
      mounts.append(el("div", { class: "mount" }, [
        el("div", {}, [el("b", {}, [source]), ` → ${mount.destination}`]),
        el("div", { class: "status-raw" }, [`${mount.type || "volume"} · ${mount.rw ? "可写" : "只读"}`]),
      ]));
    }
  }
  body.replaceChildren(kv, ports, mounts);
}

async function openDetail(id) {
  state.detailId = id;
  const container = containerById(id);
  document.getElementById("detail-title").textContent = container?.name || "容器详情";
  document.getElementById("detail-sub").textContent = container?.image || "";
  const body = document.getElementById("detail-body");
  body.replaceChildren(el("div", { class: "status-raw" }, ["正在读取详情…"]));
  const dialog = document.getElementById("detail-dialog");
  if (!dialog.open) dialog.showModal();
  try {
    fillDetail(await api(`/api/containers/${id}`));
  } catch (error) {
    body.replaceChildren(el("div", { class: "status-raw" }, [shortText(error.message)]));
  }
}

function fieldInput(placeholder, field, type = "text") {
  return el("input", {
    type,
    placeholder,
    "data-field": field,
    autocomplete: "off",
    spellcheck: "false",
  });
}

function removeRowButton() {
  return el("button", { type: "button", class: "btn", "data-remove-row": "1" }, ["移除"]);
}

function addPortRow() {
  const row = el("div", { class: "pair ports" }, [
    fieldInput("主机端口", "host"),
    fieldInput("容器端口", "container"),
    el("select", { "data-field": "protocol" }, [
      el("option", { value: "tcp" }, ["tcp"]),
      el("option", { value: "udp" }, ["udp"]),
    ]),
    removeRowButton(),
  ]);
  document.getElementById("deploy-ports").append(row);
  return row;
}

function addEnvRow() {
  const row = el("div", { class: "pair env" }, [
    fieldInput("名称，如 TZ", "key"),
    fieldInput("值", "value"),
    removeRowButton(),
  ]);
  document.getElementById("deploy-env").append(row);
  return row;
}

function addVolumeRow() {
  const row = el("div", { class: "pair volume" }, [
    fieldInput("卷名或 WSL 路径", "source"),
    fieldInput("容器内路径，如 /data", "target"),
    removeRowButton(),
  ]);
  document.getElementById("deploy-volumes").append(row);
  return row;
}

function fillRow(row, values) {
  for (const [field, value] of Object.entries(values)) {
    const input = row.querySelector(`[data-field="${field}"]`);
    if (input) input.value = value ?? "";
  }
}

function replaceRows(containerId, items, addRow) {
  document.getElementById(containerId).replaceChildren();
  if (!items.length) {
    addRow();
    return;
  }
  for (const item of items) fillRow(addRow(), item);
}

function hideDeployProgress() {
  const box = document.getElementById("deploy-progress");
  box.hidden = true;
  document.getElementById("deploy-progress-bar").classList.remove("indeterminate");
  document.getElementById("deploy-progress-bar").style.width = "0";
}

function showDeployProgress(message, percent) {
  const box = document.getElementById("deploy-progress");
  const bar = document.getElementById("deploy-progress-bar");
  box.hidden = false;
  document.getElementById("deploy-progress-label").textContent = message || "正在部署…";
  if (percent == null) {
    bar.classList.add("indeterminate");
    bar.style.width = "";
  } else {
    bar.classList.remove("indeterminate");
    bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  }
}

function splitImageRef(image) {
  let suffix = "";
  let name = image.trim();
  const slash = name.lastIndexOf("/");
  const tail = name.slice(slash + 1);
  const colon = tail.lastIndexOf(":");
  if (colon >= 0) {
    suffix = tail.slice(colon);
    name = name.slice(0, name.length - suffix.length);
  }
  const head = name.split("/")[0];
  if (head && name.includes("/") && (head.includes(".") || head.includes(":") || head === "localhost")) {
    return { registry: head, path: name.slice(head.length + 1), suffix };
  }
  return { registry: "", path: name, suffix };
}

function applyMirror(image, mirrorId) {
  const mirror = MIRRORS.find((item) => item.id === mirrorId) || MIRRORS[0];
  const { registry, path, suffix } = splitImageRef(image);
  const knownHost = MIRRORS.some((item) => item.host && item.host === registry);
  if (registry && !knownHost && !OFFICIAL_REGISTRIES.has(registry)) return image.trim();
  if (!path) return image.trim();
  if (!mirror.host) {
    const shortPath = path.startsWith("library/") ? path.slice("library/".length) : path;
    return shortPath + suffix;
  }
  const repo = path.includes("/") ? path : `library/${path}`;
  return `${mirror.host}/${repo}${suffix}`;
}

function restoreMirrorChoice() {
  const select = document.getElementById("deploy-mirror");
  const saved = localStorage.getItem(MIRROR_KEY);
  select.value = MIRRORS.some((item) => item.id === saved) ? saved : "1ms";
}

function updateMirrorPreview() {
  const image = document.getElementById("deploy-image").value.trim();
  const mirrorId = document.getElementById("deploy-mirror").value;
  const node = document.getElementById("deploy-mirror-preview");
  if (!image) {
    node.textContent = "Docker Hub 上的短名字会改成所选镜像源的地址，上次的选择会记住。";
    return;
  }
  const resolved = applyMirror(image, mirrorId);
  node.textContent = `实际使用 ${resolved}`;
}

function fillMirrorSelect() {
  const select = document.getElementById("deploy-mirror");
  select.replaceChildren(
    ...MIRRORS.map((item) => el("option", { value: item.id }, [item.host ? `${item.label} · ${item.host}` : item.label])),
  );
  restoreMirrorChoice();
  updateMirrorPreview();
}

function clearDeployForm() {
  document.getElementById("deploy-image").value = "";
  document.getElementById("deploy-name").value = "";
  document.getElementById("deploy-restart").value = "unless-stopped";
  document.getElementById("deploy-pull").checked = false;
  document.getElementById("deploy-command").value = "";
  restoreMirrorChoice();
  replaceRows("deploy-ports", [], addPortRow);
  replaceRows("deploy-env", [], addEnvRow);
  replaceRows("deploy-volumes", [], addVolumeRow);
  showDeployError("");
  hideDeployProgress();
  updateMirrorPreview();
}

function fillDeployForm(spec) {
  clearDeployForm();
  document.getElementById("deploy-image").value = spec.image || "";
  document.getElementById("deploy-name").value = spec.name || "";
  if ([...document.getElementById("deploy-restart").options].some((option) => option.value === spec.restart)) {
    document.getElementById("deploy-restart").value = spec.restart;
  }
  document.getElementById("deploy-command").value = spec.command || "";
  const matched = MIRRORS.find((item) => item.host && splitImageRef(spec.image || "").registry === item.host);
  if (matched) document.getElementById("deploy-mirror").value = matched.id;
  updateMirrorPreview();
  replaceRows("deploy-ports", spec.ports || [], addPortRow);
  replaceRows("deploy-env", spec.env || [], addEnvRow);
  replaceRows("deploy-volumes", (spec.volumes || []).map((item) => ({ source: item.source, target: item.target })), addVolumeRow);
}

function showDeployError(message) {
  const node = document.getElementById("deploy-error");
  node.hidden = !message;
  node.textContent = message || "";
}

function rowValues(selector) {
  return [...document.querySelectorAll(selector)].map((row) => {
    const values = {};
    for (const input of row.querySelectorAll("[data-field]")) values[input.dataset.field] = input.value.trim();
    return values;
  });
}

function collectDeploy() {
  const image = document.getElementById("deploy-image").value.trim();
  const name = document.getElementById("deploy-name").value.trim();
  if (!image || !name) return { error: "请填写镜像和容器名称" };
  const ports = [];
  for (const row of rowValues("#deploy-ports .pair")) {
    if (!row.host && !row.container) continue;
    if (!row.host || !row.container) return { error: "端口要同时填写主机端口和容器端口" };
    const host = Number(row.host);
    const container = Number(row.container);
    if (!Number.isInteger(host) || !Number.isInteger(container) || host < 1 || host > 65535 || container < 1 || container > 65535) {
      return { error: "端口必须是 1 到 65535 的数字" };
    }
    ports.push({ host, container, protocol: row.protocol || "tcp" });
  }
  const env = [];
  for (const row of rowValues("#deploy-env .pair")) {
    if (!row.key && !row.value) continue;
    if (!row.key) return { error: "环境变量需要名称" };
    env.push({ key: row.key, value: row.value });
  }
  const volumes = [];
  for (const row of rowValues("#deploy-volumes .pair")) {
    if (!row.source && !row.target) continue;
    if (!row.source || !row.target) return { error: "数据卷要同时填写来源和容器内路径" };
    volumes.push({ source: row.source, target: row.target });
  }
  return {
    body: {
      image,
      name,
      restart: document.getElementById("deploy-restart").value,
      pull: document.getElementById("deploy-pull").checked,
      mirror: document.getElementById("deploy-mirror").value,
      ports,
      env,
      volumes,
      command: document.getElementById("deploy-command").value.trim(),
    },
  };
}

document.getElementById("refresh-btn").addEventListener("click", () => {
  loadSnapshot();
  loadStats();
});

document.getElementById("deploy-open").addEventListener("click", () => openDeploy());

document.getElementById("deploy-mirror").addEventListener("change", () => {
  localStorage.setItem(MIRROR_KEY, document.getElementById("deploy-mirror").value);
  updateMirrorPreview();
});

document.getElementById("deploy-image").addEventListener("input", updateMirrorPreview);

document.querySelector(".tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-tab]");
  if (!button) return;
  setTab(button.dataset.tab);
});

document.getElementById("deploy").addEventListener("click", (event) => {
  const add = event.target.closest("[data-add]");
  if (add) {
    if (add.dataset.add === "port") addPortRow();
    else if (add.dataset.add === "env") addEnvRow();
    else addVolumeRow();
    return;
  }
  const remove = event.target.closest("[data-remove-row]");
  if (remove) remove.closest(".pair").remove();
});

async function readDeployStream(response) {
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "部署没有完成");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let donePayload = null;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.event === "error") throw new Error(event.message || "部署没有完成");
      if (event.event === "done") donePayload = event;
      const percent = Number.isInteger(event.percent) ? event.percent : null;
      if (event.message) showDeployProgress(event.message, percent);
    }
  }
  if (!donePayload) throw new Error("部署没有完成");
  return donePayload;
}

document.getElementById("deploy").addEventListener("submit", async (event) => {
  event.preventDefault();
  const collected = collectDeploy();
  if (collected.error) {
    showDeployError(collected.error);
    return;
  }
  const existing = (state.snapshot?.containers || []).find((item) => item.name === collected.body.name);
  if (existing) {
    const accepted = await confirmBox(
      `替换容器 ${collected.body.name}`,
      "会先停止并删除同名容器，再用这张表单重新创建。命名数据卷会保留。",
      "替换并启动",
    );
    if (!accepted) return;
    collected.body.replace = true;
    state.quietIds.add(existing.id);
    state.quietNames.add(existing.name);
  }
  const submit = document.getElementById("deploy-submit");
  submit.disabled = true;
  submit.textContent = collected.body.pull ? "正在拉取并部署…" : "正在部署…";
  showDeployError("");
  showDeployProgress(collected.body.pull ? "正在拉取镜像…" : "正在启动容器…", null);
  try {
    const response = await fetch("/api/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Docker-UI": "1" },
      body: JSON.stringify(collected.body),
    });
    await readDeployStream(response);
    toast(`${collected.body.name} 已部署`);
    clearDeployForm();
    setTab("containers");
    await loadSnapshot();
    loadStats();
  } catch (error) {
    showDeployError(error.message || "部署没有完成");
  } finally {
    submit.disabled = false;
    submit.textContent = "部署并启动";
    if (document.getElementById("deploy-error").hidden) hideDeployProgress();
  }
});

document.getElementById("filters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  state.filter = button.dataset.filter;
  for (const chip of document.querySelectorAll(".chip")) chip.classList.toggle("on", chip === button);
  renderContainers();
});

document.getElementById("search").addEventListener("input", (event) => {
  state.query = event.target.value;
  if (state.snapshot) render();
});

listEl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button || button.disabled) return;
  const { action, id } = button.dataset;
  if (!id) return;
  if (action === "logs") openLogs(id);
  else if (action === "detail") openDetail(id);
  else if (action === "remove-image") removeImage(id);
  else if (action === "remove-volume") removeVolume(id);
  else if (action === "deploy-image") openDeploy(imageRef(imageById(id)));
  else runAction(action, id);
});

async function removeVolume(name) {
  const volume = state.volumes.find((item) => item.name === name);
  const label = volume?.anonymous ? `${name.slice(0, 12)}…` : name;
  const accepted = await confirmBox(`删除数据卷 ${label}`, "删除后，卷里的数据找不回来。", "删除");
  if (!accepted) return;
  state.pending.set(name, "remove-volume");
  render();
  try {
    await api(`/api/volumes/${encodeURIComponent(name)}/remove`, { method: "POST" });
    toast(`${label} 已删除`);
    await loadVolumes(false);
    await loadSnapshot();
  } catch (error) {
    toast(shortText(error.message), "bad");
  } finally {
    state.pending.delete(name);
    render();
  }
}

document.getElementById("detail-redeploy").addEventListener("click", async () => {
  const id = state.detailId;
  if (!id) return;
  const button = document.getElementById("detail-redeploy");
  button.disabled = true;
  try {
    const spec = await api(`/api/containers/${id}/spec`);
    document.getElementById("detail-dialog").close();
    fillDeployForm(spec);
    setTab("deploy");
    document.getElementById("deploy-name").focus();
  } catch (error) {
    toast(shortText(error.message), "bad");
  } finally {
    button.disabled = false;
  }
});

document.getElementById("alerts").addEventListener("click", (event) => {
  const button = event.target.closest("[data-dismiss]");
  if (!button) return;
  state.alerts = state.alerts.filter((item) => item.key !== button.dataset.dismiss);
  persistWatch();
  renderAlerts();
});

document.getElementById("logs-dialog").addEventListener("close", stopLogFollow);

document.getElementById("logs-refresh").addEventListener("click", () => {
  if (state.logsId) loadLogs(state.logsId);
});

document.getElementById("logs-copy").addEventListener("click", async () => {
  const text = document.getElementById("logs-body").textContent || "";
  try {
    await navigator.clipboard.writeText(text);
    toast("日志已复制");
  } catch {
    toast("浏览器没有允许复制", "bad");
  }
});

for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

fillMirrorSelect();
addPortRow();
addEnvRow();
addVolumeRow();
try {
  state.knownStates = JSON.parse(sessionStorage.getItem(STATE_KEY) || "null");
  state.alerts = JSON.parse(sessionStorage.getItem(ALERT_KEY) || "[]");
} catch {
  state.knownStates = null;
  state.alerts = [];
}
renderAlerts();
loadSnapshot();
loadStats();
setInterval(loadSnapshot, 5000);
setInterval(loadStats, 7000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    loadSnapshot();
    loadStats();
  }
});
