'use strict'

/* =====================================================================
   WATracker dashboard
   - No framework, no build step. All user-controlled text (group names, push names, log details)
     is inserted with textContent via h(), never innerHTML.
   ===================================================================== */

/* ============================== helpers ============================== */
const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

function h(tag, attrs, ...children) {
	const el = document.createElement(tag)
	for (const [k, v] of Object.entries(attrs || {})) {
		if (v === undefined || v === null || v === false) continue
		if (k === 'class') el.className = v
		else if (k === 'dataset') Object.assign(el.dataset, v)
		else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
		else if (k === 'value') el.value = v
		else if (k === 'checked') el.checked = !!v
		else if (v === true) el.setAttribute(k, '')
		else el.setAttribute(k, v)
	}
	for (const c of children.flat(Infinity)) {
		if (c === null || c === undefined || c === false) continue
		el.append(c instanceof Node ? c : document.createTextNode(String(c)))
	}
	return el
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(name, cls = '') {
	const svg = document.createElementNS(SVG_NS, 'svg')
	svg.setAttribute('class', ('icon ' + cls).trim())
	svg.setAttribute('aria-hidden', 'true')
	const use = document.createElementNS(SVG_NS, 'use')
	use.setAttribute('href', '#i-' + name)
	svg.append(use)
	return svg
}

async function api(path, { method = 'GET', body } = {}) {
	let res
	try {
		res = await fetch('/api' + path, {
			method,
			headers: { 'X-Requested-With': 'fetch', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
			body: body !== undefined ? JSON.stringify(body) : undefined,
			credentials: 'same-origin'
		})
	} catch {
		throw new Error('Cannot reach the WATracker server. Is it running?')
	}
	if (res.status === 204) return null
	const data = await res.json().catch(() => ({}))
	if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
	return data
}

function toast(message, type = 'ok') {
	const el = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' }, icon(type === 'error' ? 'alert' : type === 'info' ? 'info' : 'check'), h('span', null, message))
	$('#toasts').append(el)
	const ttl = type === 'error' ? 6000 : 3200
	setTimeout(() => {
		el.classList.add('out')
		setTimeout(() => el.remove(), 250)
	}, ttl)
}

function confirmDialog({ title, text, ok = 'Confirm', danger = true }) {
	const dlg = $('#confirm')
	$('#confirm-title').textContent = title
	$('#confirm-text').textContent = text || ''
	const okBtn = $('#confirm-ok')
	okBtn.textContent = ok
	okBtn.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary')
	$('#confirm-icon').className = 'confirm-icon' + (danger ? '' : ' neutral')
	dlg.returnValue = ''
	dlg.showModal()
	okBtn.focus()
	return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }))
}

async function withBusy(btn, fn) {
	if (!btn) return fn()
	btn.disabled = true
	btn.classList.add('loading')
	try {
		return await fn()
	} finally {
		btn.disabled = false
		btn.classList.remove('loading')
	}
}

const debounce = (fn, ms) => {
	let t
	return (...a) => {
		clearTimeout(t)
		t = setTimeout(() => fn(...a), ms)
	}
}
const pad = (n) => String(n).padStart(2, '0')
const fmtTime = (ts) => {
	const d = new Date(ts)
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
const fmtDate = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
const fmtDateTime = (ts) => (ts ? new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—')
function fmtAgo(ts) {
	if (!ts) return '—'
	const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
	if (s < 10) return 'just now'
	if (s < 60) return `${s}s ago`
	const m = Math.round(s / 60)
	if (m < 60) return `${m}m ago`
	const hrs = Math.round(m / 60)
	if (hrs < 24) return `${hrs}h ago`
	return fmtDate(ts)
}
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

function initials(name) {
	const clean = String(name || '?').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim()
	const parts = clean.split(/\s+/).filter(Boolean)
	if (!parts.length) return '#'
	return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || '')).toUpperCase()
}
function hue(str) {
	let x = 0
	for (const ch of String(str)) x = (x * 31 + ch.codePointAt(0)) >>> 0
	return x % 360
}
function avatar(name, { size = '', iconName, seed } = {}) {
	const el = h('span', { class: `avatar ${size}`.trim(), 'aria-hidden': 'true' }, iconName ? icon(iconName) : initials(name))
	el.style.background = `hsl(${hue(seed || name)} 52% 46%)`
	return el
}

/* ============================== state ============================== */
const state = {
	status: null,
	conn: null,
	groups: [],
	groupsLoaded: false,
	rules: [],
	rulesLoaded: false,
	logs: [],
	logsCursor: null,
	logsLoaded: false,
	settings: null,
	page: 'dashboard',
	rulesFilter: { q: '', status: 'all' },
	groupsFilter: { q: '', type: 'all' }
}
const groupByJid = (jid) => state.groups.find((g) => g.jid === jid)

/* ============================== metadata ============================== */
const PAGES = {
	dashboard: ['Dashboard', 'Overview of your WhatsApp forwarding'],
	connection: ['WhatsApp Connection', 'Link and manage your WhatsApp session'],
	rules: ['Forwarding Rules', 'Choose which group messages are copied where'],
	groups: ['Groups & Communities', 'Every group your account is a member of'],
	activity: ['Activity Logs', 'Everything the app detected, forwarded or skipped'],
	settings: ['Settings', 'Application, connection, processing and logging']
}

const CONN = {
	idle: { label: 'Starting…', tone: 'is-muted', icon: 'clock', desc: 'Preparing the WhatsApp connection.' },
	connecting: { label: 'Connecting…', tone: 'is-warn', icon: 'refresh', desc: 'Establishing a secure connection to WhatsApp.' },
	qr: { label: 'Waiting for QR scan', tone: 'is-warn', icon: 'qr', desc: 'Scan the QR code with WhatsApp on your phone to link this app.' },
	open: { label: 'Connected', tone: 'is-ok', icon: 'phone', desc: 'WATracker is monitoring your groups and forwarding new messages.' },
	reconnecting: { label: 'Reconnecting…', tone: 'is-warn', icon: 'refresh', desc: 'The connection dropped. Retrying automatically.' },
	logged_out: { label: 'Logged out', tone: 'is-danger', icon: 'logout', desc: 'This device was unlinked from WhatsApp. A new QR code will be generated.' },
	replaced: { label: 'Session replaced', tone: 'is-danger', icon: 'alert', desc: 'Another instance took over this session. Stop it, then reconnect here.' },
	stopped: { label: 'Disconnected', tone: 'is-danger', icon: 'power', desc: 'The connection is stopped. Your session is kept — press Reconnect to resume.' },
	error: { label: 'Connection error', tone: 'is-danger', icon: 'alert', desc: 'WhatsApp refused or failed the connection.' }
}
const connInfo = (s) => CONN[s?.status] || { label: s?.status || 'Unknown', tone: 'is-muted', icon: 'info', desc: '' }

const EVENTS = {
	forwarded: { label: 'Forwarded', icon: 'send', cls: 'ev-forwarded', badge: 'badge-ok' },
	failed: { label: 'Failed', icon: 'alert', cls: 'ev-failed', badge: 'badge-danger' },
	filtered: { label: 'Filtered', icon: 'filter', cls: 'ev-skip', badge: 'badge-warn' },
	skipped: { label: 'Skipped', icon: 'ban', cls: 'ev-skip', badge: 'badge-warn' },
	duplicate: { label: 'Duplicate', icon: 'copy', cls: 'ev-skip', badge: 'badge-warn' },
	unsupported: { label: 'Unsupported', icon: 'ban', cls: 'ev-skip', badge: 'badge-warn' },
	message_detected: { label: 'Detected', icon: 'inbox', cls: 'ev-detected', badge: 'badge-info' },
	forward_attempt: { label: 'Attempt', icon: 'clock', cls: '', badge: '' },
	system: { label: 'System', icon: 'info', cls: 'ev-system', badge: 'badge-violet' }
}
const evInfo = (e) => EVENTS[e] || { label: e, icon: 'info', cls: '', badge: '' }

const MODES = {
	copy: { label: 'Copy', icon: 'copy', desc: 'Sent as a new message without the "Forwarded" label. Media is reused directly — fast, original quality.' },
	forward: { label: 'Forward', icon: 'forward', desc: 'Shows WhatsApp\'s "Forwarded" label. Content is untouched; an optional header is sent just before it.' },
	reupload: { label: 'Copy & re-upload', icon: 'upload', desc: 'Downloads and uploads media again as an independent file. Slower and uses more bandwidth.' }
}
const ADMIN_MODES = {
	all: { label: 'All members', icon: 'groups', desc: 'Forward messages from everyone in the source group.' },
	admins: { label: 'Admins only', icon: 'shield', desc: 'Forward messages only from verified group administrators.' },
	selected: { label: 'Selected admins', icon: 'user', desc: 'Forward messages only from the administrators you choose.' }
}
const CONTENT = {
	all: { label: 'All messages', icon: 'message', desc: 'Text, media and other supported types.' },
	text: { label: 'Text only', icon: 'text', desc: 'Only plain text messages.' },
	media: { label: 'Media only', icon: 'image', desc: 'Images, videos, audio, documents and stickers.' }
}
const SENDER = { none: 'Not included', name: 'Sender name', name_number: 'Sender name + number (if visible)' }

function adminBadge(rule) {
	if (rule.adminFilter === 'admins') return h('span', { class: 'badge badge-violet' }, icon('shield'), 'Admins only')
	if (rule.adminFilter === 'selected') return h('span', { class: 'badge badge-violet' }, icon('user'), plural(rule.selectedAdmins.length, 'selected admin'))
	return h('span', { class: 'badge badge-outline' }, icon('groups'), 'All members')
}
function modeBadge(rule) {
	const m = MODES[rule.mode] || { label: rule.mode, icon: 'send' }
	return h('span', { class: 'badge badge-brand' }, icon(m.icon), m.label)
}
function roleBadge(role) {
	if (role === 'stale') return h('span', { class: 'badge badge-warn' }, icon('alert'), 'Not admin')
	return role === 'superadmin'
		? h('span', { class: 'badge badge-violet' }, icon('crown'), 'Super admin')
		: h('span', { class: 'badge badge-info' }, icon('shield'), 'Admin')
}
function groupKind(g) {
	if (!g) return null
	if (g.isCommunity) return h('span', { class: 'badge badge-violet' }, icon('layers'), 'Community')
	if (g.isCommunityAnnounce) return h('span', { class: 'badge badge-info' }, 'Announcements')
	if (g.linkedParent) return h('span', { class: 'badge badge-outline' }, 'Community group')
	return null
}

function emptyState({ iconName = 'inbox', title, text, action, tone = '' }) {
	return h('div', { class: `state ${tone}`.trim() }, h('span', { class: 'state-icon' }, icon(iconName)), h('h3', null, title), text ? h('p', null, text) : null, action || null)
}
const skeleton = (lines = 5) => h('div', { class: 'skeleton' }, Array.from({ length: lines }, () => h('i')))

/* ============================== theme & sidebar ============================== */
const store = {
	get(k, d) {
		try {
			return localStorage.getItem(k) ?? d
		} catch {
			return d
		}
	},
	set(k, v) {
		try {
			localStorage.setItem(k, v)
		} catch {
			/* private mode */
		}
	}
}
function applyTheme(pref) {
	store.set('wat.theme', pref)
	const dark = pref === 'dark' || (pref === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
	document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
	$('#theme-btn').replaceChildren(icon(dark ? 'sun' : 'moon'))
	$$('#theme-choice button').forEach((b) => b.classList.toggle('active', b.dataset.value === pref))
}
$('#theme-btn').addEventListener('click', () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'))
$$('#theme-choice button').forEach((b) => b.addEventListener('click', () => applyTheme(b.dataset.value)))
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => store.get('wat.theme') === 'system' && applyTheme('system'))

function setCollapsed(on) {
	document.documentElement.classList.toggle('sidebar-collapsed', on)
	store.set('wat.sidebar', on ? 'collapsed' : 'expanded')
	$('#compact-sidebar').checked = on
}
$('#collapse-btn').addEventListener('click', () => setCollapsed(!document.documentElement.classList.contains('sidebar-collapsed')))
$('#compact-sidebar').addEventListener('change', (e) => setCollapsed(e.target.checked))
const closeNav = () => document.documentElement.classList.remove('nav-open')
$('#menu-btn').addEventListener('click', () => document.documentElement.classList.add('nav-open'))
$('#sidebar-close').addEventListener('click', closeNav)
$('#scrim').addEventListener('click', closeNav)

/* ============================== router ============================== */
function route() {
	const page = (location.hash.match(/^#\/(\w+)/) || [])[1]
	showPage(PAGES[page] ? page : 'dashboard')
}
function showPage(page) {
	state.page = page
	$$('.page').forEach((p) => p.classList.toggle('active', p.dataset.page === page))
	$$('.nav-item[data-page]').forEach((n) => n.classList.toggle('active', n.dataset.page === page))
	$('#page-title').textContent = PAGES[page][0]
	$('#page-sub').textContent = PAGES[page][1]
	document.title = `${PAGES[page][0]} · WATracker`
	closeNav()
	if (page === 'activity') loadLogs(true)
	if (page === 'settings') loadSettings()
	if (page === 'groups' && !state.groupsLoaded) loadGroups()
	window.scrollTo(0, 0)
}
window.addEventListener('hashchange', route)

/* ============================== status / connection ============================== */
async function refreshStatus() {
	try {
		const st = await api('/status')
		state.status = st
		state.conn = st.connection
		renderAll()
	} catch (err) {
		renderOffline(err)
	}
}
const debouncedStatus = debounce(refreshStatus, 400)

function renderAll() {
	renderSidebarStatus()
	renderPause()
	renderKpis()
	renderDashAlert()
	renderConnectionPage()
	renderSecurity()
}

function renderOffline() {
	$('#side-conn-dot').className = 'status-dot is-danger'
	$('#side-conn-title').textContent = 'Server offline'
	$('#side-conn-sub').textContent = 'Retrying…'
}

function renderSidebarStatus() {
	const s = state.conn
	const c = connInfo(s)
	$('#side-conn-dot').className = `status-dot ${c.tone}${['connecting', 'reconnecting', 'qr'].includes(s?.status) ? ' pulse' : ''}`
	$('#side-conn-title').textContent = c.label
	$('#side-conn-sub').textContent = s?.status === 'open' ? s.me?.name || accountNumber(s) || 'WhatsApp' : 'WhatsApp'
	$('#nav-conn-dot').className = `nav-dot ${c.tone}`
	$('#side-conn').title = `WhatsApp: ${c.label}`
}
const accountNumber = (s) => (s?.me?.id ? '+' + s.me.id.split(':')[0].split('@')[0] : '')

function renderPause() {
	const paused = !!state.status?.processor?.paused
	const btn = $('#pause-btn')
	btn.className = 'btn btn-sm ' + (paused ? 'btn-primary' : 'btn-secondary')
	btn.replaceChildren(icon(paused ? 'play' : 'pause'), h('span', null, paused ? 'Resume forwarding' : 'Pause'))
	$('#paused-banner').classList.toggle('hidden', !paused)
}
async function togglePause() {
	const paused = !state.status?.processor?.paused
	try {
		await api('/forwarding/pause', { method: 'POST', body: { paused } })
		toast(paused ? 'Forwarding paused' : 'Forwarding resumed', 'info')
		refreshStatus()
	} catch (err) {
		toast(err.message, 'error')
	}
}
$('#pause-btn').addEventListener('click', togglePause)
$('#resume-btn').addEventListener('click', togglePause)

/* ---------- dashboard ---------- */
function kpi({ label, value, sub, iconName, tone, href, text }) {
	return h(
		href ? 'a' : 'div',
		{ class: `kpi tone-${tone}`, href },
		h('div', { class: 'kpi-top' }, h('span', { class: 'kpi-label' }, label), h('span', { class: 'kpi-icon' }, icon(iconName))),
		h('div', { class: 'kpi-value' + (text ? ' text' : '') }, value),
		h('div', { class: 'kpi-sub' }, sub)
	)
}

function renderKpis() {
	const st = state.status
	const box = $('#kpis')
	if (!st) {
		box.replaceChildren(...Array.from({ length: 6 }, () => h('div', { class: 'kpi' }, skeleton(3))))
		return
	}
	const c = connInfo(st.connection)
	const toneMap = { 'is-ok': 'ok', 'is-warn': 'warn', 'is-danger': 'danger', 'is-muted': 'info' }
	const d = st.last24h
	box.replaceChildren(
		kpi({ label: 'WhatsApp', value: c.label, text: true, sub: st.connection.status === 'open' ? st.connection.me?.name || accountNumber(st.connection) : 'Open connection page', iconName: c.icon === 'refresh' ? 'clock' : c.icon, tone: toneMap[c.tone], href: '#/connection' }),
		kpi({ label: 'Active rules', value: st.rules.enabled, sub: `of ${plural(st.rules.total, 'rule')}${st.rules.adminFiltered ? ` · ${st.rules.adminFiltered} admin-filtered` : ''}`, iconName: 'rules', tone: 'brand', href: '#/rules' }),
		kpi({ label: 'Sources', value: st.overview.sourceGroups, sub: 'groups monitored by active rules', iconName: 'inbox', tone: 'info', href: '#/groups' }),
		kpi({ label: 'Destinations', value: st.overview.destGroups, sub: 'groups receiving messages', iconName: 'target', tone: 'violet', href: '#/groups' }),
		kpi({ label: 'Forwarded · 24h', value: d.forwarded, sub: d.failed ? `${d.failed} failed` : 'no failures', iconName: 'send', tone: d.failed ? 'danger' : 'ok', href: '#/activity' }),
		kpi({ label: 'Skipped · 24h', value: d.skipped, sub: 'filtered, duplicate or unsupported', iconName: 'filter', tone: 'warn', href: '#/activity' })
	)
}

function renderDashAlert() {
	const st = state.status
	const box = $('#dash-alert')
	if (!st) return box.replaceChildren()
	const s = st.connection.status
	const items = []
	if (s !== 'open') {
		const c = connInfo(st.connection)
		items.push(
			h(
				'div',
				{ class: `alert ${s === 'qr' || s === 'connecting' || s === 'reconnecting' ? 'alert-warn' : 'alert-danger'}` },
				icon(c.icon === 'refresh' ? 'clock' : c.icon),
				h('div', { class: 'alert-body' }, h('b', null, `WhatsApp: ${c.label}`), h('span', null, s === 'qr' ? 'Link your account to start forwarding.' : c.desc)),
				h('a', { class: 'btn btn-primary btn-sm', href: '#/connection' }, s === 'qr' ? 'Scan QR code' : 'Open connection')
			)
		)
	} else if (st.rules.total === 0) {
		items.push(
			h(
				'div',
				{ class: 'alert alert-brand' },
				icon('rules'),
				h('div', { class: 'alert-body' }, h('b', null, 'You are connected — create your first rule'), h('span', null, 'Pick a source group and a destination group, and WATracker forwards new messages automatically.')),
				h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => openWizard() }, icon('plus'), 'Create rule')
			)
		)
	}
	box.replaceChildren(...items)
}

function feedItem(e) {
	const ev = evInfo(e.event)
	const route = e.sourceName ? [e.sourceName, e.destName ? ` → ${e.destName}` : ''].join('') : null
	return h(
		'div',
		{ class: 'feed-item' },
		h('span', { class: `feed-icon ${ev.cls}` }, icon(ev.icon)),
		h(
			'div',
			{ class: 'feed-body' },
			h('div', { class: 'feed-title' }, h('span', { class: 'route' }, route || ev.label), e.messageType ? h('span', { class: 'badge' }, e.messageType) : null),
			h('div', { class: 'feed-detail', title: e.detail || '' }, [e.senderName ? `${e.senderName} · ` : '', e.detail || ev.label].join(''))
		),
		h('span', { class: 'feed-time', title: fmtDateTime(e.ts) }, fmtAgo(e.ts))
	)
}

async function loadRecent() {
	try {
		const rows = await api('/logs?limit=10&events=forwarded,failed,filtered,skipped,duplicate,unsupported,system')
		state.recent = rows
		renderRecent()
	} catch {
		$('#dash-activity').replaceChildren(emptyState({ iconName: 'alert', title: 'Could not load activity', tone: 'error compact' }))
	}
}
function renderRecent() {
	const rows = state.recent || []
	$('#dash-activity').replaceChildren(
		...(rows.length
			? rows.map(feedItem)
			: [emptyState({ iconName: 'activity', title: 'No activity yet', text: 'Forwarded, skipped and failed messages appear here in real time.', tone: 'compact' })])
	)
}

function renderDashRules() {
	const box = $('#dash-rules')
	if (!state.rulesLoaded) return box.replaceChildren(skeleton(4))
	const rules = state.rules
	$('#dash-rules-sub').textContent = rules.length ? `${rules.filter((r) => r.enabled).length} of ${plural(rules.length, 'rule')} active` : 'No rules yet'
	if (!rules.length) {
		return box.replaceChildren(
			emptyState({
				iconName: 'rules',
				title: 'No forwarding rules',
				text: 'Create a rule to start copying messages between groups.',
				tone: 'compact',
				action: h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => openWizard() }, icon('plus'), 'Create rule')
			})
		)
	}
	box.replaceChildren(
		...rules.slice(0, 6).map((r) =>
			h(
				'a',
				{ class: 'mini-rule', href: '#/rules' },
				h('span', { class: `status-dot ${r.enabled ? 'is-ok' : 'is-muted'}` }),
				h('span', { class: 'mini-route' }, h('b', null, r.sourceName || r.sourceJid), h('span', null, '→ ' + (r.destName || r.destJid))),
				adminBadge(r)
			)
		),
		...(rules.length > 6 ? [h('a', { class: 'btn btn-ghost btn-sm', href: '#/rules' }, `+ ${rules.length - 6} more`)] : [])
	)
}

/* ---------- connection page ---------- */
function renderConnectionPage() {
	const s = state.conn
	if (!s) return
	const c = connInfo(s)
	const st = s.status

	const actions = h(
		'div',
		{ class: 'conn-actions' },
		h('button', { class: `btn ${['stopped', 'replaced', 'error'].includes(st) ? 'btn-primary' : 'btn-secondary'}`, type: 'button', onclick: (e) => connAction(e.currentTarget, 'reconnect') }, icon('refresh'), 'Reconnect'),
		h('button', { class: 'btn btn-secondary', type: 'button', disabled: st === 'stopped', onclick: (e) => connAction(e.currentTarget, 'disconnect') }, icon('power'), 'Disconnect'),
		h('button', { class: 'btn btn-danger-ghost', type: 'button', disabled: !s.hasSession && st !== 'open', onclick: (e) => connAction(e.currentTarget, 'logout') }, icon('logout'), 'Log out')
	)
	const facts = h(
		'div',
		{ class: 'conn-facts' },
		fact('Account', st === 'open' ? [s.me?.name, accountNumber(s)].filter(Boolean).join(' · ') || 'Linked' : s.hasSession ? 'Linked (not connected)' : 'Not linked'),
		fact('Session', s.hasSession ? 'Saved on this server' : 'No saved session'),
		st === 'open' ? fact('Connected since', fmtDateTime(s.connectedAt)) : fact('Last disconnect', s.lastDisconnect ? `${fmtAgo(s.lastDisconnect.at)}${s.lastDisconnect.code ? ` · code ${s.lastDisconnect.code}` : ''}` : '—'),
		st === 'reconnecting' ? fact('Next attempt', s.nextReconnectAt ? `${fmtTime(s.nextReconnectAt)} (attempt ${s.reconnectAttempts})` : '—') : fact('Auto reconnect', state.settings ? (state.settings.autoReconnect ? 'On' : 'Off') : 'See settings')
	)
	$('#conn-hero').replaceChildren(
		h(
			'div',
			{ class: 'conn-status' },
			h('span', { class: `conn-status-icon ${c.tone}` }, icon(c.icon, st === 'connecting' || st === 'reconnecting' ? 'spin' : '')),
			h('div', null, h('h2', null, c.label), h('p', null, c.desc))
		),
		facts,
		actions
	)

	// QR / state panel
	const qr = $('#qr-card')
	if (st === 'qr' && s.qr) {
		qr.replaceChildren(
			h('div', { class: 'qr-frame' }, h('img', { src: s.qr, alt: 'WhatsApp QR code', width: '236', height: '236' })),
			h('div', { class: 'qr-meta' }, icon('clock', 'icon-sm'), h('span', { id: 'qr-age' }, qrAgeText(s.qrUpdatedAt))),
			h(
				'ol',
				{ class: 'steps' },
				h('li', null, 'Open WhatsApp on your phone'),
				h('li', null, 'Go to Settings (iPhone) or ⋮ Menu (Android) → Linked devices'),
				h('li', null, 'Tap Link a device and point your camera at this code')
			)
		)
	} else if (st === 'open') {
		qr.replaceChildren(
			emptyState({
				iconName: 'check',
				title: 'Linked to WhatsApp',
				text: 'Your session is saved on the server, so you will not need to scan again after a restart.',
				action: h('a', { class: 'btn btn-secondary btn-sm', href: '#/rules' }, 'Go to forwarding rules')
			})
		)
		qr.querySelector('.state-icon').classList.add('ev-forwarded')
	} else if (['connecting', 'reconnecting', 'idle'].includes(st)) {
		qr.replaceChildren(h('div', { class: 'state' }, h('div', { class: 'spinner' }), h('h3', null, 'Contacting WhatsApp…'), h('p', null, 'A QR code appears here if linking is required.')))
	} else {
		qr.replaceChildren(
			emptyState({
				iconName: 'qr',
				title: st === 'logged_out' ? 'Generating a new QR code…' : 'Not connected',
				text: st === 'logged_out' ? 'Scan it to link a WhatsApp account.' : 'Press Reconnect to resume. If linking is needed, a QR code will appear here.',
				action: h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: (e) => connAction(e.currentTarget, 'reconnect') }, icon('refresh'), 'Reconnect')
			})
		)
	}

	const rows = [
		['Status', c.label],
		['Account', st === 'open' ? [s.me?.name, accountNumber(s)].filter(Boolean).join(' · ') || '—' : '—'],
		['Saved session', s.hasSession ? 'Yes — stored on the server only (never sent to this browser)' : 'No'],
		['Connected since', st === 'open' ? fmtDateTime(s.connectedAt) : '—'],
		['Last disconnect', s.lastDisconnect ? `${fmtDateTime(s.lastDisconnect.at)} — ${s.lastDisconnect.reason || 'unknown'}${s.lastDisconnect.code ? ` (code ${s.lastDisconnect.code})` : ''}` : '—'],
		['Reconnect attempts', String(s.reconnectAttempts || 0)]
	]
	$('#conn-details').replaceChildren(...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]))
}
const fact = (k, v) => h('div', { class: 'fact' }, h('span', null, k), h('b', { title: v }, v))
const qrAgeText = (ts) => (ts ? `QR code updated ${fmtAgo(ts)} · refreshes automatically` : 'Refreshes automatically')
setInterval(() => {
	const el = $('#qr-age')
	if (el && state.conn?.qrUpdatedAt) el.textContent = qrAgeText(state.conn.qrUpdatedAt)
}, 1000)

async function connAction(btn, action) {
	if (action === 'logout') {
		const ok = await confirmDialog({ title: 'Log out and unlink this device?', text: 'WATracker will be removed from WhatsApp → Linked devices and the saved session is deleted. Forwarding stops until you scan a new QR code.', ok: 'Log out' })
		if (!ok) return
	}
	if (action === 'disconnect') {
		const ok = await confirmDialog({ title: 'Disconnect from WhatsApp?', text: 'Forwarding stops until you press Reconnect. Your session is kept, so no new QR scan is needed.', ok: 'Disconnect' })
		if (!ok) return
	}
	await withBusy(btn, async () => {
		try {
			state.conn = await api(`/connection/${action}`, { method: 'POST' })
			toast({ reconnect: 'Reconnecting…', disconnect: 'Disconnected — session kept', logout: 'Logged out — scan the new QR code to link again' }[action], 'info')
			refreshStatus()
		} catch (err) {
			toast(err.message, 'error')
		}
	})
}

/* ============================== rules ============================== */
async function loadRules() {
	try {
		state.rules = await api('/rules')
		state.rulesLoaded = true
	} catch (err) {
		if (!state.rulesLoaded) $('#rules-list').replaceChildren(emptyState({ iconName: 'alert', title: 'Could not load rules', text: err.message, tone: 'error' }))
		return
	}
	$('#nav-rules-count').textContent = state.rules.length || ''
	renderRules()
	renderDashRules()
	renderRuleFilterOptions()
}

function renderRules() {
	const box = $('#rules-list')
	if (!state.rulesLoaded) return box.replaceChildren(h('div', { class: 'card' }, skeleton(6)))
	const { q, status } = state.rulesFilter
	const query = q.trim().toLowerCase()
	const list = state.rules.filter((r) => {
		if (status === 'enabled' && !r.enabled) return false
		if (status === 'disabled' && r.enabled) return false
		if (!query) return true
		return [r.name, r.sourceName, r.destName].some((x) => (x || '').toLowerCase().includes(query))
	})
	if (!state.rules.length) {
		return box.replaceChildren(
			h(
				'div',
				{ class: 'card' },
				emptyState({
					iconName: 'rules',
					title: 'No forwarding rules yet',
					text: 'A rule watches one group and copies its new messages into another. You can limit it to admins, keywords or message types.',
					action: h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openWizard() }, icon('plus'), 'Create your first rule')
				})
			)
		)
	}
	if (!list.length) {
		return box.replaceChildren(
			h('div', { class: 'card' }, emptyState({ iconName: 'search', title: 'No matching rules', text: 'Try a different search or status filter.', tone: 'compact' }))
		)
	}
	box.replaceChildren(...list.map(ruleRow))
}

function ruleRow(r) {
	const toggle = h('input', {
		type: 'checkbox',
		checked: r.enabled,
		'aria-label': `Rule ${r.id} enabled`,
		onchange: async (e) => {
			const on = e.target.checked
			try {
				await api(`/rules/${r.id}/enabled`, { method: 'PATCH', body: { enabled: on } })
				toast(on ? 'Rule enabled' : 'Rule disabled')
				r.enabled = on
				loadRules()
				debouncedStatus()
			} catch (err) {
				e.target.checked = !on
				toast(err.message, 'error')
			}
		}
	})
	const chips = [modeBadge(r), adminBadge(r)]
	if (r.contentFilter !== 'all') chips.push(h('span', { class: 'badge' }, icon(CONTENT[r.contentFilter].icon), CONTENT[r.contentFilter].label))
	if (r.includeKeywords.length) chips.push(h('span', { class: 'badge', title: r.includeKeywords.join(', ') }, icon('filter'), `Only: ${r.includeKeywords.slice(0, 2).join(', ')}${r.includeKeywords.length > 2 ? '…' : ''}`))
	if (r.excludeKeywords.length) chips.push(h('span', { class: 'badge', title: r.excludeKeywords.join(', ') }, icon('ban'), `Exclude ${r.excludeKeywords.length}`))
	if (r.includeOwn) chips.push(h('span', { class: 'badge' }, 'Incl. own'))

	const warnings = []
	if (r.sourceMissing) warnings.push('The source group is no longer in your group list.')
	if (r.destMissing) warnings.push('The destination group is no longer in your group list.')
	if (r.staleAdmins?.length) warnings.push(`No longer admin: ${r.staleAdmins.map((s) => s.name).join(', ')} — their messages are not forwarded.`)

	return h(
		'div',
		{ class: 'rule-row' + (r.enabled ? '' : ' off') },
		h('label', { class: 'switch', title: r.enabled ? 'Enabled — click to disable' : 'Disabled — click to enable' }, toggle, h('span')),
		h(
			'div',
			{ class: 'rule-route' },
			h('div', { class: 'rule-end' }, h('small', null, 'From'), h('b', { title: r.sourceName }, r.sourceName || r.sourceJid)),
			h('span', { class: 'rule-arrow' }, icon('arrow-right')),
			h('div', { class: 'rule-end' }, h('small', null, 'To'), h('b', { title: r.destName }, r.destName || r.destJid))
		),
		h('div', { class: 'rule-chips' }, chips),
		h(
			'div',
			{ class: 'rule-actions' },
			h('button', { class: 'icon-btn', type: 'button', title: 'View activity', 'aria-label': 'View activity for this rule', onclick: () => viewRuleActivity(r.id) }, icon('activity')),
			h('button', { class: 'icon-btn', type: 'button', title: 'Edit rule', 'aria-label': 'Edit rule', onclick: () => openWizard({ rule: r }) }, icon('edit')),
			h('button', { class: 'icon-btn danger', type: 'button', title: 'Delete rule', 'aria-label': 'Delete rule', onclick: () => deleteRule(r) }, icon('trash'))
		),
		r.name ? h('div', { class: 'rule-name' }, `#${r.id} · ${r.name}`) : null,
		warnings.length ? h('div', { class: 'rule-warn' }, icon('alert', 'icon-sm'), h('span', null, warnings.join(' '))) : null
	)
}

async function deleteRule(r) {
	const ok = await confirmDialog({ title: 'Delete this rule?', text: `"${r.sourceName}" → "${r.destName}" will stop forwarding immediately. This cannot be undone.`, ok: 'Delete rule' })
	if (!ok) return
	try {
		await api(`/rules/${r.id}`, { method: 'DELETE' })
		toast('Rule deleted')
		loadRules()
		debouncedStatus()
	} catch (err) {
		toast(err.message, 'error')
	}
}

function viewRuleActivity(id) {
	$('#log-rule').value = String(id)
	location.hash = '#/activity'
	if (state.page === 'activity') loadLogs(true)
}

$('#rules-search').addEventListener('input', debounce((e) => {
	state.rulesFilter.q = e.target.value
	renderRules()
}, 120))
segmented('#rules-status', (v) => {
	state.rulesFilter.status = v
	renderRules()
})
$('#new-rule').addEventListener('click', () => openWizard())

function segmented(sel, onChange) {
	$$(sel + ' button').forEach((b) =>
		b.addEventListener('click', () => {
			$$(sel + ' button').forEach((x) => x.classList.toggle('active', x === b))
			onChange(b.dataset.value)
		})
	)
}

/* ============================== groups ============================== */
async function loadGroups() {
	try {
		state.groups = await api('/groups')
		state.groupsLoaded = true
	} catch (err) {
		if (!state.groupsLoaded) $('#groups-list').replaceChildren(emptyState({ iconName: 'alert', title: 'Could not load groups', text: err.message, tone: 'error' }))
		return
	}
	renderGroups()
	if (wiz.open) renderWizardBody()
}

function isCommunityish(g) {
	return g.isCommunity || g.isCommunityAnnounce || !!g.linkedParent
}

function renderGroups() {
	const box = $('#groups-list')
	if (!state.groupsLoaded) return box.replaceChildren(skeleton(8))
	const { q, type } = state.groupsFilter
	const query = q.trim().toLowerCase()
	const list = state.groups.filter((g) => {
		if (type === 'groups' && isCommunityish(g)) return false
		if (type === 'communities' && !isCommunityish(g)) return false
		if (!query) return true
		return g.subject.toLowerCase().includes(query) || (g.communityName || '').toLowerCase().includes(query)
	})
	const connected = state.conn?.status === 'open'
	if (!state.groups.length) {
		box.replaceChildren(
			emptyState({
				iconName: 'groups',
				title: 'No groups loaded yet',
				text: connected ? 'Load your groups and communities from WhatsApp.' : 'Groups load automatically once WhatsApp is connected.',
				action: connected
					? h('button', { class: 'btn btn-primary', type: 'button', onclick: (e) => refreshGroups(e.currentTarget) }, icon('refresh'), 'Load groups')
					: h('a', { class: 'btn btn-primary', href: '#/connection' }, 'Connect WhatsApp')
			})
		)
	} else if (!list.length) {
		box.replaceChildren(emptyState({ iconName: 'search', title: 'No groups match', text: 'Try a different search or type filter.', tone: 'compact' }))
	} else {
		box.replaceChildren(...list.map(groupRow))
	}
	$('#groups-foot').textContent = state.groups.length
		? `${list.length} of ${plural(state.groups.length, 'group')}${state.status?.groups?.lastRefresh ? ` · refreshed ${fmtAgo(state.status.groups.lastRefresh)}` : ''}`
		: ''
}

function groupRow(g) {
	const kind = groupKind(g)
	return h(
		'div',
		{ class: 'group-row' },
		g.isCommunity ? avatar(g.subject, { iconName: 'layers', seed: g.jid }) : avatar(g.subject, { seed: g.jid }),
		h(
			'div',
			{ class: 'group-main' },
			h('div', { class: 'group-name' }, h('span', { title: g.subject }, g.subject || '(no name)'), kind, g.announce ? h('span', { class: 'badge badge-outline', title: 'Only admins can send messages' }, icon('lock'), 'Admins post') : null),
			h('div', { class: 'group-meta' }, g.communityName ? h('span', null, `in ${g.communityName}`) : null, h('span', { class: 'mono', title: g.jid }, g.jid))
		),
		h(
			'div',
			{ class: 'group-stats' },
			h('span', null, h('b', null, g.size ?? '—'), g.size === 1 ? ' member' : ' members'),
			g.isCommunity ? null : h('span', null, h('b', null, g.adminCount ?? '—'), g.adminCount === 1 ? ' admin' : ' admins')
		),
		h(
			'div',
			{ class: 'group-usage' },
			g.usedAsSource ? h('span', { class: 'badge badge-info' }, `Source ×${g.usedAsSource}`) : null,
			g.usedAsDest ? h('span', { class: 'badge badge-violet' }, `Destination ×${g.usedAsDest}`) : null
		),
		h(
			'div',
			{ class: 'group-actions' },
			h('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'View administrators', onclick: () => openAdmins(g) }, icon('shield'), 'Admins'),
			h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => openWizard({ preset: { sourceJid: g.jid } }) }, 'Use as source'),
			g.isCommunity ? null : h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => openWizard({ preset: { destJid: g.jid } }) }, 'Use as destination')
		)
	)
}

async function refreshGroups(btn) {
	await withBusy(btn, async () => {
		try {
			const r = await api('/groups/refresh', { method: 'POST' })
			toast(`Loaded ${plural(r.count, 'group')} from WhatsApp`)
			await loadGroups()
			refreshStatus()
		} catch (err) {
			toast(err.message, 'error')
		}
	})
}
$('#refresh-groups').addEventListener('click', (e) => refreshGroups(e.currentTarget))
$('#groups-search').addEventListener('input', debounce((e) => {
	state.groupsFilter.q = e.target.value
	renderGroups()
}, 120))
segmented('#groups-type', (v) => {
	state.groupsFilter.type = v
	renderGroups()
})

/* ---------- admins viewer ---------- */
let adminsViewing = null
async function openAdmins(g, force = false) {
	adminsViewing = g
	const dlg = $('#admins-modal')
	$('#admins-title').textContent = 'Administrators'
	$('#admins-sub').textContent = g.subject
	$('#admins-fetched').textContent = ''
	$('#admins-body').replaceChildren(skeleton(5))
	if (!dlg.open) dlg.showModal()
	try {
		const data = force ? await api(`/groups/${encodeURIComponent(g.jid)}/admins/refresh`, { method: 'POST' }) : await api(`/groups/${encodeURIComponent(g.jid)}/admins`)
		if (adminsViewing !== g) return
		renderAdminsViewer(data)
		if (force) {
			const stale = data.rules?.filter((r) => r.stale.length) || []
			toast(stale.length ? `Admins refreshed — ${stale.length} rule(s) have selected admins who are no longer admins` : 'Administrators refreshed', stale.length ? 'info' : 'ok')
			loadRules()
			loadGroups()
		}
	} catch (err) {
		$('#admins-body').replaceChildren(emptyState({ iconName: 'alert', title: 'Could not load administrators', text: err.message, tone: 'error compact' }))
	}
}
function renderAdminsViewer(data) {
	const body = $('#admins-body')
	if (!data.available) {
		body.replaceChildren(emptyState({ iconName: 'alert', title: 'Administrators unavailable', text: data.error, tone: 'error compact' }))
		return
	}
	$('#admins-fetched').textContent = data.fetchedAt ? `Updated ${fmtAgo(data.fetchedAt)}${data.stale ? ' (cached — WhatsApp unreachable)' : ''}` : ''
	const parts = []
	for (const r of (data.rules || []).filter((x) => x.stale.length)) {
		parts.push(h('div', { class: 'alert alert-warn' }, icon('alert'), h('div', { class: 'alert-body' }, h('b', null, `Rule #${r.ruleId}${r.name ? ` · ${r.name}` : ''}`), h('span', null, `Selected but no longer admin: ${r.stale.map((s) => s.name).join(', ')}`))))
	}
	if (!data.admins.length) {
		parts.push(emptyState({ iconName: 'shield', title: 'No administrators found', text: data.isCommunity ? 'Community admins are listed on the community\'s groups.' : 'WhatsApp did not report any admins for this group.', tone: 'compact' }))
	} else {
		parts.push(h('div', { class: 'admin-panel' }, h('div', { class: 'admin-list' }, data.admins.map((a) => adminRow(a, { readonly: true })))))
		parts.push(h('p', { class: 'muted small center' }, `${plural(data.admins.filter((a) => a.role === 'superadmin').length, 'super admin')} · ${plural(data.admins.filter((a) => a.role === 'admin').length, 'admin')}`))
	}
	body.replaceChildren(...parts)
}
$('#admins-refresh').addEventListener('click', (e) => adminsViewing && withBusy(e.currentTarget, () => openAdmins(adminsViewing, true)))

function adminRow(a, { readonly = false, selected = false, onToggle } = {}) {
	const sub = a.phone ? a.phone : 'Phone number hidden by WhatsApp'
	const box = readonly ? null : h('input', { type: 'checkbox', class: 'check', checked: selected, 'aria-label': `Select ${a.label}`, onclick: (e) => e.stopPropagation(), onchange: (e) => onToggle(e.target.checked) })
	return h(
		readonly ? 'div' : 'label',
		{ class: 'admin-row' + (readonly ? ' readonly' : '') + (selected ? ' selected' : '') },
		box,
		avatar(a.label, { size: 'avatar-sm', seed: a.id }),
		h('div', { class: 'admin-main' }, h('span', { class: 'admin-name', title: a.label }, a.label), a.name ? h('span', { class: 'admin-sub' }, sub) : h('span', { class: 'admin-sub' }, a.phone ? 'No display name yet' : 'Name appears after they post')),
		roleBadge(a.role)
	)
}

/* ============================== activity ============================== */
const PAGE_SIZE = 100
function logQuery(extra = {}) {
	const p = new URLSearchParams({ limit: String(PAGE_SIZE) })
	const status = $('#log-status').value
	const rule = $('#log-rule').value
	const q = $('#log-search').value.trim()
	if (status) p.set('events', status)
	if (rule) p.set('ruleId', rule)
	if (q) p.set('search', q)
	for (const [k, v] of Object.entries(extra)) p.set(k, v)
	return p
}
async function loadLogs(reset) {
	const table = $('#log-table')
	if (reset) {
		state.logs = []
		state.logsCursor = null
		if (!state.logsLoaded) table.replaceChildren(skeleton(8))
	}
	try {
		const rows = await api('/logs?' + logQuery(!reset && state.logsCursor ? { beforeId: state.logsCursor } : {}))
		state.logs = reset ? rows : state.logs.concat(rows)
		state.logsCursor = state.logs.length ? state.logs[state.logs.length - 1].id : null
		state.logsLoaded = true
		$('#logs-more').classList.toggle('hidden', rows.length < PAGE_SIZE)
		renderLogs()
	} catch (err) {
		table.replaceChildren(emptyState({ iconName: 'alert', title: 'Could not load activity', text: err.message, tone: 'error' }))
	}
}
const logHead = () =>
	h('div', { class: 'log-head' }, h('span', null, 'Time'), h('span', null, 'Status'), h('span', null, 'Route'), h('span', null, 'Sender'), h('span', null, 'Type'), h('span', null, 'Details'))

function logRow(e, isNew = false) {
	const ev = evInfo(e.event)
	const isErr = e.level === 'error'
	return h(
		'div',
		{ class: 'log-row' + (isNew ? ' new' : '') },
		h('span', { class: 'log-time' }, fmtTime(e.ts), h('small', null, fmtDate(e.ts))),
		h('span', { class: 'log-status' }, h('span', { class: `badge ${isErr ? 'badge-danger' : e.level === 'warn' && !ev.badge ? 'badge-warn' : ev.badge}` }, icon(ev.icon), ev.label)),
		h(
			'span',
			{ class: 'log-route' },
			e.sourceName ? h('b', { title: e.sourceName }, e.sourceName) : h('b', null, e.event === 'system' ? 'System' : '—'),
			e.destName ? h('span', { title: e.destName }, '→ ' + e.destName) : e.ruleId ? h('span', null, `Rule #${e.ruleId}`) : null
		),
		h('span', { class: 'log-sender truncate muted' + (e.senderName ? '' : ' is-empty'), title: e.senderName || '' }, e.senderName || '—'),
		h('span', { class: 'log-type' + (e.messageType ? '' : ' is-empty') }, e.messageType ? h('span', { class: 'badge' }, e.messageType) : h('span', { class: 'muted' }, '—')),
		h('span', { class: 'log-detail' + (isErr ? ' is-error' : '') }, e.detail || '')
	)
}
function renderLogs() {
	const table = $('#log-table')
	if (!state.logs.length) {
		const filtered = $('#log-status').value || $('#log-rule').value || $('#log-search').value.trim()
		table.replaceChildren(
			emptyState(
				filtered
					? { iconName: 'search', title: 'No matching entries', text: 'Try different filters.' }
					: { iconName: 'activity', title: 'No activity yet', text: 'Messages detected in your source groups, and what happened to them, appear here.' }
			)
		)
		return
	}
	table.replaceChildren(logHead(), ...state.logs.map((e) => logRow(e)))
}
function logMatches(e) {
	const status = $('#log-status').value
	const rule = $('#log-rule').value
	const q = $('#log-search').value.trim().toLowerCase()
	if (status && !status.split(',').includes(e.event)) return false
	if (rule && String(e.ruleId) !== rule) return false
	if (q && ![e.sourceName, e.destName, e.detail, e.senderName].some((x) => (x || '').toLowerCase().includes(q))) return false
	return true
}
function renderRuleFilterOptions() {
	const sel = $('#log-rule')
	const cur = sel.value
	sel.replaceChildren(h('option', { value: '' }, 'All rules'), ...state.rules.map((r) => h('option', { value: String(r.id) }, `#${r.id} · ${r.sourceName} → ${r.destName}`)))
	if (cur && state.rules.some((r) => String(r.id) === cur)) sel.value = cur
}
$('#log-status').addEventListener('change', () => loadLogs(true))
$('#log-rule').addEventListener('change', () => loadLogs(true))
$('#log-search').addEventListener('input', debounce(() => loadLogs(true), 250))
$('#logs-more').addEventListener('click', (e) => withBusy(e.currentTarget, () => loadLogs(false)))
$('#logs-refresh').addEventListener('click', (e) => withBusy(e.currentTarget, () => loadLogs(true)))
async function clearLogs() {
	const ok = await confirmDialog({ title: 'Clear the activity log?', text: 'All log entries are removed. Rules and duplicate protection are not affected.', ok: 'Clear log' })
	if (!ok) return
	try {
		await api('/logs', { method: 'DELETE' })
		toast('Activity log cleared')
		loadLogs(true)
		loadRecent()
	} catch (err) {
		toast(err.message, 'error')
	}
}
$('#clear-logs').addEventListener('click', clearLogs)
$('#settings-clear-logs').addEventListener('click', clearLogs)

function onLiveLog(entry) {
	// dashboard feed (only meaningful outcomes)
	if (entry.event !== 'message_detected' && entry.event !== 'forward_attempt') {
		state.recent = [entry, ...(state.recent || [])].slice(0, 10)
		renderRecent()
	}
	// activity page
	if (state.logsLoaded && logMatches(entry)) {
		state.logs.unshift(entry)
		const table = $('#log-table')
		if (!table.querySelector('.log-head')) renderLogs()
		else table.querySelector('.log-head').after(logRow(entry, true))
	}
	if (['forwarded', 'failed', 'filtered', 'skipped', 'duplicate', 'unsupported'].includes(entry.event)) debouncedStatus()
}

/* ============================== settings ============================== */
const settingsForm = $('#settings-form')
const SERVER_FIELDS = ['autoReconnect', 'markOnlineOnConnect', 'maxMessageAgeMinutes', 'forwardDelayMs', 'dedupeRetentionDays', 'logRetentionDays', 'logLevel']

async function loadSettings() {
	try {
		const { settings } = await api('/settings')
		state.settings = settings
		fillSettings(settings)
		renderConnectionPage()
	} catch (err) {
		toast(err.message, 'error')
	}
}
function fillSettings(s) {
	for (const k of SERVER_FIELDS) {
		const el = settingsForm.elements[k]
		if (!el) continue
		if (el.type === 'checkbox') el.checked = !!s[k]
		else el.value = s[k]
	}
	updateDirty()
}
function readSettings() {
	const out = {}
	for (const k of SERVER_FIELDS) {
		const el = settingsForm.elements[k]
		out[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value
	}
	return out
}
function updateDirty() {
	if (!state.settings) return
	const cur = readSettings()
	const dirty = SERVER_FIELDS.some((k) => cur[k] !== state.settings[k])
	$('#savebar').classList.toggle('dirty', dirty)
	$('#savebar-text').textContent = dirty ? 'You have unsaved changes' : 'All changes saved'
	$('#settings-save').disabled = !dirty
	$('#settings-reset').disabled = !dirty
}
settingsForm.addEventListener('input', updateDirty)
settingsForm.addEventListener('change', updateDirty)
$('#settings-reset').addEventListener('click', () => state.settings && fillSettings(state.settings))
settingsForm.addEventListener('submit', async (e) => {
	e.preventDefault()
	const invalid = $$('input[type=number]', settingsForm).find((i) => !i.checkValidity())
	if (invalid) {
		invalid.reportValidity()
		return
	}
	await withBusy($('#settings-save'), async () => {
		try {
			const { settings } = await api('/settings', { method: 'PUT', body: readSettings() })
			state.settings = settings
			fillSettings(settings)
			toast('Settings saved')
		} catch (err) {
			toast(err.message, 'error')
		}
	})
})

function renderSecurity() {
	const sec = state.status?.security
	if (!sec) return
	const rows = [
		['Dashboard login', sec.authEnabled ? 'Enabled — password set in .env' : 'Disabled — set DASHBOARD_PASSWORD in .env to require a login'],
		['Listening on', sec.localOnly ? `${sec.host} — only this computer can open the dashboard` : `${sec.host} — reachable from the network${sec.authEnabled ? '' : ' (no login! set a password)'}`],
		['WhatsApp session', 'Stored in the server\'s data folder; never sent to the browser'],
		['Request protection', 'Cross-site request protection and strict content security policy are active']
	]
	$('#security-details').replaceChildren(...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]))
}

/* ============================== rule wizard ============================== */
const STEPS = [
	{ key: 'source', label: 'Source' },
	{ key: 'dest', label: 'Destination' },
	{ key: 'admins', label: 'Admin filter' },
	{ key: 'filters', label: 'Message filters' },
	{ key: 'behavior', label: 'Forwarding' },
	{ key: 'review', label: 'Review' }
]
const wiz = { open: false, step: 0, maxReached: 0, editingId: null, d: null, admins: null, q: { source: '', dest: '', admins: '' } }

function newDraft(preset = {}) {
	return {
		name: '',
		sourceJid: '',
		destJid: '',
		adminFilter: 'all',
		selected: new Map(),
		contentFilter: 'all',
		includeKeywords: '',
		excludeKeywords: '',
		includeOwn: false,
		mode: 'copy',
		includeSourceName: false,
		senderInfo: 'none',
		enabled: true,
		...preset
	}
}

function openWizard({ rule, preset } = {}) {
	if (!state.groupsLoaded) loadGroups()
	wiz.open = true
	wiz.q = { source: '', dest: '', admins: '' }
	wiz.admins = null
	if (rule) {
		wiz.editingId = rule.id
		wiz.d = newDraft({
			name: rule.name,
			sourceJid: rule.sourceJid,
			destJid: rule.destJid,
			adminFilter: rule.adminFilter,
			selected: new Map((rule.selectedAdmins || []).map((s) => [s.id, { ...s }])),
			contentFilter: rule.contentFilter,
			includeKeywords: rule.includeKeywords.join(', '),
			excludeKeywords: rule.excludeKeywords.join(', '),
			includeOwn: rule.includeOwn,
			mode: rule.mode,
			includeSourceName: rule.includeSourceName,
			senderInfo: rule.senderInfo,
			enabled: rule.enabled
		})
		wiz.step = 0
		wiz.maxReached = STEPS.length - 1
		$('#wizard-title').textContent = `Edit rule #${rule.id}`
		$('#wizard-sub').textContent = `${rule.sourceName} → ${rule.destName}`
	} else {
		wiz.editingId = null
		wiz.d = newDraft(preset || {})
		wiz.step = preset?.sourceJid ? 1 : 0
		wiz.maxReached = wiz.step
		$('#wizard-title').textContent = 'Create forwarding rule'
		$('#wizard-sub').textContent = 'Copy new messages from one group into another'
	}
	renderWizard()
	$('#wizard').showModal()
}

function stepError(i) {
	const d = wiz.d
	switch (STEPS[i].key) {
		case 'source':
			return d.sourceJid ? null : 'Choose the group to read messages from'
		case 'dest':
			if (!d.destJid) return 'Choose the group to send messages to'
			if (d.destJid === d.sourceJid) return 'Destination must be different from the source'
			return null
		case 'admins':
			if (d.adminFilter === 'selected' && d.selected.size === 0) return 'Select at least one administrator'
			return null
		default:
			return null
	}
}

function renderWizard() {
	renderStepper()
	const last = wiz.step === STEPS.length - 1
	$('#wiz-back').classList.toggle('hidden', wiz.step === 0)
	$('#wiz-next').textContent = last ? (wiz.editingId ? 'Save changes' : 'Save rule') : 'Continue'
	$('#wizard-hint').textContent = `Step ${wiz.step + 1} of ${STEPS.length}`
	renderWizardBody()
}

/** Re-renders only the step indicator (keeps focus/scroll inside the body, e.g. while ticking admins). */
function renderStepper() {
	const stepper = $('#stepper')
	stepper.replaceChildren(
		...STEPS.map((s, i) => {
			const done = i < wiz.step || (i <= wiz.maxReached && i !== wiz.step && !stepError(i))
			return h(
				'li',
				null,
				h(
					'button',
					{
						type: 'button',
						class: `step${i === wiz.step ? ' current' : ''}${done && i !== wiz.step ? ' done' : ''}`,
						disabled: i > wiz.maxReached,
						'aria-current': i === wiz.step ? 'step' : null,
						onclick: () => goStep(i)
					},
					h('span', { class: 'step-num' }, done && i !== wiz.step ? icon('check') : String(i + 1)),
					h('span', { class: 'step-label' }, s.label)
				)
			)
		})
	)
}

function goStep(i) {
	// moving forward requires every earlier step to be valid
	for (let k = 0; k < i; k++) {
		const err = stepError(k)
		if (err) {
			wiz.step = k
			renderWizard()
			toast(err, 'error')
			return
		}
	}
	wiz.step = i
	wiz.maxReached = Math.max(wiz.maxReached, i)
	renderWizard()
}

$('#wiz-back').addEventListener('click', () => goStep(Math.max(0, wiz.step - 1)))
$('#wizard-form').addEventListener('submit', async (e) => {
	e.preventDefault()
	const err = stepError(wiz.step)
	if (err) return toast(err, 'error')
	if (wiz.step < STEPS.length - 1) return goStep(wiz.step + 1)
	await saveWizard()
})
$$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()))
$('#wizard').addEventListener('close', () => {
	wiz.open = false
})

async function saveWizard() {
	for (let k = 0; k < STEPS.length; k++) {
		const err = stepError(k)
		if (err) {
			goStep(k)
			return toast(err, 'error')
		}
	}
	const d = wiz.d
	const payload = {
		name: d.name,
		sourceJid: d.sourceJid,
		destJid: d.destJid,
		adminFilter: d.adminFilter,
		selectedAdmins: d.adminFilter === 'selected' ? [...d.selected.values()].map((s) => ({ id: s.id, ids: s.ids, name: s.name })) : [],
		contentFilter: d.contentFilter,
		includeKeywords: d.includeKeywords,
		excludeKeywords: d.excludeKeywords,
		includeOwn: d.includeOwn,
		mode: d.mode,
		includeSourceName: d.includeSourceName,
		senderInfo: d.senderInfo,
		enabled: d.enabled
	}
	await withBusy($('#wiz-next'), async () => {
		try {
			await api(wiz.editingId ? `/rules/${wiz.editingId}` : '/rules', { method: wiz.editingId ? 'PUT' : 'POST', body: payload })
			$('#wizard').close()
			toast(wiz.editingId ? 'Rule updated' : 'Rule created — forwarding is ' + (d.enabled ? 'active' : 'off'))
			loadRules()
			loadGroups()
			debouncedStatus()
		} catch (err) {
			toast(err.message, 'error')
		}
	})
}

function renderWizardBody() {
	if (!wiz.open || !wiz.d) return
	const body = $('#wizard-body')
	const key = STEPS[wiz.step].key
	const view = { source: viewSource, dest: viewDest, admins: viewAdmins, filters: viewFilters, behavior: viewBehavior, review: viewReview }[key]()
	body.replaceChildren(view)
	body.scrollTop = 0
}

/* ---- shared pieces ---- */
function routePreview() {
	const s = groupByJid(wiz.d.sourceJid)
	const t = groupByJid(wiz.d.destJid)
	return h(
		'div',
		{ class: 'route-preview' },
		h('div', { class: 'rule-end' + (s ? '' : ' empty') }, h('small', null, 'From'), h('b', null, s ? s.subject : 'Not selected')),
		h('span', { class: 'rule-arrow' }, icon('arrow-right')),
		h('div', { class: 'rule-end' + (t ? '' : ' empty') }, h('small', null, 'To'), h('b', null, t ? t.subject : 'Not selected'))
	)
}

function groupPicker({ which, exclude = [], hideCommunities = false }) {
	const field = which === 'source' ? 'sourceJid' : 'destJid'
	const list = h('div', { class: 'pick-list', role: 'listbox' })
	const fill = () => {
		const q = wiz.q[which].trim().toLowerCase()
		const groups = state.groups.filter((g) => {
			if (exclude.includes(g.jid)) return false
			if (hideCommunities && g.isCommunity) return false
			return !q || g.subject.toLowerCase().includes(q) || (g.communityName || '').toLowerCase().includes(q)
		})
		if (!state.groupsLoaded) return list.replaceChildren(skeleton(4))
		if (!state.groups.length) {
			return list.replaceChildren(
				emptyState({
					iconName: 'groups',
					title: 'No groups loaded',
					text: state.conn?.status === 'open' ? 'Load your groups from WhatsApp first.' : 'Connect WhatsApp to load your groups.',
					tone: 'compact',
					action:
						state.conn?.status === 'open'
							? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: (e) => refreshGroups(e.currentTarget) }, icon('refresh'), 'Load groups')
							: null
				})
			)
		}
		if (!groups.length) return list.replaceChildren(emptyState({ iconName: 'search', title: 'No groups match', tone: 'compact' }))
		list.replaceChildren(
			...groups.map((g) => {
				const selected = wiz.d[field] === g.jid
				const sub = [g.communityName ? `in ${g.communityName}` : null, g.size != null ? plural(g.size, 'member') : null, g.adminCount != null ? plural(g.adminCount, 'admin') : null].filter(Boolean).join(' · ')
				return h(
					'button',
					{
						type: 'button',
						class: 'pick' + (selected ? ' selected' : ''),
						role: 'option',
						'aria-selected': selected ? 'true' : 'false',
						onclick: () => {
							if (which === 'source' && wiz.d.sourceJid !== g.jid) {
								if (wiz.d.selected.size) toast('Admin selection cleared because the source group changed', 'info')
								wiz.d.selected = new Map()
								wiz.admins = null
								if (wiz.d.destJid === g.jid) wiz.d.destJid = ''
							}
							wiz.d[field] = g.jid
							renderWizard()
						}
					},
					g.isCommunity ? avatar(g.subject, { iconName: 'layers', seed: g.jid, size: 'avatar-sm' }) : avatar(g.subject, { seed: g.jid, size: 'avatar-sm' }),
					h('span', { class: 'pick-main' }, h('span', { class: 'pick-title' }, h('span', null, g.subject || g.jid), groupKind(g)), h('span', { class: 'pick-sub' }, sub || g.jid)),
					h('span', { class: 'pick-tick' }, icon('check'))
				)
			})
		)
	}
	const search = h('label', { class: 'search' }, icon('search'), h('input', { type: 'search', placeholder: 'Search groups…', value: wiz.q[which], autocomplete: 'off', oninput: (e) => { wiz.q[which] = e.target.value; fill() } }))
	search.style.maxWidth = 'none'
	fill()
	return [search, list]
}

/* ---- step 1 ---- */
function viewSource() {
	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'Which group should be monitored?'),
		h('p', { class: 'wiz-section-sub' }, 'New messages posted in this group or community group will be forwarded.'),
		groupPicker({ which: 'source' }),
		routePreview()
	)
}

/* ---- step 2 ---- */
function viewDest() {
	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'Where should messages be sent?'),
		h('p', { class: 'wiz-section-sub' }, 'You must be allowed to post in this group. Communities themselves cannot receive messages — pick one of their groups.'),
		groupPicker({ which: 'dest', exclude: [wiz.d.sourceJid], hideCommunities: true }),
		routePreview()
	)
}

/* ---- step 3 ---- */
function optionCards(map, current, onPick, cols) {
	const wrap = h(
		'div',
		{ class: 'options', role: 'radiogroup' },
		Object.entries(map).map(([value, o]) =>
			h(
				'button',
				{ type: 'button', class: 'option' + (current === value ? ' selected' : ''), role: 'radio', 'aria-checked': current === value ? 'true' : 'false', onclick: () => onPick(value) },
				h('span', { class: 'option-head' }, h('span', { class: 'option-icon' }, icon(o.icon)), o.label),
				h('p', null, o.desc)
			)
		)
	)
	if (cols) wrap.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`
	return wrap
}

function viewAdmins() {
	const d = wiz.d
	const needsList = d.adminFilter !== 'all'
	if (needsList && (!wiz.admins || wiz.admins.jid !== d.sourceJid)) loadWizardAdmins(false)
	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'Whose messages should be forwarded?'),
		h('p', { class: 'wiz-section-sub' }, 'Administrator status is verified from WhatsApp group data — never from names or message content.'),
		optionCards(ADMIN_MODES, d.adminFilter, (v) => {
			d.adminFilter = v
			renderWizard()
		}),
		needsList ? adminPanel() : null
	)
}

async function loadWizardAdmins(force) {
	const jid = wiz.d.sourceJid
	wiz.admins = { jid, status: 'loading' }
	renderAdminPanelOnly()
	try {
		const data = force ? await api(`/groups/${encodeURIComponent(jid)}/admins/refresh`, { method: 'POST' }) : await api(`/groups/${encodeURIComponent(jid)}/admins`)
		if (!wiz.open || wiz.d.sourceJid !== jid) return
		wiz.admins = data.available ? { jid, status: 'ok', list: data.admins, fetchedAt: data.fetchedAt, cached: data.stale } : { jid, status: 'error', error: data.error }
		// Fill in names for existing selections from fresh data (ids are what count).
		if (data.available) {
			for (const [id, s] of wiz.d.selected) {
				const a = data.admins.find((x) => x.ids.some((i) => (s.ids || [s.id]).includes(i)))
				if (a) wiz.d.selected.set(id, { id: s.id, ids: [...new Set([...(s.ids || [s.id]), ...a.ids])], name: a.name || s.name || null })
			}
			if (force) {
				const stale = staleSelected()
				toast(stale.length ? `${plural(stale.length, 'selected admin')} no longer admin — kept but not forwarded` : 'Administrators refreshed', stale.length ? 'info' : 'ok')
			}
		}
	} catch (err) {
		if (wiz.open && wiz.d.sourceJid === jid) wiz.admins = { jid, status: 'error', error: err.message }
	}
	renderAdminPanelOnly()
	renderWizard()
}

function renderAdminPanelOnly() {
	const old = $('#wizard-body .admin-panel')
	if (old) old.replaceWith(adminPanel())
}

function staleSelected() {
	const list = wiz.admins?.status === 'ok' ? wiz.admins.list : null
	if (!list) return []
	return [...wiz.d.selected.values()].filter((s) => !list.some((a) => a.ids.some((i) => (s.ids || [s.id]).includes(i))))
}
const isSelected = (a) => [...wiz.d.selected.values()].some((s) => (s.ids || [s.id]).some((i) => a.ids.includes(i)))
function setSelected(a, on) {
	for (const [k, s] of wiz.d.selected) if ((s.ids || [s.id]).some((i) => a.ids.includes(i))) wiz.d.selected.delete(k)
	if (on) wiz.d.selected.set(a.id, { id: a.id, ids: a.ids, name: a.name || null })
}

function adminPanel() {
	const d = wiz.d
	const A = wiz.admins
	const selectable = d.adminFilter === 'selected'
	const panel = h('div', { class: 'admin-panel' })

	const refreshBtn = h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: (e) => withBusy(e.currentTarget, () => loadWizardAdmins(true)) }, icon('refresh'), 'Refresh admins')

	if (!A || A.status === 'loading') {
		panel.append(h('div', { class: 'admin-toolbar' }, h('span', { class: 'admin-count' }, 'Loading administrators…')), skeleton(4))
		return panel
	}
	if (A.status === 'error') {
		panel.append(
			emptyState({
				iconName: 'alert',
				title: 'Could not load administrators',
				text: `${A.error} ${d.adminFilter === 'admins' ? 'You can still save — messages are only forwarded once admins can be verified.' : ''}`,
				tone: 'error compact',
				action: refreshBtn
			})
		)
		return panel
	}

	const visibleAdmins = () => {
		const q = wiz.q.admins.trim().toLowerCase()
		return A.list.filter((a) => !q || a.label.toLowerCase().includes(q) || (a.phone || '').includes(q))
	}
	const stale = staleSelected()
	const count = h('span', { class: 'admin-count' })
	const updateCount = () => {
		count.replaceChildren(...(selectable ? [h('b', null, String(d.selected.size)), ` of ${A.list.length} selected`] : [h('b', null, String(A.list.length)), ` verified ${A.list.length === 1 ? 'admin' : 'admins'}`]))
	}
	updateCount()

	const list = h('div', { class: 'admin-list' })
	const fillList = () => {
		const vis = visibleAdmins()
		const rows = vis.map((a) =>
			adminRow(a, {
				readonly: !selectable,
				selected: selectable && isSelected(a),
				onToggle: (on) => {
					setSelected(a, on)
					updateCount()
					fillList()
					renderStepperOnly()
				}
			})
		)
		if (selectable && stale.length) {
			rows.push(
				h('div', { class: 'admin-stale-title' }, icon('alert', 'icon-sm'), 'Selected but no longer admins — kept until you remove them; their messages are not forwarded'),
				...stale.map((s) =>
					adminRow(
						{ id: s.id, ids: s.ids || [s.id], name: s.name, label: s.name || s.id.split('@')[0], phone: null, role: 'stale' },
						{
							selected: d.selected.has(s.id),
							onToggle: (on) => {
								if (!on) d.selected.delete(s.id)
								else d.selected.set(s.id, s)
								updateCount()
								renderStepperOnly()
							}
						}
					)
				)
			)
		}
		if (!A.list.length) rows.unshift(emptyState({ iconName: 'shield', title: 'No administrators found', text: 'WhatsApp did not report any admins for this group.', tone: 'compact' }))
		else if (!vis.length) rows.unshift(emptyState({ iconName: 'search', title: 'No admins match your search', tone: 'compact' }))
		list.replaceChildren(...rows)
	}
	fillList()

	// Select/deselect the admins currently shown (respects the search). Deselect with no search also clears stale picks.
	const bulkSelect = (on) => {
		visibleAdmins().forEach((a) => setSelected(a, on))
		if (!on && !wiz.q.admins.trim()) d.selected.clear()
		updateCount()
		fillList()
		renderStepperOnly()
	}

	const toolbar = h(
		'div',
		{ class: 'admin-toolbar' },
		h('label', { class: 'search' }, icon('search'), h('input', { type: 'search', placeholder: 'Search admins…', value: wiz.q.admins, autocomplete: 'off', oninput: (e) => { wiz.q.admins = e.target.value; fillList() } })),
		selectable ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'Select every admin shown', onclick: () => bulkSelect(true) }, 'Select all') : null,
		selectable ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'Deselect every admin shown', onclick: () => bulkSelect(false) }, 'Deselect all') : null,
		count,
		refreshBtn
	)
	panel.append(toolbar, list)
	if (A.fetchedAt) panel.append(h('div', { class: 'admin-toolbar' }, h('span', { class: 'admin-count' }, `Admin list updated ${fmtAgo(A.fetchedAt)}${A.cached ? ' (cached — WhatsApp unreachable)' : ''}. New admins are never selected automatically.`)))
	return panel
}
const renderStepperOnly = () => renderStepper()

/* ---- step 4 ---- */
function viewFilters() {
	const d = wiz.d
	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'Which messages should be forwarded?'),
		h('p', { class: 'wiz-section-sub' }, 'Filters are applied after the admin filter. Keywords are case-insensitive and also match captions.'),
		optionCards(CONTENT, d.contentFilter, (v) => {
			d.contentFilter = v
			renderWizardBody()
		}),
		h(
			'div',
			{ class: 'grid-2' },
			h(
				'label',
				{ class: 'field' },
				h('span', { class: 'field-label' }, 'Only forward if text contains'),
				h('textarea', { class: 'input', rows: '3', placeholder: 'e.g. buy, sell, signal', oninput: (e) => (d.includeKeywords = e.target.value) }, d.includeKeywords),
				h('span', { class: 'field-help' }, 'Comma or new-line separated. Empty = no restriction.')
			),
			h(
				'label',
				{ class: 'field' },
				h('span', { class: 'field-label' }, 'Never forward if text contains'),
				h('textarea', { class: 'input', rows: '3', placeholder: 'e.g. test, ignore', oninput: (e) => (d.excludeKeywords = e.target.value) }, d.excludeKeywords),
				h('span', { class: 'field-help' }, 'Exclusions always win over the list on the left.')
			)
		),
		h(
			'div',
			{ class: 'inline-setting' },
			h('div', { class: 'setting-text' }, h('b', null, 'Include messages I send myself'), h('span', null, 'Off by default. Your own messages in the source group are skipped.')),
			h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: d.includeOwn, onchange: (e) => (d.includeOwn = e.target.checked) }), h('span'))
		)
	)
}
/* ---- step 5 ---- */
function viewBehavior() {
	const d = wiz.d
	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'How should messages be sent?'),
		h('p', { class: 'wiz-section-sub' }, 'All modes support text, images, videos, documents, audio, voice notes and stickers.'),
		optionCards(MODES, d.mode, (v) => {
			d.mode = v
			renderWizardBody()
		}),
		h('h3', { class: 'wiz-section-title' }, 'Optional header'),
		h('p', { class: 'wiz-section-sub' }, 'Added above the text or caption (or sent just before media without a caption).'),
		h(
			'div',
			{ class: 'inline-setting' },
			h('div', { class: 'setting-text' }, h('b', null, 'Show source group name'), h('span', null, 'e.g. 📢 Trading Signals')),
			h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: d.includeSourceName, onchange: (e) => (d.includeSourceName = e.target.checked) }), h('span'))
		),
		h(
			'div',
			{ class: 'inline-setting' },
			h('div', { class: 'setting-text' }, h('b', null, 'Show sender'), h('span', null, 'Off by default for privacy. Numbers only appear when WhatsApp shares them.')),
			h(
				'select',
				{ class: 'select', onchange: (e) => (d.senderInfo = e.target.value) },
				Object.entries(SENDER).map(([v, l]) => h('option', { value: v, selected: d.senderInfo === v ? true : null }, l))
			)
		)
	)
}

/* ---- step 6 ---- */
function viewReview() {
	const d = wiz.d
	const s = groupByJid(d.sourceJid)
	const t = groupByJid(d.destJid)
	const kw = (str) => (str || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean)
	const inc = kw(d.includeKeywords)
	const exc = kw(d.excludeKeywords)
	const sel = [...d.selected.values()]
	const stale = staleSelected()
	const row = (k, ...v) => [h('dt', null, k), h('dd', null, ...v)]
	const header = [d.includeSourceName ? 'Source group name' : null, d.senderInfo !== 'none' ? SENDER[d.senderInfo] : null].filter(Boolean)

	return h(
		'div',
		null,
		h('h3', { class: 'wiz-section-title' }, 'Review and save'),
		h('p', { class: 'wiz-section-sub' }, 'Click any step above to change it.'),
		h(
			'dl',
			{ class: 'review' },
			row('Source', s ? s.subject : d.sourceJid, groupKind(s)),
			row('Destination', t ? t.subject : d.destJid, groupKind(t)),
			row('Admin filter', adminBadge({ adminFilter: d.adminFilter, selectedAdmins: sel })),
			d.adminFilter === 'selected'
				? row('Selected admins', sel.map((x) => h('span', { class: 'badge' + (stale.includes(x) ? ' badge-warn' : '') }, x.name || x.id.split('@')[0])))
				: [],
			row('Message types', CONTENT[d.contentFilter].label),
			row('Include keywords', inc.length ? inc.map((k) => h('span', { class: 'badge' }, k)) : h('span', { class: 'muted' }, 'Any text')),
			row('Exclude keywords', exc.length ? exc.map((k) => h('span', { class: 'badge' }, k)) : h('span', { class: 'muted' }, 'None')),
			row('Own messages', d.includeOwn ? 'Included' : 'Skipped'),
			row('Forwarding mode', modeBadge({ mode: d.mode })),
			row('Header', header.length ? header.join(' + ') : h('span', { class: 'muted' }, 'None'))
		),
		h(
			'div',
			{ class: 'grid-2' },
			h(
				'label',
				{ class: 'field' },
				h('span', { class: 'field-label' }, 'Rule name (optional)'),
				h('input', { class: 'input', maxlength: '100', placeholder: 'e.g. Signals → private', value: d.name, oninput: (e) => (d.name = e.target.value) })
			),
			h(
				'div',
				{ class: 'field' },
				h('span', { class: 'field-label' }, 'Status'),
				h(
					'div',
					{ class: 'inline-setting' },
					h('div', { class: 'setting-text' }, h('b', null, 'Enable this rule'), h('span', null, 'Forwarding starts immediately.')),
					h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: d.enabled, onchange: (e) => (d.enabled = e.target.checked) }), h('span'))
				)
			)
		)
	)
}

/* ============================== live updates ============================== */
let es
function connectEvents() {
	es = new EventSource('/api/events')
	es.addEventListener('state', (e) => {
		const prev = state.conn?.status
		state.conn = JSON.parse(e.data)
		if (state.status) state.status.connection = state.conn
		renderSidebarStatus()
		renderConnectionPage()
		if (prev !== state.conn.status) {
			debouncedStatus()
			if (state.conn.status === 'open') setTimeout(loadGroups, 1500)
		}
	})
	es.addEventListener('log', (e) => onLiveLog(JSON.parse(e.data)))
	es.addEventListener('groups', debounce(loadGroups, 600))
	es.addEventListener('rules', debounce(loadRules, 300))
	es.addEventListener('status', debouncedStatus)
	es.onerror = () => renderOffline()
	es.onopen = () => refreshStatus()
}

/* ============================== boot ============================== */
;(function boot() {
	applyTheme(store.get('wat.theme', 'light'))
	$('#compact-sidebar').checked = document.documentElement.classList.contains('sidebar-collapsed')
	renderKpis()
	renderDashRules()
	renderRules()
	route()
	Promise.all([refreshStatus(), loadRules(), loadGroups(), loadRecent(), loadSettings()]).finally(connectEvents)
	setInterval(refreshStatus, 30_000)
	setInterval(() => state.page === 'dashboard' && renderRecent(), 30_000)
})()
