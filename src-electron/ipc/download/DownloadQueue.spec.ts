/* eslint-disable @typescript-eslint/naming-convention -- File names are used as property names */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import http from 'http'
import https from 'https'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DownloadProgress } from '../../../src-shared/interfaces/download.interface.js'
import { defaultSettings } from '../../../src-shared/Settings.js'
import type { setSettings as SetSettings } from '../SettingsHandler.ipc.js'
import type { DownloadQueue } from './DownloadQueue.js'

const app = vi.hoisted(() => ({ userData: '', onUpdate: null as ((update: DownloadProgress) => void) | null }))
vi.mock('electron', () => ({ app: { getPath: () => app.userData } }))
let library: string

// Lets a test act in the instant before the chart is placed, hold back the deletion of temporary files, and make the library's file system
// act as if it couldn't guarantee that a rename replaces nothing
const files = vi.hoisted(() => ({ beforePlacing: null as (() => void) | null, deletion: Promise.resolve(), hasExclusiveRename: true }))
vi.mock('fs-extra', async importOriginal => {
	const fsExtra = await importOriginal<typeof import('fs-extra')>()
	return {
		...fsExtra,
		ensureDir: async (path: string) => {
			await fsExtra.ensureDir(path)
			if (files.beforePlacing && path === library) { files.beforePlacing() }
		},
		remove: async (path: string) => {
			await files.deletion
			await fsExtra.remove(path)
		},
	}
})
vi.mock('koffi', async importOriginal => {
	const { default: koffi } = await importOriginal<{ default: typeof import('koffi') }>()
	const { errno } = (await import('os')).constants
	const load = (path: string) => {
		const library = koffi.load(path)
		return {
			func: (definition: string) => {
				const call = library.func(definition)
				return (...args: unknown[]) => {
					if (files.hasExclusiveRename) { return call(...args) }
					if (process.platform === 'win32') { return definition.includes('GetLastError') ? 50 : 0 }
					koffi.errno(process.platform === 'linux' ? errno.EINVAL : errno.ENOTSUP)
					return -1
				}
			},
		}
	}
	return { default: { ...koffi, load } }
})
// The main module starts the app; only its channel to the window matters here
vi.mock('../../main.js', () => ({ emitIpcEvent: (_event: string, update: DownloadProgress) => app.onUpdate?.(update) }))

const chart = { name: 'Song', artist: 'Artist', album: 'Album', genre: 'Rock', year: '2020', charter: 'Charter', albumTrack: '1' }
const otherChart = { ...chart, name: 'Other' }
const alreadyExists = 'This chart already exists in your library folder'

const notes = '[Song]\n{\n}\n'
const audio = 'audio'.repeat(1000)
const chartSng = createSng({ name: 'Song' }, { 'notes.chart': notes, 'song.opus': audio })

let server: http.Server
let respond: (response: http.ServerResponse) => void
let requestCount: number

let updates: DownloadProgress[]
let queue: DownloadQueue
let setSettings: typeof SetSettings

const uncaughtErrors: unknown[] = []
const onUncaughtError = (err: unknown) => { uncaughtErrors.push(err) }

beforeAll(async () => {
	server = http.createServer((_request, response) => { requestCount++; respond(response) })
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	vi.spyOn(https, 'get').mockImplementation(((url: string, { signal }: https.RequestOptions) =>
		http.get(`http://127.0.0.1:${port}${new URL(url).pathname}`, { signal })) as typeof https.get)
	process.on('uncaughtException', onUncaughtError)
})

afterAll(() => {
	process.off('uncaughtException', onUncaughtError)
	server.close()
})

beforeEach(async () => {
	// Each test gets its own data folder, which the modules read when they load
	app.userData = mkdtempSync(join(tmpdir(), 'bridge-user-data-'))
	vi.resetModules()
	setSettings = (await import('../SettingsHandler.ipc.js')).setSettings
	const downloads = await import('./DownloadQueue.js')
	library = mkdtempSync(join(tmpdir(), 'bridge-library-'))
	updates = []
	app.onUpdate = update => { updates.push(update) }
	requestCount = 0
	respond = sendChart
	files.beforePlacing = null
	files.deletion = Promise.resolve()
	files.hasExclusiveRename = true
	queue = new downloads.DownloadQueue()
	uncaughtErrors.length = 0
})

afterEach(() => {
	for (const md5 of ['a', 'b']) { queue.remove(md5) } // So that a failed test's download doesn't continue into the next test
	server.closeAllConnections()
	rmSync(library, { recursive: true, force: true })
	rmSync(app.userData, { recursive: true, force: true })
	expect(uncaughtErrors).toEqual([])
})

interface FormatCase {
	format: string
	isSng: boolean
	chartName: string
	otherChartName: string
	occupied: Record<string, string>
	downloaded: Record<string, string>
}

describe.each<FormatCase>([
	{
		format: 'chart folder',
		isSng: false,
		chartName: 'Artist - Song (Charter)',
		otherChartName: 'Artist - Other (Charter)',
		occupied: { 'Artist - Song (Charter)/notes.chart': 'my edits', 'Artist - Song (Charter)/my notes.txt': 'mine' },
		downloaded: {
			'Artist - Song (Charter)/notes.chart': notes,
			'Artist - Song (Charter)/song.ini': '[song]\nname = Song\n',
			'Artist - Song (Charter)/song.opus': audio,
		},
	},
	{
		format: '.sng file',
		isSng: true,
		chartName: 'Artist - Song (Charter).sng',
		otherChartName: 'Artist - Other (Charter).sng',
		occupied: { 'Artist - Song (Charter).sng': 'my edits' },
		downloaded: { 'Artist - Song (Charter).sng': chartSng.toString('latin1') },
	},
])('Downloading a $format', ({ isSng, chartName, otherChartName, occupied, downloaded }) => {
	beforeEach(async () => {
		await setSettings({ ...defaultSettings, isSng, libraryFolders: [{ path: library, isDefault: true }] })
	})

	it('puts the chart in the library and leaves no temporary files', async () => {
		queue.add('a', false, chart)

		expect(await update('done')).toMatchObject({ header: 'Download complete', body: join(library, chartName) })
		expect(readFiles(library)).toEqual(downloaded)
		expect(temporaryFiles()).toEqual([])
	})

	it('puts the chart in the library when a failed download is retried', async () => {
		respond = sendNotFound
		queue.add('a', false, chart)
		await update('error')

		respond = sendChart
		retry('a')

		await update('done')
		expect(readFiles(library)).toEqual(downloaded)
	})

	it('downloads the whole chart again when a download that lost its connection is retried', async () => {
		respond = response => {
			const sendMore = sendHalfOfChart(response)
			let downloadingCount = 0
			app.onUpdate = update => {
				updates.push(update)
				if (update.header.startsWith('Downloading')) {
					downloadingCount++
					sendMore()
					if (downloadingCount === 2) { response.destroy() }
				}
			}
		}
		queue.add('a', false, chart)
		expect(await update('error', 'done')).toMatchObject({ type: 'error' })
		expect(readdirSync(library)).toEqual([])

		respond = sendChart
		retry('a')

		await update('done', 'error')
		expect(readFiles(library)).toEqual(downloaded)
		expect(temporaryFiles()).toEqual([])
	})

	it('stops a retry when the destination became occupied after the download failed', async () => {
		respond = sendNotFound
		queue.add('a', false, chart)
		await update('error')

		writeFiles(library, occupied)
		respond = sendChart
		retry('a')

		expect(await update('error', 'done')).toMatchObject({ header: alreadyExists, body: join(library, chartName), isPath: true })
		expect(readFiles(library)).toEqual(occupied)
		expect(requestCount).toBe(1)
	})

	it('stops when the destination becomes occupied during the download, and can be retried once it is free', async () => {
		respond = response => {
			writeFiles(library, occupied)
			sendChart(response)
		}
		queue.add('a', false, chart)

		expect(await update('error', 'done')).toMatchObject({ header: alreadyExists, body: join(library, chartName), isPath: true })
		expect(readFiles(library)).toEqual(occupied)

		rmSync(join(library, chartName), { recursive: true })
		retry('a')

		await update('done')
		expect(readFiles(library)).toEqual(downloaded)
		expect(temporaryFiles()).toEqual([])
	})

	it('deletes the temporary files when a stopped download is canceled', async () => {
		respond = response => {
			writeFiles(library, occupied)
			sendChart(response)
		}
		queue.add('a', false, chart)
		await update('error')

		queue.remove('a')

		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
		expect(readFiles(library)).toEqual(occupied)
	})

	it.each([
		{ moment: 'as it starts', cancelAt: 1, isStalled: false },
		{ moment: 'partway through', cancelAt: 2, isStalled: false },
		{ moment: 'while no data arrives', cancelAt: 1, isStalled: true },
	])('stops a download that is canceled $moment, and can download the chart again', async ({ cancelAt, isStalled }) => {
		let sendMore = () => { /** Replaced below */ }
		let isConnectionClosed = false
		respond = response => {
			response.on('close', () => { isConnectionClosed = true })
			sendMore = sendHalfOfChart(response)
		}
		let downloadingCount = 0
		app.onUpdate = update => {
			updates.push(update)
			if (update.header.startsWith('Downloading') && !isConnectionClosed) {
				downloadingCount++
				if (downloadingCount === cancelAt) { queue.remove('a') }
				if (!isStalled) { sendMore() }
			}
		}
		queue.add('a', false, chart)

		await vi.waitFor(() => expect(isConnectionClosed).toBe(true))
		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
		expect(updates.at(-1)).toMatchObject({ md5: 'a', type: 'cancel' })
		expect(readdirSync(library)).toEqual([])

		respond = sendChart
		queue.add('a', false, chart)

		expect(await update('done', 'error')).toMatchObject({ type: 'done' })
		expect(readFiles(library)).toEqual(downloaded)
		expect(temporaryFiles()).toEqual([])
	})

	it('adds nothing to the library when canceled while the chart is moved there', async () => {
		app.onUpdate = update => {
			updates.push(update)
			if (update.md5 === 'a' && update.header === 'Moving chart to library folder...') {
				queue.remove('a')
				queue.add('b', false, otherChart)
			}
		}
		queue.add('a', false, chart)

		expect(await update('done')).toMatchObject({ md5: 'b' })
		expect(readdirSync(library)).toEqual([otherChartName])
		expect(updates.filter(update => update.md5 === 'a').at(-1)?.type).toBe('cancel')
	})

	it('adds nothing to the library when canceled just before the chart is placed, before its temporary files are deleted', async () => {
		let deleteFiles = () => { /** Replaced below */ }
		files.deletion = new Promise(resolve => { deleteFiles = resolve })
		files.beforePlacing = () => {
			files.beforePlacing = null
			queue.remove('a')
			queue.add('b', false, otherChart)
		}
		queue.add('a', false, chart)

		// The second chart reaches this step after the first one would have been placed
		await vi.waitFor(() => expect(readdirSync(library)).toContain(otherChartName), { timeout: 4000, interval: 5 })
		deleteFiles()

		expect(await update('done')).toMatchObject({ md5: 'b' })
		expect(readdirSync(library)).toEqual([otherChartName])
		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
	})
})

it('keeps a chart folder that the library cannot safely take, and puts it in another library on a retry', async () => {
	const otherLibrary = join(library, 'other')
	mkdirSync(otherLibrary)
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: library, isDefault: true }] })
	files.hasExclusiveRename = false
	queue.add('a', false, chart)
	expect(await update('error', 'done')).toMatchObject({ type: 'error', header: 'Failed to move chart to library folder' })

	retry('a')
	expect(await update('error', 'done')).toMatchObject({ type: 'error' })
	expect(readdirSync(library)).toEqual(['other'])

	files.hasExclusiveRename = true
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: otherLibrary, isDefault: true }] })
	retry('a')

	expect(await update('error', 'done')).toMatchObject({ type: 'done', body: join(otherLibrary, 'Artist - Song (Charter)') })
	expect(readdirSync(join(otherLibrary, 'Artist - Song (Charter)')).sort()).toEqual(['notes.chart', 'song.ini', 'song.opus'])
	expect(requestCount).toBe(1)
})

/** Retries the download, and forgets the updates from before the retry. */
function retry(md5: string) {
	updates = []
	queue.retry(md5)
}

/** Waits for an update of one of `types`. */
function update(...types: DownloadProgress['type'][]) {
	return vi.waitFor(() => {
		const update = updates.find(update => types.includes(update.type))
		if (!update) {
			throw new Error(`No update of type ${types.join(' or ')} in ${JSON.stringify(updates.at(-1))}`)
		}
		return update
	}, { timeout: 4000, interval: 5 })
}

function sendChart(response: http.ServerResponse) {
	response.writeHead(200, { 'content-length': chartSng.length }).end(chartSng)
}

/** Sends half of the chart. The function it returns sends more in small chunks, but never the last byte. */
function sendHalfOfChart(response: http.ServerResponse) {
	const half = chartSng.length / 2
	response.writeHead(200, { 'content-length': chartSng.length }).write(chartSng.subarray(0, half))
	let sentLength = half
	return async () => {
		while (sentLength < chartSng.length - 1 && !response.destroyed) {
			const chunk = chartSng.subarray(sentLength, Math.min(sentLength + 200, chartSng.length - 1))
			sentLength += chunk.length
			response.write(chunk)
			await new Promise(resolve => setImmediate(resolve))
		}
	}
}

function sendNotFound(response: http.ServerResponse) {
	response.writeHead(404).end()
}

function temporaryFiles() {
	return readdirSync(join(app.userData, 'bridge_data', 'temp'))
}

function writeFiles(folder: string, files: Record<string, string>) {
	for (const [name, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(folder, name)), { recursive: true })
		writeFileSync(join(folder, name), contents)
	}
}

function readFiles(folder: string) {
	const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
	return Object.fromEntries(files.map(file => {
		const path = join(file.parentPath, file.name)
		return [path.slice(folder.length + 1).replaceAll('\\', '/'), readFileSync(path, 'latin1')]
	}))
}

function createSng(metadata: Record<string, string>, files: Record<string, string>) {
	const int32 = (value: number) => { const buffer = Buffer.alloc(4); buffer.writeInt32LE(value); return buffer }
	const uint64 = (value: number) => { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); return buffer }
	const text = (value: string) => Buffer.concat([int32(Buffer.byteLength(value)), Buffer.from(value)])
	const section = (count: number, body: Buffer) => Buffer.concat([uint64(body.length + 8), uint64(count), body])

	const metadataEntries = Object.entries(metadata)
	const metadataSection = section(metadataEntries.length, Buffer.concat(metadataEntries.flat().map(text)))

	const fileEntries = Object.entries(files)
	const fileIndexLength = fileEntries.reduce((length, [name]) => length + 1 + Buffer.byteLength(name) + 16, 0)
	let contentsIndex = 6 + 4 + 16 + metadataSection.length + 16 + fileIndexLength + 8
	const fileIndex = fileEntries.map(([name, contents]) => {
		const entry = Buffer.concat([Buffer.from([Buffer.byteLength(name)]), Buffer.from(name), uint64(contents.length), uint64(contentsIndex)])
		contentsIndex += contents.length
		return entry
	})
	// With an XOR mask of zeros, each byte is masked by its position alone
	const fileData = Buffer.concat(fileEntries.map(([, contents]) => Buffer.from(contents).map((byte, i) => byte ^ (i % 256))))

	return Buffer.concat([
		Buffer.from('SNGPKG'), int32(1), Buffer.alloc(16),
		metadataSection,
		section(fileEntries.length, Buffer.concat(fileIndex)),
		uint64(fileData.length), fileData,
	])
}
