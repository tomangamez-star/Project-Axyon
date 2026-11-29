'use strict'

/*
 * Baileys 7.0.0-rc14 LID session churn fix.
 *
 * In this release, getUSyncDevices() force-refreshes sessions for every LID
 * returned by USync, not just newly mapped identities. That can repeatedly
 * replace valid primary-phone Signal sessions and eventually break inbound
 * group sender-key decryption.
 *
 * Keep this patch deliberately narrow and fail the build if upstream changes
 * the expected code: silently shipping an unpatched build would be unsafe.
 */

const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const pkgPath = path.join(root, 'node_modules/@whiskeysockets/baileys/package.json')
const targetPath = path.join(root, 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js')

function patchBaileys (projectRoot = root) {
  const packagePath = path.join(projectRoot, 'node_modules/@whiskeysockets/baileys/package.json')
  const sourcePath = path.join(projectRoot, 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js')

  if (!fs.existsSync(packagePath) || !fs.existsSync(sourcePath)) {
    throw new Error('Baileys install not found; run npm ci before applying the AXYON patch')
  }

  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  if (pkg.version !== '7.0.0-rc14') {
    throw new Error(`Expected Baileys 7.0.0-rc14, found ${pkg.version}; review the upstream code before changing this patch`)
  }

  const original = fs.readFileSync(sourcePath, 'utf8')
  const target = /await assertSessions\(lids,\s*true\)/
  const matches = original.match(new RegExp(target.source, 'g')) || []

  if (matches.length === 0) {
    if (/await assertSessions\(lids\)/.test(original)) {
      console.log('[baileys-patch] LID session fix is already present')
      return { changed: false, alreadyPatched: true }
    }
    throw new Error('Could not find the expected LID session-refresh call in Baileys; refusing to patch unknown code')
  }
  if (matches.length !== 1) {
    throw new Error(`Expected one LID session-refresh call, found ${matches.length}; refusing an ambiguous patch`)
  }

  const patched = original.replace(target, 'await assertSessions(lids)')
  fs.writeFileSync(sourcePath, patched)
  console.log('[baileys-patch] Disabled forced recreation of already-valid LID Signal sessions')
  return { changed: true, alreadyPatched: false }
}

if (require.main === module) {
  try {
    patchBaileys(root)
  } catch (error) {
    console.error(`[baileys-patch] ERROR: ${error.message}`)
    process.exitCode = 1
  }
}

module.exports = { patchBaileys }
