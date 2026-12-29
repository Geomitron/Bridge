import { randomUUID } from 'crypto'
import EventEmitter from 'events'
import { createWriteStream } from 'fs'
import { ensureDir, remove } from 'fs-extra'
import { access, constants, lstat } from 'fs/promises'
import { IncomingMessage } from 'http'
import https from 'https'
import _ from 'lodash'
import { SngStream } from 'parse-sng'
import { dirname, join } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { ReadableStream } from 'stream/web'
import { inspect } from 'util'

import { tempPath } from '../../../src-shared/Paths.js'
import { ChartFolderFields, DownloadFailure } from '../../../src-shared/interfaces/download.interface.js'
import { Settings } from '../../../src-shared/Settings.js'
import { resolveChartFolderName } from '../../../src-shared/UtilFunctions.js'
import { getSettings } from '../SettingsHandler.ipc.js'
import { isSafeFileName } from './isSafeFileName.js'
import { placeWithoutReplacing } from './placeWithoutReplacing.js'

export interface DownloadMessage {
	header: string
	body: string
	isPath?: boolean
}

export interface DownloadError extends DownloadMessage {
	failure: DownloadFailure
}

/** Stops the download attempt because of `err`. Only the first call has an effect; it causes the errors that follow. */
type Fail = (failure: DownloadFailure, err: unknown) => void

interface ChartDownloadEvents {
	'progress': (message: DownloadMessage, percent: number | null) => void
	'error': (err: DownloadError) => void
	'end': (destinationPath: string) => void
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export declare interface ChartDownload {
	/**
	 * Registers `listener` to be called when download progress has occured.
	 * `percent` is a number between 0 and 100, or `null` if the progress is indeterminate.
	 * Progress events are throttled to avoid performance issues with rapid updates.
	 */
	on(event: 'progress', listener: (message: DownloadMessage, percent: number | null) => void): void

	/**
	 * Registers `listener` to be called if the download process threw an exception. If this is called, the "end" event won't happen.
	 */
	on(event: 'error', listener: (err: DownloadError) => void): void

	/**
	 * Registers `listener` to be called when the chart has been fully downloaded. If this is called, the "error" event won't happen.
	 */
	on(event: 'end', listener: (destinationPath: string) => void): void
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class ChartDownload {

	private _canceled = false

	private eventEmitter = new EventEmitter()

	private stepCompletedCount = 0
	private tempPath: string
	private abortController: AbortController | null = null
	/** Each resolves when a temporary file is closed, whether or not it was written successfully. */
	private fileWrites: Promise<void>[] = []

	private chartFolderPath: string
	private destinationPath: string
	private isSng: boolean
	private downloadVideos: boolean

	private showProgress = _.throttle((description: string, percent: number | null = null) => {
		if (this._canceled) { return } // It would put the canceled download back in the list
		this.eventEmitter.emit('progress', { header: description, body: '' }, percent)
	}, 10, { leading: true, trailing: true })

	constructor(
		public readonly md5: string,
		public readonly hasVideoBackground: boolean,
		private chart: ChartFolderFields,
	) { }

	on<T extends keyof ChartDownloadEvents>(event: T, listener: ChartDownloadEvents[T]) {
		this.eventEmitter.on(event, listener)
	}

	/**
	 * Checks the target directory to determine if it is accessible.
	 *
	 * Checks the target directory if the chart already exists.
	 *
	 * Downloads the chart to a temporary directory.
	 *
	 * Moves the chart to the target directory, unless something is there by then.
	 *
	 * Deletes the temporary directory.
	 */
	async startOrRetry() {
		try {
			switch (this.stepCompletedCount) {
				case 0: await this.checkFilesystem(); this.stepCompletedCount++; if (this._canceled) { return } // break omitted
				case 1: await this.downloadChart(); this.stepCompletedCount++; if (this._canceled) { return } // break omitted
				case 2: await this.transferChart(); this.stepCompletedCount++; if (this._canceled) { return } // break omitted
				case 3: await this.deleteTempFolder(); this.stepCompletedCount++; if (this._canceled) { return } // break omitted
			}
			this.showProgress.cancel()
			this.eventEmitter.emit('end', this.destinationPath)
		} catch (err) {
			this.showProgress.cancel()
			if (this._canceled) { return }
			if (err.header && (err.body || err.body === '')) {
				this.eventEmitter.emit('error', err)
			} else {
				this.eventEmitter.emit('error', unknownError('unknown', err))
			}
		} finally {
			if (this._canceled) {
				this.cancel() // Files that were in use or being created when it was canceled may still be in the temp folder
			}
		}
	}

	/**
	 * Cancels the download if it is running.
	 */
	cancel() {
		this.showProgress.cancel()
		this._canceled = true
		this.abortController?.abort(new Error('Canceled'))
		this.deleteTempFiles()
	}

	/**
	 * Deletes the temporary files if possible, after they are all closed.
	 */
	private async deleteTempFiles() {
		await Promise.all(this.fileWrites)
		if (this.tempPath) {
			await remove(this.tempPath).catch(() => { /** Do nothing */ })
		}
	}

	private async checkFilesystem() {
		this.showProgress('Loading settings...')
		const settings = await getSettings()
		if (this._canceled) { return }

		const libraryPath = getLibraryPath(settings)

		try {
			this.showProgress('Checking library path...')
			await access(libraryPath, constants.W_OK)
			if (this._canceled) { return }
		} catch (err) {
			throw { failure: 'libraryAccess', header: 'Failed to access library folder', body: inspect(err) }
		}

		this.isSng = settings.isSng
		this.downloadVideos = settings.downloadVideos
		this.chartFolderPath = resolveChartFolderName(settings.chartFolderName, this.chart) + (this.isSng ? '.sng' : '')
		this.showProgress('Checking for any duplicate charts...')
		await throwIfOccupied(join(libraryPath, this.chartFolderPath))
	}

	private async downloadChart() {
		// A retry starts here, and the destination may have become occupied since it was first checked
		await throwIfOccupied(join(getLibraryPath(await getSettings()), this.chartFolderPath))
		if (this._canceled) { return }

		await this.deleteTempFiles() // In case they couldn't be deleted when the last attempt failed
		if (this._canceled) { return }

		this.fileWrites = []
		this.tempPath = join(tempPath, randomUUID()) + (this.isSng ? '.sng' : '')
		if (!this.isSng) {
			await ensureDir(this.tempPath).catch(err => { throw unknownError('write', err) })
			if (this._canceled) { return }
		}

		const abortController = new AbortController()
		this.abortController = abortController
		const { signal } = abortController
		const stopped = new Promise<never>((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true })
		})
		try {
			await Promise.race([stopped, this.receiveChart(signal, (failure, err) => abortController.abort(unknownError(failure, err)))])
			signal.throwIfAborted()
		} catch (err) {
			abortController.abort(err)
			await this.deleteTempFiles()
			throw err
		} finally {
			abortController.abort() // Closes the connection if it is still open
		}
	}

	/**
	 * Downloads the chart to `tempPath`. Resolves when every file is closed, but may never resolve if `signal` is aborted.
	 */
	private async receiveChart(signal: AbortSignal, fail: Fail) {
		// Node's own connection timeout can take twice as long if the server never answers the TLS handshake
		const inactivityTimer = setTimeout(() => fail('timeout', Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })), 30000)
		signal.addEventListener('abort', () => clearTimeout(inactivityTimer), { once: true })
		const onActivity = () => { inactivityTimer.refresh() }

		const downloadNovideoVersion = this.hasVideoBackground && !this.downloadVideos
		const response = await getDownloadStream(this.md5, downloadNovideoVersion, signal, fail, onActivity)
		response.on('end', () => clearTimeout(inactivityTimer)) // Only the disk can be slow after this
		const fileSize = BigInt(response.headers['content-length']!)

		let downloadedByteCount = BigInt(0)
		const showDownloadProgress = (description: string, data: Uint8Array) => {
			downloadedByteCount += BigInt(data.length)
			const downloadPercent = _.round(100 * Number(downloadedByteCount / BigInt(1000)) / Number(fileSize / BigInt(1000)), 1)
			this.showProgress(`${description}... (${downloadPercent}%)`, downloadPercent)
		}

		if (this.isSng) {
			response.on('data', data => {
				onActivity()
				showDownloadProgress('Downloading', data)
			})
			this.writeTempFile(response, this.tempPath, signal, fail)
		} else {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const sngStream = new SngStream(Readable.toWeb(response) as any, { generateSongIni: true })
			response.on('data', onActivity)

			await new Promise<void>(resolve => {
				sngStream.on('header', ({ fileMeta }) => {
					const unsafeFile = fileMeta.find(file => !isSafeFileName(file.filename))
					if (unsafeFile) {
						fail('invalidChart', new Error(`Unsafe file name in the .sng file: ${JSON.stringify(unsafeFile.filename)}`))
					}
				})
				sngStream.on('file', (fileName, fileStream, nextFile) => {
					if (signal.aborted) { return }
					const nodeFileStream = Readable.fromWeb(fileStream as ReadableStream<Uint8Array>, { highWaterMark: 2e+9 })
					this.writeTempFile(nodeFileStream, join(this.tempPath, fileName), signal, fail)
					nodeFileStream.on('data', data => showDownloadProgress(`Downloading "${fileName}"`, data))
					// Doesn't wait for the disk, because a paused connection would look like an inactive one
					nodeFileStream.on('end', nextFile ?? resolve)
				})
				sngStream.on('error', err => fail('invalidChart', err))
				sngStream.start()
			})
		}

		await Promise.all(this.fileWrites)
	}

	private writeTempFile(source: Readable, path: string, signal: AbortSignal, fail: Fail) {
		const writer = createWriteStream(path, { flags: 'wx', highWaterMark: 2e+9 }) // Never replaces a file
		// Before the pipeline closes the connection, which would look like a lost one
		writer.on('error', (err: NodeJS.ErrnoException) => {
			// The folder is new, so a file there is from the same chart, and has the same name as far as the drive can tell
			fail(err.code === 'EEXIST' ? 'invalidChart' : 'write', err)
		})
		this.fileWrites.push(pipeline(source, writer, { signal }).catch(err => fail('write', err)))
	}

	private async transferChart() {
		const settings = await getSettings()
		if (this._canceled) { return }

		this.destinationPath = join(getLibraryPath(settings), this.chartFolderPath)

		this.showProgress('Moving chart to library folder...', 100)
		try {
			await ensureDir(dirname(this.destinationPath))
			await placeWithoutReplacing(this.tempPath, this.destinationPath, () => this._canceled)
		} catch (err) {
			await throwIfOccupied(this.destinationPath)
			const failure = err.code === 'ENOTSUP' ? 'unsupported' : ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) ? 'access' : 'placement'
			throw { failure, header: 'Failed to move chart to library folder', body: inspect(err) }
		}
	}

	private async deleteTempFolder() {
		this.showProgress('Deleting temporary folder...')
		try {
			await remove(this.tempPath)
		} catch (err) {
			throw { failure: 'cleanup', header: 'Failed to delete temporary folder', body: inspect(err) }
		}
	}
}

/**
 * @returns the default library path from `libraryFolders`, or the legacy `libraryPath`.
 */
function getLibraryPath(settings: Settings) {
	const defaultFolder = settings.libraryFolders?.find(f => f.isDefault) ?? settings.libraryFolders?.[0]
	const libraryPath = defaultFolder?.path ?? settings.libraryPath
	if (!libraryPath) {
		throw {
			failure: 'noLibrary',
			header: 'Library folder not specified',
			body: 'Please go to the settings to set your library folder.',
		}
	}
	return libraryPath
}

async function throwIfOccupied(destinationPath: string) {
	const isOccupied = await lstat(destinationPath).then(() => true).catch(() => false)
	if (isOccupied) {
		throw { failure: 'occupied', header: 'This chart already exists in your library folder', body: destinationPath, isPath: true }
	}
}

function unknownError(failure: DownloadFailure, err: unknown): DownloadError {
	return { failure, header: 'Unknown Error', body: inspect(err) }
}

/**
 * Resolves with a response that contains the chart. Otherwise, this rejects, or calls `fail` and never settles.
 */
function getDownloadStream(md5: string, downloadNovideoVersion: boolean, signal: AbortSignal, fail: Fail, onActivity: () => void) {
	return new Promise<IncomingMessage>((resolve, reject) => {
		const request = https.get(`https://files.enchor.us/${md5 + (downloadNovideoVersion ? '_novideo' : '')}.sng`, {
			agent: false, // Uses a new connection
			headers: {
				'mode': 'cors',
				// eslint-disable-next-line @typescript-eslint/naming-convention
				'referrer-policy': 'no-referrer',
			},
			signal,
		})

		let hasResponded = false
		request.on('socket', socket => socket.on('lookup', onActivity).on('connect', onActivity).on('secureConnect', onActivity))
		request.on('error', err => fail(hasResponded ? 'disconnect' : 'noConnection', err))
		request.on('response', response => {
			hasResponded = true
			onActivity()
			response.on('error', err => fail('disconnect', err))

			if (response.statusCode !== 200 || !response.headers['content-length']) {
				reject({
					failure: 'badResponse',
					header: 'Failed to download the chart file',
					body: `Response code ${response.statusCode}: ${response.statusMessage}`,
				})
				return
			}

			resolve(response)
		})
	})
}
