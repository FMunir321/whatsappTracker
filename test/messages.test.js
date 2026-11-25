'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { proto, generateWAMessageContent } = require('@innovatorssoft/baileys')
const { describeMessage } = require('../src/whatsapp/messageUtils')
const { Forwarder, buildHeader } = require('../src/services/forwarder')
const { makeMsg, FakeWA, silentLogger } = require('./helpers')

const imageMsg = (caption) => ({
	imageMessage: {
		url: 'https://mmg.whatsapp.net/x',
		directPath: '/v/t62/x',
		mediaKey: Buffer.alloc(32, 1),
		fileEncSha256: Buffer.alloc(32, 2),
		fileSha256: Buffer.alloc(32, 3),
		fileLength: 1234,
		mimetype: 'image/jpeg',
		caption,
		jpegThumbnail: Buffer.from('thumb'),
		contextInfo: { mentionedJid: ['555@s.whatsapp.net'], stanzaId: 'Q1', participant: '555@s.whatsapp.net' }
	}
})

const rule = (over = {}) => ({ id: 1, destJid: '222@g.us', mode: 'copy', includeSourceName: false, senderInfo: 'none', ...over })

/** Ensures the payload passes Baileys' own raw-mode validation and encodes to a valid protobuf. */
async function assertValidRaw(payload) {
	assert.equal(payload.raw, true)
	const m = await generateWAMessageContent(payload, {})
	const bytes = proto.Message.encode(m).finish()
	return proto.Message.decode(bytes)
}

// ---------- describeMessage ----------
test('describeMessage classifies common types', () => {
	assert.equal(describeMessage(makeMsg({ conversation: 'hi' })).kind, 'text')
	assert.equal(describeMessage(makeMsg({ extendedTextMessage: { text: 'hey' } })).text, 'hey')
	const img = describeMessage(makeMsg(imageMsg('cap')))
	assert.equal(img.kind, 'media')
	assert.equal(img.text, 'cap')
	assert.equal(describeMessage(makeMsg({ audioMessage: { ptt: true } })).label, 'voice note')
	assert.equal(describeMessage(makeMsg({ documentMessage: { mimetype: 'application/pdf' } })).label, 'pdf')
	assert.equal(describeMessage(makeMsg({ stickerMessage: {} })).kind, 'media')
	assert.equal(describeMessage(makeMsg({ locationMessage: { degreesLatitude: 1 } })).kind, 'other')
})

test('describeMessage unwraps ephemeral messages and flags view-once', () => {
	const eph = describeMessage(makeMsg({ ephemeralMessage: { message: { extendedTextMessage: { text: 'secret' } } } }))
	assert.equal(eph.kind, 'text')
	assert.equal(eph.text, 'secret')
	const vo = describeMessage(makeMsg({ viewOnceMessageV2: { message: imageMsg('') } }))
	assert.equal(vo.viewOnce, true)
})

test('describeMessage ignores protocol/reaction messages and flags unknown ones', () => {
	assert.equal(describeMessage(makeMsg({ reactionMessage: { text: '👍' } })).kind, 'ignored')
	assert.equal(describeMessage(makeMsg({ protocolMessage: { type: 0 } })).kind, 'ignored')
	assert.equal(describeMessage(makeMsg(null)).kind, 'empty')
	assert.equal(describeMessage(makeMsg({ groupInviteMessage: { groupJid: 'x@g.us' } })).kind, 'unsupported')
})

// ---------- header ----------
test('header respects privacy settings', () => {
	const msg = makeMsg({ conversation: 'x' }, { key: { participant: '123@lid', participantAlt: '9230011@s.whatsapp.net' } })
	assert.equal(buildHeader(rule(), msg, 'Signals'), '')
	assert.equal(buildHeader(rule({ includeSourceName: true }), msg, 'Signals'), '📢 *Signals*')
	assert.equal(buildHeader(rule({ senderInfo: 'name' }), msg, 'S'), '👤 Alice')
	assert.equal(buildHeader(rule({ senderInfo: 'name_number' }), msg, 'S'), '👤 Alice (+9230011)')
	const lidOnly = makeMsg({ conversation: 'x' }, { key: { participant: '123@lid' } })
	assert.equal(buildHeader(rule({ senderInfo: 'name_number' }), lidOnly, 'S'), '👤 Alice', 'no number when WhatsApp hides it')
})

// ---------- forwarder ----------
test('copy text adds header inline and produces a valid message', async () => {
	const wa = new FakeWA()
	const registered = []
	const f = new Forwarder(wa, silentLogger, { onBeforeSend: (id, dest) => registered.push([id, dest]) })
	const msg = makeMsg({ conversation: 'BUY BTC' })
	const ids = await f.forward(rule({ includeSourceName: true }), msg, describeMessage(msg), 'Signals')
	assert.equal(wa.sent.length, 1)
	assert.deepEqual(ids, ['OUT1'])
	assert.deepEqual(registered, [['OUT1', '222@g.us']], 'id registered before sending (loop protection)')
	assert.equal(wa.sent[0].options.messageId, 'OUT1')
	const decoded = await assertValidRaw(wa.sent[0].content)
	assert.equal(decoded.extendedTextMessage.text, '📢 *Signals*\n\nBUY BTC')
	assert.equal(decoded.extendedTextMessage.contextInfo, null)
})

test('copy image keeps media reference, strips quote/mentions, puts header in caption', async () => {
	const wa = new FakeWA()
	const f = new Forwarder(wa, silentLogger)
	const msg = makeMsg(imageMsg('Chart'))
	await f.forward(rule({ senderInfo: 'name' }), msg, describeMessage(msg), 'S')
	const decoded = await assertValidRaw(wa.sent[0].content)
	assert.equal(decoded.imageMessage.caption, '👤 Alice\n\nChart')
	assert.equal(decoded.imageMessage.directPath, '/v/t62/x')
	assert.deepEqual(Buffer.from(decoded.imageMessage.mediaKey), Buffer.alloc(32, 1))
	assert.equal(decoded.imageMessage.contextInfo, null)
})

test('forward mode marks as forwarded and sends header separately', async () => {
	const wa = new FakeWA()
	const f = new Forwarder(wa, silentLogger)
	const msg = makeMsg(imageMsg('Chart'))
	await f.forward(rule({ mode: 'forward', includeSourceName: true }), msg, describeMessage(msg), 'Signals')
	assert.equal(wa.sent.length, 2)
	assert.deepEqual(wa.sent[0].content, { text: '📢 *Signals*' })
	const decoded = await assertValidRaw(wa.sent[1].content)
	assert.equal(decoded.imageMessage.caption, 'Chart', 'content untouched')
	assert.equal(decoded.imageMessage.contextInfo.isForwarded, true)
	assert.equal(decoded.imageMessage.contextInfo.forwardingScore, 1)
})

test('copy of a voice note sends header as a separate text', async () => {
	const wa = new FakeWA()
	const f = new Forwarder(wa, silentLogger)
	const msg = makeMsg({ audioMessage: { directPath: '/a', mediaKey: Buffer.alloc(32), mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 } })
	await f.forward(rule({ includeSourceName: true }), msg, describeMessage(msg), 'G')
	assert.equal(wa.sent.length, 2)
	assert.equal(wa.sent[0].content.text, '📢 *G*')
	const decoded = await assertValidRaw(wa.sent[1].content)
	assert.equal(decoded.audioMessage.ptt, true)
})

test('copy works for documents, stickers, locations, contacts and ephemeral wrappers', async () => {
	const wa = new FakeWA()
	const f = new Forwarder(wa, silentLogger)
	const samples = [
		{ documentMessage: { directPath: '/d', mediaKey: Buffer.alloc(32), mimetype: 'application/pdf', fileName: 'a.pdf', caption: 'doc' } },
		{ documentWithCaptionMessage: { message: { documentMessage: { directPath: '/d', mediaKey: Buffer.alloc(32), mimetype: 'application/pdf', caption: 'c' } } } },
		{ stickerMessage: { directPath: '/s', mediaKey: Buffer.alloc(32), mimetype: 'image/webp' } },
		{ videoMessage: { directPath: '/v', mediaKey: Buffer.alloc(32), mimetype: 'video/mp4', caption: 'vid', gifPlayback: true } },
		{ locationMessage: { degreesLatitude: 24.8, degreesLongitude: 67.0, name: 'Karachi' } },
		{ contactMessage: { displayName: 'Bob', vcard: 'BEGIN:VCARD\nEND:VCARD' } },
		{ ephemeralMessage: { message: { extendedTextMessage: { text: 'hi', contextInfo: { expiration: 86400 } } } } },
		{ pollCreationMessageV3: { name: 'Q?', options: [{ optionName: 'A' }, { optionName: 'B' }], selectableOptionsCount: 1 }, messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } }
	]
	for (const s of samples) {
		const msg = makeMsg(s)
		await f.forward(rule({ includeSourceName: true }), msg, describeMessage(msg), 'G')
	}
	for (const sent of wa.sent) {
		if (sent.content.raw) await assertValidRaw(sent.content)
	}
	const raws = wa.sent.filter((s) => s.content.raw)
	assert.equal(raws.length, samples.length)
	const docWithCaption = await assertValidRaw(raws[1].content)
	// Baileys normalizes documentWithCaptionMessage to a plain documentMessage.
	assert.equal(docWithCaption.documentMessage.caption, '📢 *G*\n\nc')
	const poll = await assertValidRaw(raws[7].content)
	assert.ok(poll.messageContextInfo?.messageSecret?.length, 'poll keeps its secret so votes stay decryptable')
})

test('reupload mode downloads media and builds a sendMessage payload', async () => {
	const wa = new FakeWA()
	const f = new Forwarder(wa, silentLogger)
	const msg = makeMsg(imageMsg('Chart'))
	await f.forward(rule({ mode: 'reupload', includeSourceName: true }), msg, describeMessage(msg), 'G')
	const p = wa.sent[0].content
	assert.ok(Buffer.isBuffer(p.image))
	assert.equal(p.caption, '📢 *G*\n\nChart')
	assert.equal(p.mimetype, 'image/jpeg')
})

test('reupload surfaces media download failures clearly', async () => {
	const wa = new FakeWA()
	wa.downloadMedia = async () => {
		throw new Error('410 Gone')
	}
	const f = new Forwarder(wa, silentLogger)
	const msg = makeMsg(imageMsg(''))
	await assert.rejects(f.forward(rule({ mode: 'reupload' }), msg, describeMessage(msg), 'G'), /media download failed: 410 Gone/)
})
