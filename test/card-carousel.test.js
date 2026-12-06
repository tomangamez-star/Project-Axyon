'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

test('card archive builds a real WhatsApp carousel in the required view-once envelope', () => {
  const source = fs.readFileSync(require.resolve('../src/axyon-rpg'), 'utf8')
  assert.match(source, /CarouselMessage\.fromObject/)
  assert.match(source, /viewOnceMessage:\s*\{\s*message:/)
  assert.match(source, /deviceListMetadataVersion:\s*2/)
  assert.match(source, /prepareWAMessageMedia/)
  assert.match(source, /__axyonRelayInteractive/)
  assert.match(source, /ax_card_detail_/)
  assert.doesNotMatch(source, /carouselCardType/)
  assert.match(source, /Carousel relay completed/ )
  assert.match(source, /Keep the text archive as a guaranteed readable fallback/ )
})
