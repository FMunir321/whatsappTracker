'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { Database } = require('../src/db/database')
const { Forwarder } = require('../src/services/forwarder')
const { MessageProcessor } = require('../src/services/processor')
const { ActivityLog } = require('../src/services/activity')
const { makeMsg, FakeWA, silentLogger } = require('./helpers')

function setup(settings = {}) {
	const db = new Database(':memory:')
	db.saveSettings({ forwardDelayMs: 0, ...settings })
	const wa = new FakeWA()
	const groups = { getName: (jid) => ({ '111@g.us': 'Source', '222@g.us': 'Dest', '333@g.us': 'Other' })[jid] || jid }
	const activity = new ActivityLog(db, silentLogger)
	const forwarder = new Forwarder(wa, silentLogger, { onBeforeSend: (id, dest) => db.markOwnSent(id, dest) })
	const processor = new MessageProcessor({ wa, db, groups, forwarder, activity, getSettings: () => db.getSettings(), logger: silentLogger })
	const addRule = (over = {}) =>
		db.createRule({
			name: '',
			sourceJid: '111@g.us',
			sourceName: 'Source',
			destJid: '222@g.us',
			destName: 'Dest',
			enabled: true,
			mode: 'copy',
			contentFilter: 'all',
			includeKeywords: [],
			excludeKeywords: [],
			includeSourceName: false,
			senderInfo: 'none',
			includeOwn: false,
			...over
		})
	const drain = () => processor.idle()
	const events = () => db.listLogs({ limit: 1000 }).map((l) => l.event)
	return { db, wa, processor, addRule, drain, events }
}

test('forwards a text message from the source group to the destination', async () => {
	const t = setup()
	t.addRule()
	const msg = makeMsg({ conversation: 'hello' })
	t.wa.emit('messages', { type: 'notify', messages: [msg] })
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
	assert.equal(t.wa.sent[0].jid, '222@g.us')
	assert.ok(t.events().includes('forwarded'))
	assert.equal(t.db.processedStats(0).success, 1)
})

test('ignores groups without rules, private chats and disabled rules', async () => {
	const t = setup()
	const r = t.addRule()
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'x' }, { key: { remoteJid: '333@g.us' } })] })
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'x' }, { key: { remoteJid: '999@s.whatsapp.net' } })] })
	t.db.setRuleEnabled(r.id, false)
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'x' })] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	assert.equal(t.events().length, 0)
})

test('the same message delivered twice (reconnect / duplicate event) is sent once', async () => {
	const t = setup()
	t.addRule()
	const msg = makeMsg({ conversation: 'dup' })
	t.wa.emit('messages', { type: 'notify', messages: [msg] })
	t.wa.emit('messages', { type: 'notify', messages: [msg] })
	await t.drain()
	t.wa.emit('messages', { type: 'append', messages: [msg] })
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
	assert.ok(t.events().includes('duplicate'))
})

test('two rules to the same destination send once; different destinations each get it', async () => {
	const t = setup()
	t.addRule()
	t.addRule({ name: 'second, same dest' })
	t.addRule({ destJid: '333@g.us', destName: 'Other' })
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'multi' })] })
	await t.drain()
	assert.deepEqual(t.wa.sent.map((s) => s.jid).sort(), ['222@g.us', '333@g.us'])
})

test('messages this app sent are never re-forwarded (A -> B -> A loop protection)', async () => {
	const t = setup()
	t.addRule({ includeOwn: true })
	t.addRule({ sourceJid: '222@g.us', destJid: '111@g.us', includeOwn: true })
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'ping' })] })
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
	// The echo of our own sent message arrives in group B:
	const echo = makeMsg({ conversation: 'ping' }, { key: { remoteJid: '222@g.us', id: t.wa.sent[0].options.messageId, fromMe: true } })
	t.wa.emit('messages', { type: 'append', messages: [echo] })
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
})

test('own messages typed by the user are skipped unless the rule allows them', async () => {
	const t = setup()
	t.addRule()
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'mine' }, { key: { fromMe: true } })] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	assert.ok(t.events().includes('filtered'))
})

test('old backlog messages are skipped (max age setting)', async () => {
	const t = setup({ maxMessageAgeMinutes: 10 })
	t.addRule()
	const old = makeMsg({ conversation: 'old' }, { messageTimestamp: Math.floor(Date.now() / 1000) - 3600 })
	t.wa.emit('messages', { type: 'notify', messages: [old] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	assert.ok(t.events().includes('skipped'))
})

test('unsupported and view-once messages are logged as warnings, not forwarded, no crash', async () => {
	const t = setup()
	t.addRule()
	t.wa.emit('messages', {
		type: 'notify',
		messages: [
			makeMsg({ groupInviteMessage: { groupJid: 'x@g.us' } }),
			makeMsg({ viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }),
			makeMsg({ reactionMessage: { text: '👍' } }),
			{ key: null },
			null
		]
	})
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	assert.equal(t.events().filter((e) => e === 'unsupported').length, 2)
})

test('send failures are recorded and do not stop later messages', async () => {
	const t = setup()
	t.addRule()
	const err = Object.assign(new Error('bad request'), { output: { statusCode: 400 } })
	t.wa.failWith = err
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'one' })] })
	await t.drain()
	assert.equal(t.db.processedStats(0).failed, 1)
	assert.ok(t.events().includes('failed'))
	t.wa.failWith = null
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'two' })] })
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
})

test('per-rule keyword filters', async () => {
	const t = setup()
	t.addRule({ includeKeywords: ['signal'], excludeKeywords: ['test'] })
	t.wa.emit('messages', {
		type: 'notify',
		messages: [makeMsg({ conversation: 'new SIGNAL: buy' }), makeMsg({ conversation: 'hello' }), makeMsg({ conversation: 'signal test' })]
	})
	await t.drain()
	assert.equal(t.wa.sent.length, 1)
})

test('paused forwarding skips messages', async () => {
	const t = setup()
	t.addRule()
	t.processor.setPaused(true)
	t.wa.emit('messages', { type: 'notify', messages: [makeMsg({ conversation: 'x' })] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
})

test('undecryptable messages from a source group are recorded, not silently dropped', async () => {
	const t = setup()
	t.addRule()
	const stub = makeMsg(undefined, { messageStubType: 2, messageStubParameters: ['No session found to decrypt message'] })
	t.wa.emit('messages', { type: 'notify', messages: [stub] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	const log = t.db.listLogs({ limit: 10 }).find((l) => l.event === 'failed')
	assert.ok(log, 'a failed entry was written')
	assert.match(log.detail, /Could not decrypt/)
})

test('a late offline ("append") message that is too old is logged as skipped', async () => {
	const t = setup({ maxMessageAgeMinutes: 60 })
	t.addRule()
	const old = makeMsg({ conversation: 'late' }, { messageTimestamp: Math.floor(Date.now() / 1000) - 3 * 3600 })
	t.wa.emit('messages', { type: 'append', messages: [old] })
	await t.drain()
	assert.equal(t.wa.sent.length, 0)
	const log = t.db.listLogs({ limit: 10 }).find((l) => l.event === 'skipped')
	assert.ok(log && /180 min old/.test(log.detail))
})
