// Sign and verify a hub release zip (used by .github/workflows/release.yml).
//   node scripts/release.js sign <zip>     needs HUB_SIGNING_KEY (private key, PEM)
//   node scripts/release.js verify <zip>   checks <zip>.sig with the key in server/update.js

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const { verifyRelease, PUBLIC_KEY } = require("../server/update");

const [action, zip] = process.argv.slice(2);
try {
  if (action === "sign") {
    if (!process.env.HUB_SIGNING_KEY) throw new Error("the HUB_SIGNING_KEY secret is not set (see docs/hub-updates.md)");
    fs.writeFileSync(`${zip}.sig`, crypto.sign(null, fs.readFileSync(zip), crypto.createPrivateKey(process.env.HUB_SIGNING_KEY)));
  } else if (action === "verify") {
    if (!PUBLIC_KEY) throw new Error("PUBLIC_KEY in server/update.js is empty (see docs/hub-updates.md)");
    const { version } = verifyRelease(fs.readFileSync(zip), fs.readFileSync(`${zip}.sig`), PUBLIC_KEY, "0.0.0");
    console.log(`verified ${version}`);
  } else {
    throw new Error("usage: node scripts/release.js sign|verify <zip>");
  }
} catch (err) {
  console.error(`release: ${err.message}`);
  process.exit(1);
}
