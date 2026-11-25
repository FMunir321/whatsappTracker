'use strict'

const fs = require('fs')
const path = require('path')
const { DatabaseSync } = require('node:sqlite')

const DEFAULT_SETTINGS = Object.freeze({
	/** Ignore messages older than this (protects against forwarding old history / long offline backlogs). 0 = no limit. */
	maxMessageAgeMinutes: 60,
	/** Pause between consecutive sends, to look less like a bot and reduce ban risk. */
	forwardDelayMs: 1500,
	/** Activity log rows older than this are deleted. */
	logRetentionDays: 14,
	/** Processed-message records older than this are deleted (must exceed maxMessageAgeMinutes). */
	dedupeRetentionDays: 30,
	/** Application log level (fatal|error|warn|info|debug|trace). */
	logLevel: 'info',
	/** Keep phone notifications working by not marking the session online on connect. */
	markOnlineOnConnect: false,
	/** Reconnect automatically after recoverable disconnects. */
	autoReconnect: true
})

/** Activity events that count as "skipped" in statistics. */
const SKIP_EVENTS = ['filtered', 'skipped', 'duplicate', 'unsupported']

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rules (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL DEFAULT '',
	source_jid TEXT NOT NULL,
	source_name TEXT NOT NULL DEFAULT '',
	dest_jid TEXT NOT NULL,
	dest_name TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	mode TEXT NOT NULL DEFAULT 'copy',
	content_filter TEXT NOT NULL DEFAULT 'all',
	include_keywords TEXT NOT NULL DEFAULT '[]',
	exclude_keywords TEXT NOT NULL DEFAULT '[]',
	include_source_name INTEGER NOT NULL DEFAULT 0,
	sender_info TEXT NOT NULL DEFAULT 'none',
	include_own INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rules_source ON rules(source_jid);
CREATE TABLE IF NOT EXISTS processed (
	source_jid TEXT NOT NULL,
	message_id TEXT NOT NULL,
	dest_jid TEXT NOT NULL,
	rule_id INTEGER,
	status TEXT NOT NULL,
	error TEXT,
	sent_message_id TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (source_jid, message_id, dest_jid)
);
CREATE INDEX IF NOT EXISTS idx_processed_created ON processed(created_at);
CREATE TABLE IF NOT EXISTS own_sent (
	message_id TEXT PRIMARY KEY,
	dest_jid TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_log (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	level TEXT NOT NULL,
	event TEXT NOT NULL,
	rule_id INTEGER,
	source_jid TEXT,
	source_name TEXT,
	dest_jid TEXT,
	dest_name TEXT,
	message_id TEXT,
	message_type TEXT,
	detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_log_ts ON activity_log(ts);
CREATE TABLE IF NOT EXISTS groups (
	jid TEXT PRIMARY KEY,
	subject TEXT NOT NULL DEFAULT '',
	is_community INTEGER NOT NULL DEFAULT 0,
	is_community_announce INTEGER NOT NULL DEFAULT 0,
	linked_parent TEXT,
	size INTEGER,
	announce INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS participant_names (
	jid TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
`

/**
 * Additive migrations for databases created by earlier versions. Each entry adds a column if it is missing,
 * so existing rules, logs and settings are preserved.
 */
const COLUMN_MIGRATIONS = [
	// v2: admin-specific forwarding
	['rules', 'admin_filter', "TEXT NOT NULL DEFAULT 'all'"],
	['rules', 'selected_admins', "TEXT NOT NULL DEFAULT '[]'"],
	['groups', 'admin_count', 'INTEGER'],
	['activity_log', 'sender_name', 'TEXT']
]
const SCHEMA_VERSION = 2

function parseJsonArray(text) {
	try {
		const v = JSON.parse(text)
		return Array.isArray(v) ? v : []
	} catch {
		return []
	}
}

function rowToRule(r) {
	if (!r) return null
	return {
		id: r.id,
		name: r.name,
		sourceJid: r.source_jid,
		sourceName: r.source_name,
		destJid: r.dest_jid,
		destName: r.dest_name,
		enabled: !!r.enabled,
		mode: r.mode,
		contentFilter: r.content_filter,
		includeKeywords: parseJsonArray(r.include_keywords),
		excludeKeywords: parseJsonArray(r.exclude_keywords),
		includeSourceName: !!r.include_source_name,
		senderInfo: r.sender_info,
		includeOwn: !!r.include_own,
		adminFilter: r.admin_filter || 'all',
		selectedAdmins: parseJsonArray(r.selected_admins),
		createdAt: r.created_at,
		updatedAt: r.updated_at
	}
}

function rowToGroup(r) {
	return {
		jid: r.jid,
		subject: r.subject,
		isCommunity: !!r.is_community,
		isCommunityAnnounce: !!r.is_community_announce,
		linkedParent: r.linked_parent || null,
		size: r.size,
		adminCount: r.admin_count ?? null,
		announce: !!r.announce,
		updatedAt: r.updated_at
	}
}

function rowToLog(r) {
	return {
		id: r.id,
		ts: r.ts,
		level: r.level,
		event: r.event,
		ruleId: r.rule_id,
		sourceJid: r.source_jid,
		sourceName: r.source_name,
		destJid: r.dest_jid,
		destName: r.dest_name,
		messageId: r.message_id,
		messageType: r.message_type,
		senderName: r.sender_name ?? null,
		detail: r.detail
	}
}

class Database {
	/** @param {string} file path to the SQLite file, or ':memory:' */
	constructor(file) {
		if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
		this.db = new DatabaseSync(file)
		this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
		this.db.exec(SCHEMA)
		this.migrations = this._migrate()
		this._prepare()
	}

	/** Applies additive column migrations. Returns the list of columns that were added. */
	_migrate() {
		const added = []
		this.transaction(() => {
			for (const [table, column, definition] of COLUMN_MIGRATIONS) {
				const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
				if (!cols.includes(column)) {
					this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
					added.push(`${table}.${column}`)
				}
			}
			this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
		})
		return added
	}

	_prepare() {
		const d = this.db
		this.s = {
			getSetting: d.prepare('SELECT value FROM settings WHERE key = ?'),
			setSetting: d.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
			allSettings: d.prepare('SELECT key, value FROM settings'),

			listRules: d.prepare('SELECT * FROM rules ORDER BY id'),
			getRule: d.prepare('SELECT * FROM rules WHERE id = ?'),
			rulesBySource: d.prepare('SELECT * FROM rules WHERE source_jid = ? AND enabled = 1 ORDER BY id'),
			allRulesBySource: d.prepare('SELECT * FROM rules WHERE source_jid = ? ORDER BY id'),
			insertRule: d.prepare(`INSERT INTO rules (name, source_jid, source_name, dest_jid, dest_name, enabled, mode, content_filter,
				include_keywords, exclude_keywords, include_source_name, sender_info, include_own, admin_filter, selected_admins, created_at, updated_at)
				VALUES (:name, :sourceJid, :sourceName, :destJid, :destName, :enabled, :mode, :contentFilter,
				:includeKeywords, :excludeKeywords, :includeSourceName, :senderInfo, :includeOwn, :adminFilter, :selectedAdmins, :now, :now)`),
			updateRule: d.prepare(`UPDATE rules SET name = :name, source_jid = :sourceJid, source_name = :sourceName, dest_jid = :destJid,
				dest_name = :destName, enabled = :enabled, mode = :mode, content_filter = :contentFilter, include_keywords = :includeKeywords,
				exclude_keywords = :excludeKeywords, include_source_name = :includeSourceName, sender_info = :senderInfo,
				include_own = :includeOwn, admin_filter = :adminFilter, selected_admins = :selectedAdmins, updated_at = :now WHERE id = :id`),
			setRuleEnabled: d.prepare('UPDATE rules SET enabled = ?, updated_at = ? WHERE id = ?'),
			deleteRule: d.prepare('DELETE FROM rules WHERE id = ?'),
			renameSource: d.prepare('UPDATE rules SET source_name = ? WHERE source_jid = ?'),
			renameDest: d.prepare('UPDATE rules SET dest_name = ? WHERE dest_jid = ?'),

			claim: d.prepare(`INSERT OR IGNORE INTO processed (source_jid, message_id, dest_jid, rule_id, status, created_at, updated_at)
				VALUES (?, ?, ?, ?, 'pending', ?, ?)`),
			finish: d.prepare('UPDATE processed SET status = ?, error = ?, sent_message_id = ?, updated_at = ? WHERE source_jid = ? AND message_id = ? AND dest_jid = ?'),
			pruneProcessed: d.prepare('DELETE FROM processed WHERE created_at < ?'),
			countProcessed: d.prepare('SELECT status, COUNT(*) AS n FROM processed WHERE created_at >= ? GROUP BY status'),

			addOwnSent: d.prepare('INSERT OR IGNORE INTO own_sent (message_id, dest_jid, created_at) VALUES (?, ?, ?)'),
			isOwnSent: d.prepare('SELECT 1 FROM own_sent WHERE message_id = ?'),
			pruneOwnSent: d.prepare('DELETE FROM own_sent WHERE created_at < ?'),

			insertLog: d.prepare(`INSERT INTO activity_log (ts, level, event, rule_id, source_jid, source_name, dest_jid, dest_name, message_id, message_type, sender_name, detail)
				VALUES (:ts, :level, :event, :ruleId, :sourceJid, :sourceName, :destJid, :destName, :messageId, :messageType, :senderName, :detail)`),
			pruneLogs: d.prepare('DELETE FROM activity_log WHERE ts < ?'),
			clearLogs: d.prepare('DELETE FROM activity_log'),
			countEvents: d.prepare('SELECT event, COUNT(*) AS n FROM activity_log WHERE ts >= ? GROUP BY event'),

			upsertGroup: d.prepare(`INSERT INTO groups (jid, subject, is_community, is_community_announce, linked_parent, size, admin_count, announce, updated_at)
				VALUES (:jid, :subject, :isCommunity, :isCommunityAnnounce, :linkedParent, :size, :adminCount, :announce, :now)
				ON CONFLICT(jid) DO UPDATE SET subject = excluded.subject, is_community = excluded.is_community,
				is_community_announce = excluded.is_community_announce, linked_parent = excluded.linked_parent,
				size = excluded.size, admin_count = excluded.admin_count, announce = excluded.announce, updated_at = excluded.updated_at`),
			listGroups: d.prepare('SELECT * FROM groups ORDER BY subject COLLATE NOCASE'),
			getGroup: d.prepare('SELECT * FROM groups WHERE jid = ?'),
			deleteGroup: d.prepare('DELETE FROM groups WHERE jid = ?'),
			deleteAllGroups: d.prepare('DELETE FROM groups'),

			upsertName: d.prepare(`INSERT INTO participant_names (jid, name, updated_at) VALUES (?, ?, ?)
				ON CONFLICT(jid) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`),
			getName: d.prepare('SELECT name FROM participant_names WHERE jid = ?')
		}
	}

	close() {
		this.db.close()
	}

	transaction(fn) {
		this.db.exec('BEGIN')
		try {
			const result = fn()
			this.db.exec('COMMIT')
			return result
		} catch (err) {
			this.db.exec('ROLLBACK')
			throw err
		}
	}

	// ---------- settings ----------
	getSettings() {
		const out = { ...DEFAULT_SETTINGS }
		for (const { key, value } of this.s.allSettings.all()) {
			if (key in DEFAULT_SETTINGS) {
				try {
					out[key] = JSON.parse(value)
				} catch {
					/* keep default */
				}
			}
		}
		return out
	}

	saveSettings(partial) {
		this.transaction(() => {
			for (const [key, value] of Object.entries(partial)) {
				if (key in DEFAULT_SETTINGS) this.s.setSetting.run(key, JSON.stringify(value))
			}
		})
		return this.getSettings()
	}

	// ---------- rules ----------
	listRules() {
		return this.s.listRules.all().map(rowToRule)
	}

	getRule(id) {
		return rowToRule(this.s.getRule.get(id))
	}

	getActiveRulesForSource(sourceJid) {
		return this.s.rulesBySource.all(sourceJid).map(rowToRule)
	}

	getRulesForSource(sourceJid) {
		return this.s.allRulesBySource.all(sourceJid).map(rowToRule)
	}

	_ruleParams(rule) {
		return {
			name: rule.name || '',
			sourceJid: rule.sourceJid,
			sourceName: rule.sourceName || '',
			destJid: rule.destJid,
			destName: rule.destName || '',
			enabled: rule.enabled ? 1 : 0,
			mode: rule.mode,
			contentFilter: rule.contentFilter,
			includeKeywords: JSON.stringify(rule.includeKeywords || []),
			excludeKeywords: JSON.stringify(rule.excludeKeywords || []),
			includeSourceName: rule.includeSourceName ? 1 : 0,
			senderInfo: rule.senderInfo,
			includeOwn: rule.includeOwn ? 1 : 0,
			adminFilter: rule.adminFilter || 'all',
			selectedAdmins: JSON.stringify(rule.adminFilter === 'selected' ? rule.selectedAdmins || [] : []),
			now: Date.now()
		}
	}

	createRule(rule) {
		const info = this.s.insertRule.run(this._ruleParams(rule))
		return this.getRule(Number(info.lastInsertRowid))
	}

	updateRule(id, rule) {
		const info = this.s.updateRule.run({ ...this._ruleParams(rule), id })
		return info.changes ? this.getRule(id) : null
	}

	setRuleEnabled(id, enabled) {
		const info = this.s.setRuleEnabled.run(enabled ? 1 : 0, Date.now(), id)
		return info.changes ? this.getRule(id) : null
	}

	deleteRule(id) {
		return this.s.deleteRule.run(id).changes > 0
	}

	// ---------- duplicate protection ----------
	/**
	 * Atomically claims (source message -> destination). Returns true only for the first caller,
	 * so a message is never sent twice to the same destination, even across rules, reconnects and restarts.
	 */
	claimMessage(sourceJid, messageId, destJid, ruleId) {
		const now = Date.now()
		return this.s.claim.run(sourceJid, messageId, destJid, ruleId, now, now).changes > 0
	}

	finishMessage(sourceJid, messageId, destJid, status, error = null, sentMessageId = null) {
		this.s.finish.run(status, error, sentMessageId, Date.now(), sourceJid, messageId, destJid)
	}

	/** Remember IDs of messages this app sent, so they are never re-forwarded (prevents A->B->A loops). */
	markOwnSent(messageId, destJid) {
		if (messageId) this.s.addOwnSent.run(messageId, destJid, Date.now())
	}

	isOwnSent(messageId) {
		return !!this.s.isOwnSent.get(messageId)
	}

	processedStats(sinceTs) {
		const out = { pending: 0, success: 0, failed: 0, skipped: 0 }
		for (const { status, n } of this.s.countProcessed.all(sinceTs)) out[status] = n
		return out
	}

	/** Counts activity events since `sinceTs`: { byEvent: {...}, skipped } */
	eventStats(sinceTs) {
		const byEvent = {}
		for (const { event, n } of this.s.countEvents.all(sinceTs)) byEvent[event] = n
		const skipped = SKIP_EVENTS.reduce((sum, e) => sum + (byEvent[e] || 0), 0)
		return { byEvent, skipped }
	}

	// ---------- activity log ----------
	addLog(entry) {
		const row = {
			ts: entry.ts || Date.now(),
			level: entry.level || 'info',
			event: entry.event,
			ruleId: entry.ruleId ?? null,
			sourceJid: entry.sourceJid ?? null,
			sourceName: entry.sourceName ?? null,
			destJid: entry.destJid ?? null,
			destName: entry.destName ?? null,
			messageId: entry.messageId ?? null,
			messageType: entry.messageType ?? null,
			senderName: entry.senderName ?? null,
			detail: entry.detail ?? null
		}
		const info = this.s.insertLog.run(row)
		return { id: Number(info.lastInsertRowid), ...row }
	}

	listLogs({ limit = 200, beforeId, level, event, events, ruleId, search } = {}) {
		const where = []
		const params = []
		if (beforeId) {
			where.push('id < ?')
			params.push(beforeId)
		}
		if (level) {
			where.push('level = ?')
			params.push(level)
		}
		if (event) {
			where.push('event = ?')
			params.push(event)
		}
		if (Array.isArray(events) && events.length) {
			where.push(`event IN (${events.map(() => '?').join(',')})`)
			params.push(...events)
		}
		if (ruleId) {
			where.push('rule_id = ?')
			params.push(ruleId)
		}
		if (search) {
			where.push('(source_name LIKE ? OR dest_name LIKE ? OR detail LIKE ? OR sender_name LIKE ?)')
			const like = `%${search}%`
			params.push(like, like, like, like)
		}
		const sql = `SELECT * FROM activity_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`
		params.push(Math.min(Math.max(1, limit), 1000))
		return this.db.prepare(sql).all(...params).map(rowToLog)
	}

	clearLogs() {
		this.s.clearLogs.run()
	}

	prune(settings) {
		const day = 24 * 60 * 60 * 1000
		const logs = this.s.pruneLogs.run(Date.now() - settings.logRetentionDays * day).changes
		const dedupeCutoff = Date.now() - Math.max(settings.dedupeRetentionDays, 1) * day
		const processed = this.s.pruneProcessed.run(dedupeCutoff).changes
		this.s.pruneOwnSent.run(dedupeCutoff)
		return { logs, processed }
	}

	// ---------- groups cache ----------
	replaceGroups(groups) {
		this.transaction(() => {
			this.s.deleteAllGroups.run()
			for (const g of groups) this._upsertGroup(g)
		})
	}

	upsertGroup(g) {
		this._upsertGroup(g)
	}

	_upsertGroup(g) {
		this.s.upsertGroup.run({
			jid: g.jid,
			subject: g.subject || '',
			isCommunity: g.isCommunity ? 1 : 0,
			isCommunityAnnounce: g.isCommunityAnnounce ? 1 : 0,
			linkedParent: g.linkedParent || null,
			size: g.size ?? null,
			adminCount: g.adminCount ?? null,
			announce: g.announce ? 1 : 0,
			now: Date.now()
		})
		if (g.subject) {
			this.s.renameSource.run(g.subject, g.jid)
			this.s.renameDest.run(g.subject, g.jid)
		}
	}

	removeGroup(jid) {
		this.s.deleteGroup.run(jid)
	}

	listGroups() {
		return this.s.listGroups.all().map(rowToGroup)
	}

	getGroup(jid) {
		const r = this.s.getGroup.get(jid)
		return r ? rowToGroup(r) : null
	}

	// ---------- participant display names (from WhatsApp push names / contacts) ----------
	saveParticipantName(jid, name) {
		this.s.upsertName.run(jid, name, Date.now())
	}

	getParticipantName(jid) {
		return this.s.getName.get(jid)?.name || null
	}
}

module.exports = { Database, DEFAULT_SETTINGS, SKIP_EVENTS }
