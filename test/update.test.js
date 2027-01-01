// Self-update tests. Every key here is made on the spot and thrown away.
"use strict";

const { test, after } = require("node:test");
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn, execFileSync } = require("child_process");
const { createUpdater, supervise, verifyRelease, isNewer, ZIP_NAME } = require("../server/update");

const REPO_ROOT = path.join(__dirname, "..");
const { publicKey: pub, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicKey = pub.export({ type: "spki", format: "der" }).toString("base64");
const sign = (data, key = privateKey) => crypto.sign(null, data, key);
const made = [];
const tmp = () => made[made.push(fs.mkdtempSync(path.join(os.tmpdir(), "idt-update-"))) - 1];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 })));

function makeZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text));
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const pkg = (version, name = "id-tech-classroom-monitor") => JSON.stringify({ name, version });
const release = (version, extra = {}) => ({
  "package.json": pkg(version),
  "server/server.js": `#!/usr/bin/env node\n// ${version}\n`,
  "server/update.js": "// new\n",
  "dashboard/index.html": "<p>new</p>",
  "dashboard/app.js": "// new\n",
  "agent/agent.js": "// new\n",
  "agent/watch.js": "// new\n",
  ...extra,
});

// A stand-in for api.github.com and the asset downloads.
function github(version, zip, signature, flags = {}) {
  const base = `https://github.com/XrxcGH/iD-Tech-Watch/releases/download/v${version}/`;
  const body = {
    tag_name: `v${version}`,
    ...flags,
    assets: [ZIP_NAME, `${ZIP_NAME}.sig`].map((name) => ({ name, browser_download_url: base + name })),
  };
  return async (url) =>
    url.startsWith("https://api.github.com/") ? new Response(JSON.stringify(body)) : new Response(url.endsWith(".sig") ? signature : zip);
}

// An installed 1.0.0 hub folder with some data that must survive.
function hub() {
  const root = tmp();
  for (const [name, text] of Object.entries({ "package.json": pkg("1.0.0"), "server/server.js": "// old\n", "data/config.json": '{"keep":true}' })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const read = (root, name) => fs.readFileSync(path.join(root, name), "utf8");

async function run(version, zip, { signature = sign(zip), key = publicKey, enabled = true, idle = true, flags } = {}) {
  const root = hub();
  const restarts = [];
  const updater = createUpdater({
    root,
    dataDir: path.join(root, "data"),
    configPath: path.join(root, "data", "config.json"),
    publicKey: key,
    fetchFn: github(version, zip, signature, flags),
    isEnabled: () => enabled,
    isIdle: () => idle,
    restart: (u) => restarts.push(u),
  });
  await updater.check();
  return { root, restarts, updater, text: updater.status().text };
}
const untouched = (r) => {
  assert.strictEqual(r.restarts.length, 0);
  assert.strictEqual(read(r.root, "server/server.js"), "// old\n");
  assert.ok(!fs.existsSync(path.join(r.root, "dashboard")));
};

test("a good update installs, keeps a backup and leaves data alone", async () => {
  const r = await run("1.1.0", makeZip(release("1.1.0")));
  assert.strictEqual(r.restarts.length, 1);
  assert.match(read(r.root, "server/server.js"), /1\.1\.0/);
  assert.strictEqual(read(r.root, "data/update-backup/server/server.js"), "// old\n");
  assert.strictEqual(read(r.root, "data/config.json"), '{"keep":true}');
});

test("no public key: nothing is fetched or installed", async () => {
  const r = await run("1.1.0", makeZip(release("1.1.0")), { key: "" });
  untouched(r);
  assert.match(r.text, /not set up/);
});

test("wrong signature", async () => {
  const zip = makeZip(release("1.1.0"));
  const other = crypto.generateKeyPairSync("ed25519").privateKey;
  const r = await run("1.1.0", zip, { signature: sign(zip, other) });
  untouched(r);
  assert.match(r.text, /signature/);
});

test("changed file", async () => {
  const zip = makeZip(release("1.1.0"));
  const signature = sign(zip);
  zip[40] ^= 1;
  untouched(await run("1.1.0", zip, { signature }));
});

test("older or equal version, even under a newer tag", async () => {
  for (const inside of ["0.9.0", "1.0.0"]) {
    const r = await run("9.9.9", makeZip(release(inside)));
    untouched(r);
    assert.match(r.text, /not newer/);
  }
  const mistagged = await run("9.9.9", makeZip(release("1.1.0")));
  untouched(mistagged);
  assert.match(mistagged.text, /is tagged/);
  assert.ok(isNewer("1.10.0", "1.9.9"));
  assert.ok(!isNewer("2.0.0-beta", "1.0.0"));
});

test("prereleases and drafts are ignored", async () => {
  for (const flags of [{ prerelease: true }, { draft: true }])
    untouched(await run("1.1.0", makeZip(release("1.1.0")), { flags }));
});

test("traversal and other paths outside the code folders", async () => {
  for (const bad of ["../evil.js", "server/../../evil.js", "server/..\\evil.js", "/evil.js", "C:/evil.js", "data/config.json", "server/.env", "Server/SERVER.js"]) {
    const r = await run("1.1.0", makeZip(release("1.1.0", { [bad]: "x" })));
    untouched(r);
    assert.match(r.text, /unexpected path/, bad);
  }
});

test("syntax error, missing file or another app's release", async () => {
  const { "agent/agent.js": _, ...missing } = release("1.1.0");
  for (const files of [release("1.1.0", { "dashboard/app.js": "function (" }), missing, release("1.1.0", { "package.json": pkg("1.1.0", "other-app") })])
    untouched(await run("1.1.0", makeZip(files)));
});

test("busy hub waits, off switch never installs", async () => {
  untouched(await run("1.1.0", makeZip(release("1.1.0")), { idle: false }));
  const off = await run("1.1.0", makeZip(release("1.1.0")), { enabled: false });
  untouched(off);
  assert.match(off.text, /updates are off/);
});

test("offline is quiet", async () => {
  const root = hub();
  const updater = createUpdater({ root, dataDir: path.join(root, "data"), publicKey, fetchFn: async () => { throw new Error("offline"); }, isEnabled: () => true, isIdle: () => true, restart: assert.fail });
  await updater.check();
  assert.match(updater.status().text, /offline/);
});

test("the zip that git archive makes is readable", () => {
  const zip = execFileSync("git", ["archive", "--format=zip", "HEAD", "server", "dashboard", "agent", "scripts", "package.json", "package-lock.json", "README.md"], { cwd: REPO_ROOT, maxBuffer: 1 << 26 });
  assert.ok(verifyRelease(zip, sign(zip), publicKey, "0.0.0").files.has("server/server.js"));
});

test("signing without the secret fails clearly", () => {
  assert.throws(
    () => execFileSync(process.execPath, ["scripts/release.js", "sign", "x.zip"], { cwd: REPO_ROOT, env: { ...process.env, HUB_SIGNING_KEY: "" }, stdio: "pipe" }),
    /HUB_SIGNING_KEY secret is not set/
  );
});

test("rollback when the new version does not start", async () => {
  for (const broken of ["process.exit(1);", "setInterval(()=>{},1000);", "process.send({type:'ready'}); setTimeout(()=>process.exit(1), 100);"]) {
    const r = await run("1.1.0", makeZip(release("1.1.0", { "server/server.js": broken })));
    // the restored 1.0.0 server runs and exits on its own, which ends supervise()
    const code = await supervise({ script: path.join(r.root, "server", "server.js"), update: r.restarts[0], dataDir: path.join(r.root, "data"), readyMs: 3000, settleMs: 1000 });
    assert.strictEqual(code, 0, broken);
    assert.strictEqual(read(r.root, "server/server.js"), "// old\n");
    assert.strictEqual(read(r.root, "data/config.json"), '{"keep":true}');
    assert.ok(!fs.existsSync(path.join(r.root, "dashboard", "app.js")));
    assert.strictEqual(read(r.root, "data/update-failed.txt"), "1.1.0");
    await r.updater.check(); // the failed version is not tried again
    assert.strictEqual(r.restarts.length, 1);
  }
});

test("a check that finishes after the install does not install again", async () => {
  const root = hub();
  const zip = makeZip(release("1.1.0"));
  const restarts = [];
  let idle = false;
  const updater = createUpdater({ root, dataDir: path.join(root, "data"), publicKey, fetchFn: github("1.1.0", zip, sign(zip)), isEnabled: () => true, isIdle: () => idle, restart: (u) => restarts.push(u) });
  await updater.check(); // busy, so it waits
  idle = true;
  const running = updater.check(); // "check now", still downloading
  updater.tryInstall(); // the idle timer
  await running;
  await updater.check();
  updater.tryInstall();
  assert.strictEqual(restarts.length, 1);
});

test("a hub without package.json still starts", () => {
  const root = tmp();
  const updater = createUpdater({ root, dataDir: path.join(root, "data"), publicKey, isEnabled: () => true, isIdle: () => true });
  assert.strictEqual(updater.status().current, "0.0.0");
});

// Runs the real server.js with server/update.js stubbed, so a test can call its restart hand-off.
function serverWithStub(stub) {
  const dir = tmp();
  const preload = path.join(dir, "stub.js");
  fs.writeFileSync(
    preload,
    `const fs = require("fs");
     const update = require(${JSON.stringify(path.join(REPO_ROOT, "server", "update.js"))});
     const config = process.env.IDT_CONFIG_PATH;
     update.supervise = () => new Promise(() => {});
     update.createUpdater = ({ restart }) => ({ status: () => ({}), stop() {}, start() { ${stub} } });`
  );
  const env = { ...process.env, HOST: "127.0.0.1", PORT: "0", IDT_ADMIN_PASSWORD: "test-only", IDT_KEEP_AWAKE: "", IDT_SUPERVISED: "", IDT_CONFIG_PATH: path.join(dir, "config.json") };
  return { args: ["--require", preload, path.join(REPO_ROOT, "server", "server.js")], env, config: env.IDT_CONFIG_PATH };
}

test("nothing writes the config after the hand-off", () => {
  const hubRun = serverWithStub(`restart({}); fs.writeFileSync(config, "the new hub's"); restart({}); process.exit(0);`);
  execFileSync(process.execPath, hubRun.args, { env: hubRun.env, stdio: "pipe", timeout: 20000 });
  assert.strictEqual(fs.readFileSync(hubRun.config, "utf8"), "the new hub's");
});

test("a supervised hub waits for its supervisor after asking for a restart", async (t) => {
  const hubRun = serverWithStub(`restart({ version: "2.0.0" });`);
  const child = spawn(process.execPath, hubRun.args, { env: { ...hubRun.env, IDT_SUPERVISED: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill());
  await new Promise((resolve) => child.on("message", (m) => m.type === "update" && resolve()));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.strictEqual(child.exitCode, null);
});

test("the supervisor ends the child that asked for a restart", async () => {
  const root = hub();
  const script = path.join(root, "server", "server.js");
  const update = { version: "2.0.0", root, backup: root, replaced: [], added: [], configPath: null };
  fs.writeFileSync(
    script,
    `const fs = require("fs");
     const at = (f) => require("path").join(__dirname, f);
     if (!fs.existsSync(at("asked"))) {
       fs.writeFileSync(at("asked"), "");
       process.send({ type: "update", update: ${JSON.stringify(update)} });
       setTimeout(() => { fs.writeFileSync(at("left-running"), ""); process.exit(3); }, 5000);
     } else {
       process.send({ type: "ready" });
       setTimeout(() => process.exit(7), 1500);
     }`
  );
  assert.strictEqual(await supervise({ script, dataDir: path.join(root, "data"), readyMs: 3000, settleMs: 500 }), 7);
  assert.ok(!fs.existsSync(path.join(root, "server", "left-running")));
});

test("rollback happens even when the failed version cannot be noted", async () => {
  const r = await run("1.1.0", makeZip(release("1.1.0", { "server/server.js": "process.exit(1);" })));
  fs.mkdirSync(path.join(r.root, "data", "update-failed.txt")); // writing the note now throws
  const code = await supervise({ script: path.join(r.root, "server", "server.js"), update: r.restarts[0], dataDir: path.join(r.root, "data"), readyMs: 3000, settleMs: 500 });
  assert.strictEqual(code, 0);
  assert.strictEqual(read(r.root, "server/server.js"), "// old\n");
});

test("the restarted hub is told which version failed, even when it cannot be noted", async () => {
  const r = await run("1.1.0", makeZip(release("1.1.0", { "server/server.js": "process.exit(1);" })));
  const data = path.join(r.root, "data");
  fs.mkdirSync(path.join(data, "update-failed.txt"));
  // the restored server records what it was told
  fs.writeFileSync(path.join(data, "update-backup", "server", "server.js"), 'require("fs").writeFileSync(__dirname + "/told", String(process.env.IDT_FAILED_VERSION));');
  await supervise({ script: path.join(r.root, "server", "server.js"), update: r.restarts[0], dataDir: data, readyMs: 3000, settleMs: 500 });
  assert.strictEqual(read(r.root, "server/told"), "1.1.0");

  process.env.IDT_FAILED_VERSION = "1.1.0";
  try {
    untouched(await run("1.1.0", makeZip(release("1.1.0"))));
  } finally {
    delete process.env.IDT_FAILED_VERSION;
  }
});

test("rollback retries a locked file, then says how to restore it by hand", async (t) => {
  const copy = fs.copyFileSync;
  for (const locks of [2, Infinity]) {
    const r = await run("1.1.0", makeZip(release("1.1.0", { "server/server.js": "process.exit(1);" })));
    let left = locks;
    t.mock.method(fs, "copyFileSync", (from, to) => {
      if (to === path.join(r.root, "package.json") && left-- > 0) throw new Error("EBUSY: locked");
      copy(from, to);
    });
    const log = [];
    t.mock.method(console, "error", (line) => log.push(line));
    const code = await supervise({ script: path.join(r.root, "server", "server.js"), update: r.restarts[0], dataDir: path.join(r.root, "data"), readyMs: 3000, settleMs: 500 });
    t.mock.restoreAll();
    assert.strictEqual(code, 0); // the restored server ran
    assert.strictEqual(read(r.root, "server/server.js"), "// old\n");
    const steps = log.join("\n");
    if (locks === 2) {
      assert.strictEqual(read(r.root, "package.json"), pkg("1.0.0"));
      assert.doesNotMatch(steps, /by hand/);
    } else {
      assert.match(steps, /by hand/);
      assert.ok(steps.includes(`copy "${path.join(r.root, "data", "update-backup", "package.json")}" to "${path.join(r.root, "package.json")}"`), steps);
    }
  }
});

// The real hub: "check now", hand over to the new version, roll a broken one back.
test("real hub updates itself and rolls back a broken release", { timeout: 90000 }, async (t) => {
  if (typeof WebSocket === "undefined") return t.skip("needs Node 22");
  const root = tmp();
  for (const dir of ["server", "dashboard", "agent"]) fs.cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
  const original = JSON.parse(read(REPO_ROOT, "package.json"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(original));
  // throwaway key in the copy only
  const updateJs = read(root, "server/update.js").replace('const PUBLIC_KEY = "";', `const PUBLIC_KEY = "${publicKey}";`);
  fs.writeFileSync(path.join(root, "server/update.js"), updateJs);

  const files = {};
  for (const name of ["server/server.js", "server/update.js", "dashboard/index.html", "dashboard/app.js", "agent/agent.js", "agent/watch.js"]) files[name] = read(root, name);
  function publish(version, extra) {
    const zip = makeZip({ ...files, "package.json": JSON.stringify({ ...original, version }), ...extra });
    fs.writeFileSync(path.join(root, "fake.zip"), zip);
    fs.writeFileSync(path.join(root, "fake.zip.sig"), sign(zip));
    fs.writeFileSync(path.join(root, "fake.version"), version);
  }
  // stands in for GitHub in the hub and in every process it starts
  fs.writeFileSync(
    path.join(root, "fake-github.js"),
    `const fs = require("fs");
     const at = (f) => require("path").join(__dirname, f);
     global.fetch = async (url) => {
       const v = fs.readFileSync(at("fake.version"), "utf8");
       const base = "https://github.com/XrxcGH/iD-Tech-Watch/releases/download/v" + v + "/";
       if (url.startsWith("https://api.github.com/"))
         return new Response(JSON.stringify({ tag_name: "v" + v, assets: ["${ZIP_NAME}", "${ZIP_NAME}.sig"].map((name) => ({ name, browser_download_url: base + name })) }));
       return new Response(fs.readFileSync(at(url.endsWith(".sig") ? "fake.zip.sig" : "fake.zip")));
     };
     const every = global.setInterval;
     global.setInterval = (fn, ms) => every(fn, ms === 300000 ? 500 : ms); // the idle retry`
  );

  const port = 20000 + Math.floor(Math.random() * 20000);
  const url = `127.0.0.1:${port}`;
  let log = "";
  const proc = spawn(process.execPath, [path.join(root, "server/server.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      IDT_ADMIN_PASSWORD: "test-only",
      IDT_CONFIG_PATH: path.join(root, "data/config.json"),
      IDT_KEEP_AWAKE: "",
      NODE_OPTIONS: `--require "${path.join(root, "fake-github.js").replace(/\\/g, "/")}"`,
    },
  });
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  t.after(() => proc.kill()); // the supervised child exits when its parent goes

  async function until(what, fn) {
    for (let i = 0; i < 300; i++) {
      try {
        if (await fn()) return;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`timed out: ${what}\n${log}`);
  }
  const up = () => until("hub up", async () => (await fetch(`http://${url}/healthz`)).ok);

  // sign in as admin, press "check now", leave
  async function checkNow() {
    await up();
    const res = await fetch(`http://${url}/api/login`, { method: "POST", body: JSON.stringify({ role: "admin", password: "test-only" }) });
    const { token } = await res.json();
    const ws = new WebSocket(`ws://${url}/ws/dashboard`);
    await new Promise((resolve, reject) => {
      ws.onerror = (e) => reject(new Error(`websocket: ${e.message || e.error}\n${log}`));
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === "auth_ok") ws.send(JSON.stringify({ type: "checkUpdate" }));
        if (m.type === "state" && / is ready/.test(m.update.text)) resolve();
      };
    });
    assert.ok(!/installed/.test(log.split("now running").pop()), `must not install while an admin is signed in\n${log}`);
    ws.close();
  }

  await up();
  await until("config saved", () => read(root, "data/config.json"));
  const config = read(root, "data/config.json");

  publish("1.0.0");
  await checkNow();
  await until("first update", () => log.includes("now running 1.0.0"));

  publish("1.0.1"); // second update: the supervised child reports it to its parent
  await checkNow();
  await until("second update", () => log.includes("now running 1.0.1"));

  publish("1.0.2", { "server/server.js": 'throw new Error("broken release");\n' });
  await checkNow();
  await until("rollback", () => log.includes("1.0.2 did not start"));
  await up();
  assert.strictEqual(JSON.parse(read(root, "package.json")).version, "1.0.1");
  assert.strictEqual(read(root, "data/config.json"), config);
});
