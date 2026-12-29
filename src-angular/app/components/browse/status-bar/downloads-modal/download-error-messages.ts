import { DownloadFailure, DownloadProgress } from 'src-shared/interfaces/download.interface'

interface DownloadErrorMessage {
	header: string
	body: string
}

const messages: Record<DownloadFailure, DownloadErrorMessage> = {
	noLibrary: {
		header: 'Library folder not set',
		body: 'In Settings, under "Library Folders", add a folder. Then click Retry.',
	},
	libraryAccess: {
		header: `Bridge can't write to your default library folder`,
		body: 'Check that the folder exists and you have permission to save files there. Then click Retry.',
	},
	occupied: {
		header: 'Name already in use. Nothing was replaced.',
		body: '', // The destination path is shown instead
	},
	noConnection: {
		header: 'Connection failed before the server replied',
		body: 'Check your internet connection, then click Retry to restart the download.',
	},
	badResponse: {
		header: `Bridge couldn't use the server's response`,
		body: 'Click Retry to restart the download.',
	},
	timeout: {
		header: 'Download timed out',
		body: 'Bridge moved on after 30 seconds of network inactivity. Click Retry to restart the download.',
	},
	disconnect: {
		header: 'Connection lost',
		body: 'Click Retry to restart the download from the beginning.',
	},
	write: {
		header: `Bridge couldn't save the temporary files`,
		body: 'Check your available disk space, then click Retry to restart the download.',
	},
	invalidChart: {
		header: `Bridge couldn't unpack the chart`,
		body: 'Click Retry to restart the download.',
	},
	unknown: {
		header: 'Unexpected error',
		body: 'Click Retry.',
	},
	unsupported: {
		header: `Bridge can't safely save this download on this drive`,
		body: 'Keep Bridge open and leave the completed download in the queue. '
			+ 'In Settings, under "Library Folders", set a folder on a different drive as the default. Then click Retry.',
	},
	access: {
		header: `Bridge couldn't access a file or folder`,
		body: 'Keep Bridge open and leave the completed download in the queue. '
			+ 'Close any programs using the file or folder and check your permissions. Then click Retry.',
	},
	placement: {
		header: `Couldn't save the chart to your library`,
		body: 'Keep Bridge open and leave the chart in the queue. Click Retry to save it without downloading it again.',
	},
	cleanup: {
		header: `Chart saved, but Bridge couldn't delete the temporary file or folder`,
		body: 'Retry only repeats the cleanup step.',
	},
}

export function getDownloadErrorMessage({ failure }: DownloadProgress): DownloadErrorMessage {
	return (failure && messages[failure]) ?? messages.unknown
}
