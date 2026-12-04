// Wake-on-LAN – user interface.
// Everything the browser can't do (UDP packets, ping, files, updates) is a Rust
// command in src-tauri/src/main.rs, called with invoke("name", { args }).

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const REFRESH_MS = 10_000;            // how often to check the status of all devices
const WAKE_TIMEOUT_S = 180;           // how long to wait after waking before giving up
const WAKE_POLL_MS = 3_000;
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
const SEEN_SAVE_MS = 5 * 60 * 1000;   // how often "last seen" times are written to disk
const SCHEDULE_CHECK_MS = 20_000;     // how often scheduled wakes are checked

const app = {
  snap: null,            // version, release, data_dir, is_custom, repo_url
  devices: [],           // see normalizeDevice() in util.js
  settings: {},          // { lang, advanced, sort, close_action, schedules }
  history: [],           // { time, device_id, name, result, secs, via }
  states: {},            // id -> "online" | "offline" | "waking"
  waking: new Set(),     // ids we are currently waking
  selected: null,        // id of the device in the form, null = new device
  checking: false,
  updating: false,
  seenSaved: 0,
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const byId = (id) => app.devices.find((d) => d.id === id);

// ================= start =================
async function init() {
  applySnapshot(await invoke("get_state"));
  wireUi();
  await listen("close-requested", onCloseRequested);
  await invoke("ui_ready");
  setStatus(t("idle"));
  checkAll();
  setInterval(checkAll, REFRESH_MS);
  setInterval(runSchedules, SCHEDULE_CHECK_MS);
  runSchedules();
  setTimeout(() => checkUpdates(false), 2000);
  setInterval(() => checkUpdates(false), UPDATE_CHECK_MS);
}

function applySnapshot(snap) {
  app.snap = snap;
  const raw = Array.isArray(snap.devices) ? snap.devices : [];
  app.devices = raw.filter((d) => d && typeof d.mac === "string").map(normalizeDevice);
  app.settings = snap.settings || {};
  if (!Array.isArray(app.settings.schedules)) app.settings.schedules = [];
  app.history = Array.isArray(snap.history) ? snap.history : [];
  setLanguage(app.settings.lang);
  app.states = {};
  app.waking.clear();
  // Older versions saved devices without an id or with 255.255.255.255 as the broadcast.
  if (JSON.stringify(raw) !== JSON.stringify(app.devices)) saveDevicesQuiet();
  render();
  newDevice();
}

function versionLabel() {
  return app.snap.release ? `v${app.snap.version}` : t("dev_build");
}

// ================= rendering =================
function render() {
  document.querySelectorAll("[data-t]").forEach((n) => {
    n.textContent = t(n.dataset.t);
    if (n.dataset.icon) n.prepend(icon(n.dataset.icon));
  });
  if (!$("#search-box > .ic")) $("#search-box").prepend(icon("search"));
  document.querySelectorAll("[data-tp]").forEach((n) => (n.placeholder = t(n.dataset.tp)));
  document.querySelectorAll("[data-tt]").forEach((n) => (n.title = t(n.dataset.tt)));
  $("#f-icon").replaceChildren(...Object.keys(ICONS).map((key) =>
    el("option", { value: key, textContent: t(`icon_${key}`) })));
  if (byId(app.selected)) $("#f-icon").value = byId(app.selected).icon;
  renderMenu();
  renderForm();
  renderDevices();
  invoke("set_tray_text", { show: t("tray_show"), quit: t("tray_quit") }).catch((e) => console.error(e));
  $("#folder-note").textContent = app.snap.is_custom ? t("data_folder_note", { path: app.snap.data_dir }) : "";
}

function renderMenu() {
  const menus = [
    ["menu_file", [
      ["menu_import", importDevices],
      ["menu_export", exportDevices, !app.devices.length],
      "-",
      ["menu_data_folder", chooseDataFolder],
      ["menu_default_folder", useDefaultFolder, !app.snap.is_custom],
      ["menu_open_folder", () => invoke("open_data_folder").catch(showError)],
      "-",
      ["menu_settings", openSettings],
      "-",
      ["menu_exit", () => invoke("quit_app")],
    ]],
    ["menu_tools", [
      ["menu_scan", openScan],
      ["menu_schedule", openSchedules],
      ["menu_history", () => openHistory(null)],
      "-",
      ["menu_diag", openDiagnostics],
      ["menu_shortcut", createShortcut],
    ]],
    ["menu_language", Object.entries(LANGUAGES).map(([code, name]) => ({ label: name, check: code === currentLang, run: () => changeLanguage(code) }))],
    ["menu_help", [
      ["menu_updates", () => checkUpdates(true)],
      ["menu_github", () => invoke("open_github").catch(showError)],
      "-",
      ["menu_about", showAbout],
    ]],
  ];

  const bar = $("#menubar");
  bar.replaceChildren();
  for (const [titleKey, items] of menus) {
    const menu = el("div", { className: "menu" });
    const button = el("button", { textContent: t(titleKey) });
    const list = el("div", { className: "menu-items" });
    fillMenu(list, items);
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      const wasOpen = menu.classList.contains("open");
      closeMenus();
      if (!wasOpen) menu.classList.add("open");
    });
    // Moving over another title while a menu is open switches to it, like a native menu bar.
    button.addEventListener("mouseenter", () => {
      if (document.querySelector(".menu.open") && !menu.classList.contains("open")) {
        closeMenus();
        menu.classList.add("open");
      }
    });
    menu.append(button, list);
    bar.append(menu);
  }
}

/** items: "-" | [labelKey, run, disabled?] | { label, run, disabled?, check? } */
function fillMenu(list, items) {
  list.replaceChildren();
  for (const item of items) {
    if (item === "-") { list.append(el("hr")); continue; }
    const { label, run, disabled, check } = Array.isArray(item)
      ? { label: t(item[0]), run: item[1], disabled: item[2] }
      : item;
    const entry = el("button", { textContent: label, disabled: !!disabled });
    if (check !== undefined) entry.className = check ? "check on" : "check";
    entry.addEventListener("click", (e) => { e.stopPropagation(); closeMenus(); run(); });
    list.append(entry);
  }
}

function closeMenus() {
  document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open"));
  $("#ctx").hidden = true;
}

function stateOf(d) {
  if (app.states[d.id]) return app.states[d.id];
  return d.ip ? "unknown" : "noip";
}

const STATE_ORDER = { online: 0, waking: 1, offline: 2, unknown: 3, noip: 4 };

function sortDevices(list) {
  const sort = app.settings.sort;
  if (!sort) return list;
  const key = {
    state: (d) => STATE_ORDER[stateOf(d)],
    name: (d) => d.name.toLowerCase(),
    ip: (d) => (d.ip ? ipKey(d.ip) : "~~"),
    mac: (d) => d.mac,
    seen: (d) => (stateOf(d) === "online" ? -Infinity : -(d.last_seen || -Infinity)),
  }[sort.key];
  if (!key) return list;
  return [...list].sort((a, b) => {
    const x = key(a), y = key(b);
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
  });
}

function lastSeenText(d) {
  if (stateOf(d) === "online") return t("seen_now");
  if (!d.last_seen) return "—";
  const secs = Math.round((d.last_seen - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(currentLang, { numeric: "auto" });
  const abs = Math.abs(secs);
  if (abs < 60) return rtf.format(0, "minute");
  if (abs < 3600) return rtf.format(Math.round(secs / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), "hour");
  return rtf.format(Math.round(secs / 86400), "day");
}

function renderDevices() {
  const q = $("#search").value.trim().toLowerCase();
  const visible = sortDevices(app.devices.filter((d) =>
    !q || [d.name, d.ip, d.mac, d.group].some((v) => v.toLowerCase().includes(q))));

  document.querySelectorAll("th[data-sort]").forEach((th) => {
    const s = app.settings.sort;
    th.className = s && s.key === th.dataset.sort ? (s.dir > 0 ? "sorted asc" : "sorted desc") : "";
  });

  const body = $("#devices tbody");
  body.replaceChildren();
  const groups = new Map();
  for (const d of visible) {
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group).push(d);
  }
  const useGroups = app.devices.some((d) => d.group);
  const names = [...groups.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
  for (const name of names) {
    const members = groups.get(name);
    if (useGroups) body.append(groupRow(name, members));
    for (const d of members) body.append(deviceRow(d));
  }

  $("#empty").hidden = visible.length > 0;
  $("#empty").textContent = app.devices.length ? t("empty_search") : t("empty");
  $("#groups").replaceChildren(...[...new Set(app.devices.map((d) => d.group).filter(Boolean))].map((g) => el("option", { value: g })));
}

function groupRow(name, members) {
  const running = members.filter((d) => stateOf(d) === "online").length;
  const wakeAll = el("button", { className: "small quiet", textContent: t("b_wake_group") });
  wakeAll.prepend(icon("power"));
  wakeAll.addEventListener("click", (e) => { e.stopPropagation(); wakeGroup(name); });
  // One LED per device, like the front panel of a switch.
  const panel = el("span", { className: "panel" }, ...members.map((d) => el("span", { className: `led ${stateOf(d)}`, title: d.name })));
  return el("tr", { className: "group-row" },
    el("td", { colSpan: 5 },
      el("span", { className: "group-head" },
        el("span", { className: "group-name", textContent: name || t("no_group") }),
        panel,
        el("span", { className: "group-count", textContent: t("group_count", { running, total: members.length }) }),
        el("span", { className: "spacer" }),
        wakeAll)));
}

function deviceRow(d) {
  const state = stateOf(d);
  const name = el("td", {}, el("span", { className: "name" }, icon(ICONS[d.icon]), d.name));
  if (d.notify) name.firstChild.append(el("span", { className: "bell", title: t("ctx_notify") }, icon("bell")));
  const row = el("tr", { className: d.id === app.selected ? "selected" : "" },
    el("td", {}, el("span", { className: `state ${state}` }, el("span", { className: `led ${state}` }), t(`st_${state}`))),
    name,
    el("td", { className: "mono", textContent: d.ip }),
    el("td", { className: "mono", textContent: d.mac }),
    el("td", { className: "muted", textContent: lastSeenText(d) }),
  );
  row.addEventListener("click", () => select(d.id));
  row.addEventListener("dblclick", () => { select(d.id); wakeDevice(d); });
  row.addEventListener("contextmenu", (e) => { e.preventDefault(); select(d.id); openRowMenu(d, e.clientX, e.clientY); });
  return row;
}

/** tone: "online" (green LED), "offline" (dark LED) or "waking" (blinking), none = no LED. */
function setStatus(text, tone) {
  $("#status").textContent = text;
  $("#status-led").hidden = !tone;
  $("#status-led").className = `led ${tone || ""}`;
}

// ================= right-click menu =================
function openRowMenu(d, x, y) {
  closeMenus();
  const ctx = $("#ctx");
  const connect = [["b_rdp", () => openRdp(d), !d.ip]];
  for (const kind of ACTIONS) if (d.actions.includes(kind)) connect.push([`ctx_${kind}`, () => openConnection(d, kind), !d.ip]);
  fillMenu(ctx, [
    ["b_wake", () => wakeDevice(d)],
    ...connect,
    ["ctx_check", () => checkOne(d), !d.ip],
    "-",
    ["ctx_copy_ip", () => copyText(d.ip), !d.ip],
    ["ctx_copy_mac", () => copyText(d.mac)],
    ["ctx_duplicate", () => duplicateDevice(d)],
    ["ctx_history", () => openHistory(d)],
    { label: t("ctx_notify"), check: d.notify, run: () => toggleNotify(d) },
    "-",
    ["b_delete", () => deleteDevice(d)],
  ]);
  ctx.hidden = false;
  const { width, height } = ctx.getBoundingClientRect();
  ctx.style.left = `${Math.min(x, innerWidth - width - 4)}px`;
  ctx.style.top = `${Math.min(y, innerHeight - height - 4)}px`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus(t("copied", { text }));
  } catch (e) {
    showError(e);
  }
}

/** Fills the form with a copy of the device as a new one. IP and MAC stay empty. */
function duplicateDevice(d) {
  newDevice();
  fillForm({ ...d, name: t("copy_name", { name: d.name }), ip: "", mac: "" });
  renderForm();
  $("#f-ip").focus();
  setStatus(t("duplicated", { name: d.name }));
}

async function toggleNotify(d) {
  d.notify = !d.notify;
  await saveDevices();
  renderDevices();
  setStatus(t(d.notify ? "notify_on" : "notify_off", { name: d.name }));
}

// ================= form =================
function wireUi() {
  $("#b-new").addEventListener("click", () => { newDevice(); $("#f-name").focus(); });
  $("#b-save").addEventListener("click", saveCurrent);
  $("#b-delete").addEventListener("click", () => { const d = byId(app.selected); if (d) deleteDevice(d); });
  $("#b-wake").addEventListener("click", wakeFromForm);
  $("#b-rdp").addEventListener("click", rdpFromForm);
  $("#b-check").addEventListener("click", () => checkAll(true));
  $("#b-findmac").addEventListener("click", () => findMac(false));
  $("#b-scan").addEventListener("click", openScan);
  $("#form").addEventListener("submit", (e) => { e.preventDefault(); saveCurrent(); });
  $("#f-ip").addEventListener("change", () => { if (!$("#f-mac").value.trim()) findMac(true); });
  $("#f-ip").addEventListener("input", renderForm);
  $("#f-adv").addEventListener("change", toggleAdvanced);
  $("#search").addEventListener("input", renderDevices);
  document.querySelectorAll("th[data-sort]").forEach((th) => th.addEventListener("click", () => sortBy(th.dataset.sort)));
  document.addEventListener("click", closeMenus);
  window.addEventListener("blur", closeMenus);
  $(".table-wrap").addEventListener("scroll", closeMenus);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenus();
    // No browser-style reload, find or print in a desktop app.
    if (e.key === "F5" || (e.ctrlKey && ["r", "p", "g"].includes(e.key.toLowerCase()))) e.preventDefault();
    if (e.ctrlKey && e.key.toLowerCase() === "f") { e.preventDefault(); $("#search").focus(); }
    const typing = e.target.closest("input, textarea, select");
    if (!typing && $("#overlay").hidden && e.key === "Delete" && byId(app.selected)) deleteDevice(byId(app.selected));
  });
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("input, textarea, .log")) e.preventDefault();
  });
}

function renderForm() {
  const d = byId(app.selected);
  $("#form-title").textContent = d ? t("edit_device", { name: d.name }) : t("new_device");
  $("#f-adv").checked = !!app.settings.advanced;
  $("#adv").hidden = !app.settings.advanced;
  $("#b-delete").disabled = !d;
  $("#b-rdp").disabled = !$("#f-ip").value.trim();
}

async function toggleAdvanced() {
  app.settings.advanced = $("#f-adv").checked;
  renderForm();
  await saveSettings();
}

async function sortBy(key) {
  const s = app.settings.sort;
  if (!s || s.key !== key) app.settings.sort = { key, dir: 1 };
  else if (s.dir === 1) app.settings.sort = { key, dir: -1 };
  else app.settings.sort = null;
  renderDevices();
  await saveSettings();
}

function fillForm(d) {
  $("#f-name").value = d.name;
  $("#f-ip").value = d.ip;
  $("#f-mac").value = d.mac;
  $("#f-group").value = d.group;
  $("#f-bcast").value = d.broadcast;
  $("#f-port").value = d.port === 9 ? "" : d.port;
  $("#f-check").value = d.check_port ?? "";
  $("#f-rdp").value = d.rdp_port ?? "";
  $("#f-icon").value = d.icon || "pc";
  $("#f-secureon").value = d.secureon || "";
  $("#f-ssh-user").value = d.ssh_user || "";
  for (const kind of ACTIONS) $(`#f-act-${kind}`).checked = (d.actions || ACTIONS).includes(kind);
}

function newDevice() {
  app.selected = null;
  fillForm({ name: "", ip: "", mac: "", icon: "pc", group: "", broadcast: "", port: 9, check_port: null, rdp_port: null });
  renderForm();
  renderDevices();
}

function select(id) {
  const d = byId(id);
  if (!d) return;
  app.selected = id;
  fillForm(d);
  renderForm();
  renderDevices();
}

function parsePort(value, fallback) {
  if (value === "" || value == null) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || n < 1 || n > 65535) throw new Error(t("err_port", { value }));
  return n;
}

/** Reads and validates the form. Throws an Error with a translated message. */
function readForm() {
  const ip = $("#f-ip").value.trim();
  if (ip && !validHost(ip)) throw new Error(t("err_ip", { value: ip }));
  const mac = $("#f-mac").value.trim();
  if (!mac) throw new Error(t("err_mac_empty"));
  if (!MAC_RE.test(mac)) throw new Error(t("err_mac", { value: mac }));
  const broadcast = $("#f-bcast").value.trim();
  if (broadcast && !IP_RE.test(broadcast)) throw new Error(t("err_bcast", { value: broadcast }));
  const secureon = $("#f-secureon").value.trim();
  if (secureon && !validSecureOn(secureon)) throw new Error(t("err_secureon", { value: secureon }));
  const sshUser = $("#f-ssh-user").value.trim();
  if (sshUser && !USER_RE.test(sshUser)) throw new Error(t("err_ssh_user", { value: sshUser }));
  const old = byId(app.selected);
  const normalized = normalizeMac(mac);
  return {
    id: old ? old.id : newId(),
    name: $("#f-name").value.trim() || ip || normalized,
    ip,
    mac: normalized,
    group: $("#f-group").value.trim(),
    broadcast,
    port: parsePort($("#f-port").value.trim(), 9),
    check_port: parsePort($("#f-check").value.trim(), null),
    rdp_port: parsePort($("#f-rdp").value.trim(), null),
    icon: $("#f-icon").value,
    secureon: secureon ? normalizeMac(secureon) : "",
    ssh_user: sshUser,
    actions: ACTIONS.filter((kind) => $(`#f-act-${kind}`).checked),
    last_seen: old ? old.last_seen : null,
    notify: old ? old.notify : false,
  };
}

async function saveDevices() {
  try {
    await invoke("save_devices", { devices: app.devices });
    app.seenSaved = Date.now();
    renderMenu();
    return true;
  } catch (err) {
    await alertBox(t("error"), t("err_save", { err }));
    return false;
  }
}

function saveDevicesQuiet() {
  app.seenSaved = Date.now();
  invoke("save_devices", { devices: app.devices }).catch((e) => console.error(e));
}

async function saveSettings() {
  try { await invoke("save_settings", { settings: app.settings }); } catch (e) { showError(e); }
}

async function saveCurrent() {
  let d;
  try { d = readForm(); } catch (e) { return alertBox(t("error"), e.message); }
  const twin = app.devices.find((x) => x.mac === d.mac && x.id !== d.id);
  if (twin) return alertBox(t("error"), t("err_dup_mac", { name: twin.name }));
  const i = app.devices.findIndex((x) => x.id === d.id);
  const old = app.devices[i];
  if (i >= 0) app.devices[i] = d; else app.devices.push(d);
  if (!(await saveDevices())) return;
  if (!old || old.ip !== d.ip || old.check_port !== d.check_port) delete app.states[d.id];
  app.selected = d.id;
  renderForm();
  renderDevices();
  setStatus(t("saved", { name: d.name }));
  checkAll();
}

async function deleteDevice(d) {
  const answer = await dialog({
    title: t("del_title"),
    message: t("del_q", { name: d.name }),
    buttons: [[t("b_delete"), true, true], [t("cancel"), false]],
  });
  if (!answer) return;
  app.devices = app.devices.filter((x) => x.id !== d.id);
  if (app.selected === d.id) newDevice();
  await saveDevices();
  const before = app.settings.schedules.length;
  app.settings.schedules = app.settings.schedules.filter((s) => s.target !== `device:${d.id}`);
  if (app.settings.schedules.length !== before) await saveSettings();
  renderDevices();
  setStatus(t("deleted", { name: d.name }));
}

// ================= MAC lookup =================
/** Finds the MAC address of the IP / host name in the form. auto = typed IP, MAC empty. */
async function findMac(auto) {
  const host = $("#f-ip").value.trim();
  if (!host) return auto || alertBox(t("b_findmac"), t("findmac_need_ip"));
  if (!validHost(host)) return auto || alertBox(t("error"), t("err_ip", { value: host }));
  const button = $("#b-findmac");
  button.disabled = true;
  setStatus(t("findmac_busy", { host }));
  let mac = null;
  try { mac = await invoke("lookup_mac", { host }); } catch (e) { console.error(e); }
  button.disabled = false;
  if ($("#f-ip").value.trim() !== host) return; // the user typed something else meanwhile
  if (mac) {
    if (!auto || !$("#f-mac").value.trim()) $("#f-mac").value = mac;
    setStatus(t("findmac_ok", { host, mac }));
  } else if (auto) {
    setStatus(t("findmac_fail", { host }).replace(/\n+/g, " "));
  } else {
    alertBox(t("b_findmac"), t("findmac_fail", { host }));
  }
}

// ================= status =================
async function checkAll(manual = false) {
  if (app.checking) return;
  app.checking = true;
  if (manual === true) setStatus(t("checking"));
  try {
    const results = await invoke("check_status", { devices: app.devices });
    let changed = false;
    for (const [id, online] of Object.entries(results)) {
      const d = byId(id);
      if (!d) continue;
      if (app.waking.has(id) && !online) continue; // keep the yellow state while waking
      const before = app.states[id];
      app.states[id] = online ? "online" : "offline";
      if (online) d.last_seen = Date.now();
      if (before && before !== app.states[id]) changed = true;
      if (before === "offline" && online && d.notify && !app.waking.has(id)) {
        notify(t("notify_title"), t("notify_online", { name: d.name }));
      }
    }
    const anyOnline = Object.values(app.states).includes("online");
    if (changed || (anyOnline && Date.now() - app.seenSaved > SEEN_SAVE_MS)) saveDevicesQuiet();
    renderDevices();
    if (manual === true) setStatus(t("checked"));
  } catch (e) {
    console.error(e);
  } finally {
    app.checking = false;
  }
}

async function isOnline(d) {
  const results = await invoke("check_status", { devices: [d] });
  return !!results[d.id];
}

async function checkOne(d) {
  setStatus(t("checking_one", { name: d.name }));
  const online = await isOnline(d);
  if (!app.waking.has(d.id)) app.states[d.id] = online ? "online" : "offline";
  if (online) d.last_seen = Date.now();
  renderDevices();
  setStatus(t(online ? "is_online" : "is_offline", { name: d.name }), online ? "online" : "offline");
}

function notify(title, body) {
  invoke("notify", { title, body }).catch((e) => console.error(e));
}

// ================= wake =================
function wakeFromForm() {
  let d;
  try { d = readForm(); } catch (e) { return alertBox(t("error"), e.message); }
  // An unsaved device has no row, so it gets its own id for the waking state.
  if (!byId(d.id)) d.id = `form:${d.mac}`;
  wakeDevice(d);
}

/** via: "manual", "group" or "schedule" (shown in the history). */
async function wakeDevice(d, via = "manual") {
  if (app.waking.has(d.id)) return setStatus(t("still_waking", { name: d.name }));
  app.waking.add(d.id);
  const log = (result, secs = null) => recordWake(d, result, secs, via);
  try {
    let sent = 0;
    try { sent = await invoke("wake", { device: d }); } catch (e) {
      log("error");
      return via === "manual" ? showError(e) : setStatus(`${d.name}: ${e}`);
    }
    if (!sent) {
      log("error");
      return via === "manual" ? alertBox(t("error"), t("err_send")) : setStatus(`${d.name}: ${t("err_send")}`);
    }

    if (!d.ip) {
      log("sent");
      return setStatus(t("sent_noip", { name: d.name }));
    }
    if (await isOnline(d)) {
      app.states[d.id] = "online";
      log("already");
      return setStatus(t("already", { name: d.name }));
    }

    app.states[d.id] = "waking";
    renderDevices();
    setStatus(t("sent_wait", { name: d.name }), "waking");

    const start = Date.now();
    while ((Date.now() - start) / 1000 < WAKE_TIMEOUT_S) {
      if (await isOnline(d)) {
        const secs = Math.round((Date.now() - start) / 1000);
        app.states[d.id] = "online";
        const saved = byId(d.id);
        if (saved) saved.last_seen = Date.now();
        setStatus(t("woke", { name: d.name, secs }), "online");
        log("ok", secs);
        if (!document.hasFocus() || d.notify) notify(t("notify_title"), t("woke", { name: d.name, secs }));
        return;
      }
      const elapsed = Math.round((Date.now() - start) / 1000);
      setStatus(t("waiting", { name: d.name, elapsed, total: WAKE_TIMEOUT_S }), "waking");
      await new Promise((r) => setTimeout(r, WAKE_POLL_MS));
    }
    app.states[d.id] = "offline";
    setStatus(t("timeout", { name: d.name, secs: WAKE_TIMEOUT_S }), "offline");
    log("timeout", WAKE_TIMEOUT_S);
  } finally {
    app.waking.delete(d.id);
    renderDevices();
  }
}

function wakeGroup(name, via = "group") {
  const members = app.devices.filter((d) => d.group === name);
  members.forEach((d) => wakeDevice(d, via));
  setStatus(t("waking_group", { name: name || t("no_group"), count: members.length }));
}

// ================= remote desktop =================
function rdpFromForm() {
  let d;
  try { d = readForm(); } catch (e) {
    // Only the address and RDP port matter here; the MAC may still be empty.
    d = { ip: $("#f-ip").value.trim(), rdp_port: null };
    try { d.rdp_port = parsePort($("#f-rdp").value.trim(), null); } catch (err) { return alertBox(t("error"), err.message); }
  }
  openRdp(d);
}

async function openRdp(d) {
  if (!d.ip) return alertBox(t("b_rdp"), t("rdp_need_ip"));
  if (!validHost(d.ip)) return alertBox(t("error"), t("err_ip", { value: d.ip }));
  try {
    await invoke("open_rdp", { host: d.ip, port: d.rdp_port });
    setStatus(t("rdp_opened", { host: d.ip }));
  } catch (e) {
    showError(e);
  }
}

/** kind: "share" (File Explorer), "web" (browser) or "ssh" (terminal). */
async function openConnection(d, kind) {
  if (!d.ip) return alertBox(t("error"), t("rdp_need_ip"));
  try {
    if (kind === "share") await invoke("open_share", { host: d.ip });
    if (kind === "web") await invoke("open_web", { host: d.ip });
    if (kind === "ssh") await invoke("open_ssh", { host: d.ip, user: d.ssh_user || null });
    setStatus(t(`opened_${kind}`, { host: d.ip }));
  } catch (e) {
    showError(e);
  }
}

// ================= wake history =================
function recordWake(d, result, secs, via) {
  // Waking straight from an unsaved form isn't saved in the history.
  if (!byId(d.id)) return;
  addHistory(app.history, { time: Date.now(), device_id: d.id, name: d.name, result, secs, via });
  invoke("save_history", { history: app.history }).catch((e) => console.error(e));
}

function historyResult(h) {
  if (h.result === "ok") return t("hist_ok", { secs: h.secs });
  if (h.result === "timeout") return t("hist_timeout", { secs: h.secs });
  return t(`hist_${h.result}`);
}

/** d = null shows every device. */
function openHistory(d) {
  const entries = app.history.filter((h) => !d || h.device_id === d.id).reverse();
  const body = el("tbody", {}, ...entries.map((h) => el("tr", {},
    el("td", { textContent: new Date(h.time).toLocaleString(currentLang) }),
    ...(d ? [] : [el("td", { textContent: byId(h.device_id)?.name || h.name })]),
    el("td", {
      className: h.result === "ok" || h.result === "already" ? "result-ok" : h.result === "sent" ? "" : "result-bad",
      textContent: historyResult(h),
    }),
    el("td", { className: "muted", textContent: t(`via_${h.via}`) }))));
  const area = entries.length
    ? el("div", { className: "list-box" }, el("table", {},
      el("thead", {}, el("tr", {},
        el("th", { textContent: t("hist_time") }),
        ...(d ? [] : [el("th", { textContent: t("col_name") })]),
        el("th", { textContent: t("hist_result") }),
        el("th", { textContent: t("hist_via") }))),
      body))
    : el("p", { className: "muted", textContent: t("hist_empty") });
  const clear = el("button", { textContent: t("hist_clear"), disabled: !entries.length });
  const close = el("button", { className: "primary", textContent: t("close") });
  const box = el("div", { className: "dialog wide" },
    el("h3", { textContent: d ? t("hist_title_one", { name: d.name }) : t("hist_title") }),
    el("p", { className: "note", textContent: t("hist_note", { max: HISTORY_MAX }) }),
    area,
    el("div", { className: "buttons" }, clear, close));
  const { done } = openOverlay(box);
  close.addEventListener("click", done);
  clear.addEventListener("click", async () => {
    done();
    const ok = await dialog({
      title: t("hist_clear"),
      message: d ? t("hist_clear_q_one", { name: d.name }) : t("hist_clear_q"),
      buttons: [[t("hist_clear"), true, true], [t("cancel"), false]],
    });
    if (!ok) return;
    app.history = d ? app.history.filter((h) => h.device_id !== d.id) : [];
    invoke("save_history", { history: app.history }).catch(showError);
    setStatus(t("hist_cleared"));
  });
}

// ================= scheduled wakes =================
function scheduleTarget(s) {
  const [kind, value] = [s.target.slice(0, s.target.indexOf(":")), s.target.slice(s.target.indexOf(":") + 1)];
  if (kind === "group") return { name: value || t("no_group"), devices: app.devices.filter((d) => d.group === value), group: value };
  const d = byId(value);
  return { name: d ? d.name : "?", devices: d ? [d] : [] };
}

function runSchedules() {
  const now = new Date();
  let changed = false;
  for (const s of app.settings.schedules) {
    if (!scheduleDue(s, now)) continue;
    s.last_run = now.getTime();
    changed = true;
    const target = scheduleTarget(s);
    target.devices.forEach((d) => wakeDevice(d, "schedule"));
    if (target.devices.length) setStatus(t("sched_ran", { name: target.name, time: s.time }));
  }
  if (changed) saveSettings();
}

function openSchedules() {
  // Edit a copy; Save writes it back.
  const list = app.settings.schedules.map((s) => ({ ...s, days: [...s.days] }));
  const rows = el("div", { className: "list-box" });
  const targets = [
    ...app.devices.map((d) => [`device:${d.id}`, d.name]),
    ...[...new Set(app.devices.map((d) => d.group))].sort().map((g) => [`group:${g}`, t("sched_group", { name: g || t("no_group") })]),
  ];
  // Monday first; JavaScript numbers the days from Sunday = 0.
  const dayOrder = [1, 2, 3, 4, 5, 6, 0];
  const dayName = (n) => new Date(2026, 11, 6 + n).toLocaleDateString(currentLang, { weekday: "short" });

  const draw = () => {
    rows.replaceChildren();
    if (!list.length) rows.append(el("p", { className: "muted", style: "padding: 10px", textContent: t("sched_empty") }));
    for (const s of list) {
      const enabled = el("input", { type: "checkbox", checked: s.enabled, title: t("sched_enabled") });
      enabled.addEventListener("change", () => (s.enabled = enabled.checked));
      const target = el("select", {}, ...targets.map(([value, label]) => el("option", { value, textContent: label })));
      if (!targets.some(([v]) => v === s.target)) target.prepend(el("option", { value: s.target, textContent: "?" }));
      target.value = s.target;
      target.addEventListener("change", () => (s.target = target.value));
      const time = el("input", { type: "time", value: s.time });
      time.addEventListener("change", () => (s.time = time.value));
      const days = el("div", { className: "days" }, ...dayOrder.map((n) => {
        const box = el("input", { type: "checkbox", checked: s.days.includes(n) });
        const label = el("label", { className: box.checked ? "on" : "" }, box, dayName(n));
        box.addEventListener("change", () => {
          s.days = box.checked ? [...s.days, n] : s.days.filter((x) => x !== n);
          label.className = box.checked ? "on" : "";
        });
        return label;
      }));
      const remove = el("button", { className: "small", textContent: t("b_delete") });
      remove.addEventListener("click", () => { list.splice(list.indexOf(s), 1); draw(); });
      rows.append(el("div", { className: "sched-row" }, enabled, target, time, days, el("span", { className: "grow" }), remove));
    }
  };
  draw();

  const add = el("button", { textContent: t("sched_add"), disabled: !targets.length });
  add.addEventListener("click", () => {
    list.push({ id: newId(), enabled: true, target: targets[0][0], time: "07:30", days: [1, 2, 3, 4, 5], last_run: Date.now() });
    draw();
  });
  const save = el("button", { className: "primary", textContent: t("b_save") });
  const cancel = el("button", { textContent: t("cancel") });
  const warnings = [el("p", { className: "warn", textContent: t("sched_warn") })];
  if (app.settings.close_action === "quit") warnings.push(el("p", { className: "warn", textContent: t("sched_warn_quit") }));
  const box = el("div", { className: "dialog wide" },
    el("h3", { textContent: t("sched_title") }),
    ...warnings,
    rows,
    el("div", { className: "buttons" }, add, el("span", { className: "spacer" }), save, cancel));
  const { done } = openOverlay(box);
  cancel.addEventListener("click", done);
  save.addEventListener("click", async () => {
    if (list.some((s) => !/^\d{2}:\d{2}$/.test(s.time) || !s.days.length)) return alertBox(t("error"), t("sched_invalid"));
    // A new or changed schedule starts counting from now, so a time that has already
    // passed today doesn't run straight away.
    app.settings.schedules = list.map((s) => {
      const old = app.settings.schedules.find((o) => o.id === s.id);
      return old && old.time === s.time && old.days.join() === s.days.join() ? s : { ...s, last_run: Date.now() };
    });
    done();
    await saveSettings();
    setStatus(t("sched_saved", { count: list.filter((s) => s.enabled).length }));
  });
}

// ================= closing, tray and settings =================
async function onCloseRequested() {
  const action = app.settings.close_action || "ask";
  if (action === "tray") return hideToTray();
  if (action === "quit") return invoke("quit_app");

  const remember = el("input", { type: "checkbox" });
  const answer = await dialog({
    title: t("close_title"),
    message: t("close_q"),
    extra: el("label", { className: "option" }, remember, t("close_remember")),
    buttons: [[t("close_tray"), "tray", true], [t("close_quit"), "quit"], [t("cancel"), null]],
  });
  if (!answer) return;
  if (remember.checked) {
    app.settings.close_action = answer;
    await saveSettings();
  }
  if (answer === "tray") hideToTray(); else invoke("quit_app");
}

function hideToTray() {
  closeMenus();
  invoke("hide_window");
  if (!app.settings.tray_hint_shown) {
    app.settings.tray_hint_shown = true;
    saveSettings();
    notify(t("notify_title"), t("tray_hint"));
  }
}

async function openSettings() {
  const radios = ["ask", "tray", "quit"].map((value) => {
    const input = el("input", { type: "radio", name: "close", value, checked: (app.settings.close_action || "ask") === value });
    input.addEventListener("change", async () => {
      app.settings.close_action = value;
      await saveSettings();
    });
    return el("label", { className: "option" }, input, t(`set_close_${value}`));
  });
  const autostart = el("input", { type: "checkbox", checked: await invoke("get_autostart").catch(() => false) });
  autostart.addEventListener("change", async () => {
    try {
      await invoke("set_autostart", { enabled: autostart.checked });
    } catch (e) {
      autostart.checked = !autostart.checked;
      showError(e);
    }
  });
  const close = el("button", { className: "primary", textContent: t("close") });
  const box = el("div", { className: "dialog" },
    el("h3", { textContent: t("menu_settings").replace("…", "") }),
    el("div", { className: "field" }, el("span", { textContent: t("set_close") }), ...radios),
    el("div", { className: "field" },
      el("span", { textContent: t("set_startup") }),
      el("label", { className: "option" }, autostart, t("set_autostart")),
      el("p", { className: "note", textContent: t("set_autostart_note") })),
    el("div", { className: "buttons" }, close));
  const { done } = openOverlay(box);
  close.addEventListener("click", done);
}

// ================= network scan =================
async function openScan() {
  const area = el("div", { className: "scan-area" }, el("p", { className: "muted", textContent: t("scan_busy") }));
  const add = el("button", { className: "primary", textContent: t("scan_add"), disabled: true });
  const close = el("button", { textContent: t("close") });
  const box = el("div", { className: "dialog wide" },
    el("h3", { textContent: t("scan_title") }),
    area,
    el("div", { className: "buttons" }, add, close));
  const { done } = openOverlay(box);
  let open = true;
  close.addEventListener("click", () => { open = false; done(); });

  let found;
  try { found = await invoke("scan_network"); } catch (e) {
    area.replaceChildren(el("p", { textContent: String(e) }));
    return;
  }
  if (!open || $("#overlay").hidden) return;
  if (!found.length) return area.replaceChildren(el("p", { textContent: t("scan_none") }));

  const known = new Set(app.devices.map((d) => d.mac));
  const checks = [];
  const rows = found.map((f) => {
    const exists = known.has(f.mac);
    const box = el("input", { type: "checkbox", disabled: exists });
    if (!exists) checks.push([box, f]);
    box.addEventListener("change", () => (add.disabled = !checks.some(([c]) => c.checked)));
    const row = el("tr", { className: exists ? "muted" : "" },
      el("td", {}, box),
      el("td", { className: "mono", textContent: f.ip }),
      el("td", { className: "mono", textContent: f.mac }),
      el("td", { textContent: f.name || "" }),
      el("td", { textContent: exists ? t("scan_exists") : "" }));
    row.addEventListener("click", (e) => {
      if (exists || e.target === box) return;
      box.checked = !box.checked;
      box.dispatchEvent(new Event("change"));
    });
    return row;
  });
  area.replaceChildren(
    el("p", { className: "muted", textContent: t("scan_result", { count: found.length }) }),
    el("div", { className: "scan-table" },
      el("table", {},
        el("thead", {}, el("tr", {},
          el("th", {}), el("th", { textContent: t("col_ip") }), el("th", { textContent: t("col_mac") }),
          el("th", { textContent: t("scan_host") }), el("th", {}))),
        el("tbody", {}, ...rows))));

  add.addEventListener("click", async () => {
    const chosen = checks.filter(([c]) => c.checked).map(([, f]) => f);
    for (const f of chosen) {
      app.devices.push(normalizeDevice({ name: f.name ? f.name.split(".")[0] : f.ip, ip: f.ip, mac: f.mac }));
    }
    done();
    await saveDevices();
    renderDevices();
    setStatus(t("scan_added", { count: chosen.length }));
    checkAll();
  });
}

// ================= import / export =================
const CSV_COLUMNS = ["name", "ip", "mac", "group", "icon", "broadcast", "port", "check_port", "rdp_port", "secureon", "ssh_user"];

async function exportDevices() {
  const format = await dialog({
    title: t("menu_export").replace("…", ""),
    message: t("export_q"),
    buttons: [["JSON", "json", true], ["CSV", "csv"], [t("cancel"), null]],
  });
  if (!format) return;
  const text = format === "json"
    ? JSON.stringify(app.devices.map(({ last_seen, ...d }) => d), null, 2)
    : [CSV_COLUMNS.join(","), ...app.devices.map((d) => CSV_COLUMNS.map((c) => csvCell(d[c])).join(","))].join("\r\n");
  try {
    const path = await invoke("save_text_file", { name: `wol_devices.${format}`, text });
    if (path) setStatus(t("exported", { count: app.devices.length, path }));
  } catch (e) {
    showError(e);
  }
}

async function importDevices() {
  let text;
  try { text = await invoke("open_text_file"); } catch (e) { return showError(e); }
  if (text == null) return;
  let items;
  try {
    items = text.trimStart().startsWith("[") ? JSON.parse(text) : parseCsv(text);
    if (!Array.isArray(items)) throw new Error();
  } catch {
    return alertBox(t("error"), t("import_bad"));
  }
  let added = 0, updated = 0, skipped = 0;
  for (const item of items) {
    try {
      const mac = String(item.mac ?? "").trim();
      const ip = String(item.ip ?? "").trim();
      if (!MAC_RE.test(mac) || (ip && !validHost(ip))) throw new Error();
      const bcast = String(item.broadcast ?? "").trim();
      const d = normalizeDevice({
        name: String(item.name ?? "").trim(),
        ip,
        mac: normalizeMac(mac),
        group: String(item.group ?? "").trim(),
        broadcast: IP_RE.test(bcast) ? bcast : "",
        port: parsePort(String(item.port ?? "").trim(), 9),
        check_port: parsePort(String(item.check_port ?? "").trim(), null),
        rdp_port: parsePort(String(item.rdp_port ?? "").trim(), null),
        icon: String(item.icon ?? "").trim(),
        secureon: validSecureOn(String(item.secureon ?? "").trim()) ? String(item.secureon).trim() : "",
        ssh_user: USER_RE.test(String(item.ssh_user ?? "").trim()) ? String(item.ssh_user).trim() : "",
        actions: Array.isArray(item.actions) ? item.actions : undefined,
        notify: item.notify === true,
      });
      const old = app.devices.find((x) => x.mac === d.mac);
      if (old) {
        Object.assign(old, { ...d, id: old.id, last_seen: old.last_seen, notify: old.notify || d.notify });
        updated++;
      } else {
        app.devices.push(d);
        added++;
      }
    } catch {
      skipped++;
    }
  }
  if (added || updated) await saveDevices();
  renderDevices();
  if (app.selected) select(app.selected);
  alertBox(t("menu_import").replace("…", ""), t("imported", { added, updated, skipped }));
  checkAll();
}

// ================= language =================
async function changeLanguage(lang) {
  if (lang === currentLang) return;
  setLanguage(lang);
  app.settings.lang = lang;
  await saveSettings();
  render();
  setStatus(t("idle"));
}

// ================= data folder =================
async function chooseDataFolder() {
  let path;
  try { path = await invoke("pick_folder"); } catch (e) { return showError(e); }
  if (!path || path === app.snap.data_dir) return;
  let copy = false;
  if (app.devices.length && !(await invoke("folder_has_devices", { path }))) {
    const answer = await dialog({
      title: t("menu_data_folder").replace("…", ""),
      message: t("copy_devices_q"),
      buttons: [[t("yes"), "yes", true], [t("no"), "no"], [t("cancel"), null]],
    });
    if (answer === null) return;
    copy = answer === "yes";
  }
  await switchDataFolder(path, copy);
}

async function useDefaultFolder() {
  await switchDataFolder(null, false);
}

async function switchDataFolder(path, copy) {
  const lang = currentLang;
  let snap;
  try {
    snap = await invoke("set_data_dir", { path, devices: copy ? app.devices : null });
  } catch (err) {
    return alertBox(t("error"), t("err_save", { err }));
  }
  applySnapshot(snap);
  if (!app.settings.lang) {
    // The new folder has no language yet: keep the current one and save it there.
    app.settings.lang = lang;
    setLanguage(lang);
    saveSettings();
    render();
  }
  setStatus(t("data_folder_note", { path: snap.data_dir }));
  checkAll();
}

// ================= tools =================
async function createShortcut() {
  try {
    await invoke("create_shortcut");
    alertBox(t("menu_shortcut").replace("…", ""), t("shortcut_done"));
  } catch (err) {
    alertBox(t("error"), t("shortcut_err", { err }));
  }
}

function showAbout() {
  alertBox(t("menu_about"), t("about_text", { version: versionLabel() }));
}

let diagListener = null;

async function openDiagnostics() {
  const mac = el("input", { value: $("#f-mac").value.trim(), size: 19, spellcheck: false });
  const ip = el("input", { value: $("#f-ip").value.trim(), size: 15, spellcheck: false });
  const source = el("select", {}, el("option", { value: "", textContent: t("diag_auto") }));
  for (const addr of await invoke("local_ips")) source.append(el("option", { value: addr, textContent: addr }));
  const start = el("button", { className: "primary", textContent: t("diag_start") });
  const log = el("pre", { className: "log mono" });
  const close = el("button", { textContent: t("close") });
  let running = false;

  const line = (text) => { log.textContent += text + "\n"; log.scrollTop = log.scrollHeight; };
  const finished = () => { running = false; start.textContent = t("diag_start"); };

  if (diagListener) diagListener();
  diagListener = await listen("diag", ({ payload: e }) => {
    const src = e.src || t("diag_auto");
    switch (e.kind) {
      case "sent": return line(t("diag_sent", { src, target: e.target, port: e.port }));
      case "error": return line(t("diag_err", { src, target: e.target, port: e.port, err: e.err }));
      case "poll": return line(t("diag_poll", {
        secs: String(e.secs).padStart(4), ping: t(e.ping ? "diag_yes" : "diag_no"),
        ports: e.ports.length ? e.ports.join(", ") : t("diag_none"),
      }));
      case "ok": return line(t("diag_ok", { secs: e.secs }));
      case "timeout": return line(t("diag_timeout", { secs: e.secs }));
      case "stopped": return line(t("diag_stopped"));
      case "finished": return finished();
    }
  });

  start.addEventListener("click", async () => {
    if (running) return invoke("diag_stop");
    const macValue = mac.value.trim();
    const host = ip.value.trim();
    if (!MAC_RE.test(macValue)) return line(t("err_mac", { value: macValue }));
    if (!validHost(host)) return line(t("err_ip", { value: host }));
    log.textContent = "";
    running = true;
    start.textContent = t("diag_stop");
    try {
      await invoke("diag_start", { mac: macValue, ip: host, source: source.value || null });
    } catch (e) {
      finished();
      line(e === "invalid-ip" ? t("err_resolve", { value: host }) : String(e));
    }
  });

  const box = el("div", { className: "dialog wide" },
    el("h3", { textContent: t("diag_title") }),
    el("p", { textContent: t("diag_intro") }),
    el("div", { className: "row" },
      el("label", {}, t("f_mac"), mac),
      el("label", {}, t("col_ip"), ip),
      el("label", {}, t("diag_src"), source),
      start),
    log,
    el("div", { className: "buttons" }, close),
  );
  const { done } = openOverlay(box);
  close.addEventListener("click", () => { invoke("diag_stop"); done(); });
}

// ================= updates =================
async function checkUpdates(manual) {
  if (!app.snap.release) {
    if (manual) alertBox(t("upd_title"), t("upd_dev"));
    return;
  }
  if (app.updating) return;
  let release;
  try {
    release = await invoke("check_update");
  } catch (err) {
    if (manual) alertBox(t("upd_title"), t("upd_check_failed", { err: updateError(err) }));
    return;
  }
  if (!release) {
    if (manual) alertBox(t("upd_title"), t("upd_latest", { version: versionLabel() }));
    return;
  }
  if (app.updating) return;
  const answer = await dialog({
    title: t("upd_title"),
    message: t("upd_available", { new: `v${release.version}`, current: versionLabel() }),
    buttons: [[t("upd_update"), true, true], [t("upd_later"), false]],
  });
  if (answer) installUpdate(release);
}

async function installUpdate(release) {
  app.updating = true;
  const label = el("p", { textContent: t("upd_downloading", { done: "0.0", total: "?" }) });
  const bar = el("div");
  const cancel = el("button", { textContent: t("cancel") });
  const box = el("div", { className: "dialog" },
    el("h3", { textContent: t("upd_title") }), label,
    el("div", { className: "progress" }, bar),
    el("div", { className: "buttons" }, cancel));
  const { done } = openOverlay(box, { closable: false });
  cancel.addEventListener("click", () => invoke("cancel_update"));

  const mb = (n) => (n / 1024 / 1024).toFixed(1);
  const unlisten = await listen("update-progress", ({ payload: p }) => {
    label.textContent = t("upd_downloading", { done: mb(p.done), total: p.total ? mb(p.total) : "?" });
    if (p.total) bar.style.width = `${(100 * p.done) / p.total}%`;
    if (p.total && p.done >= p.total) {
      label.textContent = t("upd_installing");
      cancel.disabled = true;
      bar.parentElement.classList.add("busy");
    }
  });
  try {
    await invoke("install_update", { release }); // on success the app restarts as the new version
  } catch (err) {
    unlisten();
    done();
    app.updating = false;
    if (String(err) !== "cancelled") alertBox(t("upd_title"), t("upd_failed", { err: updateError(err) }));
  }
}

function updateError(err) {
  const text = String(err);
  if (text === "no-asset") return t("upd_no_asset");
  if (text === "bad-file") return t("upd_bad_file");
  if (text.startsWith("not-writable:")) return t("upd_not_writable", { path: text.slice(13) });
  return text;
}

// ================= dialogs =================
/** Shows content in the overlay. Returns { done } to close it. */
function openOverlay(content, { closable = true } = {}) {
  closeMenus();
  const overlay = $("#overlay");
  overlay.replaceChildren(content);
  overlay.hidden = false;
  const onKey = (e) => { if (e.key === "Escape" && closable) done(); };
  function done() {
    overlay.hidden = true;
    overlay.replaceChildren();
    document.removeEventListener("keydown", onKey);
  }
  document.addEventListener("keydown", onKey);
  return { done };
}

/** buttons: [label, value, primary?][]. Resolves with the clicked button's value (Escape = null). */
function dialog({ title, message, buttons, extra = null }) {
  return new Promise((resolve) => {
    const row = el("div", { className: "buttons" });
    const box = el("div", { className: "dialog" },
      el("h3", { textContent: title }), el("p", { textContent: message }), ...(extra ? [extra] : []), row);
    const { done } = openOverlay(box);
    const finish = (value) => { observer.disconnect(); done(); resolve(value); };
    // Escape closes the overlay; treat that as "cancel".
    const observer = new MutationObserver(() => { if ($("#overlay").hidden) { observer.disconnect(); resolve(null); } });
    observer.observe($("#overlay"), { attributes: true, attributeFilter: ["hidden"] });
    for (const [label, value, primary] of buttons) {
      const b = el("button", { textContent: label, className: primary ? "primary" : "" });
      b.addEventListener("click", () => finish(value));
      row.append(b);
    }
    row.querySelector(".primary")?.focus();
  });
}

function alertBox(title, message) {
  return dialog({ title, message, buttons: [[t("ok"), true, true]] });
}

function showError(err) {
  return alertBox(t("error"), String(err));
}

init().catch((e) => {
  document.body.textContent = `Start-up error: ${e}`;
});
