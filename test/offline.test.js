'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const pino = require('pino')
const { WhatsAppService } = require('../src/whatsapp/connection')

function setup() {
	const wa = new WhatsAppService({ authDir: '.', logger: pino({ level: 'silent' }), getSettings: () => ({}) })
	const sent = []
	const sock = { sendNode: async (n) => sent.push(n) }
	wa.sock = sock
	wa._offlinePump = { active: true, received: 0, requested: 100, lastItemAt: Date.now(), lastRequestAt: Date.now(), batches: 1 }
	return { wa, sock, sent }
}
const offlineMsg = { tag: 'message', attrs: { id: 'x', offline: '1' } }
const flush = () => new Promise((r) => setImmediate(r))

test('asks for the next offline batch only after the previous 100 queued items arrived', async () => {
	const { wa, sock, sent } = setup()
	for (let i = 0; i < 99; i++) wa._onOfflineFrame(sock, offlineMsg)
	wa._onOfflineFrame(sock, { tag: 'message', attrs: { id: 'live' } }) // live (not queued) message: not counted
	await flush()
	assert.strictEqual(sent.length, 0)
	wa._onOfflineFrame(sock, offlineMsg) // 100th queued item
	await flush()
	assert.strictEqual(sent.length, 1)
	assert.deepStrictEqual(sent[0], { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })
	for (let i = 0; i < 100; i++) wa._onOfflineFrame(sock, offlineMsg) // second batch -> third request
	await flush()
	assert.strictEqual(sent.length, 2)
	assert.strictEqual(wa._offlinePump.batches, 3)
})

test('stops paging once WhatsApp reports the offline sync complete, and ignores old sockets', async () => {
	const { wa, sock, sent } = setup()
	wa._offlinePump.active = false
	for (let i = 0; i < 150; i++) wa._onOfflineFrame(sock, offlineMsg)
	wa._offlinePump.active = true
	for (let i = 0; i < 150; i++) wa._onOfflineFrame({ sendNode: async () => sent.push('old') }, offlineMsg)
	await flush()
	assert.strictEqual(sent.length, 0)
})
