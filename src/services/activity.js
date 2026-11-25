'use strict'

const { EventEmitter } = require('events')

/**
 * Activity log shown in the dashboard. Every entry is stored in SQLite, mirrored to the structured
 * application log, and pushed live to connected dashboards.
 *
 * Events: message_detected, forward_attempt, forwarded, failed, filtered, duplicate, unsupported, skipped, system
 */
class ActivityLog extends EventEmitter {
	constructor(db, logger) {
		super()
		this.db = db
		this.logger = logger.child({ module: 'activity' })
	}

	add(entry) {
		let saved
		try {
			saved = this.db.addLog(entry)
		} catch (err) {
			// A logging failure must never break message processing.
			this.logger.error({ err: err.message }, 'failed to write activity log')
			saved = { id: null, ts: Date.now(), ...entry }
		}
		const level = ['error', 'warn', 'info', 'debug'].includes(entry.level) ? entry.level : 'info'
		this.logger[level](
			{
				event: entry.event,
				ruleId: entry.ruleId,
				source: entry.sourceName || entry.sourceJid,
				dest: entry.destName || entry.destJid,
				messageId: entry.messageId,
				type: entry.messageType
			},
			entry.detail || entry.event
		)
		this.emit('entry', saved)
		return saved
	}

	system(detail, level = 'info') {
		return this.add({ event: 'system', level, detail })
	}
}

module.exports = { ActivityLog }
