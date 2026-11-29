'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.join(__dirname, '..')
const dashboard = fs.readFileSync(path.join(root, 'src/dashboard.js'), 'utf8')
const commands = fs.readFileSync(path.join(root, 'src/axyon-commands.js'), 'utf8')
const store = fs.readFileSync(path.join(root, 'src/axyon-store.js'), 'utf8')
const client = fs.readFileSync(path.join(root, 'public/card-studio.js'), 'utf8')
test('Card Studio supports phone artwork upload and persists the source image', () => {
  assert.match(client, /csImageFile/)
  assert.match(client, /readAsDataURL/)
  assert.match(client, /const fields = async \(\) =>/)
  assert.match(client, /imageData: \(await readSelectedArtwork\(\)\) \|\| retainedArtworkData/)
  assert.match(client, /api\('preview', await fields\(\)\)/)
  assert.match(dashboard, /imageData/)
  assert.match(dashboard, /8 \* 1024 \* 1024/)
  assert.match(dashboard, /renderStudioCard/)
})
test('mobile artwork reads are cached and concurrent submit reads are deduplicated', () => {
  assert.match(client, /const artworkCache = new WeakMap\(\)/)
  assert.match(client, /const artworkReads = new WeakMap\(\)/)
  assert.match(client, /const cached = artworkCache\.get\(file\)/)
  assert.match(client, /const pending = artworkReads\.get\(file\)/)
  assert.match(client, /artworkCache\.set\(file, data\)/)
  assert.match(client, /readSelectedArtwork\(file\)/)
  assert.match(fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8'), /card-studio\.js\?v=4/)
})
test('a phone upload is read once and the cached image is submitted for preview', async () => {
  const elements = new Map()
  const getElement = id => {
    if (!elements.has(id)) {
      const listeners = {}
      elements.set(id, {
        id, value: '', files: [], style: {}, textContent: '', innerHTML: '', className: '',
        addEventListener: (event, handler) => { listeners[event] = handler },
        _listeners: listeners
      })
    }
    return elements.get(id)
  }
  const documentListeners = {}
  let fileReadCount = 0
  let submittedBody = null
  const uploadedFile = { name: 'makima.png', type: 'image/png', size: 1024 }
  class FakeFileReader {
    readAsDataURL(file) {
      fileReadCount += 1
      queueMicrotask(() => {
        // Simulate the Android browser issue: a second read of this same local
        // file fails, while the first read succeeds for the on-screen thumbnail.
        if (fileReadCount === 1) {
          this.result = 'data:image/png;base64,QUJD'
          this.onload()
        } else this.onerror()
      })
    }
  }
  const context = {
    document: {
      getElementById: getElement,
      addEventListener: (event, handler) => { documentListeners[event] = handler }
    },
    window: { architectCsrf: () => 'csrf' },
    localStorage: { getItem: () => 'token' },
    FileReader: FakeFileReader,
    fetch: async (_url, options) => {
      submittedBody = JSON.parse(options.body)
      return { ok: true, json: async () => ({ preview: 'cG5n', caption: 'preview caption' }) }
    },
    console, setTimeout, clearTimeout, URL, Date, Promise, WeakMap, Error, String, Number, Math, JSON
  }
  vm.runInNewContext(client, context)

  const fileInput = getElement('csImageFile')
  fileInput.files = [uploadedFile]
  await fileInput._listeners.change({ target: fileInput })
  assert.equal(getElement('csArtworkThumb').style.display, 'block')
  assert.equal(fileReadCount, 1)

  getElement('csName').value = 'Makima'
  await getElement('csPreview')._listeners.click()
  assert.equal(fileReadCount, 1, 'preview should reuse the successful change-handler read')
  assert.equal(submittedBody.imageData, 'data:image/png;base64,QUJD')
  assert.equal(getElement('csPreviewImage').style.display, 'block')
  assert.equal(getElement('csError').textContent, '')
})

test('AI completion only requests missing fields and applies them to blank inputs', () => {
  assert.match(dashboard, /GROQ_API_KEY/)
  assert.match(dashboard, /missing\.join\(', '\)/)
  assert.match(client, /\$\(id\)\.value===''/)
})
test('manual spawn publishes the saved image with the full card code and claim code', () => {
  assert.match(dashboard, /sendMessage\(jid, \{ image: saved\.rendered_data, caption \}\)/)
  assert.match(dashboard, /Claim with \*\!claim card #\$\{code\}\*/)
  assert.match(dashboard, /const claimPrice = coinCost \|\| zenCost/)
  assert.match(dashboard, /\$\{claimPrice\} · \$\{claim\} \/ \$\{d\.claimLimit\}/)
})
test('custom card claims are unique per player and enforce expiry and claim limits', () => {
  assert.match(dashboard, /PRIMARY KEY\(card_id,user_id\)/)
  assert.match(store, /drop\.claim_count\) >= limit/)
  assert.match(store, /reason: 'expired'/)
  assert.match(commands, /store\.claimStudioCard\(ctx\.userId, target\)/)
})
test('the card customizer preserves the 100-point and 10-star rating scales', () => {
  assert.match(dashboard, /percentRating: n\(input\.percentRating, 0, 100/)
  assert.match(dashboard, /starRating: n\(input\.starRating, 0, 10/)
  assert.match(dashboard, /percent_rating: data\.percentRating, star_rating: data\.starRating/)
})


test('Card Studio archive can load and overwrite manual and automatic cards with regenerated artwork', () => {
  assert.match(dashboard, /card-studio\/load/)
  assert.match(dashboard, /card-studio\/update/)
  assert.match(dashboard, /UPDATE axyon_card_studio SET[\s\S]*rendered_data=\$6/)
  assert.match(dashboard, /UPDATE axyon_card_drops SET[\s\S]*image_data=\$9,artwork_data=\$10/)
  assert.match(dashboard, /UPDATE axyon_cards SET[\s\S]*image_data=\$12/)
  assert.match(dashboard, /FOR UPDATE/)
  assert.match(client, /data-edit-card/)
  assert.match(dashboard, /if \(!rawFields\.imageData && !\/\^https:/)
  assert.match(dashboard, /rawFields\.imageData = `data:/)
  assert.match(dashboard, /rawFields\.coin \?\?= sourceRow\.card_data\?\.coin \?\? 0/)
  assert.match(dashboard, /rawFields\.zen \?\?= sourceRow\.card_data\?\.zen \?\? 0/)
})

test('dashboard-created cards accept prices while automatic drops remain free', () => {
  assert.match(fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8'), /csCoinPrice/)
  assert.match(fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8'), /csZenPrice/)
  assert.match(dashboard, /coin: currency\(input\.coin, 'Coins'\), zen: currency\(input\.zen, 'Zen'\)/)
  assert.match(store, /const coinCost = Number\(data\.coin \?\? 0\)/)
  assert.match(store, /const zenCost = Number\(data\.zen \?\? 0\)/)
  assert.match(store, /UPDATE axyon_players SET coins=coins-\$2::bigint,zen=zen-\$3::bigint/)
  assert.doesNotMatch(store.slice(store.indexOf('async function claimCardDrop'), store.indexOf('async function equipCard')), /coins=coins-|zen=zen-/)
  assert.match(dashboard, /Do not invent or include prices; claim pricing is configured separately/)
})


test('Card Studio archive includes every automatic drop without loading binary artwork into the list', () => {
  assert.match(store, /async function cardDropArchive\s*\(\)/)
  assert.match(store, /SELECT id,claim_code,name,series,claimed_by,created_at,expires_at[\s\S]*FROM axyon_card_drops ORDER BY created_at DESC,id DESC/)
  assert.match(dashboard, /cardStore\.cardDropArchive\(\)/)
  assert.match(dashboard, /FROM axyon_card_studio ORDER BY id DESC`/)
  assert.doesNotMatch(dashboard, /sort\(\(a, b\) => new Date\(b\.created_at\)[\s\S]*slice\(0, 100\)/)
})
