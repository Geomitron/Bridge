/**
 * The chart properties a chart folder name template can use. Each is already text, with a placeholder when the chart has no value
 * (except `albumTrack`, which is empty when the chart has none).
 */
export interface ChartFolderFields {
	name: string
	artist: string
	album: string
	genre: string
	year: string
	charter: string
	albumTrack: string
}

/**
 * Represents a user's request to interact with the download system.
 */
export interface Download {
	action: 'add' | 'remove' | 'retry'
	md5: string
	// Should be defined if action === 'add'
	hasVideoBackground?: boolean
	chart?: ChartFolderFields
}

/**
 * Represents the download progress of a single chart.
 */
export interface DownloadProgress {
	md5: string
	chart: ChartFolderFields
	/** Empty if type === 'error', because `failure` decides what the user is told */
	header: string
	body: string
	percent: number | null
	type: ProgressType
	/** If `body` contains a filepath that can be clicked */
	isPath: boolean
	/** Why the download failed. Should be defined if type === 'error' */
	failure?: DownloadFailure
	/** If the download should not appear in the total download progress */
	stale?: boolean
}

export type ProgressType = 'good' | 'error' | 'done' | 'cancel'

/** Why a download failed, which also decides what a retry does. */
export type DownloadFailure =
	// Nothing was downloaded, or it was incomplete and is deleted; a retry downloads the chart from the beginning
	| 'libraryAccess' // Bridge can't write to the library folder
	| 'noConnection' // The connection failed before the server responded
	| 'badResponse' // The server responded without the chart
	| 'timeout' // No data arrived for 30 seconds, before or after the server responded
	| 'disconnect' // The connection was lost after the server responded
	| 'write' // A temporary file couldn't be written, such as when the disk is full
	| 'invalidChart' // The chart's files couldn't be extracted from the .sng file
	// The download is complete and is kept; a retry only repeats the step that failed
	| 'unsupported' // The library's drive can't guarantee that nothing is replaced
	| 'access' // The chart couldn't be moved to the library because of permissions, or because a file is in use
	| 'placement' // The chart couldn't be moved to the library for another reason
	| 'cleanup' // The chart is in the library, but its temporary files couldn't be deleted
	// These can happen before or after the download is complete; a retry continues accordingly
	| 'noLibrary' // No library folder is set
	| 'occupied' // Something is already at the destination
	| 'unknown'
