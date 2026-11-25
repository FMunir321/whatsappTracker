'use strict'

const { jidNormalizedUser, jidDecode } = require('@innovatorssoft/baileys')

/**
 * Admin-specific forwarding.
 *
 * WhatsApp identifies the same person by different JIDs: a phone-number JID (…@s.whatsapp.net) and a
 * privacy "LID" (…@lid). Group metadata may list a participant by either (or both), and a message's sender
 * may arrive as either (key.participant / key.participantAlt). Admin checks therefore compare *sets* of
 * normalized identifiers — never names or message content.
 */

const ADMIN_FILTERS = ['all', 'admins', 'selected']

function normalize(jid) {
	if (typeof jid !== 'string' || !jid.includes('@')) return null
	try {
		return jidNormalizedUser(jid) || null
	} catch {
		return null
	}
}

/** All normalized identifiers of a participant (string JID or GroupParticipant-like object). */
function participantIds(p) {
	if (!p) return []
	const raw = typeof p === 'string' ? [p] : [p.id, p.jid, p.lid, p.phoneNumber, p.pn]
	return [...new Set(raw.map(normalize).filter(Boolean))]
}

function isAdminRole(admin) {
	return admin === 'admin' || admin === 'superadmin'
}

function maskedLabel(ids) {
	const pn = ids.find((j) => j.endsWith('@s.whatsapp.net'))
	if (pn) return '+' + jidDecode(pn).user
	const any = ids[0] || ''
	const user = any.split('@')[0]
	return `Hidden number ·${user.slice(-4)}`
}

/**
 * Extracts verified administrators from group metadata.
 * @param {object} meta GroupMetadata from Baileys
 * @param {(jid: string) => string|null} [lookupName] resolves a display name for an identifier
 * @returns {Array<{id: string, ids: string[], role: 'admin'|'superadmin', name: string|null, label: string, phone: string|null}>}
 */
function extractAdmins(meta, lookupName = () => null) {
	if (!meta || !Array.isArray(meta.participants)) return []
	const out = []
	for (const p of meta.participants) {
		if (!isAdminRole(p?.admin)) continue
		const ids = participantIds(p)
		if (!ids.length) continue
		let name = (p.notify || p.name || p.verifiedName || '').trim() || null
		if (!name) {
			for (const id of ids) {
				name = lookupName(id)
				if (name) break
			}
		}
		const pn = ids.find((j) => j.endsWith('@s.whatsapp.net'))
		out.push({
			id: ids[0],
			ids,
			role: p.admin,
			name,
			label: name || maskedLabel(ids),
			phone: pn ? '+' + jidDecode(pn).user : null
		})
	}
	// Super admins first, then alphabetical.
	out.sort((a, b) => (a.role === b.role ? a.label.localeCompare(b.label) : a.role === 'superadmin' ? -1 : 1))
	return out
}

/** Identifiers of the sender of a group message. Empty when the sender cannot be determined. */
function senderIds(msg, me) {
	const key = msg?.key || {}
	const raw = [key.participant, key.participantAlt, key.participantPn, key.participantLid]
	if (key.fromMe && me) raw.push(me.id, me.lid)
	return [...new Set(raw.map(normalize).filter(Boolean))]
}

const overlaps = (a, b) => a.some((x) => b.includes(x))

/**
 * Decides whether a message passes the rule's admin filter.
 * Fails closed: in admin modes, an unknown sender or unavailable admin list rejects the message.
 *
 * @param {object} rule  forwarding rule ({adminFilter, selectedAdmins})
 * @param {string[]} sender  identifiers from senderIds()
 * @param {Array|null} admins  result of extractAdmins(), or null when metadata is unavailable
 * @returns {{pass: boolean, reason?: string, admin?: object}}
 */
function checkAdminFilter(rule, sender, admins) {
	const mode = rule.adminFilter || 'all'
	if (mode === 'all') return { pass: true }
	if (!sender || !sender.length) return { pass: false, reason: 'sender could not be identified (admin filter)' }
	if (!Array.isArray(admins)) return { pass: false, reason: 'group admin list unavailable — cannot verify sender (admin filter)' }

	const admin = admins.find((a) => overlaps(a.ids, sender))
	if (!admin) return { pass: false, reason: 'sender is not a group admin' }
	if (mode === 'admins') return { pass: true, admin }

	const selected = Array.isArray(rule.selectedAdmins) ? rule.selectedAdmins : []
	const isSelected = selected.some((s) => overlaps(selectionIds(s), sender))
	if (!isSelected) return { pass: false, reason: `admin "${admin.label}" is not selected for this rule`, admin }
	return { pass: true, admin }
}

function selectionIds(s) {
	if (!s) return []
	return [...new Set([s.id, ...(Array.isArray(s.ids) ? s.ids : [])].map(normalize).filter(Boolean))]
}

/** Selected admins of a rule that are no longer admins of the group (requires a known admin list). */
function staleSelections(rule, admins) {
	if (rule.adminFilter !== 'selected' || !Array.isArray(admins)) return []
	return (rule.selectedAdmins || []).filter((s) => !admins.some((a) => overlaps(a.ids, selectionIds(s))))
}

/**
 * Validates and normalizes a selected-admin list from the API.
 * Stored as [{id, ids, name}] so selections survive PN/LID changes and show a name when an admin leaves.
 */
function normalizeSelection(list) {
	if (!Array.isArray(list)) return []
	const out = []
	const seen = new Set()
	for (const item of list.slice(0, 512)) {
		const raw = typeof item === 'string' ? { id: item } : item || {}
		const ids = selectionIds(raw)
		if (!ids.length || seen.has(ids[0])) continue
		ids.forEach((i) => seen.add(i))
		const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 100) : ''
		out.push({ id: ids[0], ids: ids.slice(0, 4), name: name || null })
	}
	return out
}

module.exports = {
	ADMIN_FILTERS,
	normalize,
	participantIds,
	isAdminRole,
	extractAdmins,
	senderIds,
	checkAdminFilter,
	staleSelections,
	normalizeSelection,
	selectionIds
}
