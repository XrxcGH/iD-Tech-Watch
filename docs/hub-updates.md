# Hub updates: owner setup

The hub installs only releases signed with your key. Whoever holds the private
key controls every hub and, through **Update all**, every student laptop.

## Make the key (once)

1. Use your own computer, disconnected from the network, outside this folder.
2. Run:

   ```
   node -e "const c=require('crypto'),k=c.generateKeyPairSync('ed25519');require('fs').writeFileSync('hub-signing-key.pem',k.privateKey.export({type:'pkcs8',format:'pem'}));console.log(k.publicKey.export({type:'spki',format:'der'}).toString('base64'))"
   ```

3. Keep a copy of `hub-signing-key.pem` offline, such as on a USB stick in a safe
   place. Never commit it.

## Store it

1. On GitHub, open **Settings → Environments** and create `release`. Add yourself
   as a required reviewer, and limit deployments to tags that match `v*`.
2. In that environment, add a secret named `HUB_SIGNING_KEY` with the whole
   contents of `hub-signing-key.pem`.
3. Paste the printed public key into `PUBLIC_KEY` in `server/update.js`, then
   commit.
4. Delete the `.pem` file from the computer once the secret and the offline copy
   are in place.
5. Update each hub by hand one last time, so that it has the public key.

## Publish a release

1. Raise `version` in `package.json` and commit.
2. Tag that commit `v` plus the version, such as `v0.2.0`, and push the tag.
3. The release workflow builds the zip, signs it, checks the signature against
   the key in the code and creates a draft release.
4. Read the draft, then publish it. Hubs see it only after that. Do not mark it
   as a prerelease.

## Good to know

- A hub folder that is a git checkout shows the updated files as changed. Run
  `git checkout .` before the next `git pull`.
- The hub rolls back by itself only if the new version stops within about 10
  seconds of starting. A rollback also restores `data/config.json`, so changes
  made in the dashboard during that time are lost.
- If a new version crashes later, or an update was cut off (power loss), restore
  by hand. Stop the hub, copy the folders and files in `data/update-backup`
  (except `config.backup`) back over the hub folder, then start it. Copy
  `config.backup` over `data/config.json` only if the settings are damaged,
  since later changes would be lost. Turn automatic updates off until a higher
  version is published, or the hub installs the same one again.
- A version that was rolled back is skipped. Publish a higher version.
- If the key is lost or stolen, make a new one, replace `PUBLIC_KEY` and update
  each hub by hand. A stolen key can sign releases that hubs accept, so also
  turn automatic updates off until then.
- Releases cannot add npm packages to the hub.
