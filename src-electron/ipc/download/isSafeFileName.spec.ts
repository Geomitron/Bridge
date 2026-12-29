import { describe, expect, it } from 'vitest'

import { isSafeFileName } from './isSafeFileName.js'

describe('isSafeFileName', () => {
	it.each([
		'notes.chart', 'notes.mid', 'song.ini', 'song.opus', 'drums_1.ogg', 'album.jpg', 'video.mp4',
		'Read Me (v1.2).txt', '.hidden', 'no extension', '~$temp', 'wait...what.png',
		'背景.png', 'Café – été.txt', 'mojibake\u0089.txt', '🎸.png',
		'console.txt', 'auxiliary.ogg', 'com10.txt', 'com.txt', 'my nul.txt',
	])('accepts %j', name => {
		expect(isSafeFileName(name)).toBe(true)
	})

	it.each([
		'', '.', '..', '...', ' ',
		'../notes.chart', '..\\notes.chart', 'folder/notes.chart', 'folder\\notes.chart', '/notes.chart', '\\notes.chart',
		'C:\\notes.chart', 'C:notes.chart', '\\\\server\\share\\notes.chart', 'notes.chart:stream', 'notes.chart::$DATA',
		'nul\0name', 'line\nbreak', 'delete\x7f', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b',
		'notes.chart.', 'notes.chart ',
		'CON', 'con.txt', 'Prn', 'aux.ogg', 'nul', 'NUL.tar.gz', 'nul .txt', 'COM0', 'com1.txt', 'LPT9', 'com¹', 'CONIN$', 'conout$',
	])('refuses %j', name => {
		expect(isSafeFileName(name)).toBe(false)
	})
})
