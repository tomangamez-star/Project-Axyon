'use strict'

/*
 * AXYON CARD SPAWNER
 * Uses the upgraded Old Gen renderer only. SerpApi's Pinterest engine is the
 * primary character-art source when configured; existing providers remain a
 * fallback. A drop is global:
 * the first successful database transaction owns it.
 */
const crypto = require('crypto')
const store = require('./axyon-store')
const artwork = require('./card-artwork')
const renderers = [
  { key: 'old-gen', label: 'Old Gen', render: require('./card-renderers/special-hunt-card') },
  { key: 'ai-custom', label: 'AI Custom', render: require('./card-renderers/ai-custom-card') }
]

function rendererFor (key, fallback = 'old-gen') {
  return renderers.find(item => item.key === String(key || '').toLowerCase()) || renderers.find(item => item.key === fallback) || renderers[0]
}

const AUTO_INTERVAL_MS = 60 * 60 * 1000
// Generated drops default to a 30-day validity window; set 0 for permanent.
const CARD_VALIDITY_DAYS = process.env.AXYON_CARD_VALIDITY_DAYS == null
  ? 30
  : Math.max(0, Math.min(3650, Number.parseInt(process.env.AXYON_CARD_VALIDITY_DAYS, 10) || 0))
const TIER_WEIGHTS = [
  { tier: 1, weight: 45 }, { tier: 2, weight: 27 }, { tier: 3, weight: 15 },
  { tier: 4, weight: 8 }, { tier: 5, weight: 4 }, { tier: 6, weight: 1 }
]
/* Canonical, character-specific kits. Unknown entries deliberately use a neutral
 * signature slot rather than being assigned an unrelated random anime power. */
const CHARACTER_KITS = {
  'sung jinwoo': { weapons: ['Demon King’s Daggers', 'Knight Killer'], abilities: ['Shadow Extraction', 'Arise', 'Shadow Exchange'], scale: 1.2 },
  'son goku': { weapons: ['Unarmed Combat'], abilities: ['Kamehameha', 'Spirit Bomb', 'Instant Transmission'], scale: 1.15 },
  'vegeta': { weapons: ['Unarmed Combat'], abilities: ['Galick Gun', 'Final Flash', 'Final Explosion'], scale: 1.15 },
  'naruto uzumaki': { weapons: ['Unarmed Combat', 'Six Paths Staff'], abilities: ['Rasengan', 'Shadow Clone Jutsu', 'Tailed Beast Rasenshuriken'], scale: 1.1 },
  'sasuke uchiha': { weapons: ['Kusanagi Sword'], abilities: ['Chidori', 'Amaterasu', 'Susanoo'], scale: 1.1 },
  'monkey d luffy': { weapons: ['Haki-infused fists'], abilities: ['Gum-Gum Pistol', 'Gear Fifth: Dawn Gatling', 'Conqueror’s Haki'], scale: 1.1 },
  'roronoa zoro': { weapons: ['Wado Ichimonji', 'Three-Sword Style'], abilities: ['Oni Giri', 'Ashura', 'King of Hell: Three Sword Serpent'], scale: 1.1 },
  'ichigo kurosaki': { weapons: ['Zangetsu'], abilities: ['Getsuga Tensho', 'Bankai', 'Hollowfication'], scale: 1.1 },
  'satoru gojo': { weapons: ['Limitless Technique'], abilities: ['Infinity', 'Cursed Technique Lapse: Blue', 'Hollow Purple', 'Unlimited Void'], scale: 1.2 },
  'megumi fushiguro': { weapons: ['Ten Shadows Technique'], abilities: ['Divine Dogs', 'Nue', 'Max Elephant', 'Chimera Shadow Garden'], scale: 1.0 },
  'yuji itadori': { weapons: ['Cursed Energy Reinforced Fists'], abilities: ['Divergent Fist', 'Black Flash', 'Shrine'], scale: 1.05 },
  'power': { weapons: ['Blood Hammer'], abilities: ['Blood Manipulation', 'Blood Spear', 'Thousand Tera Blood Rain'], scale: 1.05 },
  'denji': { weapons: ['Chainsaw Blades'], abilities: ['Chainsaw Transformation', 'Chainsaw Devil Regeneration', 'Rip-and-Tear'], scale: 1.05 },
  'makima': { weapons: ['Control Devil Contracts'], abilities: ['Bang', 'Control', 'Remote Punishment'], scale: 1.15 },
  'rimuru tempest': { weapons: ['Tempest Sword'], abilities: ['Predator', 'Beelzebuth', 'Raphael', '黒炎'], scale: 1.2 },
  'frieren': { weapons: ['Staff of Frieren'], abilities: ['Zoltraak', 'Defensive Magic', 'Mana Suppression'], scale: 1.0 },
  'killua zoldyck': { weapons: ['Yo-yos'], abilities: ['Thunderbolt', 'Lightning Palm', 'Godspeed'], scale: 1.05 },
  'gon freecss': { weapons: ['Unarmed Combat'], abilities: ['Jajanken: Rock', 'Jajanken: Paper', 'Jajanken: Scissors'], scale: 1.05 },
  'saitama': { weapons: ['Unarmed Combat'], abilities: ['Consecutive Normal Punches', 'Serious Punch', 'Serious Series'], scale: 1.25 },
  'tanjiro kamado': { weapons: ['Nichirin Blade'], abilities: ['Water Breathing', 'Hinokami Kagura', 'Dance of the Fire God'], scale: 1.0 },
  'nezuko kamado': { weapons: ['Demon Blood Art'], abilities: ['Exploding Blood', 'Enhanced Regeneration', 'Awakened Demon Form'], scale: 1.0 },
  'zenitsu agatsuma': { weapons: ['Nichirin Blade'], abilities: ['Thunderclap and Flash', 'Sixfold', 'Godlike Speed'], scale: 1.05 },
  'eren yeager': { weapons: ['Titan Hardening'], abilities: ['Attack Titan', 'War Hammer Titan', 'Founding Titan'], scale: 1.1 },
  'mikasa ackerman': { weapons: ['ODM Gear Twin Blades', 'Thunder Spears'], abilities: ['Ackerman Combat', 'ODM Blade Assault', 'Thunder Spear Barrage'], scale: 1.0 },
  'levi ackerman': { weapons: ['ODM Gear Twin Blades'], abilities: ['Spinning Blade Assault', 'Ackerman Combat', 'Thunder Spear Strike'], scale: 1.1 },
  'light yagami': { weapons: ['Death Note'], abilities: ['Death Note Judgment', 'Strategic Manipulation', 'Shinigami Eyes'], scale: 0.95 },
  'ryuk': { weapons: ['Death Note'], abilities: ['Shinigami Sight', 'Death Note Judgment', 'Otherworldly Presence'], scale: 1.05 },
  'izuku midoriya': { weapons: ['One For All'], abilities: ['Detroit Smash', 'Blackwhip', 'Fa Jin', 'Gearshift'], scale: 1.1 },
  'katsuki bakugo': { weapons: ['Explosion Quirk'], abilities: ['AP Shot', 'Howitzer Impact', 'Cluster'], scale: 1.05 },
  'shoto todoroki': { weapons: ['Half-Cold Half-Hot'], abilities: ['Heaven-Piercing Ice Wall', 'Flashfire Fist', 'Phosphor'], scale: 1.05 },
  'edward elric': { weapons: ['Automail Arm'], abilities: ['Alchemy Transmutation', 'Spear Transmutation', 'Earth Wall'], scale: 1.0 },
  'roy mustang': { weapons: ['Flame Alchemy Gloves'], abilities: ['Ignition', 'Precision Flame Burst', 'Prominence'], scale: 1.05 },
  'loid forger': { weapons: ['Suppressed Pistol'], abilities: ['Master Spycraft', 'Close-Quarters Combat', 'Tactical Disguise'], scale: 0.95 },
  'yor forger': { weapons: ['Stiletto Needles'], abilities: ['Thorn Princess Strike', 'Superhuman Strength', 'Silent Takedown'], scale: 1.0 },
  'nobara kugisaki': { weapons: ['Straw Doll and Nails', 'Resonance Hammer'], abilities: ['Resonance', 'Hairpin', 'Straw Doll Technique'], scale: 1.0 },
  'yuta okkotsu': { weapons: ['Katana'], abilities: ['Copy', 'Rika Manifestation', 'Authentic Mutual Love'], scale: 1.15 },
  'giyu tomioka': { weapons: ['Nichirin Blade'], abilities: ['Water Breathing: Dead Calm', 'Water Surface Slash', 'Eleventh Form'], scale: 1.0 },
  'kyojuro rengoku': { weapons: ['Nichirin Blade'], abilities: ['Flame Breathing: Ninth Form', 'Rengoku', 'Flame Tiger'], scale: 1.05 },
  'armin arlert': { weapons: ['ODM Gear', 'Colossal Titan'], abilities: ['Colossal Titan Transformation', 'Steam Burst', 'Strategic Command'], scale: 1.0 },
  'l lawliet': { weapons: ['Deduction and Investigation'], abilities: ['Deductive Reasoning', 'Psychological Profiling', 'Trap Strategy'], scale: 0.95 },
  'alphonse elric': { weapons: ['Armored Body'], abilities: ['Alchemy Transmutation', 'Defensive Alchemy', 'Binding Array'], scale: 1.0 },
  'all might': { weapons: ['One For All'], abilities: ['Detroit Smash', 'United States of Smash', 'Texas Smash'], scale: 1.2 },
  'tomura shigaraki': { weapons: ['Decay'], abilities: ['Decay', 'Air Cannon', 'All For One Quirks'], scale: 1.15 },
  'aki hayakawa': { weapons: ['Sword', 'Curse Contract'], abilities: ['Curse Devil Nail', 'Fox Devil', 'Future Devil'], scale: 1.0 },
  'fern': { weapons: ['Mage Staff'], abilities: ['Zoltraak', 'Rapid Offensive Magic', 'Mana Detection'], scale: 1.0 },
  'maomao': { weapons: ['Medicine Kit'], abilities: ['Poison Analysis', 'Herbal Medicine', 'Medical Diagnosis'], scale: 0.9 },
  'marin kitagawa': { weapons: ['Cosplay Craft'], abilities: ['Character Performance', 'Cosplay Craftsmanship', 'Improvisation'], scale: 0.9 },
  'himmel': { weapons: ['Hero Sword'], abilities: ['Heroic Swordsmanship', 'Heroic Resolve', 'Leadership'], scale: 1.05 },
  'anos voldigoad': { weapons: ['Venuzdonoa'], abilities: ['Magic Eyes of Destruction', 'Venuzdonoa', 'Source Magic'], scale: 1.25 },
  'shinra kusakabe': { weapons: ['Ignition Ability'], abilities: ['Rapid', 'Severed Universe', 'Adolla Burst'], scale: 1.1 },
  'arthur boyle': { weapons: ['Plasma Excalibur'], abilities: ['Excalibur', 'Plasma Blade', 'Knight King'], scale: 1.1 },
  'senku ishigami': { weapons: ['Science Toolkit'], abilities: ['Scientific Strategy', 'Chemical Engineering', 'Invention'], scale: 0.95 },
  'koro sensei': { weapons: ['Superhuman Tentacles'], abilities: ['Mach 20 Movement', 'Tentacle Clones', 'Anti-Sensei Techniques'], scale: 1.15 }
}

function normalizeCharacterName (value) {
  return String(value || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ')
}

function characterKit (character) {
  const name = normalizeCharacterName(character?.name)
  for (const [key, kit] of Object.entries(CHARACTER_KITS)) {
    if (name === key || name.startsWith(`${key} `) || key.startsWith(`${name} `)) return kit
  }
  // Non-catalogued characters do not receive a random ability belonging to
  // somebody else. The label stays neutral until a canonical kit is added.
  return { weapons: ['Signature weapon / technique'], abilities: [`${String(character?.name || 'Character')} — Signature Technique`], scale: 1 }
}

let timer = null
let activeSocket = null
let running = false
let lastAutoAttemptAt = 0

function rollTier () {
  const total = TIER_WEIGHTS.reduce((n, x) => n + x.weight, 0)
  let roll = Math.random() * total
  for (const item of TIER_WEIGHTS) {
    roll -= item.weight
    if (roll < 0) return item.tier
  }
  return 1
}

function makeCode () {
  return crypto.randomBytes(6).toString('base64url').replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase()
}

const CHARACTER_VARIANTS = [
  { name: 'Sung Jinwoo (E-Rank Hunter)', series: 'Solo Leveling', searchTerm: 'Sung Jinwoo E rank hunter' },
  { name: 'Sung Jinwoo (Shadow Monarch)', series: 'Solo Leveling', searchTerm: 'Sung Jinwoo Shadow Monarch' },
  { name: 'Sung Jinwoo (Monarch of Shadows)', series: 'Solo Leveling', searchTerm: 'Sung Jinwoo Monarch of Shadows' },
  { name: 'Son Goku (Base Form)', series: 'Dragon Ball', searchTerm: 'Son Goku base form' },
  { name: 'Son Goku (Super Saiyan)', series: 'Dragon Ball', searchTerm: 'Super Saiyan Goku' },
  { name: 'Son Goku (Super Saiyan 2)', series: 'Dragon Ball', searchTerm: 'Goku Super Saiyan 2' },
  { name: 'Son Goku (Super Saiyan 3)', series: 'Dragon Ball', searchTerm: 'Goku Super Saiyan 3' },
  { name: 'Son Goku (Super Saiyan God)', series: 'Dragon Ball', searchTerm: 'Goku Super Saiyan God' },
  { name: 'Son Goku (Super Saiyan Blue)', series: 'Dragon Ball', searchTerm: 'Goku Super Saiyan Blue' },
  { name: 'Son Goku (Ultra Instinct Sign)', series: 'Dragon Ball', searchTerm: 'Goku Ultra Instinct Sign' },
  { name: 'Son Goku (Mastered Ultra Instinct)', series: 'Dragon Ball', searchTerm: 'Mastered Ultra Instinct Goku' },
  { name: 'Vegeta (Base Form)', series: 'Dragon Ball', searchTerm: 'Vegeta base form' },
  { name: 'Vegeta (Super Saiyan)', series: 'Dragon Ball', searchTerm: 'Super Saiyan Vegeta' },
  { name: 'Vegeta (Majin)', series: 'Dragon Ball', searchTerm: 'Majin Vegeta' },
  { name: 'Vegeta (Super Saiyan God)', series: 'Dragon Ball', searchTerm: 'Vegeta Super Saiyan God' },
  { name: 'Vegeta (Super Saiyan Blue)', series: 'Dragon Ball', searchTerm: 'Vegeta Super Saiyan Blue' },
  { name: 'Vegeta (Ultra Ego)', series: 'Dragon Ball', searchTerm: 'Vegeta Ultra Ego' },
  { name: 'Naruto Uzumaki (Base)', series: 'Naruto', searchTerm: 'Naruto Uzumaki base' },
  { name: 'Naruto Uzumaki (Sage Mode)', series: 'Naruto', searchTerm: 'Naruto Sage Mode' },
  { name: 'Naruto Uzumaki (Kurama Chakra Mode)', series: 'Naruto', searchTerm: 'Naruto Kurama Chakra Mode' },
  { name: 'Naruto Uzumaki (Six Paths Sage Mode)', series: 'Naruto', searchTerm: 'Naruto Six Paths Sage Mode' },
  { name: 'Naruto Uzumaki (Adult)', series: 'Boruto', searchTerm: 'Adult Naruto Uzumaki' },
  { name: 'Sasuke Uchiha (Base)', series: 'Naruto', searchTerm: 'Sasuke Uchiha base' },
  { name: 'Sasuke Uchiha (Sharingan)', series: 'Naruto', searchTerm: 'Sasuke Sharingan' },
  { name: 'Sasuke Uchiha (Mangekyo Sharingan)', series: 'Naruto', searchTerm: 'Sasuke Mangekyo Sharingan' },
  { name: 'Sasuke Uchiha (Rinnegan)', series: 'Naruto', searchTerm: 'Sasuke Rinnegan' },
  { name: 'Sasuke Uchiha (Adult)', series: 'Boruto', searchTerm: 'Adult Sasuke Uchiha' },
  { name: 'Monkey D. Luffy (Pre-Timeskip)', series: 'One Piece', searchTerm: 'Monkey D Luffy pre timeskip' },
  { name: 'Monkey D. Luffy (Post-Timeskip)', series: 'One Piece', searchTerm: 'Monkey D Luffy post timeskip' },
  { name: 'Monkey D. Luffy (Gear 2)', series: 'One Piece', searchTerm: 'Luffy Gear Second' },
  { name: 'Monkey D. Luffy (Gear 3)', series: 'One Piece', searchTerm: 'Luffy Gear Third' },
  { name: 'Monkey D. Luffy (Gear 4 Boundman)', series: 'One Piece', searchTerm: 'Luffy Gear Fourth Boundman' },
  { name: 'Monkey D. Luffy (Gear 4 Snakeman)', series: 'One Piece', searchTerm: 'Luffy Gear Fourth Snakeman' },
  { name: 'Monkey D. Luffy (Gear 5)', series: 'One Piece', searchTerm: 'Luffy Gear Five' },
  { name: 'Roronoa Zoro (East Blue)', series: 'One Piece', searchTerm: 'Roronoa Zoro East Blue' },
  { name: 'Roronoa Zoro (Post-Timeskip)', series: 'One Piece', searchTerm: 'Roronoa Zoro post timeskip' },
  { name: 'Roronoa Zoro (King of Hell)', series: 'One Piece', searchTerm: 'Zoro King of Hell' },
  { name: 'Ichigo Kurosaki (Base)', series: 'Bleach', searchTerm: 'Ichigo Kurosaki base' },
  { name: 'Ichigo Kurosaki (Shikai)', series: 'Bleach', searchTerm: 'Ichigo Shikai' },
  { name: 'Ichigo Kurosaki (Bankai)', series: 'Bleach', searchTerm: 'Ichigo Bankai' },
  { name: 'Ichigo Kurosaki (Hollow Form)', series: 'Bleach', searchTerm: 'Ichigo Hollow form' },
  { name: 'Ichigo Kurosaki (Thousand-Year Blood War)', series: 'Bleach', searchTerm: 'Ichigo TYBW' },
  { name: 'Satoru Gojo (Casual)', series: 'Jujutsu Kaisen', searchTerm: 'Satoru Gojo casual portrait' },
  { name: 'Satoru Gojo (Blindfold)', series: 'Jujutsu Kaisen', searchTerm: 'Satoru Gojo blindfold' },
  { name: 'Satoru Gojo (Awakened)', series: 'Jujutsu Kaisen', searchTerm: 'Satoru Gojo awakened' },
  { name: 'Yuji Itadori (Base)', series: 'Jujutsu Kaisen', searchTerm: 'Yuji Itadori' },
  { name: 'Yuji Itadori (Awakened)', series: 'Jujutsu Kaisen', searchTerm: 'Yuji Itadori awakened' },
  { name: 'Megumi Fushiguro', series: 'Jujutsu Kaisen', searchTerm: 'Megumi Fushiguro portrait' },
  { name: 'Nobara Kugisaki', series: 'Jujutsu Kaisen', searchTerm: 'Nobara Kugisaki portrait' },
  { name: 'Yuta Okkotsu', series: 'Jujutsu Kaisen', searchTerm: 'Yuta Okkotsu portrait' },
  { name: 'Tanjiro Kamado (Base)', series: 'Demon Slayer', searchTerm: 'Tanjiro Kamado base' },
  { name: 'Tanjiro Kamado (Hinokami Kagura)', series: 'Demon Slayer', searchTerm: 'Tanjiro Hinokami Kagura' },
  { name: 'Nezuko Kamado (Base)', series: 'Demon Slayer', searchTerm: 'Nezuko Kamado' },
  { name: 'Nezuko Kamado (Awakened)', series: 'Demon Slayer', searchTerm: 'Nezuko awakened form' },
  { name: 'Zenitsu Agatsuma', series: 'Demon Slayer', searchTerm: 'Zenitsu Agatsuma portrait' },
  { name: 'Inosuke Hashibira', series: 'Demon Slayer', searchTerm: 'Inosuke Hashibira portrait' },
  { name: 'Giyu Tomioka', series: 'Demon Slayer', searchTerm: 'Giyu Tomioka portrait' },
  { name: 'Kyojuro Rengoku', series: 'Demon Slayer', searchTerm: 'Kyojuro Rengoku portrait' },
  { name: 'Eren Yeager (Cadet)', series: 'Attack on Titan', searchTerm: 'Eren Yeager cadet' },
  { name: 'Eren Yeager (Season 4)', series: 'Attack on Titan', searchTerm: 'Eren Yeager season 4' },
  { name: 'Mikasa Ackerman', series: 'Attack on Titan', searchTerm: 'Mikasa Ackerman portrait' },
  { name: 'Levi Ackerman', series: 'Attack on Titan', searchTerm: 'Levi Ackerman portrait' },
  { name: 'Armin Arlert', series: 'Attack on Titan', searchTerm: 'Armin Arlert portrait' },
  { name: 'Light Yagami', series: 'Death Note', searchTerm: 'Light Yagami portrait' },
  { name: 'L Lawliet', series: 'Death Note', searchTerm: 'L Lawliet portrait' },
  { name: 'Ryuk', series: 'Death Note', searchTerm: 'Ryuk Death Note portrait' },
  { name: 'Edward Elric', series: 'Fullmetal Alchemist', searchTerm: 'Edward Elric portrait' },
  { name: 'Alphonse Elric', series: 'Fullmetal Alchemist', searchTerm: 'Alphonse Elric portrait' },
  { name: 'Roy Mustang', series: 'Fullmetal Alchemist', searchTerm: 'Roy Mustang portrait' },
  { name: 'Izuku Midoriya (Base)', series: 'My Hero Academia', searchTerm: 'Izuku Midoriya base' },
  { name: 'Izuku Midoriya (Full Cowling)', series: 'My Hero Academia', searchTerm: 'Deku Full Cowling' },
  { name: 'Katsuki Bakugo', series: 'My Hero Academia', searchTerm: 'Katsuki Bakugo portrait' },
  { name: 'Shoto Todoroki', series: 'My Hero Academia', searchTerm: 'Shoto Todoroki portrait' },
  { name: 'All Might', series: 'My Hero Academia', searchTerm: 'All Might portrait' },
  { name: 'Tomura Shigaraki', series: 'My Hero Academia', searchTerm: 'Tomura Shigaraki portrait' },
  { name: 'Killua Zoldyck', series: 'Hunter x Hunter', searchTerm: 'Killua Zoldyck portrait' },
  { name: 'Gon Freecss (Base)', series: 'Hunter x Hunter', searchTerm: 'Gon Freecss base' },
  { name: 'Gon Freecss (Adult Form)', series: 'Hunter x Hunter', searchTerm: 'Gon adult form' },
  { name: 'Kurapika', series: 'Hunter x Hunter', searchTerm: 'Kurapika portrait' },
  { name: 'Hisoka Morow', series: 'Hunter x Hunter', searchTerm: 'Hisoka Morow portrait' },
  { name: 'Saitama', series: 'One Punch Man', searchTerm: 'Saitama portrait' },
  { name: 'Genos', series: 'One Punch Man', searchTerm: 'Genos portrait' },
  { name: 'Garou (Human)', series: 'One Punch Man', searchTerm: 'Garou human form' },
  { name: 'Garou (Cosmic Fear)', series: 'One Punch Man', searchTerm: 'Garou cosmic fear form' },
  { name: 'Anya Forger', series: 'Spy x Family', searchTerm: 'Anya Forger portrait' },
  { name: 'Loid Forger', series: 'Spy x Family', searchTerm: 'Loid Forger portrait' },
  { name: 'Yor Forger', series: 'Spy x Family', searchTerm: 'Yor Forger portrait' },
  { name: 'Denji (Human)', series: 'Chainsaw Man', searchTerm: 'Denji human portrait' },
  { name: 'Denji (Chainsaw Form)', series: 'Chainsaw Man', searchTerm: 'Denji Chainsaw Man form' },
  { name: 'Power', series: 'Chainsaw Man', searchTerm: 'Power Chainsaw Man portrait' },
  { name: 'Makima', series: 'Chainsaw Man', searchTerm: 'Makima portrait' },
  { name: 'Aki Hayakawa', series: 'Chainsaw Man', searchTerm: 'Aki Hayakawa portrait' },
  { name: 'Shoyo Hinata', series: 'Haikyu!!', searchTerm: 'Shoyo Hinata portrait' },
  { name: 'Tobio Kageyama', series: 'Haikyu!!', searchTerm: 'Tobio Kageyama portrait' },
  { name: 'Sakuta Azusagawa', series: 'Rascal Does Not Dream', searchTerm: 'Sakuta Azusagawa portrait' },
  { name: 'Violet Evergarden', series: 'Violet Evergarden', searchTerm: 'Violet Evergarden portrait' },
  { name: 'Frieren', series: 'Frieren: Beyond Journey’s End', searchTerm: 'Frieren anime portrait' },
  { name: 'Fern', series: 'Frieren: Beyond Journey’s End', searchTerm: 'Fern Frieren anime portrait' },
  { name: 'Maomao', series: 'The Apothecary Diaries', searchTerm: 'Maomao anime portrait' },
  { name: 'Marin Kitagawa', series: 'My Dress-Up Darling', searchTerm: 'Marin Kitagawa portrait' },
  { name: 'Himmel', series: 'Frieren: Beyond Journey’s End', searchTerm: 'Himmel Frieren portrait' },
  { name: 'Rimuru Tempest', series: 'That Time I Got Reincarnated as a Slime', searchTerm: 'Rimuru Tempest portrait' },
  { name: 'Anos Voldigoad', series: 'The Misfit of Demon King Academy', searchTerm: 'Anos Voldigoad portrait' },
  { name: 'Shinra Kusakabe', series: 'Fire Force', searchTerm: 'Shinra Kusakabe portrait' },
  { name: 'Arthur Boyle', series: 'Fire Force', searchTerm: 'Arthur Boyle portrait' },
  { name: 'Senku Ishigami', series: 'Dr. Stone', searchTerm: 'Senku Ishigami portrait' },
  { name: 'Koro-sensei', series: 'Assassination Classroom', searchTerm: 'Koro sensei portrait' },
]

async function fetchCharacter () {
  const picked = CHARACTER_VARIANTS[Math.floor(Math.random() * CHARACTER_VARIANTS.length)]
  return {
    id: `catalog-${picked.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name: picked.name,
    imageUrl: '',
    series: picked.series,
    searchTerm: picked.searchTerm,
    favorites: 0
  }
}

async function fetchImage (url) { return artwork.fetchBuffer(url) }

function buildCard (character, tier) {
  const kit = characterKit(character)
  const weapon = kit.weapons[Math.floor(Math.random() * kit.weapons.length)]
  const ability = kit.abilities[Math.floor(Math.random() * kit.abilities.length)]
  const scale = Math.max(0.8, Math.min(1.5, Number(kit.scale) || 1))
  return {
    id: character.id,
    character_id: `catalog-${normalizeCharacterName(character.name).replace(/\s+/g, '-')}`,
    name: character.name,
    series: character.series || 'Anime Character',
    favorites: character.favorites,
    forced_tier: tier,
    rarity: ['common', 'rare', 'epic', 'legendary', 'mythic', 'godlike'][tier - 1],
    weapon,
    damage: Math.round((8 + tier * 7) * scale),
    ability,
    ability_damage: Math.round((12 + tier * 9) * scale),
    rating: tier,
    expires_at: CARD_VALIDITY_DAYS > 0 ? new Date(Date.now() + CARD_VALIDITY_DAYS * 86400000).toISOString() : null
  }
}

function filterAutoGroups (groups = [], selectedIds = []) {
  const selected = new Set((Array.isArray(selectedIds) ? selectedIds : []).map(String))
  return (groups || []).filter(g => g.enabled && String(g.group_jid || '').endsWith('@g.us') && selected.has(String(g.group_jid)))
}

async function enabledGroups (auto = false) {
  const groups = (await store.groups()).filter(g => g.enabled && String(g.group_jid || '').endsWith('@g.us'))
  if (!auto) return groups
  const settings = await store.settings()
  return filterAutoGroups(groups, settings.autoCardSpawnGroups)
}

async function safeText (sock, jid, text, quoted) {
  try { return await sock.sendMessage(jid, { text }, quoted ? { quoted } : {}) } catch { return null }
}

async function createAndBroadcast (sock, options = {}) {
  if (running) return { ok: false, reason: 'A card spawn is already running.' }
  running = true
  let artworkReservation = null
  let artworkCommitted = false
  try {
    const groups = await enabledGroups(!!options.auto)
    if (!groups.length) return { ok: false, reason: options.auto ? 'No registered groups are selected for automatic card drops.' : 'No registered, enabled groups are available for card drops.' }
    const destinations = new Map(groups.map(g => [g.group_jid, null]))
    if (options.announceJid) destinations.set(options.announceJid, options.quoted || null)

    const progressMessages = new Map()
    const initialProgress = '⌛ *AXYON CARD FORGE*\n\nSelecting a character for the next free collectible…'
    for (const [jid, quoted] of destinations) {
      const sent = await safeText(sock, jid, initialProgress, quoted)
      if (sent?.key) progressMessages.set(jid, sent.key)
    }
    const updateProgress = async text => {
      for (const [jid, key] of progressMessages) {
        try { await sock.sendMessage(jid, { text, edit: key }) } catch { /* progress is best-effort; final card still sends */ }
      }
    }

    const selectedCharacter = await fetchCharacter()
    await updateProgress(`🧬 *AXYON CARD FORGE*\n\nSelecting artwork and checking its character identity…`)
    const tier = rollTier()
    const art = await artwork.resolveArtwork({ name: selectedCharacter.name, kind: 'character', fallbackUrl: selectedCharacter.imageUrl, series: selectedCharacter.series || 'Anime', searchTerm: selectedCharacter.searchTerm })
    artworkReservation = art.archiveReservation || null
    // Telegram archive rows are the source of truth for identity. Never pair a
    // random archive image with the unrelated character selected above.
    const archiveName = String(art.archiveName || '').trim()
    const character = archiveName
      ? { ...selectedCharacter, id: `catalog-${archiveName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name: archiveName, series: art.series || 'Telegram Archive' }
      : selectedCharacter
    const card = buildCard(character, tier)
    card.series = art.series || character.series || 'Anime'
    const sourceBuffer = art.buffer
    await updateProgress(`🖼️ *AXYON CARD FORGE*\n\nArtwork matched to *${character.name}* from *${card.series}*. Calculating card stats and damage…`)
    const renderer = renderers[0]
    await updateProgress(`🛠️ *AXYON CARD FORGE*\n\nRendering the artwork and finalising the free claim card…`)
    if (!renderer.render.available()) throw new Error(`The ${renderer.key} renderer is unavailable. Install sharp and redeploy.`)
    const rendered = await renderer.render.render(card, sourceBuffer)
    if (!rendered?.buffer || !Buffer.isBuffer(rendered.buffer)) throw new Error('The card renderer returned no image.')

    let created
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = makeCode()
      try {
        created = await store.createCardDrop({
          code,
          name: character.name,
          series: card.series,
          weapon: card.weapon,
          damage: card.damage,
          ability: card.ability,
          abilityDamage: card.ability_damage,
          rating: tier,
          cardType: 'character',
          imageUrl: art.fileUrl || character.imageUrl,
          imageData: rendered.buffer,
          artworkData: sourceBuffer,
          renderer: renderer.key,
          sourceUrl: art.sourceUrl || character.imageUrl,
          sourceArtist: art.sourceArtist || '',
          expiresAt: card.expires_at
        })
        break
      } catch (error) {
        if (error?.code !== '23505' || attempt === 4) throw error
      }
    }
    if (!created) throw new Error('Could not reserve a unique claim code.')
    if (artworkReservation) {
      // Once the card row exists, keep the artwork reserved even if writing
      // the optional claim-code annotation to the archive DB fails.
      artworkCommitted = true
      await artworkReservation.commit(created.claim_code).catch(error => {
        console.warn('[AXYON cards] Artwork remains reserved, but its claim-code annotation could not be saved:', error?.message || error)
      })
    }

    const globalSettings = await store.settings().catch(() => ({ prefix: '!' }))
    const captionFor = (prefix) => [
      '✦ *AXYON — CARD DROP*',
      '',
      `*${character.name}*`,
      `Rarity: *${['COMMON', 'RARE', 'MYTHICAL', 'LEGACY', 'ULTIMATE', 'GODLIKE'][tier - 1]}*`,
      `Weapon: *${card.weapon}*`,
      `Damage: *${card.damage}*`,
      `Ability: *${card.ability}* (${card.ability_damage} damage)`,
      `Rating: *${tier}/6*`,
      `Artwork: *${art.source}*${art.sourceArtist ? ` • ${art.sourceArtist}` : ''}`,
      ...(art.sourceUrl ? [`Source: ${art.sourceUrl}`] : []),
      '',
      `Claim code: *#${created.claim_code}*`,
      'Claim: *FREE* · First successful claim wins globally.',
      '',
      `Use: *${prefix || globalSettings.prefix || '!'}claim card #CODE*`
    ].join('\n')

    await updateProgress(`✅ *AXYON CARD FORGE*\n\n*${character.name}* is ready. The card image and free claim code are arriving next…`)
    let sent = 0
    for (const [jid] of destinations) {
      try {
        const group = groups.find(g => g.group_jid === jid)
        const prefix = group?.prefix || globalSettings.prefix || '!'
        await sock.sendMessage(jid, { image: rendered.buffer, caption: captionFor(prefix) })
        sent++
      } catch (error) {
        console.warn('[AXYON cards] broadcast failed:', jid, error?.message || error)
      }
    }
    if (options.auto) await store.setLastAutoCardSpawnAt(new Date())
    return { ok: true, card: created, code: created.claim_code, sent, total: destinations.size, tier, renderer: renderer.key }
  } catch (error) {
    console.error('[AXYON cards] spawn failed:', error?.stack || error)
    const failedGroups = await enabledGroups(!!options.auto).catch(() => [])
    for (const group of failedGroups) await safeText(sock, group.group_jid, `⚠️ *AXYON CARD FORGE FAILED*\n\n${error.message}`)
    if (options.announceJid && !failedGroups.some(g => g.group_jid === options.announceJid)) {
      await safeText(sock, options.announceJid, `⚠️ Card generation failed: ${error.message}`, options.quoted)
    }
    return { ok: false, reason: error.message }
  } finally {
    if (artworkReservation && !artworkCommitted) {
      await artworkReservation.release().catch(error => console.warn('[AXYON cards] Could not release unused Telegram artwork reservation:', error?.message || error))
    }
    running = false
  }
}

async function createPlayerCard (ownerId, input = {}) {
  const cardType = String(input.cardType || 'character').toLowerCase() === 'weapon' ? 'weapon' : 'character'
  const identity = String(input.name || '').trim()
  if (!identity) throw new Error('Card name is required.')
  const art = input.imageUrl
    ? { buffer: await artwork.fetchBuffer(input.imageUrl), source: 'AXYON supplied artwork', sourceUrl: input.imageUrl, fileUrl: input.imageUrl, sourceArtist: '', series: input.series || 'AXYON ARCHIVE' }
    : await artwork.resolveArtwork({
        name: identity,
        kind: cardType,
        series: input.series || (cardType === 'weapon' ? 'AXYON ARMORY' : 'Anime')
      })
  const card = {
    name: identity,
    series: input.series || art.series || (cardType === 'weapon' ? 'AXYON ARMORY' : 'ANIME'),
    card_type: cardType,
    weapon: input.weapon || (cardType === 'weapon' ? identity : ''),
    damage: Math.max(0, Math.min(999999, Number(input.damage) || 0)),
    ability: String(input.ability || '').slice(0, 100),
    ability_damage: Math.max(0, Math.min(999999, Number(input.abilityDamage) || 0)),
    rating: Math.max(1, Math.min(6, Number(input.rating) || 1)),
    expires_at: input.expiresAt || null,
    forced_tier: Math.max(1, Math.min(6, Number(input.rating) || 1)),
    character_id: `admin-${Date.now()}`
  }
  // Studio-created cards use AI Custom; scheduled/global drops retain Old Gen.
  const renderer = rendererFor(input.renderer, 'ai-custom')
  if (!renderer.render.available()) throw new Error('Sharp is required for card image rendering.')
  const rendered = await renderer.render.render(card, art.buffer)
  const saved = await store.addCard(ownerId, {
    name: card.name,
    cardType,
    series: card.series,
    weapon: card.weapon,
    damage: card.damage,
    ability: card.ability,
    abilityDamage: card.ability_damage,
    rating: card.rating,
    expiresAt: card.expires_at,
    claimed: true,
    imageUrl: art.fileUrl || input.imageUrl || '',
    imageData: rendered.buffer,
    renderer: renderer.key,
    sourceUrl: art.sourceUrl || '',
    sourceArtist: art.sourceArtist || ''
  })
  return { card: saved, artwork: art, rendered }
}

async function renderUpdatedArtwork (card, imageUrl) {
  const art = imageUrl
    ? { buffer: await artwork.fetchBuffer(imageUrl), source: 'AXYON supplied artwork', sourceUrl: imageUrl, fileUrl: imageUrl, sourceArtist: '' }
    : await artwork.resolveArtwork({ name: card.name, kind: card.card_type || 'character' })
  const renderer = rendererFor(card.renderer, 'ai-custom')
  const payload = {
    name: card.name,
    series: card.series || (card.card_type === 'weapon' ? 'AXYON ARMORY' : 'ANIME'),
    card_type: card.card_type || 'character',
    weapon: card.weapon,
    damage: card.damage,
    ability: card.ability,
    ability_damage: card.ability_damage,
    rating: card.rating,
    forced_tier: card.rating,
    expires_at: card.expires_at || card.expiresAt || null
  }
  const rendered = await renderer.render.render(payload, art.buffer)
  return { art, rendered }
}

async function tick () {
  if (!activeSocket || running) return
  try {
    const now = Date.now()
    if (now - lastAutoAttemptAt < 10 * 60 * 1000) return
    const state = await store.cardSpawnState()
    const last = state?.last_auto_spawn_at ? new Date(state.last_auto_spawn_at).getTime() : 0
    if (now - last < AUTO_INTERVAL_MS) return
    const groups = await enabledGroups(true)
    if (!groups.length) return
    lastAutoAttemptAt = now
    await createAndBroadcast(activeSocket, { auto: true })
  } catch (error) {
    console.warn('[AXYON cards] scheduler tick failed:', error?.message || error)
  }
}

function start (sock) {
  if (timer) clearInterval(timer)
  activeSocket = sock
  void tick()
  timer = setInterval(() => void tick(), 60 * 1000)
  timer.unref?.()
}

function stop (sock) {
  if (sock && activeSocket !== sock) return
  if (timer) clearInterval(timer)
  timer = null
  activeSocket = null
}

module.exports = {
  AUTO_INTERVAL_MS,
  CHARACTER_VARIANTS,
  CARD_VALIDITY_DAYS,
  createAndBroadcast,
  characterKit,
  CHARACTER_KITS,
  start,
  stop,
  fetchCharacter,
  buildCard,
  createPlayerCard,
  renderUpdatedArtwork,
  rendererFor,
  renderers,
  artwork,
  filterAutoGroups
}
