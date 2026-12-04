// Tests for src/util.js and src/i18n.js. Run with: node --test "tests/*.test.js"
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const u = require("../src/util.js");

test("host names and IP addresses", () => {
  for (const ok of ["10.10.10.4", "server1", "nas.local", "my-pc.home.lan"]) assert.ok(u.validHost(ok), ok);
  for (const bad of ["", "10.10.10.300", "1.2.3", "a b", "-x", "host;calc", "x_y"]) assert.ok(!u.validHost(bad), bad);
});

test("MAC addresses", () => {
  assert.equal(u.normalizeMac("aa-bb-cc-dd-ee-ff"), "AA:BB:CC:DD:EE:FF");
  assert.equal(u.normalizeMac("AABB.CCDD.EEFF"), "AA:BB:CC:DD:EE:FF");
  assert.ok(u.MAC_RE.test("aabbccddeeff"));
  assert.ok(!u.MAC_RE.test("AA:BB:CC:DD:EE"));
});

test("SecureOn passwords", () => {
  assert.ok(u.validSecureOn("01:02:03:04:05:06"));
  assert.ok(u.validSecureOn("0a-0b-0c-0d"));
  assert.ok(!u.validSecureOn("01:02:03"));
  assert.ok(!u.validSecureOn("zz:02:03:04"));
});

test("old devices get the new fields", () => {
  const d = u.normalizeDevice({ name: "Office server", mac: "02:00:00:00:00:01", ip: "192.168.1.20", broadcast: "255.255.255.255", port: 9, check_port: 3389 });
  assert.ok(d.id);
  assert.equal(d.broadcast, "");
  assert.equal(d.check_port, 3389);
  assert.equal(d.icon, "server");
  assert.deepEqual(d.actions, u.ACTIONS);
  assert.equal(d.notify, false);
  const again = u.normalizeDevice(d);
  assert.deepEqual(again, d, "normalizing twice changes nothing");
});

test("icon guesses", () => {
  assert.equal(u.guessIcon("EPSON14B27F"), "printer");
  assert.equal(u.guessIcon("NASSERVER"), "nas");
  assert.equal(u.guessIcon("DESKTOP-ABC"), "pc");
});

test("CSV export and import", () => {
  assert.equal(u.csvCell('PC "one"; two'), '"PC ""one""; two"');
  const rows = u.parseCsv('﻿Name;IP;MAC;Group\r\n"PC; one";10.0.0.5;aa-bb-cc-dd-ee-ff;Lab\r\n;;;\r\n');
  assert.deepEqual(rows, [{ name: "PC; one", ip: "10.0.0.5", mac: "aa-bb-cc-dd-ee-ff", group: "Lab" }]);
  const comma = u.parseCsv("name,ip,mac\nA,1.2.3.4,AABBCCDDEEFF");
  assert.equal(comma[0].mac, "AABBCCDDEEFF");
});

test("IP sort key", () => {
  const sorted = ["10.0.0.20", "server", "10.0.0.3"].sort((a, b) => (u.ipKey(a) < u.ipKey(b) ? -1 : 1));
  assert.deepEqual(sorted, ["10.0.0.3", "10.0.0.20", "server"]);
});

test("scheduled wakes", () => {
  const s = { enabled: true, time: "07:30", days: [1, 2, 3, 4, 5], last_run: 0 };
  const monday = (h, m) => new Date(2026, 11, 7, h, m); // 7 Dec 2026 is a Monday
  assert.ok(!u.scheduleDue(s, monday(7, 29)), "too early");
  assert.ok(u.scheduleDue(s, monday(7, 30)), "on time");
  assert.ok(u.scheduleDue(s, monday(7, 44)), "a little late is fine");
  assert.ok(!u.scheduleDue(s, monday(7, 46)), "too late");
  assert.ok(!u.scheduleDue({ ...s, last_run: monday(7, 30).getTime() }, monday(7, 31)), "only once a day");
  assert.ok(!u.scheduleDue(s, new Date(2026, 11, 6, 7, 30)), "not on Sunday");
  assert.ok(!u.scheduleDue({ ...s, enabled: false }, monday(7, 30)), "turned off");
});

test("history keeps the newest entries", () => {
  const h = [];
  for (let i = 0; i < u.HISTORY_MAX + 10; i++) u.addHistory(h, { i });
  assert.equal(h.length, u.HISTORY_MAX);
  assert.equal(h[0].i, 10);
});

test("every language has every string, with the same {placeholders}", () => {
  const code = fs.readFileSync(path.join(__dirname, "../src/i18n.js"), "utf8");
  const { STRINGS } = new Function("navigator", "document", `${code}; return { STRINGS };`)({ language: "en" }, { documentElement: {} });
  const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const [lang, strings] of Object.entries(STRINGS)) {
    for (const [key, en] of Object.entries(STRINGS.en)) {
      assert.ok(key in strings, `${lang} is missing ${key}`);
      assert.equal(vars(strings[key]), vars(en), `${lang}.${key} placeholders`);
    }
  }
});

test("every string the UI uses exists", () => {
  const code = fs.readFileSync(path.join(__dirname, "../src/i18n.js"), "utf8");
  const { STRINGS } = new Function("navigator", "document", `${code}; return { STRINGS };`)({ language: "en" }, { documentElement: {} });
  const ui = ["app.js", "index.html"].map((f) => fs.readFileSync(path.join(__dirname, "../src", f), "utf8")).join("\n");
  const used = new Set([
    ...[...ui.matchAll(/\bt\("(\w+)"/g)].map((m) => m[1]),
    ...[...ui.matchAll(/data-t[pt]?="(\w+)"/g)].map((m) => m[1]),
  ]);
  for (const key of used) assert.ok(key in STRINGS.en, `missing string: ${key}`);
});
