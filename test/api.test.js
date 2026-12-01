'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createApp } = require('../src/app')
const { silentLogger } = require('./helpers')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waf-api-'))
const config = {
	root: path.resolve(__dirname, '..'),
	dashboardUser: 'admin',
	dashboardPassword: 's3cret',
	authDir: path.join(dir, 'auth'),
	browserName: 'test',
	logLevel: 'silent'
}
// The WhatsApp socket is never started in these tests.
const instance = createApp({ config, logger: silentLogger, baileysLogger: silentLogger, dbFile: path.join(dir, 'db.sqlite') })
instance.ctx.db.replaceGroups([
	{ jid: '111@g.us', subject: 'Trading Signals' },
	{ jid: '222@g.us', subject: 'My Private Signals' },
	{ jid: '900@g.us', subject: 'A Community', isCommunity: true }
])

let server
let base
const auth = 'Basic ' + Buffer.from('admin:s3cret').toString('base64')
const req = (p, { method = 'GET', body, headers = {} } = {}) =>
	fetch(base + p, {
		method,
		headers: { Authorization: auth, 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
		body: body ? JSON.stringify(body) : undefined
	})

test.before(async () => {
	await new Promise((resolve) => {
		server = instance.app.listen(0, '127.0.0.1', resolve)
	})
	base = `http://127.0.0.1:${server.address().port}`
})
test.after(async () => {
	server.closeAllConnections?.()
	await new Promise((r) => server.close(r))
	await instance.shutdown()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('dashboard and API require authentication', async () => {
	assert.equal((await fetch(base + '/')).status, 401)
	assert.equal((await fetch(base + '/api/rules')).status, 401)
	const wrong = 'Basic ' + Buffer.from('admin:nope').toString('base64')
	assert.equal((await fetch(base + '/api/rules', { headers: { Authorization: wrong } })).status, 401)
	assert.equal((await fetch(base + '/healthz')).status, 200)
})

test('dashboard is served with security headers; session files are not reachable', async () => {
	const res = await req('/')
	assert.equal(res.status, 200)
	assert.match(await res.text(), /WATracker/)
	assert.match(res.headers.get('content-security-policy'), /default-src 'self'/)
	assert.equal((await req('/data/auth/creds.json')).status, 404)
	assert.equal((await req('/../.env')).status, 404)
})

test('state-changing requests need the anti-CSRF header', async () => {
	const res = await fetch(base + '/api/rules', {
		method: 'POST',
		headers: { Authorization: auth, 'Content-Type': 'application/json' },
		body: JSON.stringify({ sourceJid: '111@g.us', destJid: '222@g.us' })
	})
	assert.equal(res.status, 403)
})

test('groups list and search', async () => {
	const all = await (await req('/api/groups')).json()
	assert.equal(all.length, 3)
	const found = await (await req('/api/groups?search=private')).json()
	assert.deepEqual(found.map((g) => g.subject), ['My Private Signals'])
})

test('rule lifecycle: create, validate, toggle, edit, delete', async () => {
	let res = await req('/api/rules', { method: 'POST', body: { sourceJid: '111@g.us', destJid: '111@g.us' } })
	assert.equal(res.status, 400)
	res = await req('/api/rules', { method: 'POST', body: { sourceJid: '111@g.us', destJid: '555@g.us' } })
	assert.equal(res.status, 400, 'unknown destination group is rejected')
	res = await req('/api/rules', { method: 'POST', body: { sourceJid: '111@g.us', destJid: '900@g.us' } })
	assert.equal(res.status, 400, 'a community itself cannot be a destination')

	res = await req('/api/rules', {
		method: 'POST',
		body: { sourceJid: '111@g.us', destJid: '222@g.us', mode: 'copy', includeKeywords: 'buy, sell', includeSourceName: true }
	})
	assert.equal(res.status, 201)
	const rule = await res.json()
	assert.equal(rule.sourceName, 'Trading Signals')
	assert.deepEqual(rule.includeKeywords, ['buy', 'sell'])

	res = await req(`/api/rules/${rule.id}/enabled`, { method: 'PATCH', body: { enabled: false } })
	assert.equal((await res.json()).enabled, false)

	res = await req(`/api/rules/${rule.id}`, { method: 'PUT', body: { ...rule, mode: 'forward', enabled: true } })
	assert.equal((await res.json()).mode, 'forward')

	assert.equal((await req(`/api/rules/${rule.id}`, { method: 'DELETE' })).status, 204)
	assert.equal((await req(`/api/rules/${rule.id}`, { method: 'DELETE' })).status, 404)
})

test('settings validation', async () => {
	let res = await req('/api/settings', { method: 'PUT', body: { forwardDelayMs: -5 } })
	assert.equal(res.status, 400)
	res = await req('/api/settings', { method: 'PUT', body: { forwardDelayMs: 2000, logLevel: 'debug', autoReconnect: false } })
	assert.equal(res.status, 200)
	const { settings } = await (await req('/api/settings')).json()
	assert.equal(settings.forwardDelayMs, 2000)
	assert.equal(settings.autoReconnect, false)
})

test('status, logs and refresh while disconnected', async () => {
	const st = await (await req('/api/status')).json()
	assert.equal(st.connection.status, 'idle')
	assert.equal((await req('/api/groups/refresh', { method: 'POST' })).status, 409)
	const logs = await (await req('/api/logs?limit=5')).json()
	assert.ok(Array.isArray(logs) && logs.length > 0)
})

// ---------- admin filtering endpoints (v2) ----------
test('admin endpoints: list from cache, fallback while disconnected, unknown group', async () => {
	const { groups } = instance.ctx
	groups._setMeta('111@g.us', {
		id: '111@g.us',
		subject: 'Trading Signals',
		participants: [
			{ id: '9230011@s.whatsapp.net', phoneNumber: '9230011@s.whatsapp.net', lid: '111111@lid', admin: 'superadmin', notify: 'Alice' },
			{ id: '222222@lid', lid: '222222@lid', admin: 'admin' },
			{ id: '9230033@s.whatsapp.net', admin: null }
		]
	})
	let data = await (await req('/api/groups/' + encodeURIComponent('111@g.us') + '/admins')).json()
	assert.equal(data.available, true)
	assert.deepEqual(data.admins.map((a) => a.role), ['superadmin', 'admin'])
	assert.equal(data.admins[0].name, 'Alice')

	// refresh while disconnected falls back to the cached list and says so
	data = await (await req('/api/groups/' + encodeURIComponent('111@g.us') + '/admins/refresh', { method: 'POST' })).json()
	assert.equal(data.available, true)
	assert.equal(data.stale, true)

	// no cache + disconnected -> clear "unavailable" answer, not an error page
	data = await (await req('/api/groups/' + encodeURIComponent('222@g.us') + '/admins')).json()
	assert.equal(data.available, false)
	assert.match(data.error, /not connected/)

	assert.equal((await req('/api/groups/' + encodeURIComponent('999@g.us') + '/admins')).status, 404)
})

test('selected-admin rules: create, persist ids, report stale selections, validation', async () => {
	let res = await req('/api/rules', { method: 'POST', body: { sourceJid: '111@g.us', destJid: '222@g.us', adminFilter: 'selected', selectedAdmins: [] } })
	assert.equal(res.status, 400)

	res = await req('/api/rules', {
		method: 'POST',
		body: {
			sourceJid: '111@g.us',
			destJid: '222@g.us',
			adminFilter: 'selected',
			selectedAdmins: [
				{ id: '111111@lid', ids: ['111111@lid', '9230011@s.whatsapp.net'], name: 'Alice' },
				{ id: '555555@lid', name: 'Gone Admin' }
			]
		}
	})
	assert.equal(res.status, 201)
	const rule = await res.json()
	assert.equal(rule.adminFilter, 'selected')
	assert.equal(rule.selectedAdmins.length, 2)

	const listed = (await (await req('/api/rules')).json()).find((r) => r.id === rule.id)
	assert.deepEqual(listed.staleAdmins.map((s) => s.name), ['Gone Admin'])

	const admins = await (await req('/api/groups/' + encodeURIComponent('111@g.us') + '/admins')).json()
	assert.deepEqual(admins.rules.find((r) => r.ruleId === rule.id).stale.map((s) => s.name), ['Gone Admin'])

	res = await req(`/api/rules/${rule.id}`, { method: 'PUT', body: { ...rule, adminFilter: 'admins' } })
	const updated = await res.json()
	assert.equal(updated.adminFilter, 'admins')
	assert.deepEqual(updated.selectedAdmins, [], 'selection cleared when leaving "selected" mode')
	await req(`/api/rules/${rule.id}`, { method: 'DELETE' })
})

test('status overview reflects real data; security info exposes no secrets', async () => {
	const r = await (await req('/api/rules', { method: 'POST', body: { sourceJid: '111@g.us', destJid: '222@g.us', adminFilter: 'admins' } })).json()
	const st = await (await req('/api/status')).json()
	assert.equal(st.overview.sourceGroups, 1)
	assert.equal(st.overview.destGroups, 1)
	assert.equal(st.rules.adminFiltered, 1)
	assert.equal(typeof st.last24h.skipped, 'number')
	assert.equal(st.security.authEnabled, true)
	assert.ok(!JSON.stringify(st).includes('s3cret'), 'password never returned')
	await req(`/api/rules/${r.id}`, { method: 'DELETE' })
})

test('log filters: multiple events and by rule', async () => {
	const { activity } = instance.ctx
	activity.add({ event: 'forwarded', ruleId: 77, detail: 'a' })
	activity.add({ event: 'filtered', ruleId: 77, senderName: 'Alice', detail: 'Filtered: sender is not a group admin' })
	activity.add({ event: 'failed', level: 'error', ruleId: 78, detail: 'c' })
	const byRule = await (await req('/api/logs?ruleId=77')).json()
	assert.deepEqual(byRule.map((l) => l.event).sort(), ['filtered', 'forwarded'])
	const skipped = await (await req('/api/logs?events=filtered,skipped,duplicate,unsupported&ruleId=77')).json()
	assert.equal(skipped.length, 1)
	assert.equal(skipped[0].senderName, 'Alice')
	const bySender = await (await req('/api/logs?search=alice')).json()
	assert.ok(bySender.some((l) => l.senderName === 'Alice'))
})

// ---------- DNS-rebinding / cross-origin protection ----------
const http = require('http')
const rawGet = (p, headers = {}) =>
	new Promise((resolve, reject) => {
		const u = new URL(base)
		const r = http.request({ host: u.hostname, port: u.port, path: p, method: 'GET', headers: { Authorization: auth, ...headers } }, (res) => {
			res.resume()
			res.on('end', () => resolve(res))
		})
		r.on('error', reject)
		r.end()
	})

test('requests with a foreign Host header (DNS rebinding) are rejected, even with valid credentials', async () => {
	assert.equal((await rawGet('/api/rules', { Host: 'evil.example.com' })).statusCode, 403)
	assert.equal((await rawGet('/api/status', { Host: 'evil.example.com:3000' })).statusCode, 403)
	assert.equal((await rawGet('/healthz', { Host: 'evil.example.com' })).statusCode, 403)
	assert.equal((await rawGet('/api/rules', { Host: 'localhost:3000' })).statusCode, 200)
	assert.equal((await rawGet('/api/rules', { Host: '127.0.0.1:3000' })).statusCode, 200)
})

test('cross-origin requests are rejected; same-origin and origin-less requests work', async () => {
	assert.equal((await rawGet('/api/rules', { Origin: 'https://evil.example.com' })).statusCode, 403)
	assert.equal((await rawGet('/api/rules', { Origin: 'null' })).statusCode, 403)
	assert.equal((await rawGet('/api/rules', { Origin: 'http://localhost:3000' })).statusCode, 200)
	assert.equal((await rawGet('/api/rules')).statusCode, 200)
})

test('API responses are not cacheable and carry hardening headers', async () => {
	const res = await rawGet('/api/rules')
	assert.equal(res.headers['cache-control'], 'no-store')
	assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin')
	assert.match(res.headers['permissions-policy'], /camera=\(\)/)
})
