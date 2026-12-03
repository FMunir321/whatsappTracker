'use strict'

/**
 * Small, idempotent fix applied to the installed WhatsApp library before it is loaded.
 *
 * Problem (seen in the logs as `stream errored out ... ack class=status` followed by "Stream Errored (ack)", roughly every
 * 50 minutes, 26 of 26 times): when the library cannot use a *status* update (someone's WhatsApp Status) it answers
 * WhatsApp with a negative acknowledgement ("NACK", error 500). WhatsApp treats that as a protocol error, closes the
 * connection and re-delivers the same status on the next connection. The loop never ends, and the session stays in a state
 * where WhatsApp never finishes its offline sync ("Buffer timeout reached"), so new group messages are not delivered.
 *
 * Fix: acknowledge ignored messages normally (like the library already does for ignored receipts/notifications), and never
 * NACK/retry a status we cannot decrypt (the library already does exactly that for expired statuses). The app never
 * forwards statuses, so nothing is lost.
 *
 * Only the dependency's own file in node_modules is changed; it is re-applied automatically after `npm install`.
 */

const fs = require('fs')
const path = require('path')

const MARK = '/* watracker-patch */'

const PATCHES = [
	{
		name: 'ack ignored messages normally',
		find: /('ignored message'\)\s*\n\s*await sendMessageAck\(node)(, Utils_1\.NACK_REASONS\.UnhandledError)(\))/,
		replace: `$1$3 ${MARK}`
	},
	{
		name: 'never NACK or retry undecryptable statuses',
		find: /if \(messageAge > Defaults_1\.STATUS_EXPIRY_SECONDS\) \{/,
		replace: `if (true) { ${MARK}`
	}
]

/** @returns {{ status: 'applied'|'already'|'skipped', detail?: string }} */
function patchBaileys(logger) {
	try {
		const entry = require.resolve('@innovatorssoft/baileys')
		const file = path.join(path.dirname(entry), 'Socket', 'messages-recv.js')
		let src = fs.readFileSync(file, 'utf8')
		if (src.includes(MARK)) return { status: 'already' }

		const applied = []
		for (const p of PATCHES) {
			if (p.find.test(src)) {
				src = src.replace(p.find, p.replace)
				applied.push(p.name)
			}
		}
		if (!applied.length) {
			logger?.warn('WhatsApp library fix not applicable (library version changed?) — status acknowledgements unpatched')
			return { status: 'skipped', detail: 'no pattern matched' }
		}
		fs.writeFileSync(file, src)
		logger?.info({ applied }, 'applied fix to the WhatsApp library (status acknowledgements)')
		return { status: 'applied', detail: applied.join('; ') }
	} catch (err) {
		logger?.warn({ err: err.message }, 'could not apply WhatsApp library fix')
		return { status: 'skipped', detail: err.message }
	}
}

module.exports = { patchBaileys, MARK }
