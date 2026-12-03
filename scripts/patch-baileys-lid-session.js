'use strict'

/*
 * Baileys 7.0.1 LID session-churn compatibility patch for AXYON.
 *
 * Baileys 7.0.1 still force-refreshes Signal sessions for every LID returned
 * by USync. Avoid replacing already-valid sessions: assertSessions(lids)
 * creates only missing sessions.
 *
 * This is deliberately version-locked and fails closed if upstream changes
 * the expected call, so future upgrades are reviewed rather than patched
 * against unknown code.
 */

const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')

function patchBaileys (projectRoot = root) {
  const packagePath = path.join(projectRoot, 'node_modules/@whiskeysockets/baileys/package.json')
  const sourcePath = path.join(projectRoot, 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js')

  if (!fs.existsSync(packagePath) || !fs.existsSync(sourcePath)) {
    throw new Error('Baileys install not found; run npm ci before applying the AXYON patch')
  }

  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  if (pkg.version !== '7.0.1') {
    throw new Error(`Expected Baileys 7.0.1, found ${pkg.version}; review upstream before changing this patch`)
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

  fs.writeFileSync(sourcePath, original.replace(target, 'await assertSessions(lids)'))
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
