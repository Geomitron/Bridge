import { ComponentFixture, TestBed } from '@angular/core/testing'

import { SettingsService } from 'src-angular/app/core/services/settings.service'
import { Download, DownloadFailure, DownloadProgress } from 'src-shared/interfaces/download.interface'
import { ContextBridgeApi } from 'src-shared/interfaces/ipc.interface'
import { defaultSettings } from 'src-shared/Settings'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DownloadsModalComponent } from './downloads-modal.component'

/** The parts of the main process that the downloads list uses. */
interface MainProcess {
	invoke: Pick<ContextBridgeApi['invoke'], 'getSettings'>
	emit: Pick<ContextBridgeApi['emit'], 'setSettings' | 'download' | 'showFile'>
	on: Pick<ContextBridgeApi['on'], 'downloadQueueUpdate'>
}

const destinationPath = 'C:\\Clone Hero\\Songs\\Artist - Song (Charter)'
const chart = { name: 'Song', artist: 'Artist', album: 'Album', genre: 'Rock', year: '2020', charter: 'Charter', albumTrack: '1' }
const progress: DownloadProgress = { md5: 'a', chart, header: 'Downloading... (5%)', body: '', percent: 5, type: 'good', isPath: false }
const occupied: DownloadProgress = {
	...progress, header: '', body: destinationPath, percent: null, type: 'error', isPath: true, failure: 'occupied',
}
/** The main process sends no text with these failures. This has some to check that it would never be shown. */
const failed = (failure?: DownloadFailure): DownloadProgress =>
	({ ...progress, header: 'Unknown Error', body: '[Error: EPERM: operation not permitted]', percent: null, type: 'error', ...failure && { failure } })

describe('DownloadsModalComponent', () => {
	let fixture: ComponentFixture<DownloadsModalComponent>
	let sendUpdate: (update: DownloadProgress) => void
	let requests: Download[]
	let shownFiles: string[]

	beforeEach(async () => {
		requests = []
		shownFiles = []
		const mainProcess: MainProcess = {
			invoke: { getSettings: async () => ({ ...defaultSettings }) },
			emit: {
				setSettings: () => { /** Nothing is saved */ },
				download: request => { requests.push(request) },
				showFile: path => { shownFiles.push(path) },
			},
			on: { downloadQueueUpdate: listener => { sendUpdate = listener } },
		}
		vi.stubGlobal('electron', mainProcess)
		await TestBed.inject(SettingsService).loadSettings()
		fixture = TestBed.createComponent(DownloadsModalComponent)
	})

	afterEach(() => { vi.unstubAllGlobals() })

	const show = (update: DownloadProgress) => {
		sendUpdate(update)
		fixture.detectChanges()
	}
	const queryAll = <T extends HTMLElement>(selector: string) => [...(fixture.nativeElement as HTMLElement).querySelectorAll<T>(selector)]
	const text = () => queryAll('p').map(line => line.textContent?.trim())
	const links = () => queryAll<HTMLAnchorElement>('a')
	const retryButtons = () => queryAll<HTMLButtonElement>('button').filter(button => button.textContent?.trim() === 'Retry')
	const clickRetry = () => {
		retryButtons()[0].click()
		fixture.detectChanges()
	}

	it.each<[DownloadFailure, string, string]>([
		['noLibrary', 'Library folder not set', 'In Settings, under "Library Folders", add a folder. Then click Retry.'],
		['libraryAccess', `Bridge can't write to your default library folder`,
			'Check that the folder exists and you have permission to save files there. Then click Retry.'],
		['noConnection', 'Connection failed before the server replied',
			'Check your internet connection, then click Retry to restart the download.'],
		['badResponse', `Bridge couldn't use the server's response`, 'Click Retry to restart the download.'],
		['timeout', 'Download timed out', 'Bridge moved on after 30 seconds of network inactivity. Click Retry to restart the download.'],
		['disconnect', 'Connection lost', 'Click Retry to restart the download from the beginning.'],
		['write', `Bridge couldn't save the temporary files`, 'Check your available disk space, then click Retry to restart the download.'],
		['invalidChart', `Bridge couldn't unpack the chart`, 'Click Retry to restart the download.'],
		['unknown', 'Unexpected error', 'Click Retry.'],
		['unsupported', `Bridge can't safely save this download on this drive`, 'Keep Bridge open and leave the completed download in the queue. '
			+ 'In Settings, under "Library Folders", set a folder on a different drive as the default. Then click Retry.'],
		['access', `Bridge couldn't access a file or folder`, 'Keep Bridge open and leave the completed download in the queue. '
			+ 'Close any programs using the file or folder and check your permissions. Then click Retry.'],
		['placement', `Couldn't save the chart to your library`,
			'Keep Bridge open and leave the chart in the queue. Click Retry to save it without downloading it again.'],
		['cleanup', `Chart saved, but Bridge couldn't delete the temporary file or folder`, 'Retry only repeats the cleanup step.'],
	])('explains the failure "%s" without the details of the error', (failure, header, body) => {
		show(failed(failure))

		expect(text()).toEqual([header, body])
		expect(links()).toHaveLength(0)
		expect(retryButtons()).toHaveLength(1)
	})

	it.each([
		{ reason: 'no reason', failure: undefined },
		{ reason: 'an unfamiliar reason', failure: 'unfamiliar' as DownloadFailure },
	])('calls a failure with $reason an unexpected error', ({ failure }) => {
		show(failed(failure))

		expect(text()).toEqual(['Unexpected error', 'Click Retry.'])
	})

	it('links to the file or folder that already has the name of the chart', () => {
		show(occupied)

		expect(text()).toEqual(['Name already in use. Nothing was replaced.', destinationPath])
		expect(retryButtons()).toHaveLength(1)
		links()[0].click()
		expect(shownFiles).toEqual([destinationPath])
	})

	it('shows nothing of a failure once the download is retried, progresses, and completes', () => {
		show(occupied)

		clickRetry()
		expect(requests).toEqual([{ action: 'retry', md5: 'a' }])
		expect(text()).toEqual(['Waiting to retry...', ''])
		expect(links()).toHaveLength(0)
		expect(retryButtons()).toHaveLength(0)

		show(progress)
		expect(text()).toEqual(['Downloading... (5%)', ''])
		expect(links()).toHaveLength(0)

		const newPath = 'D:\\Songs\\Artist - Song (Charter)'
		show({ ...progress, header: 'Download complete', body: newPath, percent: 100, type: 'done', isPath: true })
		expect(text()).toEqual(['Download complete'])
		links()[0].click()
		expect(shownFiles).toEqual([newPath])
	})

	it('shows only the latest failure when a retry fails for another reason, or for none', () => {
		show(occupied)
		clickRetry()
		show(failed('disconnect'))
		expect(text()).toEqual(['Connection lost', 'Click Retry to restart the download from the beginning.'])
		expect(links()).toHaveLength(0)

		clickRetry()
		show(progress)
		show(failed())
		expect(text()).toEqual(['Unexpected error', 'Click Retry.'])
	})
})
