/* Paste this file into the browser console on https://sabrvalues.com/values.
   It copies all published items as JSON for data/items.json. */
(async function scraper() {
  const rarities = ['common', 'rare', 'epic', 'legendary', 'mythic', 'brainrot-god', 'secret', 'og'];
  const rarityLabels = {
    common: 'Common',
    rare: 'Rare',
    epic: 'Epic',
    legendary: 'Legendary',
    mythic: 'Mythic',
    'brainrot-god': 'Brainrot God',
    secret: 'Secret',
    og: 'OG'
  };
  const limit = 500;
  const valueScale = 100000;
  const items = [];

  for (const rarity of rarities) {
    let page = 1;
    while (true) {
      const url = new URL('/api/brainrots', location.origin);
      url.searchParams.set('rarity', rarity);
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('page', String(page));

      const response = await fetch(url);
      if (!response.ok) throw new Error(`Sabrvalues returned HTTP ${response.status} for ${rarity}`);
      const result = await response.json();
      if (!Array.isArray(result.brainrots)) throw new Error(`Unexpected Sabrvalues response for ${rarity}`);

      for (const item of result.brainrots) {
        const name = String(item.name || '').trim();
        const sourceValue = Number(item.valueLGC);
        if (!name || !Number.isFinite(sourceValue) || sourceValue <= 0) continue;

        items.push({
          name,
          value: String(Math.max(1, Math.round(sourceValue * valueScale))),
          image: /^https:\/\//.test(item.imageUrl || '') ? item.imageUrl : '',
          rarity: rarityLabels[item.rarity] || rarityLabels[rarity] || item.rarity
        });
      }

      if (!result.hasMore) break;
      page++;
    }
  }

  if (!items.length) throw new Error('No items were returned by Sabrvalues');

  const json = JSON.stringify(items, null, 2);
  copy(json);
  console.log(`${items.length} items collected; values scaled by ${valueScale} for integer play-money. JSON copied to clipboard.`, items);
  return json;
})();
