'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { evaluateRuleFilters, parseKeywordList } = require('../src/services/filters')

const rule = (over = {}) => ({ contentFilter: 'all', includeKeywords: [], excludeKeywords: [], includeOwn: false, ...over })
const text = (t) => ({ kind: 'text', label: 'text', text: t })
const image = (caption = '') => ({ kind: 'media', label: 'image', text: caption })

test('all messages pass by default', () => {
	assert.equal(evaluateRuleFilters(rule(), text('hello'), { fromMe: false }).pass, true)
	assert.equal(evaluateRuleFilters(rule(), image(), { fromMe: false }).pass, true)
})

test('own messages are ignored unless includeOwn', () => {
	assert.equal(evaluateRuleFilters(rule(), text('x'), { fromMe: true }).pass, false)
	assert.equal(evaluateRuleFilters(rule({ includeOwn: true }), text('x'), { fromMe: true }).pass, true)
})

test('text-only and media-only filters', () => {
	assert.equal(evaluateRuleFilters(rule({ contentFilter: 'text' }), image('cap'), { fromMe: false }).pass, false)
	assert.equal(evaluateRuleFilters(rule({ contentFilter: 'text' }), text('a'), { fromMe: false }).pass, true)
	assert.equal(evaluateRuleFilters(rule({ contentFilter: 'media' }), text('a'), { fromMe: false }).pass, false)
	assert.equal(evaluateRuleFilters(rule({ contentFilter: 'media' }), image(), { fromMe: false }).pass, true)
	const other = { kind: 'other', label: 'location', text: '' }
	assert.equal(evaluateRuleFilters(rule({ contentFilter: 'media' }), other, { fromMe: false }).pass, false)
})

test('include keywords (any match, case-insensitive, also captions)', () => {
	const r = rule({ includeKeywords: ['BUY', 'sell'] })
	assert.equal(evaluateRuleFilters(r, text('time to buy now'), { fromMe: false }).pass, true)
	assert.equal(evaluateRuleFilters(r, image('SELL signal'), { fromMe: false }).pass, true)
	assert.equal(evaluateRuleFilters(r, text('hello'), { fromMe: false }).pass, false)
	assert.equal(evaluateRuleFilters(r, image(''), { fromMe: false }).pass, false)
})

test('exclude keywords win over include', () => {
	const r = rule({ includeKeywords: ['buy'], excludeKeywords: ['scam'] })
	const v = evaluateRuleFilters(r, text('buy this scam'), { fromMe: false })
	assert.equal(v.pass, false)
	assert.match(v.reason, /scam/)
})

test('parseKeywordList handles strings, arrays, duplicates, blanks', () => {
	assert.deepEqual(parseKeywordList('a, b\n c,,A'), ['a', 'b', 'c'])
	assert.deepEqual(parseKeywordList([' x ', '', 'y']), ['x', 'y'])
	assert.deepEqual(parseKeywordList(undefined), [])
})
