'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBackend, chooseTaxItems } = require('./backend');

test('whole-item tax prefers the 14–15% band, allows 15–17% only as fallback, and otherwise charges zero', () => {
  const item = (id, v) => ({ id, n: id, v, r: 'Common', img: '' });
  assert.deepEqual(chooseTaxItems([item('fee14', 14), item('rest86', 86)]).map(x => x.id), ['fee14']);
  assert.deepEqual(chooseTaxItems([item('fee15', 15), item('rest85', 85)]).map(x => x.id), ['fee15']);
  assert.deepEqual(chooseTaxItems([item('fee16', 16), item('rest84', 84)]).map(x => x.id), ['fee16']);
  assert.deepEqual(chooseTaxItems([item('fee18', 18), item('rest82', 82)]), []);
});

test('house balance and settings require a verified owner session and same-origin writes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sabflip-backend-'));
  const dbPath = path.join(directory, 'test.sqlite3');
  let bio = '';
  const fetchMock = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/v1/usernames/users') {
      const username = JSON.parse(options.body).usernames[0];
      return Response.json({ data: [{ id: username === 'ownername' ? '12345' : '67890', name: username, displayName: username }] });
    }
    if (url.hostname === 'thumbnails.roblox.com') {
      assert.equal(url.pathname, '/v1/users/avatar-headshot');
      return Response.json({ data: [{ state: 'Completed', imageUrl: 'https://tr.rbxcdn.com/test-avatar.png' }] });
    }
    if (url.pathname === '/v1/users/12345' || url.pathname === '/v1/users/67890') return Response.json({ description: bio });
    throw new Error(`Unexpected mocked Roblox URL: ${url}`);
  };
  const backend = createBackend({ dbPath, dataDir: directory, ownerId: '12345', fetch: fetchMock, disableAutomation: true });
  const server = http.createServer(backend.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    backend.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = dbPath + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(directory);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = async (route, options = {}) => globalThis.fetch(origin + route, {
    ...options,
    headers: { Origin: origin, ...(options.headers || {}) }
  });

  const malformed = await request('/api/auth/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null'
  });
  assert.equal(malformed.status, 400);
  const unauthorized = await request('/api/owner/house');
  assert.equal(unauthorized.status, 401);

  const challengeResponse = await request('/api/auth/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ownername' })
  });
  assert.equal(challengeResponse.status, 200);
  const challenge = await challengeResponse.json();
  assert.equal(challenge.av, 'https://tr.rbxcdn.com/test-avatar.png');
  bio = `SabFlip login ${challenge.phrase}`;
  const loginResponse = await request('/api/auth/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: challenge.id, username: challenge.name, phrase: challenge.phrase })
  });
  assert.equal(loginResponse.status, 200);
  const loggedIn = await loginResponse.json();
  assert.equal(loggedIn.isOwner, true);
  assert.equal(loggedIn.av, 'https://tr.rbxcdn.com/test-avatar.png');
  const cookie = loginResponse.headers.get('set-cookie').split(';')[0];

  const ownerPage = await request('/api/owner/house', { headers: { Cookie: cookie } });
  assert.equal(ownerPage.status, 200);
  assert.equal((await ownerPage.json()).settings.enabled, false);

  const crossOrigin = await globalThis.fetch(origin + '/api/owner/house/settings', {
    method: 'POST', headers: { Origin: 'https://attacker.example', Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, botCount: 1, durationMinutes: 1 })
  });
  assert.equal(crossOrigin.status, 403);
});

test('funded house bots join player flips, settle whole-item tax, and record taxed items in history', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sabflip-house-'));
  const dbPath = path.join(directory, 'test.sqlite3');
  const bios = new Map();
  let webhookRedirect;
  let webhookCalls = 0;
  const fetchMock = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/v1/usernames/users') {
      const usernames = JSON.parse(options.body).usernames;
      const botNames = ['Bizabafo079', 'huntsober', 'block310y', 'BaneCore200595', 'crimzondolphinBear96', 'ChilldolphinTTTV'];
      const data = usernames.map(username => {
        const botIndex = botNames.indexOf(username);
        const id = username === 'ownername' ? '12345' : username === 'playername' ? '67890' : botIndex >= 0 ? String(90000 + botIndex) : '67890';
        return { id, name: username, displayName: username };
      });
      return Response.json({ data });
    }
    if (url.hostname === 'thumbnails.roblox.com') {
      assert.equal(url.pathname, '/v1/users/avatar-headshot');
      const ids = url.searchParams.get('userIds').split(',');
      return Response.json({ data: ids.map(id => ({
        targetId: Number(id), state: 'Completed',
        imageUrl: `https://tr.rbxcdn.com/${Number(id) >= 90000 ? `bot-${id}` : 'test-avatar'}.png`
      })) });
    }
    if (url.pathname === '/v1/users/12345' || url.pathname === '/v1/users/67890') {
      return Response.json({ description: bios.get(url.pathname.split('/').pop()) || '' });
    }
    if (url.hostname === 'hooks.example') {
      webhookCalls++;
      webhookRedirect = options.redirect;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected mocked URL: ${url}`);
  };
  const backend = createBackend({
    dbPath, dataDir: directory, ownerId: '12345', fetch: fetchMock,
    webhookUrl: 'https://hooks.example/house-stop'
  });
  const server = http.createServer(backend.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    backend.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = dbPath + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    const catalogPath = path.join(directory, 'items.json');
    if (fs.existsSync(catalogPath)) fs.unlinkSync(catalogPath);
    fs.rmdirSync(directory);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (route, options = {}) => {
    const headers = { Origin: origin, ...(options.headers || {}) };
    if (options.cookie) headers.Cookie = options.cookie;
    const requestOptions = { ...options, headers };
    delete requestOptions.cookie;
    return globalThis.fetch(origin + route, requestOptions);
  };
  const login = async username => {
    const started = await request('/api/auth/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username })
    });
    assert.equal(started.status, 200);
    const challenge = await started.json();
    assert.equal(challenge.av, 'https://tr.rbxcdn.com/test-avatar.png');
    bios.set(challenge.id, `SabFlip login ${challenge.phrase}`);
    const verified = await request('/api/auth/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: challenge.id, username: challenge.name, phrase: challenge.phrase })
    });
    assert.equal(verified.status, 200);
    const user = await verified.json();
    assert.equal(user.av, 'https://tr.rbxcdn.com/test-avatar.png');
    return verified.headers.get('set-cookie').split(';')[0];
  };
  const ownerCookie = await login('ownername');
  const ownerInventoryResponse = await request('/api/state', { cookie: ownerCookie });
  const ownerInventory = (await ownerInventoryResponse.json()).inventory;
  const catalogResponse = await request('/api/owner/catalog', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [
      { name: 'Stake 100', value: 100 },
      { name: 'Fee 39', value: 39 }
    ] })
  });
  assert.equal(catalogResponse.status, 200);
  const withdrawn = await request('/api/inventory/withdraw', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: ownerInventory.map(item => item.id) })
  });
  assert.equal(withdrawn.status, 200);
  const deposited = await request('/api/inventory/deposit', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: ['Stake 100', 'Fee 39', 'Stake 100', 'Fee 39'] })
  });
  const ownerItems = (await deposited.json()).inventory;
  const funded = await request('/api/owner/house/fund', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: ownerItems.slice(0, 2).map(item => item.id) })
  });
  assert.equal(funded.status, 200);
  const matchResponse = await request('/api/matches', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ side: 'H', itemIds: ownerItems.slice(2).map(item => item.id), maxItems: 5 })
  });
  assert.equal(matchResponse.status, 201);
  const match = (await matchResponse.json()).match;
  let botWinSeed = 'house-bot-test-seed';
  while (Number.parseInt(crypto.createHash('sha256').update(`${botWinSeed}:housebot_1:${match.id}`).digest('hex').slice(0, 8), 16) % 2 === 0) {
    botWinSeed += 'x';
  }
  backend.db.prepare('UPDATE matches SET seed = ? WHERE id = ?').run(botWinSeed, match.id);
  const playerCookie = await login('playername');
  assert.equal((await request('/api/owner/house', { cookie: playerCookie })).status, 403);
  assert.equal((await request('/api/owner/house/payout', {
    method: 'POST', cookie: playerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: ['not-owned'], recipientId: '67890' })
  })).status, 403);
  const startedRun = await request('/api/owner/house/settings', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, botCount: 1, durationMinutes: 1 })
  });
  assert.equal(startedRun.status, 200);

  let result;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = await request('/api/state', { cookie: ownerCookie }).then(response => response.json());
    result = state.history.find(entry => entry.id === match.id);
    if (result) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(result, 'house bot should settle the open flip');
  assert.equal(result.houseMatch, true);
  assert.equal(result.winner.id, 'housebot_1', 'the deterministic test seed makes the house bot win');
  assert.equal(result.joiner.name, 'Bizabafo079');
  assert.equal(result.joiner.av, 'https://tr.rbxcdn.com/bot-90000.png');
  assert.equal(result.feeValue, 39);
  assert.deepEqual(result.taxedItems.map(item => item.v), [39]);
  assert.ok(result.oi.concat(result.ji).some(item => item.id === result.taxedItems[0].id));
  const house = await request('/api/owner/house', { cookie: ownerCookie }).then(response => response.json());
  assert.ok(house.ledger.some(entry => entry.kind === 'tax' && entry.item.id === result.taxedItems[0].id));
  assert.ok(result.payoutItems.every(item => house.items.some(houseItem => houseItem.id === item.id)), 'all non-tax winnings go into the house balance when a house bot wins');
  assert.deepEqual(
    house.ledger.filter(entry => entry.kind === 'house-win').map(entry => entry.item.id).sort(),
    result.payoutItems.map(item => item.id).sort()
  );

  const stoppedRun = await request('/api/owner/house/settings', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, botCount: 1, durationMinutes: 1 })
  });
  assert.equal(stoppedRun.status, 200);
  for (let attempt = 0; attempt < 20 && webhookRedirect !== 'error'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(webhookRedirect, 'error');
  assert.equal(webhookCalls, 1);

  const secondRun = await request('/api/owner/house/settings', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, botCount: 1, durationMinutes: 1 })
  });
  assert.equal(secondRun.status, 200);
  backend.db.prepare('UPDATE house_settings SET expires_at = ? WHERE id = 1').run(Date.now() - 1);
  const expiryDeadline = Date.now() + 5000;
  let settings;
  while (Date.now() < expiryDeadline) {
    const response = await request('/api/owner/house', { cookie: ownerCookie });
    settings = (await response.json()).settings;
    if (!settings.enabled && webhookCalls === 2) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(settings.enabled, false);
  assert.equal(webhookCalls, 2);
  assert.equal(webhookRedirect, 'error');

  const afterRunHouse = await request('/api/owner/house', { cookie: ownerCookie }).then(response => response.json());
  const taxItem = afterRunHouse.items.find(item => item.id === result.taxedItems[0].id);
  assert.ok(taxItem, 'taxed item should remain in the house balance');
  const paidToPlayer = await request('/api/owner/house/payout', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: [taxItem.id], recipientId: '67890' })
  });
  assert.equal(paidToPlayer.status, 200);
  assert.equal((await paidToPlayer.json()).recipient.id, '67890');
  const playerState = await request('/api/state', { cookie: playerCookie }).then(response => response.json());
  assert.ok(playerState.inventory.some(item => item.id === taxItem.id));

  const extraDeposit = await request('/api/inventory/deposit', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: ['Fee 39'] })
  });
  const extraItem = (await extraDeposit.json()).inventory.at(-1);
  const extraFunding = await request('/api/owner/house/fund', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: [extraItem.id] })
  });
  assert.equal(extraFunding.status, 200);
  const paidToSelf = await request('/api/owner/house/payout', {
    method: 'POST', cookie: ownerCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds: [extraItem.id], recipientId: '12345' })
  });
  assert.equal(paidToSelf.status, 200);
  const ownerPayout = await paidToSelf.json();
  assert.ok(ownerPayout.ownerInventory.some(item => item.id === extraItem.id));
  const finalHouse = await request('/api/owner/house', { cookie: ownerCookie }).then(response => response.json());
  assert.ok(finalHouse.ledger.some(entry => entry.kind === 'payout' && entry.item.id === taxItem.id));
  assert.ok(finalHouse.ledger.some(entry => entry.kind === 'payout' && entry.item.id === extraItem.id));
});
