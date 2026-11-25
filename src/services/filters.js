'use strict'

/**
 * Pure filter logic for a forwarding rule. Kept free of I/O so it can be unit-tested.
 *
 * @param {object} rule      forwarding rule
 * @param {{kind: string, text: string}} info  result of describeMessage()
 * @param {{fromMe: boolean}} ctx
 * @returns {{ pass: boolean, reason?: string }}
 */
function evaluateRuleFilters(rule, info, ctx) {
	if (ctx.fromMe && !rule.includeOwn) return { pass: false, reason: 'own message (rule ignores own messages)' }

	if (rule.contentFilter === 'text' && info.kind !== 'text') return { pass: false, reason: `not text (${info.label})` }
	if (rule.contentFilter === 'media' && info.kind !== 'media') return { pass: false, reason: `not media (${info.label})` }

	const text = (info.text || '').toLowerCase()

	const excludes = (rule.excludeKeywords || []).map(normalizeKeyword).filter(Boolean)
	const hit = excludes.find((k) => text.includes(k))
	if (hit) return { pass: false, reason: `contains excluded keyword "${hit}"` }

	const includes = (rule.includeKeywords || []).map(normalizeKeyword).filter(Boolean)
	if (includes.length && !includes.some((k) => text.includes(k))) {
		return { pass: false, reason: 'does not contain any required keyword' }
	}

	return { pass: true }
}

function normalizeKeyword(k) {
	return String(k || '').trim().toLowerCase()
}

/** Accepts an array or a comma/newline separated string and returns a clean, de-duplicated list. */
function parseKeywordList(value) {
	const list = Array.isArray(value) ? value : String(value || '').split(/[,\n]/)
	const seen = new Set()
	const out = []
	for (const raw of list) {
		const k = String(raw).trim()
		if (k && !seen.has(k.toLowerCase())) {
			seen.add(k.toLowerCase())
			out.push(k.slice(0, 100))
		}
	}
	return out.slice(0, 100)
}

module.exports = { evaluateRuleFilters, parseKeywordList }
