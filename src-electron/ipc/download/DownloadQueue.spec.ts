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

// Lets a test act in the instant before the chart is placed, delay or fail the writing, closing, and deletion of temporary files, and make
// the library act as if it were on another drive, or on one that can't guarantee that a rename replaces nothing or can't create hard links
const files = vi.hoisted(() => ({
	beforePlacing: null as (() => void) | null,
	beforeWriting: null as ((path: string) => Promise<void>) | null,
	beforeClosing: null as ((path: string) => Promise<void>) | null,
	deletion: Promise.resolve(),
	isOtherDrive: false,
	hasExclusiveRename: true,
	linkErrorCode: null as string | null,
}))
vi.mock('fs', async importOriginal => {
	const fs = await importOriginal<typeof import('fs')>()
	const createWriteStream = (path: string, options: object) => fs.createWriteStream(path, {
		...options,
		fs: {
			open: fs.open,
			write: async (fd: number, data: Buffer, offset: number, length: number, position: number, callback: (err: Error | null) => void) => {
				try {
					await files.beforeWriting?.(path)
				} catch (err) {
					return callback(err)
				}
				fs.write(fd, data, offset, length, position, callback)
			},
			close: async (fd: number, callback: (err?: Error | null) => void) => {
				const error = await files.beforeClosing?.(path).catch((err: Error) => err)
				fs.close(fd, err => callback(error ?? err))
			},
		},
	})
	const linkSync: typeof fs.linkSync = (from, to) => {
		const code = files.linkErrorCode
		if (code) { throw Object.assign(new Error(`${code}: link`), { code, syscall: 'link' }) }
		fs.linkSync(from, to)
	}
	return { ...fs, createWriteStream, linkSync }
})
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
	let windowsError: number | null = null
	const load = (path: string) => {
		const library = koffi.load(path)
		return {
			func: (definition: string) => {
				const call = library.func(definition)
				return (...args: unknown[]) => {
					const isFromOtherDrive = files.isOtherDrive && args.some(arg => typeof arg === 'string' && arg.includes(app.userData))
					if (definition.includes('GetLastError')) { return windowsError ?? call() }
					windowsError = null
					if (files.hasExclusiveRename && !isFromOtherDrive) { return call(...args) }
					windowsError = isFromOtherDrive ? 17 : 50
					if (process.platform === 'win32') { return 0 }
					koffi.errno(isFromOtherDrive ? errno.EXDEV : process.platform === 'linux' ? errno.EINVAL : errno.ENOTSUP)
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
const alreadyExists = (path: string) =>
	({ failure: 'occupied', header: 'This chart already exists in your library folder', body: path, isPath: true })

const notes = '[Song]\n{\n}\n'
const audio = 'audio'.repeat(1000)
const chartSng = createSng({ name: 'Song' }, { 'notes.chart': notes, 'song.opus': audio })
// None of this may remain when a download that failed is retried
const outdatedSng = createSng({ name: 'Outdated' }, { 'notes.chart': notes + notes, 'outdated.txt': 'outdated', 'song.opus': audio + audio })

let server: http.Server
let serverPort: number
let port: number
let respond: (response: http.ServerResponse) => void
let requests: string[]
let timeSpeed: number // How many times faster the 30 seconds of the connection's timeout pass

let updates: DownloadProgress[]
let queue: DownloadQueue
let setSettings: typeof SetSettings

const uncaughtErrors: unknown[] = []
const onUncaughtError = (err: unknown) => { uncaughtErrors.push(err) }

beforeAll(async () => {
	server = http.createServer((request, response) => {
		requests.push(request.url!.slice(1).replace('.sng', ''))
		respond(response)
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	serverPort = (server.address() as AddressInfo).port
	vi.spyOn(https, 'get').mockImplementation(((url: string, options: https.RequestOptions) =>
		http.get(`http://127.0.0.1:${port}${new URL(url).pathname}`, options)) as typeof https.get)
	const setTimeout = globalThis.setTimeout
	vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay: number) =>
		setTimeout(callback, delay === 30000 ? delay / timeSpeed : delay)) as typeof setTimeout)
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
	port = serverPort
	requests = []
	timeSpeed = 1
	respond = sendChart
	files.beforePlacing = null
	files.beforeWriting = null
	files.beforeClosing = null
	files.deletion = Promise.resolve()
	files.isOtherDrive = false
	files.hasExclusiveRename = true
	files.linkErrorCode = null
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
	firstFile: string
	lastFile: string
	occupied: Record<string, string>
	downloaded: Record<string, string>
}

describe.each<FormatCase>([
	{
		format: 'chart folder',
		isSng: false,
		chartName: 'Artist - Song (Charter)',
		otherChartName: 'Artist - Other (Charter)',
		firstFile: 'song.ini',
		lastFile: 'song.opus',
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
		firstFile: '.sng',
		lastFile: '.sng',
		occupied: { 'Artist - Song (Charter).sng': 'my edits' },
		downloaded: { 'Artist - Song (Charter).sng': chartSng.toString('latin1') },
	},
])('Downloading a $format', ({ isSng, chartName, otherChartName, firstFile, lastFile, occupied, downloaded }) => {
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
		expect(await update('error')).toMatchObject({ failure: 'badResponse' })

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
		expect(await update('error', 'done')).toMatchObject({ type: 'error', failure: 'disconnect' })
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

		expect(await update('error', 'done')).toMatchObject(alreadyExists(join(library, chartName)))
		expect(readFiles(library)).toEqual(occupied)
		expect(requests).toEqual(['a'])
	})

	it('stops when the destination becomes occupied during the download, and can be retried once it is free', async () => {
		respond = response => {
			writeFiles(library, occupied)
			sendChart(response)
		}
		queue.add('a', false, chart)

		expect(await update('error', 'done')).toMatchObject(alreadyExists(join(library, chartName)))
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
		expect(updates.filter(update => update.md5 === 'a').at(-1)?.type).toBe('cancel')
		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
	})

	it.each([
		{ drive: 'the same drive', isOtherDrive: false },
		{ drive: 'another drive', isOtherDrive: true },
	])('waits for a disk slower than the connection timeout before putting the chart on $drive', async ({ isOtherDrive }) => {
		timeSpeed = 100 // 300 ms
		files.isOtherDrive = isOtherDrive
		files.beforeWriting = path => new Promise(resolve => setTimeout(resolve, path.endsWith(lastFile) ? 900 : 0))
		queue.add('a', false, chart)

		expect(await update('done', 'error')).toMatchObject({ type: 'done' })
		expect(readFiles(library)).toEqual(downloaded)
		expect(temporaryFiles()).toEqual([])
	})

	describe('when a download fails, starts the next one once, and a retry downloads the whole chart again', () => {
		const expectNextDownloadAndRetry = async (failure: DownloadProgress['failure'], expectedRequests: string[]) => {
			expect(await updateOf('b', 'done', 'error')).toMatchObject({ type: 'done' })
			expect(updates.filter(update => update.type !== 'good')).toMatchObject([
				{ md5: 'a', type: 'error', failure },
				{ md5: 'b', type: 'done' },
			])
			expect(readdirSync(library)).toEqual([otherChartName])
			expect(temporaryFiles()).toEqual([])

			rmSync(join(library, otherChartName), { recursive: true })
			respond = sendChart
			retry('a')

			expect(await update('done', 'error')).toMatchObject({ type: 'done' })
			expect(readFiles(library)).toEqual(downloaded)
			expect(temporaryFiles()).toEqual([])
			expect(requests).toEqual(expectedRequests)
		}

		/** Uses `respondToFirst` for the first request, and sends the chart for the others. */
		const addDownloads = (respondToFirst: typeof respond) => {
			respond = response => {
				respond = sendChart
				respondToFirst(response)
			}
			queue.add('a', false, chart)
			queue.add('b', false, otherChart)
		}

		const failOnce = (name: string) => {
			let hasFailed = false
			return async (path: string) => {
				if (hasFailed || !path.endsWith(name)) { return }
				hasFailed = true
				throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
			}
		}

		it('because the disk is full at its first file', async () => {
			files.beforeWriting = failOnce(firstFile)
			addDownloads(response => sendChart(response, outdatedSng))
			await expectNextDownloadAndRetry('write', ['a', 'b', 'a'])
		})

		it('because the disk is full at its last file, while the rest is still being sent', async () => {
			files.beforeWriting = failOnce(lastFile)
			addDownloads(response => sendHalfOfChart(response, outdatedSng))
			await expectNextDownloadAndRetry('write', ['a', 'b', 'a'])
		})

		it('because its last file fails to close after everything was written', async () => {
			files.beforeClosing = failOnce(lastFile)
			addDownloads(response => sendChart(response, outdatedSng))
			await expectNextDownloadAndRetry('write', ['a', 'b', 'a'])
		})

		it('because the connection is refused', async () => {
			const closedServer = http.createServer()
			await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', resolve))
			port = (closedServer.address() as AddressInfo).port
			await new Promise(resolve => closedServer.close(resolve))
			app.onUpdate = update => {
				updates.push(update)
				if (update.type === 'error') { port = serverPort }
			}
			queue.add('a', false, chart)
			queue.add('b', false, otherChart)
			await expectNextDownloadAndRetry('noConnection', ['b', 'a'])
		})

		it('because the connection is closed before a response', async () => {
			addDownloads(response => response.destroy())
			await expectNextDownloadAndRetry('noConnection', ['a', 'b', 'a'])
		})

		it.each([
			{ moment: 'before a response', send: () => { /** Sends nothing */ } },
			{ moment: 'partway through', send: (response: http.ServerResponse) => { sendHalfOfChart(response, outdatedSng) } },
		])('because no data arrives for 30 seconds $moment', async ({ send }) => {
			timeSpeed = 100
			let isConnectionClosed = false
			const startTime = Date.now()
			let failTime = 0
			app.onUpdate = update => {
				updates.push(update)
				if (update.type === 'error') { failTime = Date.now() }
			}
			addDownloads(response => {
				response.on('close', () => { isConnectionClosed = true })
				send(response)
			})
			await expectNextDownloadAndRetry('timeout', ['a', 'b', 'a'])
			expect(failTime - startTime).toBeGreaterThanOrEqual(290) // Timers can be slightly early
			expect(isConnectionClosed).toBe(true)
		})
	})

	it('finishes a slow download that takes longer than the connection timeout but keeps sending data', async () => {
		timeSpeed = 60 // 500 ms
		respond = async response => {
			response.writeHead(200, { 'content-length': chartSng.length })
			for (let i = 0; i < 20; i++) {
				response.write(chartSng.subarray(Math.floor(i * chartSng.length / 20), Math.floor((i + 1) * chartSng.length / 20)))
				await new Promise(resolve => setTimeout(resolve, 50))
			}
			response.end()
		}
		queue.add('a', false, chart)

		expect(await update('done', 'error')).toMatchObject({ type: 'done' })
		expect(readFiles(library)).toEqual(downloaded)
	})

	it('closes the connection of a download that is canceled before a response, and starts the next one once', async () => {
		let isConnectionClosed = false
		respond = response => {
			respond = sendChart
			response.on('close', () => { isConnectionClosed = true })
			queue.remove('a')
		}
		queue.add('a', false, chart)
		queue.add('b', false, otherChart)

		await updateOf('b', 'done')
		await vi.waitFor(() => expect(isConnectionClosed).toBe(true))
		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
		expect(updates.filter(update => update.type !== 'good')).toMatchObject([{ md5: 'a', type: 'cancel' }, { md5: 'b', type: 'done' }])
		expect(updates.filter(update => update.md5 === 'a').at(-1)?.type).toBe('cancel')
		expect(readdirSync(library)).toEqual([otherChartName])
		expect(requests).toEqual(['a', 'b'])
	})

	it('reports nothing when writing a file fails after the download was canceled', async () => {
		let failWriting = () => { /** Replaced below */ }
		files.beforeWriting = path => {
			if (!path.endsWith(lastFile)) { return Promise.resolve() }
			files.beforeWriting = null
			queue.remove('a')
			return new Promise((_resolve, reject) => { failWriting = () => reject(new Error('EIO: i/o error, write')) })
		}
		respond = response => {
			respond = sendChart
			sendHalfOfChart(response)
		}
		queue.add('a', false, chart)
		queue.add('b', false, otherChart)

		await updateOf('b', 'done')
		failWriting()

		await vi.waitFor(() => expect(temporaryFiles()).toEqual([]))
		expect(updates.filter(update => update.type !== 'good')).toMatchObject([{ md5: 'a', type: 'cancel' }, { md5: 'b', type: 'done' }])
		expect(readdirSync(library)).toEqual([otherChartName])
	})
})

it('fails if the files of a chart folder cannot be extracted', async () => {
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: library, isDefault: true }] })
	respond = response => sendChart(response, chartSng.subarray(0, chartSng.length / 2))
	queue.add('a', false, chart)

	expect(await update('error', 'done')).toMatchObject({ failure: 'invalidChart' })
	expect(readdirSync(library)).toEqual([])
	expect(temporaryFiles()).toEqual([])
})

it.each([
	{ problem: 'a name with a null character before other files', names: ['nul\0name', 'song.opus'], isUnsafe: true },
	{ problem: 'a name with a null character as the last file', names: ['song.opus', 'nul\0name'], isUnsafe: true },
	{ problem: 'a name that leads to a parent folder', names: ['song.opus', '../notes.chart'], isUnsafe: true },
	{ problem: 'a name that leads to a parent folder on Windows', names: ['song.opus', '..\\notes.chart'], isUnsafe: true },
	{ problem: 'a name in another folder', names: ['song.opus', 'folder/notes.chart'], isUnsafe: true },
	{ problem: 'two files with the same name', names: ['song.opus', 'song.opus'], isUnsafe: false },
	{ problem: 'a second song.ini', names: ['song.ini', 'song.opus'], isUnsafe: false },
	...process.platform === 'win32' ? [
		{ problem: 'two names that differ only by case', names: ['Song.opus', 'song.opus'], isUnsafe: false },
	] : [],
])('fails a chart folder with $problem, starts the next download, and can retry it', async ({ names, isUnsafe }) => {
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: library, isDefault: true }] })
	const writtenPaths: string[] = []
	files.beforeWriting = async path => { writtenPaths.push(path) }
	respond = response => {
		respond = sendChart
		sendChart(response, createSng({ name: 'Song' }, names.map(name => [name, audio])))
	}
	queue.add('a', false, chart)
	queue.add('b', false, otherChart)
	app.onUpdate = update => {
		updates.push(update)
		if (update.type === 'error') { files.beforeWriting = null }
	}

	expect(await updateOf('b', 'done', 'error')).toMatchObject({ type: 'done' })
	if (isUnsafe) { expect(writtenPaths).toEqual([]) }
	expect(updates.filter(update => update.type !== 'good')).toMatchObject([
		{ md5: 'a', type: 'error', failure: 'invalidChart' },
		{ md5: 'b', type: 'done' },
	])
	expect(readdirSync(library)).toEqual(['Artist - Other (Charter)'])
	expect(temporaryFiles()).toEqual([])

	retry('a')

	expect(await update('done', 'error')).toMatchObject({ type: 'done' })
	expect(readdirSync(join(library, 'Artist - Song (Charter)')).sort()).toEqual(['notes.chart', 'song.ini', 'song.opus'])
	expect(temporaryFiles()).toEqual([])
	expect(requests).toEqual(['a', 'b', 'a'])
})

it.each([
	{ failure: 'access', code: 'EACCES', step: 'placing', filesAfterFailure: [] },
	{ failure: 'placement', code: 'EIO', step: 'placing', filesAfterFailure: [] },
	{ failure: 'cleanup', code: 'EBUSY', step: 'cleanup', filesAfterFailure: ['Artist - Song (Charter)'] },
])('keeps the finished download for a retry after an $failure failure', async ({ failure, code, step, filesAfterFailure }) => {
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: library, isDefault: true }] })
	const error = Object.assign(new Error(code), { code })
	files.beforePlacing = () => {
		if (step === 'placing') { throw error }
		files.deletion = Promise.reject(error)
		files.deletion.catch(() => { /** Bridge handles it when it deletes the files */ })
	}
	queue.add('a', false, chart)

	expect(await update('error', 'done')).toMatchObject({ failure })
	expect(readdirSync(library)).toEqual(filesAfterFailure)

	files.beforePlacing = null
	files.deletion = Promise.resolve()
	retry('a')

	expect(await update('error', 'done')).toMatchObject({ type: 'done' })
	expect(readdirSync(library)).toEqual(['Artist - Song (Charter)'])
	expect(temporaryFiles()).toEqual([])
	expect(requests).toEqual(['a'])
})

it('keeps a chart folder that the library cannot safely take, and puts it in another library on a retry', async () => {
	const otherLibrary = join(library, 'other')
	mkdirSync(otherLibrary)
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: library, isDefault: true }] })
	files.hasExclusiveRename = false
	queue.add('a', false, chart)
	expect(await update('error', 'done')).toMatchObject({ failure: 'unsupported', header: 'Failed to move chart to library folder' })

	retry('a')
	expect(await update('error', 'done')).toMatchObject({ type: 'error' })
	expect(readdirSync(library)).toEqual(['other'])

	files.hasExclusiveRename = true
	await setSettings({ ...defaultSettings, isSng: false, libraryFolders: [{ path: otherLibrary, isDefault: true }] })
	retry('a')

	expect(await update('error', 'done')).toMatchObject({ type: 'done', body: join(otherLibrary, 'Artist - Song (Charter)') })
	expect(readdirSync(join(otherLibrary, 'Artist - Song (Charter)')).sort()).toEqual(['notes.chart', 'song.ini', 'song.opus'])
	expect(requests).toEqual(['a'])
})

describe('A .sng file that a drive without an exclusive rename cannot hard link either', () => {
	it.each([
		{ code: 'ENOTSUP', failure: 'unsupported' },
		{ code: 'ENOSYS', failure: 'unsupported' },
		// Windows retries these for 10 seconds, because another program may have the file open
		...process.platform === 'win32' ? [] : [
			{ code: 'EPERM', failure: 'placement' }, // Either there are no hard links, or they aren't permitted
			{ code: 'EACCES', failure: 'access' },
		],
	])('is kept for a retry after $code, reported as $failure', async ({ code, failure }) => {
		await setSettings({ ...defaultSettings, isSng: true, libraryFolders: [{ path: library, isDefault: true }] })
		files.hasExclusiveRename = false
		files.linkErrorCode = code
		queue.add('a', false, chart)

		expect(await update('error', 'done')).toMatchObject({ failure, body: expect.stringContaining(code) })
		expect(readdirSync(library)).toEqual([])
		expect(temporaryFiles()).toHaveLength(1)

		files.linkErrorCode = null
		retry('a')

		expect(await update('error', 'done')).toMatchObject({ type: 'done' })
		expect(readFiles(library)).toEqual({ 'Artist - Song (Charter).sng': chartSng.toString('latin1') })
		expect(temporaryFiles()).toEqual([])
		expect(requests).toEqual(['a'])
	})
})

/** Retries the download, and forgets the updates from before the retry. */
function retry(md5: string) {
	updates = []
	queue.retry(md5)
}

/** Waits for an update of one of `types`. */
function update(...types: DownloadProgress['type'][]) {
	return waitForUpdate(update => types.includes(update.type))
}

function updateOf(md5: string, ...types: DownloadProgress['type'][]) {
	return waitForUpdate(update => update.md5 === md5 && types.includes(update.type))
}

function waitForUpdate(isExpected: (update: DownloadProgress) => boolean) {
	return vi.waitFor(() => {
		const update = updates.find(isExpected)
		if (!update) {
			throw new Error(`The expected update isn't among ${JSON.stringify(updates.map(({ md5, type, header }) => [md5, type, header]))}`)
		}
		return update
	}, { timeout: 4000, interval: 5 })
}

function sendChart(response: http.ServerResponse, sng = chartSng) {
	response.writeHead(200, { 'content-length': sng.length }).end(sng)
}

/** Sends half of the chart. The function it returns sends more in small chunks, but never the last byte. */
function sendHalfOfChart(response: http.ServerResponse, sng = chartSng) {
	const half = Math.floor(sng.length / 2)
	response.writeHead(200, { 'content-length': sng.length }).write(sng.subarray(0, half))
	let sentLength = half
	return async () => {
		while (sentLength < sng.length - 1 && !response.destroyed) {
			const chunk = sng.subarray(sentLength, Math.min(sentLength + 200, sng.length - 1))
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

/** `files` can be a list of names and contents, to repeat a name. */
function createSng(metadata: Record<string, string>, files: Record<string, string> | [name: string, contents: string][]) {
	const int32 = (value: number) => { const buffer = Buffer.alloc(4); buffer.writeInt32LE(value); return buffer }
	const uint64 = (value: number) => { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); return buffer }
	const text = (value: string) => Buffer.concat([int32(Buffer.byteLength(value)), Buffer.from(value)])
	const section = (count: number, body: Buffer) => Buffer.concat([uint64(body.length + 8), uint64(count), body])

	const metadataEntries = Object.entries(metadata)
	const metadataSection = section(metadataEntries.length, Buffer.concat(metadataEntries.flat().map(text)))

	const fileEntries = Array.isArray(files) ? files : Object.entries(files)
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
