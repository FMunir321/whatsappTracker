'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { DatabaseSync } = require('node:sqlite')
const { Database } = require('../src/db/database')
const { GroupService } = require('../src/whatsapp/groups')
const { Forwarder } = require('../src/services/forwarder')
const { MessageProcessor } = require('../src/services/processor')
const { ActivityLog } = require('../src/services/activity')
const { validateRule } = require('../src/services/rules')
const admins = require('../src/services/admins')
const { makeMsg, FakeWA, silentLogger } = require('./helpers')

// ---------- fixtures ----------
// Alice: super admin (LID-addressed group, phone number known)
// Bob:   admin (only LID known)
// Carol: ordinary member
const ALICE = { id: '9230011@s.whatsapp.net', phoneNumber: '9230011@s.whatsapp.net', lid: '111111@lid', admin: 'superadmin', notify: 'Alice' }
const BOB = { id: '222222@lid', lid: '222222@lid', admin: 'admin' }
const CAROL = { id: '9230033@s.whatsapp.net', phoneNumber: '9230033@s.whatsapp.net', lid: '333333@lid', admin: null }
const SOURCE = '111@g.us'
const DEST = '222@g.us'

function groupMeta(participants = [ALICE, BOB, CAROL]) {
	return { id: SOURCE, subject: 'Trading Signals', addressingMode: 'lid', participants }
}

/** Message from a participant; `as` picks which identifier WhatsApp used for key.participant. */
function msgFrom(p, as = 'lid', text = 'signal') {
	const primary = as === 'lid' ? p.lid || p.id : p.phoneNumber || p.id
	const alt = as === 'lid' ? p.phoneNumber : p.lid
	return makeMsg({ conversation: text }, { key: { remoteJid: SOURCE, participant: primary, participantAlt: alt }, pushName: p.notify || 'Someone' })
}

function setup({ metas } = {}) {
	const db = new Database(':memory:')
	db.saveSettings({ forwardDelayMs: 0 })
	db.replaceGroups([
		{ jid: SOURCE, subject: 'Trading Signals' },
		{ jid: DEST, subject: 'My Private Signals' },
		{ jid: '333@g.us', subject: 'Other' }
	])
	const wa = new FakeWA()
	wa.groupMetas = metas || { [SOURCE]: groupMeta() }
	const groups = new GroupService(wa, db, silentLogger)
	const activity = new ActivityLog(db, silentLogger)
	const forwarder = new Forwarder(wa, silentLogger, { onBeforeSend: (id, dest) => db.markOwnSent(id, dest) })
	const processor = new MessageProcessor({ wa, db, groups, forwarder, activity, getSettings: () => db.getSettings(), logger: silentLogger })
	const addRule = (over = {}) =>
		db.createRule(
			validateRule(
				{ sourceJid: SOURCE, destJid: DEST, mode: 'copy', ...over },
				(jid) => db.getGroup(jid)
			)
		)
	const send = async (...msgs) => {
		wa.emit('messages', { type: 'notify', messages: msgs })
		await processor.idle()
	}
	const filteredReasons = () => db.listLogs({ event: 'filtered' }).map((l) => l.detail)
	return { db, wa, groups, processor, addRule, send, filteredReasons }
}

// ---------- pure logic ----------
test('admin discovery: extracts admins and super admins with all identifiers, never members', () => {
	const list = admins.extractAdmins(groupMeta())
	assert.equal(list.length, 2)
	assert.equal(list[0].role, 'superadmin', 'super admins first')
	assert.equal(list[0].name, 'Alice')
	assert.deepEqual(list[0].ids.sort(), ['111111@lid', '9230011@s.whatsapp.net'])
	assert.equal(list[0].phone, '+9230011')
	assert.equal(list[1].role, 'admin')
	assert.equal(list[1].phone, null, 'no phone number when WhatsApp hides it')
	assert.match(list[1].label, /^Hidden number ·2222$/)
	assert.ok(!list.some((a) => a.ids.includes(CAROL.id)))
})

test('admin discovery: uses remembered names, handles missing metadata', () => {
	const list = admins.extractAdmins(groupMeta(), (jid) => (jid === '222222@lid' ? 'Bob' : null))
	assert.equal(list.find((a) => a.role === 'admin').name, 'Bob')
	assert.deepEqual(admins.extractAdmins(null), [])
	assert.deepEqual(admins.extractAdmins({ id: SOURCE }), [])
})

test('sender identification normalizes device suffixes and includes alternates', () => {
	const ids = admins.senderIds({ key: { participant: '111111:12@lid', participantAlt: '9230011:3@s.whatsapp.net' } })
	assert.deepEqual(ids.sort(), ['111111@lid', '9230011@s.whatsapp.net'])
	assert.deepEqual(admins.senderIds({ key: { remoteJid: SOURCE } }), [])
	const mine = admins.senderIds({ key: { fromMe: true } }, { id: '999:1@s.whatsapp.net', lid: '99999@lid' })
	assert.deepEqual(mine.sort(), ['99999@lid', '999@s.whatsapp.net'])
})

test('checkAdminFilter: all / admins / selected modes, fail closed', () => {
	const list = admins.extractAdmins(groupMeta())
	const alice = admins.senderIds(msgFrom(ALICE, 'pn'))
	const bob = admins.senderIds(msgFrom(BOB))
	const carol = admins.senderIds(msgFrom(CAROL))
	const selected = { adminFilter: 'selected', selectedAdmins: [{ id: '111111@lid', ids: ['111111@lid'] }] }

	assert.equal(admins.checkAdminFilter({ adminFilter: 'all' }, carol, null).pass, true)
	assert.equal(admins.checkAdminFilter({ adminFilter: 'admins' }, alice, list).pass, true)
	assert.equal(admins.checkAdminFilter({ adminFilter: 'admins' }, bob, list).pass, true)
	assert.equal(admins.checkAdminFilter({ adminFilter: 'admins' }, carol, list).pass, false)
	assert.equal(admins.checkAdminFilter(selected, alice, list).pass, true, 'selected by LID, sender identified by phone number')
	assert.match(admins.checkAdminFilter(selected, bob, list).reason, /not selected/)
	assert.match(admins.checkAdminFilter(selected, carol, list).reason, /not a group admin/)
	assert.match(admins.checkAdminFilter({ adminFilter: 'admins' }, [], list).reason, /could not be identified/)
	assert.match(admins.checkAdminFilter({ adminFilter: 'admins' }, alice, null).reason, /unavailable/)
})

test('normalizeSelection de-duplicates, validates and keeps names', () => {
	const sel = admins.normalizeSelection([
		{ id: '111111@lid', ids: ['111111@lid', '9230011@s.whatsapp.net'], name: ' Alice ' },
		{ id: '9230011@s.whatsapp.net' },
		'222222:4@lid',
		{ id: 'garbage' },
		null
	])
	assert.equal(sel.length, 2)
	assert.equal(sel[0].name, 'Alice')
	assert.equal(sel[1].id, '222222@lid')
})

test('rule validation for admin filter modes', () => {
	const lookup = (jid) => ({ subject: jid })
	assert.throws(() => validateRule({ sourceJid: SOURCE, destJid: DEST, adminFilter: 'bogus' }, lookup), /Admin filter/)
	assert.throws(() => validateRule({ sourceJid: SOURCE, destJid: DEST, adminFilter: 'selected', selectedAdmins: [] }, lookup), /at least one/)
	const r = validateRule({ sourceJid: SOURCE, destJid: DEST, adminFilter: 'admins', selectedAdmins: ['111111@lid'] }, lookup)
	assert.deepEqual(r.selectedAdmins, [], 'selection is ignored outside "selected" mode')
	assert.equal(validateRule({ sourceJid: SOURCE, destJid: DEST }, lookup).adminFilter, 'all', 'default keeps existing behaviour')
})

// ---------- end-to-end through the processor ----------
test('All Members mode forwards everyone (existing behaviour, no metadata needed)', async () => {
	const t = setup({ metas: {} })
	t.addRule()
	await t.send(msgFrom(CAROL), msgFrom(ALICE))
	assert.equal(t.wa.sent.length, 2)
	assert.equal(t.wa.metadataCalls, 0, 'admin metadata is not fetched when not needed')
})

test('Admins Only mode forwards verified admins and rejects ordinary members', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	await t.send(msgFrom(ALICE, 'pn', 'a'), msgFrom(BOB, 'lid', 'b'), msgFrom(CAROL, 'lid', 'c'))
	assert.deepEqual(t.wa.sent.map((s) => s.content.extendedTextMessage.text), ['a', 'b'])
	assert.ok(t.filteredReasons().some((r) => /not a group admin/.test(r)))
})

test('Selected Admins mode forwards only selected admins; unselected admins and members are rejected', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'selected', selectedAdmins: [{ id: BOB.lid, ids: [BOB.lid], name: 'Bob' }] })
	await t.send(msgFrom(ALICE, 'lid', 'alice'), msgFrom(BOB, 'lid', 'bob'), msgFrom(CAROL, 'pn', 'carol'))
	assert.deepEqual(t.wa.sent.map((s) => s.content.extendedTextMessage.text), ['bob'])
	const reasons = t.filteredReasons()
	assert.ok(reasons.some((r) => /"Alice" is not selected/.test(r)))
	assert.ok(reasons.some((r) => /not a group admin/.test(r)))
})

test('admin filter applies to media too, before any media processing', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins', mode: 'reupload' })
	let downloads = 0
	t.wa.downloadMedia = async () => {
		downloads++
		return Buffer.from('x')
	}
	const image = (p) =>
		makeMsg({ imageMessage: { mimetype: 'image/jpeg', directPath: '/x', mediaKey: Buffer.alloc(32), caption: 'chart' } }, { key: { remoteJid: SOURCE, participant: p.lid } })
	await t.send(image(CAROL))
	assert.equal(downloads, 0, 'non-admin media is never downloaded')
	await t.send(image(ALICE))
	assert.equal(downloads, 1)
	assert.equal(t.wa.sent.length, 1)
})

test('unknown sender is rejected in admin modes', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	await t.send(makeMsg({ conversation: 'who?' }, { key: { remoteJid: SOURCE, participant: undefined } }))
	assert.equal(t.wa.sent.length, 0)
	assert.ok(t.filteredReasons().some((r) => /could not be identified/.test(r)))
})

test('missing / unavailable metadata fails closed', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	t.wa.metadataError = new Error('network down')
	await t.send(msgFrom(ALICE))
	assert.equal(t.wa.sent.length, 0)
	assert.ok(t.filteredReasons().some((r) => /admin list unavailable/.test(r)))
	// once metadata is reachable again, admins are forwarded
	t.wa.metadataError = null
	await t.send(msgFrom(ALICE))
	assert.equal(t.wa.sent.length, 1)
})

test('admin metadata is fetched on demand once and then cached', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	await t.send(msgFrom(ALICE), msgFrom(BOB), msgFrom(ALICE))
	assert.equal(t.wa.metadataCalls, 1)
	assert.equal(t.wa.sent.length, 3)
})

test('role changes: demotion stops forwarding immediately, promotion is not auto-selected', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'selected', selectedAdmins: [{ id: ALICE.lid, ids: [ALICE.lid, ALICE.phoneNumber], name: 'Alice' }] })
	const changes = []
	t.groups.on('admins.changed', (c) => changes.push(c))
	await t.send(msgFrom(ALICE, 'lid', 'before'))
	assert.equal(t.wa.sent.length, 1)

	// Alice demoted, Carol promoted (participants arrive as objects in this Baileys version)
	t.wa.emit('group-participants.update', { id: SOURCE, action: 'demote', participants: [{ id: ALICE.phoneNumber, lid: ALICE.lid }] })
	t.wa.emit('group-participants.update', { id: SOURCE, action: 'promote', participants: [{ id: CAROL.lid }] })
	await t.send(msgFrom(ALICE, 'pn', 'after-demotion'), msgFrom(CAROL, 'lid', 'new admin'))
	assert.equal(t.wa.sent.length, 1, 'neither the demoted admin nor the unselected new admin is forwarded')
	assert.ok(changes.some((c) => c.demoted.length === 1))
	assert.ok(changes.some((c) => c.promoted.length === 1))
	t.groups.close()
})

test('Admins Only follows role changes; removal of an admin from the group', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	await t.send(msgFrom(BOB, 'lid', 'one'))
	t.wa.emit('group-participants.update', { id: SOURCE, action: 'remove', participants: ['222222@lid'] })
	t.wa.emit('group-participants.update', { id: SOURCE, action: 'promote', participants: [{ id: CAROL.lid }] })
	await t.send(msgFrom(BOB, 'lid', 'two'), msgFrom(CAROL, 'lid', 'three'))
	assert.deepEqual(t.wa.sent.map((s) => s.content.extendedTextMessage.text), ['one', 'three'])
	t.groups.close()
})

test('multiple rules from the same source with different selections', async () => {
	const t = setup()
	t.addRule({ destJid: DEST, adminFilter: 'selected', selectedAdmins: [{ id: ALICE.lid }] })
	t.addRule({ destJid: '333@g.us', adminFilter: 'selected', selectedAdmins: [{ id: BOB.lid }] })
	await t.send(msgFrom(ALICE, 'lid', 'from alice'), msgFrom(BOB, 'lid', 'from bob'))
	const byDest = Object.fromEntries(t.wa.sent.map((s) => [s.content.extendedTextMessage.text, s.jid]))
	assert.deepEqual(byDest, { 'from alice': DEST, 'from bob': '333@g.us' })
})

test('refresh with stale selection keeps the selection but reports it', async () => {
	const t = setup()
	const rule = t.addRule({ adminFilter: 'selected', selectedAdmins: [{ id: ALICE.lid, name: 'Alice' }, { id: BOB.lid, name: 'Bob' }] })
	await t.groups.getAdmins(SOURCE)
	t.wa.groupMetas[SOURCE] = groupMeta([{ ...ALICE, admin: null }, BOB, CAROL])
	const { admins: fresh } = await t.groups.getAdmins(SOURCE, { force: true })
	const stale = admins.staleSelections(t.db.getRule(rule.id), fresh)
	assert.deepEqual(stale.map((s) => s.name), ['Alice'])
	assert.equal(t.db.getRule(rule.id).selectedAdmins.length, 2, 'selection is preserved (not silently changed)')
})

test('participant names are learned from messages for the admin picker', async () => {
	const t = setup()
	t.addRule({ adminFilter: 'admins' })
	await t.send(makeMsg({ conversation: 'hi' }, { key: { remoteJid: SOURCE, participant: BOB.lid }, pushName: 'Bobby' }))
	const list = t.groups.getCachedAdmins(SOURCE)
	assert.equal(list.find((a) => a.role === 'admin').name, 'Bobby')
	assert.equal(t.db.getParticipantName(BOB.lid), 'Bobby', 'persisted')
})

test('admin selections persist across restarts', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waf-adm-'))
	const file = path.join(dir, 'db.sqlite')
	let db = new Database(file)
	db.replaceGroups([{ jid: SOURCE, subject: 'S' }, { jid: DEST, subject: 'D' }])
	const r = db.createRule(validateRule({ sourceJid: SOURCE, destJid: DEST, adminFilter: 'selected', selectedAdmins: [{ id: ALICE.lid, ids: [ALICE.lid, ALICE.phoneNumber], name: 'Alice' }] }, (j) => db.getGroup(j)))
	db.close()
	db = new Database(file)
	const again = db.getRule(r.id)
	assert.equal(again.adminFilter, 'selected')
	assert.deepEqual(again.selectedAdmins, [{ id: '111111@lid', ids: ['111111@lid', '9230011@s.whatsapp.net'], name: 'Alice' }])
	db.close()
	fs.rmSync(dir, { recursive: true, force: true })
})

test('migration: a v1 database keeps its rules and gains admin columns (defaults to All Members)', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waf-mig-'))
	const file = path.join(dir, 'v1.db')
	// Minimal v1 schema (as created by the previous version)
	const raw = new DatabaseSync(file)
	raw.exec(`CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', source_jid TEXT NOT NULL, source_name TEXT NOT NULL DEFAULT '',
		dest_jid TEXT NOT NULL, dest_name TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, mode TEXT NOT NULL DEFAULT 'copy',
		content_filter TEXT NOT NULL DEFAULT 'all', include_keywords TEXT NOT NULL DEFAULT '[]', exclude_keywords TEXT NOT NULL DEFAULT '[]',
		include_source_name INTEGER NOT NULL DEFAULT 0, sender_info TEXT NOT NULL DEFAULT 'none', include_own INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
		CREATE TABLE activity_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, level TEXT NOT NULL, event TEXT NOT NULL, rule_id INTEGER,
		source_jid TEXT, source_name TEXT, dest_jid TEXT, dest_name TEXT, message_id TEXT, message_type TEXT, detail TEXT);
		CREATE TABLE groups (jid TEXT PRIMARY KEY, subject TEXT NOT NULL DEFAULT '', is_community INTEGER NOT NULL DEFAULT 0,
		is_community_announce INTEGER NOT NULL DEFAULT 0, linked_parent TEXT, size INTEGER, announce INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
		INSERT INTO rules (source_jid, dest_jid, created_at, updated_at) VALUES ('111@g.us', '222@g.us', 1, 1);
		INSERT INTO activity_log (ts, level, event, detail) VALUES (1, 'info', 'system', 'old entry');`)
	raw.close()

	const db = new Database(file)
	assert.deepEqual(db.migrations.sort(), ['activity_log.sender_name', 'groups.admin_count', 'rules.admin_filter', 'rules.selected_admins'])
	const [rule] = db.listRules()
	assert.equal(rule.adminFilter, 'all')
	assert.deepEqual(rule.selectedAdmins, [])
	assert.equal(db.listLogs()[0].detail, 'old entry')
	db.close()
	const reopened = new Database(file)
	assert.deepEqual(reopened.migrations, [], 'migration is idempotent')
	reopened.close()
	fs.rmSync(dir, { recursive: true, force: true })
})
