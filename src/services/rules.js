'use strict'

const { isJidGroup } = require('@innovatorssoft/baileys')
const { parseKeywordList } = require('./filters')
const { MODES } = require('./forwarder')
const { ADMIN_FILTERS, normalizeSelection } = require('./admins')

const CONTENT_FILTERS = ['all', 'text', 'media']
const SENDER_INFO = ['none', 'name', 'name_number']

class ValidationError extends Error {
	constructor(message) {
		super(message)
		this.status = 400
	}
}

/**
 * Validates and normalizes rule input coming from the API.
 * @param {object} input
 * @param {(jid: string) => ({subject: string, isCommunity?: boolean}|null)} lookupGroup
 */
function validateRule(input, lookupGroup) {
	if (!input || typeof input !== 'object') throw new ValidationError('Invalid rule')

	const sourceJid = String(input.sourceJid || '').trim()
	const destJid = String(input.destJid || '').trim()
	if (!sourceJid || !isJidGroup(sourceJid)) throw new ValidationError('Select a valid source group')
	if (!destJid || !isJidGroup(destJid)) throw new ValidationError('Select a valid destination group')
	if (sourceJid === destJid) throw new ValidationError('Source and destination must be different groups')

	const source = lookupGroup(sourceJid)
	const dest = lookupGroup(destJid)
	// Only allow groups the connected account actually participates in.
	if (!source) throw new ValidationError('Source group is not in your group list — refresh groups first')
	if (!dest) throw new ValidationError('Destination group is not in your group list — refresh groups first')
	if (dest.isCommunity) throw new ValidationError('A community itself cannot receive messages — choose one of its groups (e.g. the announcement group)')

	const mode = input.mode || 'copy'
	if (!MODES.includes(mode)) throw new ValidationError(`Mode must be one of: ${MODES.join(', ')}`)
	const contentFilter = input.contentFilter || 'all'
	if (!CONTENT_FILTERS.includes(contentFilter)) throw new ValidationError(`Content filter must be one of: ${CONTENT_FILTERS.join(', ')}`)
	const senderInfo = input.senderInfo || 'none'
	if (!SENDER_INFO.includes(senderInfo)) throw new ValidationError(`Sender info must be one of: ${SENDER_INFO.join(', ')}`)

	const adminFilter = input.adminFilter || 'all'
	if (!ADMIN_FILTERS.includes(adminFilter)) throw new ValidationError(`Admin filter must be one of: ${ADMIN_FILTERS.join(', ')}`)
	const selectedAdmins = adminFilter === 'selected' ? normalizeSelection(input.selectedAdmins) : []
	if (adminFilter === 'selected' && !selectedAdmins.length) throw new ValidationError('Select at least one administrator, or choose another admin filter')

	return {
		name: String(input.name || '').trim().slice(0, 100),
		sourceJid,
		sourceName: source.subject || sourceJid,
		destJid,
		destName: dest.subject || destJid,
		enabled: input.enabled === undefined ? true : !!input.enabled,
		mode,
		contentFilter,
		includeKeywords: parseKeywordList(input.includeKeywords),
		excludeKeywords: parseKeywordList(input.excludeKeywords),
		includeSourceName: !!input.includeSourceName,
		senderInfo,
		includeOwn: !!input.includeOwn,
		adminFilter,
		selectedAdmins
	}
}

module.exports = { validateRule, ValidationError, CONTENT_FILTERS, SENDER_INFO }
