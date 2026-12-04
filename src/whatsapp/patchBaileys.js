'use strict'

/**
 * Small, idempotent fixes applied to the installed WhatsApp library before it is loaded.
 *
 * Problem (seen in the logs): WhatsApp keeps every Status update (someone's WhatsApp Status) that this linked device has
 * not properly confirmed in its offline queue and re-sends it on every reconnect — the same status ids come back again and
 * again, the queue grows (2, 3, 12 … 99, 189, 372 items over a few hours) and roughly every 50 minutes WhatsApp drops
 * the connection with `stream:error … ack class=status` ("Stream Errored (ack)").
 *
 * The library ignores statuses (the app never forwards them) but only answers them with an "ack". For every other
 * message it also sends a delivery receipt, and those never pile up. So, for ignored statuses:
 *   1. acknowledge normally instead of with an error code (the library used a NACK);
 *   2. never NACK/retry a status that could not be decrypted (the library already does this for expired statuses);
 *   3. send the same delivery receipt the library sends for every normal message, so WhatsApp drops them from the queue.
 *
 * Only the dependency's own file in node_modules is changed; it is re-applied automatically after `npm install`.
 * Each patch carries its own marker, so a patch added later is still applied to a file patched by an older version.
 */

const fs = require('fs')
const path = require('path')

const MARK = '/* watracker-patch */'

const PATCHES = [
	{
		name: 'ack ignored messages normally',
		// Legacy marker (no id) — kept so files patched by the previous version are recognised.
		applied: (src) => /await sendMessageAck\(node\) \/\* watracker-patch \*\//.test(src),
		find: /('ignored message'\)\s*\n\s*await sendMessageAck\(node)(, Utils_1\.NACK_REASONS\.UnhandledError)(\))/,
		replace: `$1$3 ${MARK}`
	},
	{
		name: 'never NACK or retry undecryptable statuses',
		applied: (src) => src.includes(`if (true) { ${MARK}`),
		find: /if \(messageAge > Defaults_1\.STATUS_EXPIRY_SECONDS\) \{/,
		replace: `if (true) { ${MARK}`
	},
	{
		name: 'send delivery receipt for ignored statuses',
		applied: (src) => src.includes('/* watracker-patch:status-receipt */'),
		find: /('ignored message'\)\s*\n)(\s*)(await sendMessageAck\(node)/,
		replace:
			"$1$2/* watracker-patch:status-receipt */ if (WABinary_1.isJidStatusBroadcast(node.attrs.from) && node.attrs.id) { " +
			"try { await sendReceipt(node.attrs.from, node.attrs.participant, [node.attrs.id], sendActiveReceipts ? undefined : 'inactive') } " +
			"catch (err) { logger.debug({ err: err?.message }, 'status receipt failed') } }\n$2$3"
	}
]

/** @returns {{ status: 'applied'|'already'|'skipped', detail?: string }} */
function patchBaileys(logger) {
	try {
		const entry = require.resolve('@innovatorssoft/baileys')
		const file = path.join(path.dirname(entry), 'Socket', 'messages-recv.js')
		let src = fs.readFileSync(file, 'utf8')

		const applied = []
		const missing = []
		for (const p of PATCHES) {
			if (p.applied(src)) continue
			if (p.find.test(src)) {
				src = src.replace(p.find, p.replace)
				applied.push(p.name)
			} else {
				missing.push(p.name)
			}
		}
		if (missing.length) logger?.warn({ missing }, 'WhatsApp library fix not applicable (library version changed?)')
		if (!applied.length) return missing.length ? { status: 'skipped', detail: missing.join('; ') } : { status: 'already' }
		fs.writeFileSync(file, src)
		logger?.info({ applied }, 'applied fix to the WhatsApp library (status acknowledgements)')
		return { status: 'applied', detail: applied.join('; ') }
	} catch (err) {
		logger?.warn({ err: err.message }, 'could not apply WhatsApp library fix')
		return { status: 'skipped', detail: err.message }
	}
}

module.exports = { patchBaileys, MARK, PATCHES }
