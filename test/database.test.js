'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Database, DEFAULT_SETTINGS } = require('../src/db/database')

const baseRule = {
	name: 'r',
	sourceJid: '111@g.us',
	sourceName: 'Source',
	destJid: '222@g.us',
	destName: 'Dest',
	enabled: true,
	mode: 'copy',
	contentFilter: 'all',
	includeKeywords: ['a'],
	excludeKeywords: [],
	includeSourceName: true,
	senderInfo: 'none',
	includeOwn: false
}

test('rules CRUD', () => {
	const db = new Database(':memory:')
	const r = db.createRule(baseRule)
	assert.equal(r.id, 1)
	assert.deepEqual(r.includeKeywords, ['a'])
	assert.equal(r.includeSourceName, true)
	assert.equal(db.getActiveRulesForSource('111@g.us').length, 1)

	db.setRuleEnabled(r.id, false)
	assert.equal(db.getActiveRulesForSource('111@g.us').length, 0)

	const u = db.updateRule(r.id, { ...baseRule, enabled: true, mode: 'forward' })
	assert.equal(u.mode, 'forward')
	assert.equal(db.updateRule(999, baseRule), null)

	assert.equal(db.deleteRule(r.id), true)
	assert.equal(db.listRules().length, 0)
	db.close()
})

test('claimMessage is atomic per (source message, destination) across rules', () => {
	const db = new Database(':memory:')
	assert.equal(db.claimMessage('111@g.us', 'MSG1', '222@g.us', 1), true)
	assert.equal(db.claimMessage('111@g.us', 'MSG1', '222@g.us', 2), false, 'second rule to same destination must not re-send')
	assert.equal(db.claimMessage('111@g.us', 'MSG1', '333@g.us', 3), true, 'different destination is allowed')
	db.finishMessage('111@g.us', 'MSG1', '222@g.us', 'success', null, 'OUT1')
	const stats = db.processedStats(0)
	assert.equal(stats.success, 1)
	assert.equal(stats.pending, 1)
	db.close()
})

test('duplicate protection survives a restart (file database)', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waf-'))
	const file = path.join(dir, 'x.db')
	let db = new Database(file)
	assert.equal(db.claimMessage('111@g.us', 'M', '222@g.us', 1), true)
	db.markOwnSent('OWN1', '222@g.us')
	db.createRule(baseRule)
	db.close()
	db = new Database(file)
	assert.equal(db.claimMessage('111@g.us', 'M', '222@g.us', 1), false)
	assert.equal(db.isOwnSent('OWN1'), true)
	assert.equal(db.listRules().length, 1, 'rules persist')
	db.close()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('settings defaults and persistence', () => {
	const db = new Database(':memory:')
	assert.deepEqual(db.getSettings(), { ...DEFAULT_SETTINGS })
	const s = db.saveSettings({ forwardDelayMs: 50, unknownKey: 1 })
	assert.equal(s.forwardDelayMs, 50)
	assert.equal('unknownKey' in s, false)
	db.close()
})

test('activity log write, filter, prune', () => {
	const db = new Database(':memory:')
	db.addLog({ event: 'forwarded', sourceName: 'Alpha', detail: 'ok' })
	db.addLog({ event: 'failed', level: 'error', sourceName: 'Beta', detail: 'boom' })
	db.addLog({ event: 'system', detail: 'old', ts: Date.now() - 40 * 86400000 })
	assert.equal(db.listLogs().length, 3)
	assert.equal(db.listLogs({ event: 'failed' }).length, 1)
	assert.equal(db.listLogs({ search: 'alpha' }).length, 1)
	const removed = db.prune({ logRetentionDays: 14, dedupeRetentionDays: 30 })
	assert.equal(removed.logs, 1)
	db.close()
})

test('group cache keeps rule names in sync', () => {
	const db = new Database(':memory:')
	db.createRule(baseRule)
	db.replaceGroups([{ jid: '111@g.us', subject: 'Renamed Source' }, { jid: '222@g.us', subject: 'Dest', isCommunityAnnounce: true }])
	assert.equal(db.listRules()[0].sourceName, 'Renamed Source')
	assert.equal(db.getGroup('222@g.us').isCommunityAnnounce, true)
	db.removeGroup('222@g.us')
	assert.equal(db.getGroup('222@g.us'), null)
	db.close()
})
