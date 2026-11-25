// Applies the saved theme before first paint (external file because the CSP forbids inline scripts).
;(function () {
	var pref = 'light'
	try {
		pref = localStorage.getItem('wat.theme') || 'light'
	} catch (e) {}
	var dark = pref === 'dark' || (pref === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
	document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
	try {
		if (localStorage.getItem('wat.sidebar') === 'collapsed') document.documentElement.classList.add('sidebar-collapsed')
	} catch (e) {}
})()
