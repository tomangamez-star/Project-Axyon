'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const sharp = require('sharp')
const { createCommands } = require('../src/axyon-commands')
const { createAxyon } = require('../src/axyon-rpg')
const spawn = require('../src/card-spawn')
const artwork = require('../src/card-artwork')
const oldGen = require('../src/card-renderers/special-hunt-card')
const aiCustom = require('../src/card-renderers/ai-custom-card')

test('card collection, management and drop commands remain registered', () => {
  const router = createCommands({ axyon: createAxyon({}) })
  for (const name of ['claim', 'spawncard', 'card', 'cards', 'cardadmin']) assert.equal(router.BY_NAME.has(name), true)
  assert.equal(router.BY_NAME.has('mode'), true)
})

test('automatic card spawn interval is one hour and new drops expire after 30 days by default', () => {
  assert.equal(spawn.AUTO_INTERVAL_MS, 60 * 60 * 1000)
  assert.equal(spawn.CARD_VALIDITY_DAYS, 30)
})


test('automatic spawns are restricted to selected active registered groups', () => {
  const groups = [
    { group_jid: 'one@g.us', enabled: true },
    { group_jid: 'two@g.us', enabled: true },
    { group_jid: 'off@g.us', enabled: false },
    { group_jid: 'not-a-group@s.whatsapp.net', enabled: true }
  ]
  assert.deepEqual(spawn.filterAutoGroups(groups, ['two@g.us', 'off@g.us', 'not-a-group@s.whatsapp.net']).map(g => g.group_jid), ['two@g.us'])
  assert.deepEqual(spawn.filterAutoGroups(groups, []).map(g => g.group_jid), [])
})

test('Old Gen remains the automatic drop renderer while AI Custom is available for Card Studio', () => {
  assert.deepEqual(spawn.renderers.map(x => x.key), ['old-gen', 'ai-custom'])
  assert.equal(spawn.renderers[0].render, oldGen)
  assert.equal(spawn.renderers[1].render.style, undefined)
})


test('AI Custom is an independent 700x900 battle-card renderer with a gloss layer', async () => {
  const source = await sharp({ create: { width: 480, height: 720, channels: 3, background: '#9B302A' } }).png().toBuffer()
  const card = { name: 'Makima', series: 'Chainsaw Man', card_type: 'character', damage: 35, ability: 'Control', ability_damage: 40, forced_tier: 5, percent_rating: 80, star_rating: 7 }
  const result = await aiCustom.render(card, source)
  assert.equal(result.style, 'ai-custom')
  assert.equal(result.width, 700)
  assert.equal(result.height, 900)
  assert.equal((await sharp(result.buffer).metadata()).format, 'png')
  assert.match(aiCustom.svgOverlay(card, { a: '#C33A35', b: '#F0B45B' }).toString(), /SPECIAL ABILITY/)
})

test('AI Custom uses a dynamic rounded frame, keeps the portrait nameplate-free, restores gloss and spans stars across the full strip', () => {
  const svg = aiCustom.svgOverlay({ name: 'Makima', star_rating: 8 }, { a: '#168DCE', b: '#B23A32' }).toString('utf8')
  assert.match(svg, /id="frame"|id="edgeGlow"/)
  assert.match(svg, /rx="30"/)
  assert.match(svg, /id="gloss"/)
  assert.match(svg, /x="72"/)
  assert.match(svg, /x="621"/)
  assert.doesNotMatch(svg, /M176 42 H622/)
  assert.ok(require('fs').existsSync(require('path').join(__dirname, '../assets/card-particles.png')))
})

test('AI Custom derives two distinct accents from artwork colours instead of a fixed pink complement', () => {
  const samples = []
  for (let i = 0; i < 120; i++) samples.push({ r: 210, g: 28, b: 24 })
  for (let i = 0; i < 100; i++) samples.push({ r: 24, g: 92, b: 220 })
  const palette = aiCustom.paletteFrom(samples)
  assert.equal(palette.source, 'artwork-multi')
  assert.notEqual(palette.a, palette.b)
  assert.match(palette.a, /^#[0-9a-f]{6}$/i)
  assert.match(palette.b, /^#[0-9a-f]{6}$/i)
})

test('Danbooru tag matching is exact and supports series-qualified tags', () => {
  assert.equal(artwork.tagMatches('yor_forger anya_forger', 'Yor Forger'), true)
  assert.equal(artwork.tagMatches('yor_forger_(spy_x_family)', 'Yor Forger'), true)
  assert.equal(artwork.tagMatches('gojo_satoru_(jujutsu_kaisen)', 'Satoru Gojo'), true)
  assert.deepEqual(artwork.tagAliases('Satoru Gojo'), ['satoru_gojo', 'gojo_satoru'])
  assert.equal(artwork.tagMatches('yor_forger anya_forger', 'Yor'), false)
  assert.equal(artwork.tagMatches('unrelated_character', 'Gojo Satoru'), false)
})

test('artwork URL validation only accepts HTTPS direct image formats', () => {
  assert.equal(artwork.validImageUrl('https://cdn.example.com/card.jpg'), true)
  assert.equal(artwork.validImageUrl('http://cdn.example.com/card.jpg'), false)
  assert.equal(artwork.validImageUrl('https://example.com/card.html'), false)
  assert.equal(artwork.validImageUrl('https://127.0.0.1/card.jpg'), false)
  assert.equal(artwork.validImageUrl('https://localhost/card.jpg'), false)
})

test('upgraded Old Gen renderer embeds the full card combat schema in a 700x900 PNG', async () => {
  const source = await sharp({
    create: { width: 480, height: 720, channels: 3, background: '#243B55' }
  }).png().toBuffer()
  const card = {
    name: 'AXYON Test Character',
    series: 'Anime Character',
    card_type: 'character',
    character_id: 'test-001',
    weapon: 'System Blade',
    damage: 129,
    ability: 'Shadow Extraction',
    ability_damage: 139,
    rating: 5,
    forced_tier: 5,
    expires_at: new Date(Date.now() + 5 * 86400000).toISOString()
  }
  const svg = oldGen.overlaySvg(card).toString('utf8')
  for (const value of ['AXYON Test Character', 'CHARACTER', 'BASE DAMAGE', '129', 'SPECIAL ABILITY', 'Shadow Extraction', 'ABILITY DMG', '139', 'RATING', 'EXPIRY', '5D LEFT', 'AXYN CORE']) {
    assert.ok(svg.includes(value), `overlay should contain ${value}`)
  }
  const result = await oldGen.render(card, source)
  assert.ok(Buffer.isBuffer(result.buffer))
  assert.equal(result.style, 'old-gen')
  const metadata = await sharp(result.buffer).metadata()
  assert.equal(metadata.width, 700)
  assert.equal(metadata.height, 900)
  assert.equal(metadata.format, 'png')
})


test('automatic card builds use character-specific canonical kits instead of unrelated random abilities', () => {
  const jinwoo = spawn.buildCard({ name: 'Sung Jinwoo (Shadow Monarch)', series: 'Solo Leveling' }, 5)
  assert.ok(['Demon King’s Daggers', 'Knight Killer'].includes(jinwoo.weapon))
  assert.ok(['Shadow Extraction', 'Arise', 'Shadow Exchange'].includes(jinwoo.ability))
  assert.ok(jinwoo.damage > 0 && jinwoo.ability_damage > jinwoo.damage)
  const unknown = spawn.buildCard({ name: 'Unknown Hero', series: 'Unknown Series' }, 3)
  assert.equal(unknown.ability, 'Unknown Hero — Signature Technique')
  assert.equal(unknown.weapon, 'Signature weapon / technique')
})

test('automatic card spawn edits one progress message through the forge stages', () => {
  const fs = require('node:fs')
  const source = fs.readFileSync(require.resolve('../src/card-spawn'), 'utf8')
  assert.match(source, /const progressMessages = new Map\(\)/)
  assert.match(source, /\{ text, edit: key \}/)
  for (const stage of ['Selecting artwork', 'checking its character identity', 'Artwork matched to', 'Rendering the artwork']) assert.ok(source.includes(stage))
  assert.match(source, /Claim: \*FREE\*/)
})


test('Telegram archive artwork identity overrides the independently selected catalog character', () => {
  const fs = require('node:fs')
  const source = fs.readFileSync(require.resolve('../src/card-spawn'), 'utf8')
  assert.match(source, /const archiveName = String\(art\.archiveName \|\| ''\)\.trim\(\)/)
  assert.match(source, /name: archiveName/)
  assert.match(source, /series: art\.series \|\| 'Telegram Archive'/)
  assert.match(source, /const card = buildCard\(character, tier\)/)
})
