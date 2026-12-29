import { BigIntStats, constants, linkSync, lstatSync, rmdirSync, unlinkSync } from 'fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { setTimeout as delay } from 'timers/promises'

import { loadRenameWithoutReplacing } from './renameWithoutReplacing.js'

const RETRY_COUNT = 100
const RETRY_DELAY_MS = 100

/**
 * Moves the file or flat folder at `source` to `destination`, unless something is already there. The parent folder must exist.
 *
 * It appears at `destination` complete, in one step. Nothing at `destination` is ever replaced or deleted, because it could be
 * someone else's. This throws `ENOTSUP` if the file system there can't guarantee that.
 *
 * `source` may remain afterwards, for the caller to delete. If this throws, `source` is still in place for another attempt.
 * It throws if `isCanceled` returns `true` before that one step.
 */
export async function placeWithoutReplacing(source: string, destination: string, isCanceled: () => boolean) {
	try {
		await moveInOneStep(source, destination, isCanceled)
	} catch (err) {
		if (err.code !== 'EXDEV') { throw err }
		await copyFromOtherDrive(source, destination, isCanceled)
	}
}

async function moveInOneStep(source: string, destination: string, isCanceled: () => boolean) {
	const renameWithoutReplacing = await loadRenameWithoutReplacing()
	const isFile = (await lstat(source)).isFile()
	// Synchronous, so that nothing in this process, such as a cancellation, comes between the check and the move
	await retryWhileInUse(() => {
		throwIfCanceled(isCanceled)
		try {
			renameWithoutReplacing(source, destination)
		} catch (err) {
			if (err.code !== 'ENOTSUP' || !isFile) { throw err }
			linkWithoutReplacing(source, destination)
		}
	})
}

/**
 * Like an exclusive rename, this can't replace anything, but it only works for files, and `source` remains.
 */
function linkWithoutReplacing(source: string, destination: string) {
	try {
		linkSync(source, destination)
	} catch (err) {
		if (err.code === 'ENOSYS') {
			throw Object.assign(new Error(err.message, { cause: err }), { code: 'ENOTSUP' })
		}
		if (err.code === 'EPERM' && process.platform !== 'win32') {
			// Either the file system has no hard links, or this one isn't permitted, so the caller can't rely on the code
			throw new Error(err.message, { cause: err })
		}
		throw err
	}
}

/**
 * Copies `source` to a new folder next to `destination`, and moves the copy from there.
 */
async function copyFromOtherDrive(source: string, destination: string, isCanceled: () => boolean) {
	throwIfCanceled(isCanceled)
	const stagingFolder = await mkdtemp(join(dirname(destination), '.bridge-'))
	const stagedPath = join(stagingFolder, basename(destination))
	const copies: { path: string; stats: BigIntStats }[] = []
	try {
		const isFolder = (await lstat(source)).isDirectory()
		if (isFolder) {
			await mkdir(stagedPath)
		}
		for (const name of isFolder ? await readdir(source) : ['']) {
			throwIfCanceled(isCanceled)
			const path = join(stagedPath, name)
			await copyFile(join(source, name), path, constants.COPYFILE_EXCL)
			copies.push({ path, stats: lstatSync(path, { bigint: true }) })
		}
		await moveInOneStep(stagedPath, destination, isCanceled)
	} finally {
		await Promise.allSettled(copies.map(({ path, stats }) => retryWhileInUse(() => unlinkIfUnchanged(path, stats))))
		// These only delete empty folders, so anything that someone else put there stays
		await retryWhileInUse(() => rmdirSync(stagedPath)).catch(() => { /** It was moved, is a file, or isn't empty */ })
		await retryWhileInUse(() => rmdirSync(stagingFolder)).catch(() => { /** It isn't empty */ })
	}
}

function unlinkIfUnchanged(path: string, stats: BigIntStats) {
	const current = lstatSync(path, { bigint: true })
	if (current.dev === stats.dev && current.ino === stats.ino && current.size === stats.size && current.mtimeNs === stats.mtimeNs) {
		unlinkSync(path)
	}
}

/**
 * Windows refuses to move or delete files that another program, such as a virus scanner, has open.
 */
async function retryWhileInUse(operation: () => void) {
	for (let retriesLeft = RETRY_COUNT; ; retriesLeft--) {
		try {
			return operation()
		} catch (err) {
			const isInUse = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code)
			if (!isInUse || retriesLeft === 0) { throw err }
		}
		await delay(RETRY_DELAY_MS)
	}
}

function throwIfCanceled(isCanceled: () => boolean) {
	if (isCanceled()) {
		throw new Error('Canceled')
	}
}
