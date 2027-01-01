/*
 * Hub self-update from this project's GitHub releases.
 *
 * Whoever controls an update controls the student laptops, so a release is only
 * installed when its zip carries a valid Ed25519 signature for PUBLIC_KEY. With
 * no key here, updates are off and nothing is ever downloaded or installed.
 * Owner setup: docs/hub-updates.md.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");
const { spawn } = require("child_process");

// base64 of the Ed25519 public key (DER, SPKI). Empty until the owner adds it.
const PUBLIC_KEY = "";

const REPO = "XrxcGH/iD-Tech-Watch";
const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const ASSET_PREFIX = `https://github.com/${REPO}/releases/download/`;
const ZIP_NAME = "id-tech-watch-hub.zip";
const APP_NAME = "id-tech-classroom-monitor"; // package.json name: a key shared with another app can't cross over
const MAX_BYTES = 20 * 1024 * 1024;
const FIRST_CHECK_MS = 2 * 60 * 1000;
const CHECK_MS = 24 * 60 * 60 * 1000;
const IDLE_MS = 5 * 60 * 1000;

// The only paths a release may write. No segment starts or ends with a dot, so
// nothing can climb out, and data/, dist/ and node_modules/ are unreachable.
const SEG = "[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*";
const ALLOWED = new RegExp(`^(?:(?:server|dashboard|agent|scripts)(?:/${SEG})+|package\\.json|package-lock\\.json|README\\.md)$`);
const ALLOWED_DIR = new RegExp(`^(?:server|dashboard|agent|scripts)(?:/${SEG})*/$`);
const REQUIRED = ["package.json", "server/server.js", "server/update.js", "dashboard/index.html", "dashboard/app.js", "agent/agent.js", "agent/watch.js"];

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m && m.slice(1).map(Number);
}
function isNewer(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// Just enough of the zip format for `git archive` output: stored or deflated.
function readZip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip file");
  const files = new Map();
  const seen = new Set();
  let at = buf.readUInt32LE(end + 16);
  let total = 0;
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged zip file");
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (ALLOWED_DIR.test(name)) continue;
    if (!ALLOWED.test(name) || seen.has(name.toLowerCase())) throw new Error(`unexpected path in release: ${name}`);
    if (method !== 0 && method !== 8) throw new Error(`unsupported compression for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    const data = method ? zlib.inflateRawSync(raw, { maxOutputLength: MAX_BYTES }) : raw;
    total += data.length;
    if (total > MAX_BYTES) throw new Error("release is too large");
    seen.add(name.toLowerCase());
    files.set(name, data);
  }
  return files;
}

// Signature first: nothing inside an unsigned zip is looked at. The version is
// read from inside the signed zip, so an old release can't be re-tagged as new.
function verifyRelease(zip, signature, publicKey, currentVersion) {
  if (!publicKey) throw new Error("no public key is set");
  const key = crypto.createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519" || !crypto.verify(null, zip, key, signature)) throw new Error("the signature does not match");
  const files = readZip(zip);
  for (const name of REQUIRED) if (!files.has(name)) throw new Error(`release is missing ${name}`);
  const pkg = JSON.parse(files.get("package.json").toString("utf8"));
  if (pkg.name !== APP_NAME) throw new Error("release is for a different app");
  if (!isNewer(pkg.version, currentVersion)) throw new Error(`version ${pkg.version} is not newer than ${currentVersion}`);
  for (const [name, data] of files) {
    // parses without running; a syntax error throws
    if (name.endsWith(".js")) new vm.Script(data.toString("utf8"), { filename: name });
    else if (name.endsWith(".json")) JSON.parse(data.toString("utf8"));
  }
  return { version: pkg.version, files };
}

const filePath = (root, name) => path.join(root, ...name.split("/"));

// An antivirus scan can hold a file for a moment.
function retry(action) {
  for (let tries = 5; ; tries--) {
    try {
      return action();
    } catch (err) {
      if (tries === 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

// Put back what install() replaced. Safe to call after a partial install. It
// never throws: one stuck file must not keep the rest, or the hub, down.
function rollback(update) {
  const steps = [];
  const attempt = (action, step) => {
    try {
      retry(action);
    } catch (err) {
      steps.push(`${step}  (${err.message})`);
    }
  };
  const restore = (from, to) => attempt(() => fs.copyFileSync(from, to), `copy "${from}" to "${to}"`);
  for (const name of update.replaced) restore(filePath(update.backup, name), filePath(update.root, name));
  for (const name of update.added) {
    const file = filePath(update.root, name);
    attempt(() => fs.rmSync(file, { force: true }), `delete "${file}"`);
  }
  if (update.configPath) restore(path.join(update.backup, "config.backup"), update.configPath);
  if (steps.length) console.error(`[hub] rollback is incomplete. Stop the hub, do these by hand, then start it:\n  ${steps.join("\n  ")}`);
}

// shortcut: a power cut in the middle of the write loop can leave mixed files;
// the copy in data/update-backup is then restored by hand (docs/hub-updates.md).
function install({ version, files }, { root, dataDir, configPath }) {
  const backup = path.join(dataDir, "update-backup");
  const update = { version, root, backup, replaced: [], added: [], configPath: null };
  fs.rmSync(backup, { recursive: true, force: true });
  fs.mkdirSync(backup, { recursive: true });
  if (configPath && fs.existsSync(configPath)) {
    fs.copyFileSync(configPath, path.join(backup, "config.backup"));
    update.configPath = configPath;
  }
  for (const name of files.keys()) {
    if (!fs.existsSync(filePath(root, name))) {
      update.added.push(name);
      continue;
    }
    fs.mkdirSync(path.dirname(filePath(backup, name)), { recursive: true });
    fs.copyFileSync(filePath(root, name), filePath(backup, name));
    update.replaced.push(name);
  }
  try {
    for (const [name, data] of files) {
      const target = filePath(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target + ".new", data);
      fs.renameSync(target + ".new", target);
    }
  } catch (err) {
    rollback(update);
    throw err;
  }
  return update;
}

async function download(fetchFn, url) {
  const res = await fetchFn(url, { headers: { "user-agent": "id-tech-watch-hub" }, signal: AbortSignal.timeout(60000) });
  if (res.url && !res.url.startsWith("https:")) throw new Error("download left HTTPS");
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_BYTES) throw new Error("release is too large");
  return data;
}

function createUpdater({ root, dataDir, configPath, isEnabled, isIdle, restart, onChange = () => {}, publicKey = PUBLIC_KEY, failedVersion = process.env.IDT_FAILED_VERSION, fetchFn = (...a) => fetch(...a) }) {
  let current = "0.0.0"; // a damaged folder must not stop the hub from starting
  try {
    current = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch (_) {}
  const failedFile = path.join(dataDir, "update-failed.txt"); // a version that was rolled back
  let pending = null;
  let running = null;
  let installed = false; // for good: this process must never install twice
  let text = publicKey ? "Not checked yet." : "Updates are not set up: this hub has no public key.";

  function say(s) {
    text = s;
    onChange();
  }

  async function latest() {
    const res = await fetchFn(API_URL, {
      headers: { "user-agent": "id-tech-watch-hub", accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 404) return null; // no releases yet
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return res.json();
  }

  async function doCheck() {
    let release, zip, signature;
    try {
      release = await latest();
      const version = release && !release.draft && !release.prerelease && String(release.tag_name).replace(/^v/, "");
      if (!version || !isNewer(version, current)) {
        pending = null;
        return say(`Up to date (${current}).`);
      }
      let failed = "";
      try {
        failed = fs.readFileSync(failedFile, "utf8").trim();
      } catch (_) {}
      if (failed === version || failedVersion === version) {
        pending = null;
        return say(`Version ${version} did not start and was rolled back. Waiting for a newer release.`);
      }
      const url = (name) => {
        const a = (release.assets || []).find((x) => x.name === name);
        if (!a || !String(a.browser_download_url).startsWith(ASSET_PREFIX)) throw new Error(`release has no ${name}`);
        return a.browser_download_url;
      };
      zip = await download(fetchFn, url(ZIP_NAME));
      signature = await download(fetchFn, url(ZIP_NAME + ".sig"));
    } catch (err) {
      return say(`Could not check for updates: ${err.message}`); // offline is not worth a log line
    }
    try {
      pending = verifyRelease(zip, signature, publicKey, current);
      if (`v${pending.version}` !== release.tag_name) throw new Error(`the release is tagged ${release.tag_name} but holds ${pending.version}`);
    } catch (err) {
      pending = null;
      console.error(`[hub] update refused: ${err.message}`);
      return say(`Update refused: ${err.message}.`);
    }
    say(
      `Version ${pending.version} is ready. ` +
        (isEnabled() ? "It installs when no one is signed in and no computer is connected." : "Automatic updates are off.")
    );
  }

  function tryInstall() {
    if (installed || !pending || !isEnabled() || !isIdle()) return false;
    const release = pending;
    pending = null;
    let update;
    try {
      update = install(release, { root, dataDir, configPath });
    } catch (err) {
      console.error(`[hub] update failed, keeping ${current}: ${err.message}`);
      say(`Update failed: ${err.message}.`);
      return false;
    }
    installed = true;
    console.log(`[hub] installed ${release.version}, restarting`);
    restart(update);
    return true;
  }

  function check() {
    if (!publicKey || installed) return Promise.resolve();
    running ||= doCheck()
      .then(tryInstall)
      .finally(() => (running = null));
    return running;
  }

  const timers = [];
  return {
    check,
    tryInstall,
    status: () => ({ current, text, enabled: isEnabled() }),
    start() {
      if (!publicKey) return;
      const auto = () => isEnabled() && check();
      timers.push(setTimeout(auto, FIRST_CHECK_MS), setInterval(auto, CHECK_MS), setInterval(tryInstall, IDLE_MS));
    },
    stop: () => timers.splice(0).forEach(clearTimeout),
  };
}

// Runs in the process that was started by hand (or by the service manager) once
// it has handed the port over: start the installed hub, roll back if it does not
// come up, and start the next one after each later update. Resolves to the exit
// code when the hub stops for any other reason.
async function supervise({ script, update, dataDir, readyMs = 30000, settleMs = 10000 }) {
  let child = null;
  let failed = process.env.IDT_FAILED_VERSION; // also told to the child, in case the note cannot be written
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      if (child) child.kill();
      process.exit(0);
    });
  for (;;) {
    let next = null;
    child = spawn(process.execPath, [script], { stdio: ["inherit", "inherit", "inherit", "ipc"], env: { ...process.env, IDT_SUPERVISED: "1", ...(failed && { IDT_FAILED_VERSION: failed }) } });
    const exited = new Promise((resolve) => {
      child.on("exit", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    });
    let ready;
    const isReady = new Promise((resolve) => (ready = resolve));
    child.on("message", (m) => {
      if (m && m.type === "ready") ready(true);
      else if (m && m.type === "update") {
        next = m.update;
        child.kill(); // it waits for this, so the message can't arrive after its exit
      }
    });
    if (update) {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms, false).unref());
      const ok =
        (await Promise.race([isReady, exited.then(() => false), wait(readyMs)])) &&
        (await Promise.race([exited.then(() => false), wait(settleMs).then(() => true)]));
      if (!ok && !next) {
        child.kill();
        await exited;
        console.error(`[hub] version ${update.version} did not start, rolling back`);
        rollback(update);
        failed = update.version;
        try {
          fs.writeFileSync(path.join(dataDir, "update-failed.txt"), update.version);
        } catch (err) {
          console.error(`[hub] could not note the failed version: ${err.message}`);
        }
        update = null;
        continue;
      }
      console.log(`[hub] now running ${update.version}`);
    }
    const code = await exited;
    if (!next) return code;
    update = next;
  }
}

module.exports = { createUpdater, supervise, verifyRelease, isNewer, PUBLIC_KEY, ZIP_NAME };
