// Small helpers without any UI, shared by app.js and the tests in tests/.

const MAC_RE = /^([0-9A-Fa-f]{2}[:\-.]?){5}[0-9A-Fa-f]{2}$/;
const IP_RE = /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62})(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}))*\.?$/;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

/** Connect options in the right-click menu (besides Remote Desktop, which is always there). */
const ACTIONS = ["share", "web", "ssh"];

/** Device icons: key -> icon name in src/icons.js. */
const ICONS = {
  pc: "monitor", laptop: "laptop", server: "server", nas: "hard-drive", printer: "printer",
  router: "router", camera: "camera", phone: "smartphone", tv: "tv", other: "plug",
};

const HISTORY_MAX = 500;

function newId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

/** An IPv4 address or a host name such as "server1" or "nas.local". */
function validHost(value) {
  if (/^[\d.]+$/.test(value)) return IP_RE.test(value);
  return HOST_RE.test(value);
}

/** A SecureOn password: 6 bytes like a MAC address, or 4 bytes on some cards. */
function validSecureOn(value) {
  if (!/^[0-9A-Fa-f:\-. ]+$/.test(value)) return false;
  const n = value.replace(/[^0-9A-Fa-f]/g, "").length;
  return n === 8 || n === 12;
}

function normalizeMac(mac) {
  const hex = mac.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
  return hex.match(/.{2}/g).join(":");
}

/** Fills in missing fields so every device has the same shape. */
function normalizeDevice(d) {
  return {
    id: d.id || newId(),
    name: d.name || d.ip || d.mac,
    ip: d.ip || "",
    mac: d.mac,
    icon: d.icon in ICONS ? d.icon : guessIcon(d.name || ""),
    group: d.group || "",
    broadcast: d.broadcast === "255.255.255.255" ? "" : d.broadcast || "",
    port: Number(d.port) || 9,
    check_port: d.check_port ?? null,
    rdp_port: d.rdp_port ?? null,
    secureon: d.secureon || "",
    ssh_user: d.ssh_user || "",
    actions: Array.isArray(d.actions) ? d.actions.filter((a) => ACTIONS.includes(a)) : [...ACTIONS],
    last_seen: d.last_seen ?? null,
    notify: !!d.notify,
  };
}

/** A best guess from a host name, e.g. "EPSON14B27F" -> printer. */
function guessIcon(name) {
  const rules = [
    ["nas", /nas|synology|diskstation|qnap|truenas|unraid/i],
    ["printer", /epson|print|canon|brother|^hp|laserjet|officejet|kyocera|xerox/i],
    ["camera", /cam|ipc|hikvision|dahua|nvr|dvr|reolink/i],
    ["router", /router|gateway|fritz|tplink|tp-link|mikrotik|unifi|ubnt|^ap-|openwrt|switch/i],
    ["phone", /iphone|android|galaxy|pixel|phone|redmi/i],
    ["tv", /tv|bravia|webos|chromecast|roku|shield/i],
    ["laptop", /laptop|notebook|macbook|thinkpad|latitude|surface/i],
    ["server", /server|srv|esxi|proxmox|pve|hyper-?v/i],
  ];
  const hit = rules.find(([, re]) => re.test(name));
  return hit ? hit[0] : "pc";
}

/** Sort key that orders IP addresses numerically and host names after them. */
function ipKey(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  return m ? m.slice(1).map((n) => n.padStart(3, "0")).join(".") : `~${ip.toLowerCase()}`;
}

function csvCell(value) {
  const s = value == null ? "" : String(value);
  return /[",;\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Parses CSV with a header row. Accepts "," or ";" (Excel in many languages). */
function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const header = (rows.shift() || []).map((h) => h.trim().replace(/^﻿/, "").toLowerCase().replace(/[\s-]+/g, "_"));
  return rows
    .filter((r) => r.some((c) => c.trim()))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

/**
 * Scheduled wakes. schedule = { enabled, time: "07:30", days: [0-6, 0 = Sunday], last_run }.
 * Due once per day, from its time until 15 minutes later (so a schedule isn't run
 * hours late when the app starts in the afternoon).
 */
const SCHEDULE_GRACE_MS = 15 * 60 * 1000;

function scheduleTimeToday(schedule, now) {
  const [h, m] = schedule.time.split(":").map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  return at;
}

function scheduleDue(schedule, now) {
  if (!schedule.enabled || !/^\d{2}:\d{2}$/.test(schedule.time)) return false;
  if (!schedule.days.includes(now.getDay())) return false;
  const at = scheduleTimeToday(schedule, now).getTime();
  const t = now.getTime();
  return t >= at && t - at < SCHEDULE_GRACE_MS && (schedule.last_run || 0) < at;
}

/** Adds an entry and keeps only the newest HISTORY_MAX. */
function addHistory(history, entry) {
  history.push(entry);
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
  return history;
}

if (typeof module !== "undefined") {
  module.exports = {
    MAC_RE, IP_RE, ACTIONS, ICONS, HISTORY_MAX, validHost, validSecureOn, normalizeMac, normalizeDevice,
    guessIcon, ipKey, csvCell, parseCsv, scheduleDue, addHistory, USER_RE,
  };
}
