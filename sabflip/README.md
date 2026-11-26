# SabFlip

SabFlip is a play-money coinflip demo. A Node.js server stores accounts, inventories, flips, history, tips, giveaways, and the owner-controlled house balance in SQLite. It is not a real-money or item-trading service.

## Run locally

Use Node.js 24 or newer:

```powershell
npm start
```

Then open `http://localhost:8080`. `PORT` changes the listening port. The SQLite database is created at `data/sabflip.sqlite3`; keep the `data` directory persistent and backed up.

## Server configuration

Set these environment variables before starting the server:

- `OWNER_ROBLOX_ID`: numeric Roblox user ID allowed to access the house balance and owner controls. The owner must still verify Roblox profile ownership by placing the one-time phrase in their Roblox bio.
- `HOUSE_BOT_WEBHOOK_URL`: optional HTTPS endpoint that receives a JSON notification when a house-bot run is stopped manually or reaches its duration. Redirects are rejected.
- `PUBLIC_ORIGIN`: optional exact public origin, such as `https://example.com`, with no trailing slash. Set this when using HTTPS or a reverse proxy.
- `PORT`: optional HTTP port (defaults to `8080`).

For example, in PowerShell:

```powershell
$env:OWNER_ROBLOX_ID = "123456789"
$env:PUBLIC_ORIGIN = "https://example.com"
$env:HOUSE_BOT_WEBHOOK_URL = "https://hooks.example/your-endpoint"
npm start
```

Use HTTPS in production and configure the proxy to preserve the public origin. Do not expose the site publicly without configuring the owner ID, HTTPS, persistent database storage, and an appropriate deployment/network setup. House controls and balance endpoints enforce the verified owner on the server.

## House bots and fees

House bots use the requested Roblox names and headshots when those profiles are available, while their profiles and flip results retain a visible HOUSE BOT role. They join player-created flips only and use items funded into the owner-only house balance. When a house bot joins, the backend selects whole items worth 14–15% of the combined pot; it uses 15–17% only when no bundle fits the first range, and charges no fee if neither range can be met. Taxed items are marked × in results/history and recorded in the owner ledger. Winnings from a house-bot victory are returned to the house balance and recorded as house-win ledger entries. The owner-only House tab manages funding, bot count/run duration, and payouts of selected house items to any verified account, including the owner. Paid items arrive in the recipient's inventory and can be withdrawn there. Stop notifications are sent only when a webhook URL is configured.

Deposits are play-money demo inventory and can be created through the catalog; they do not represent real ownership or value. Existing browser-local demo inventory is not imported into the server database.

## Item catalog

The server reads `data/items.json`. To prepare it:

1. Open `https://sabrvalues.com/values`.
2. Press F12, open Console, paste `tools/scrape-sabrvalues.js`, and run it.
3. Save the copied JSON as `data/items.json`.

The scraper scales values by 100,000 so fractional source values remain usable as whole-number demo values. Alternatively, the verified owner can import an item list through the site. Catalog entries have the form:

```json
[{"name":"Item","value":460000,"image":"https://...","rarity":"Secret"}]
```

## Demo-only limitations

Roblox username lookup and bio verification are performed by the server; session cookies are HTTP-only. Inventories, flips, owner balance, tips, and giveaways are stored server-side. Chat, profile wager summaries, moderation, roles, and banner customization remain browser-local demo features and are not secure or shared moderation controls.

## Tests

```powershell
npm test
```
