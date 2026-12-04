'use strict'
/* Shared armor rules for solo, party and duel battles. */
const store = require('./axyon-store')

function maxBattleHp (armor) {
  if (!armor || armor.broken || !armor.equipped) return 0
  return Math.max(0, Number(armor.tier) * 200 || 0)
}

/** Armor absorbs the whole incoming hit until its temporary battle HP runs out. */
function absorb (damage, armor, remainingArmorHp) {
  const raw = Math.max(0, Number(damage) || 0)
  if (!armor || armor.broken || !armor.equipped) return { damage: raw, absorbed: 0, armorHp: 0 }
  const current = remainingArmorHp == null ? maxBattleHp(armor) : Math.max(0, Number(remainingArmorHp) || 0)
  const absorbed = Math.min(raw, current)
  return { damage: Math.max(0, raw - absorbed), absorbed, armorHp: Math.max(0, current - absorbed) }
}

async function wornBy (userIds = []) {
  const out = new Map()
  await Promise.all((userIds || []).map(async id => {
    const suit = await store.equippedArmor(id).catch(() => null)
    if (suit) out.set(String(id), suit)
  }))
  return out
}

async function wearAfterBattle (userId) {
  return store.wearArmor(userId, 1).catch(() => null)
}

function hudLine (armor, remainingHp) {
  if (!armor || armor.broken) return ''
  const hp = remainingHp == null ? maxBattleHp(armor) : Math.max(0, Number(remainingHp) || 0)
  return `🛡️ Armor T${armor.tier} · ${hp}/${maxBattleHp(armor)} battle HP · ${armor.durability}/${armor.maxDurability} battles left`
}

module.exports = { absorb, wornBy, wearAfterBattle, hudLine, maxBattleHp }
