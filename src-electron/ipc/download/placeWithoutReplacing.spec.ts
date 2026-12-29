/* eslint-disable @typescript-eslint/naming-convention -- File names are used as property names */
import * as realFs from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { placeWithoutReplacing } from './placeWithoutReplacing.js'

// Everything runs on the real file system. This only makes one folder act as if it were on another drive, makes all of them act as if
// they didn't support an operation, and lets a test do something in the instant before the system call that puts the chart in the library.
const disk = vi.hoisted(() => ({
	otherDrive: null as string | null,
	beforeMove: null as (() => void) | null,
	hasExclusiveRename: true,
	hasHardLinks: true,
}))
vi.mock('koffi', async importOriginal => {
	const { default: koffi } = await importOriginal<{ default: typeof import('koffi') }>()
	const { errno } = (await import('os')).constants
	let windowsError: number | null = null
	const fail = (error: { windows: number; other: number }) => {
		if (process.platform === 'win32') {
			windowsError = error.windows
			return 0
		}
		koffi.errno(error.other)
		return -1
	}
	const load = (path: string) => {
		const library = koffi.load(path)
		return {
			func: (definition: string) => {
				const call = library.func(definition)
				if (definition.includes('GetLastError')) { return () => windowsError ?? call() }
				return (...args: unknown[]) => {
					windowsError = null
					const source = args.find(arg => typeof arg === 'string')
					if (disk.otherDrive && source?.includes(disk.otherDrive)) { return fail({ windows: 17, other: errno.EXDEV }) }
					if (!disk.hasExclusiveRename) {
						return fail({ windows: 50, other: process.platform === 'linux' ? errno.EINVAL : errno.ENOTSUP })
					}
					disk.beforeMove?.()
					return call(...args)
				}
			},
		}
	}
	return { default: { ...koffi, load } }
})
vi.mock('fs', async importOriginal => {
	const fs = await importOriginal<typeof import('fs')>()
	const linkSync: typeof fs.linkSync = (from, to) => {
		if (!disk.hasHardLinks) { throw Object.assign(new Error('ENOTSUP: operation not supported'), { code: 'ENOTSUP' }) }
		disk.beforeMove?.()
		fs.linkSync(from, to)
	}
	return { ...fs, linkSync }
})
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = realFs

const neverCanceled = () => false

let root: string
let source: string
let artistFolder: string
let destination: string

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'bridge-place-'))
	source = join(root, 'temp', 'download')
	artistFolder = join(root, 'library', 'Artist')
	destination = join(artistFolder, 'Song')
	mkdirSync(join(root, 'temp'))
	mkdirSync(artistFolder, { recursive: true })
	disk.otherDrive = null
	disk.beforeMove = null
	disk.hasExclusiveRename = true
	disk.hasHardLinks = true
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

const folderChart = { 'notes.chart': 'notes', 'song.ini': 'ini', 'song.opus': 'audio' }
const sngChart = 'sng'

describe.each([
	{ format: 'chart folder', chart: folderChart, drive: 'the same drive' },
	{ format: 'chart folder', chart: folderChart, drive: 'another drive' },
	{ format: '.sng file', chart: sngChart, drive: 'the same drive' },
	{ format: '.sng file', chart: sngChart, drive: 'another drive' },
])('Placing a $format from $drive', ({ chart, drive }) => {
	beforeEach(() => {
		write(source, chart)
		disk.otherDrive = drive === 'another drive' ? join(root, 'temp') : null
	})

	it('puts the complete chart at the destination, and nothing else in the library', async () => {
		await placeWithoutReplacing(source, destination, neverCanceled)

		expect(read(artistFolder)).toEqual({ Song: chart })
	})

	it.each<{ occupant: string; contents: Tree }>([
		{ occupant: 'an empty folder', contents: {} },
		{ occupant: 'a folder with unrelated files', contents: { 'my notes.txt': 'mine' } },
		{ occupant: 'a folder with the same file names', contents: { 'notes.chart': 'my edits' } },
		{ occupant: 'a file', contents: 'mine' },
	])('leaves $occupant at the destination as it is', async ({ contents }) => {
		write(destination, contents)

		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toMatchObject({ code: 'EEXIST' })

		expect(read(artistFolder)).toEqual({ Song: contents })
		expect(read(source)).toEqual(chart)
	})

	it.each<{ occupant: string; contents: Tree }>([
		{ occupant: 'an empty folder', contents: {} },
		{ occupant: 'a folder with files', contents: { 'my notes.txt': 'mine' } },
		{ occupant: 'a file', contents: 'mine' },
	])('leaves $occupant that appears at any point during placement as it is', async ({ contents }) => {
		await atEachCheckpoint(chart, async ({ onCheckpoint }) => {
			await expect(placeWithoutReplacing(source, destination, onCheckpoint(() => { write(destination, contents); return false })))
				.rejects.toMatchObject({ code: 'EEXIST' })

			expect(read(artistFolder)).toEqual({ Song: contents })
			expect(read(source)).toEqual(chart)
		})
	})

	it('adds nothing to the library when canceled at any point during placement', async () => {
		await atEachCheckpoint(chart, async ({ onCheckpoint }) => {
			await expect(placeWithoutReplacing(source, destination, onCheckpoint(() => true))).rejects.toThrow('Canceled')

			expect(read(artistFolder)).toEqual({})
			expect(read(source)).toEqual(chart)
		})
	})

	it.each<{ occupant: string; contents: Tree }>([
		{ occupant: 'an empty folder', contents: {} },
		{ occupant: 'a folder with files', contents: { 'my notes.txt': 'mine' } },
		{ occupant: 'a file', contents: 'mine' },
	])('leaves $occupant that appears in the last instant as it is', async ({ contents }) => {
		disk.beforeMove = () => write(destination, contents)

		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toMatchObject({ code: 'EEXIST' })

		expect(read(artistFolder)).toEqual({ Song: contents })
		expect(read(source)).toEqual(chart)
	})

	it.each<{ target: string; targetContents: Tree | null }>([
		{ target: 'an empty folder', targetContents: {} },
		{ target: 'a folder with files', targetContents: { 'my notes.txt': 'mine' } },
		{ target: 'nothing', targetContents: null },
	])('leaves a link to $target that appears in the last instant as it is', async ({ targetContents }) => {
		const target = join(root, 'elsewhere')
		if (targetContents) { write(target, targetContents) }
		disk.beforeMove = () => realFs.symlinkSync(target, destination, 'junction')

		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toMatchObject({ code: 'EEXIST' })

		expect(readdirSync(artistFolder)).toEqual(['Song'])
		expect(realFs.lstatSync(destination).isSymbolicLink()).toBe(true)
		expect(realFs.existsSync(target) ? read(target) : null).toEqual(targetContents)
		expect(read(source)).toEqual(chart)
	})

	it('leaves what is in a folder that takes the place of the parent folder in the last instant as it is', async () => {
		disk.beforeMove = () => {
			renameSync(artistFolder, join(root, 'library', 'Renamed'))
			write(artistFolder, { Song: {} })
		}

		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toThrow()

		expect(read(artistFolder)).toEqual({ Song: {} })
		expect(read(source)).toEqual(chart)
	})
})

describe.each([
	{ drive: 'the same drive' },
	{ drive: 'another drive' },
])('On a file system that can replace what is there when it renames, from $drive', ({ drive }) => {
	beforeEach(() => {
		disk.hasExclusiveRename = false
		disk.otherDrive = drive === 'another drive' ? join(root, 'temp') : null
	})

	it('places a .sng file with nothing else in the library, unless a file appears in the last instant', async () => {
		write(source, sngChart)
		disk.beforeMove = () => write(destination, 'mine')
		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toMatchObject({ code: 'EEXIST' })
		expect(read(artistFolder)).toEqual({ Song: 'mine' })
		expect(read(source)).toEqual(sngChart)

		rmSync(destination)
		disk.beforeMove = null
		await placeWithoutReplacing(source, destination, neverCanceled)
		expect(read(artistFolder)).toEqual({ Song: sngChart })
	})

	it.each<{ format: string; chart: Tree }>([
		{ format: 'chart folder', chart: folderChart },
		{ format: '.sng file if there are no hard links either', chart: sngChart },
	])('refuses to place a $format', async ({ chart }) => {
		disk.hasHardLinks = false
		write(source, chart)

		await expect(placeWithoutReplacing(source, destination, neverCanceled)).rejects.toMatchObject({ code: 'ENOTSUP' })

		expect(read(artistFolder)).toEqual({})
		expect(read(source)).toEqual(chart)
	})
})

it('waits for a program that has a file of the chart open', async () => {
	write(source, folderChart)
	const openFile = realFs.openSync(join(source, 'song.opus'), 'r')
	let attempts = 0
	try {
		await placeWithoutReplacing(source, destination, () => {
			if (++attempts === 2) { realFs.closeSync(openFile) }
			return false
		})
	} finally {
		if (attempts < 2) { realFs.closeSync(openFile) }
	}

	expect(attempts).toBe(process.platform === 'win32' ? 2 : 1) // Only Windows refuses to move it while it's open
	expect(read(artistFolder)).toEqual({ Song: folderChart })
})

describe('Canceling while files are copied from another drive', () => {
	beforeEach(() => {
		write(source, folderChart)
		disk.otherDrive = join(root, 'temp')
	})

	/** Cancels once `notes.chart` and `song.ini` are copied, after calling `interfere` with the folder they are in. */
	const cancelAfter = async (interfere: (copiesFolder: string) => void) => {
		await expect(placeWithoutReplacing(source, destination, () => {
			const secondCopy = filePaths(artistFolder).find(path => basename(path) === 'song.ini')
			if (!secondCopy) { return false }
			interfere(dirname(secondCopy))
			return true
		})).rejects.toThrow('Canceled')
	}

	/** The files anywhere in the artist folder, because the folder that they are copied to has a random name. */
	const remainingFiles = () => Object.fromEntries(filePaths(artistFolder).map(path => [basename(path), readFileSync(path, 'utf8')]))

	it('keeps a copied file that someone edited, and deletes the others', async () => {
		await cancelAfter(folder => writeFileSync(join(folder, 'notes.chart'), 'my edits'))

		expect(remainingFiles()).toEqual({ 'notes.chart': 'my edits' })
	})

	it('keeps a file that replaced a copied file, even with the same size and time', async () => {
		await cancelAfter(folder => {
			const path = join(folder, 'notes.chart')
			const { atime, mtime } = realFs.statSync(path)
			renameSync(path, join(root, 'moved away'))
			writeFileSync(path, 'NOTES')
			realFs.utimesSync(path, atime, mtime)
		})

		expect(remainingFiles()).toEqual({ 'notes.chart': 'NOTES' })
	})

	it('keeps a file that someone added, and deletes the copies', async () => {
		await cancelAfter(folder => writeFileSync(join(folder, 'my notes.txt'), 'mine'))

		expect(remainingFiles()).toEqual({ 'my notes.txt': 'mine' })
	})

	it('keeps the files of a folder that took the place of the parent folder', async () => {
		await cancelAfter(() => {
			renameSync(artistFolder, join(root, 'library', 'Renamed'))
			realFs.cpSync(join(root, 'library', 'Renamed'), artistFolder, { recursive: true })
		})

		expect(remainingFiles()).toEqual({ 'notes.chart': 'notes', 'song.ini': 'ini' })
	})
})

/**
 * Runs `attempt` once for each time that a placement checks if it was canceled, with an `onCheckpoint` that creates an `isCanceled`
 * which calls `action` at that check.
 */
async function atEachCheckpoint(
	chart: Tree,
	attempt: (options: { onCheckpoint: (action: () => boolean) => () => boolean }) => Promise<void>,
) {
	let checkpointCount = 0
	await placeWithoutReplacing(source, destination, () => { checkpointCount++; return false })
	expect(checkpointCount).toBeGreaterThan(0)

	for (let checkpoint = 1; checkpoint <= checkpointCount; checkpoint++) {
		rmSync(destination, { recursive: true, force: true })
		rmSync(source, { recursive: true, force: true })
		write(source, chart)
		let checks = 0
		await attempt({ onCheckpoint: action => () => ++checks === checkpoint ? action() : false })
	}
}

/** The contents of a file, or the entries of a folder. */
type Tree = string | { [name: string]: Tree }

function write(path: string, tree: Tree) {
	if (typeof tree === 'string') {
		writeFileSync(path, tree)
		return
	}
	mkdirSync(path)
	for (const [name, contents] of Object.entries(tree)) {
		write(join(path, name), contents)
	}
}

function filePaths(folder: string) {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile())
		.map(entry => join(entry.parentPath, entry.name))
}

function read(path: string): Tree {
	if (!realFs.lstatSync(path).isDirectory()) { return readFileSync(path, 'utf8') }
	return Object.fromEntries(readdirSync(path).map(name => [name, read(join(path, name))]))
}
