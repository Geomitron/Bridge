import _ from 'lodash'
import { toNamespacedPath } from 'path'
import { getSystemErrorName } from 'util'

const windowsErrorCodes = new Map([
	[2, 'ENOENT'],
	[3, 'ENOENT'],
	[5, 'EPERM'],
	[17, 'EXDEV'],
	[32, 'EBUSY'],
	[33, 'EBUSY'],
	[50, 'ENOTSUP'],
	[80, 'EEXIST'],
	[183, 'EEXIST'],
])

/**
 * Loads a function that renames a file or folder in one step, unless anything is at `destination`: then it throws `EEXIST`.
 * Node's `rename` replaces a file that is there, and an empty folder on Linux and macOS.
 *
 * The function also throws `EXDEV` if `destination` is on another drive, and `ENOTSUP` if its file system doesn't support this.
 *
 * This isn't loaded when the app starts, so that the app can still start and update itself if loading it fails.
 */
export const loadRenameWithoutReplacing = _.once(async (): Promise<(source: string, destination: string) => void> => {
	const { default: koffi } = await import('koffi')

	if (process.platform === 'win32') {
		const kernel32 = koffi.load('kernel32.dll')
		const moveFile = kernel32.func('int __stdcall MoveFileExW(str16 source, str16 destination, uint32_t flags)')
		const getLastError = kernel32.func('uint32_t __stdcall GetLastError()')
		return (source, destination) => {
			// Without flags, it neither replaces anything nor copies to another drive
			if (!moveFile(toNamespacedPath(source), toNamespacedPath(destination), 0)) {
				const error: number = getLastError()
				throwRenameError(windowsErrorCodes.get(error) ?? `Windows error ${error}`, source, destination)
			}
		}
	}

	if (process.platform === 'darwin') {
		const RENAME_EXCL = 4
		const rename = koffi.load('libSystem.B.dylib').func('int renamex_np(str source, str destination, unsigned int flags)')
		return (source, destination) => {
			if (rename(source, destination, RENAME_EXCL) !== 0) {
				throwRenameError(getSystemErrorName(-koffi.errno()), source, destination)
			}
		}
	}

	const AT_FDCWD = -100
	const RENAME_NOREPLACE = 1
	const rename = koffi.load('libc.so.6').func(
		'int renameat2(int sourceFolder, str source, int destinationFolder, str destination, unsigned int flags)',
	)
	return (source, destination) => {
		if (rename(AT_FDCWD, source, AT_FDCWD, destination, RENAME_NOREPLACE) !== 0) {
			const code = getSystemErrorName(-koffi.errno())
			// Linux reports these if the file system or the kernel doesn't support the flag
			throwRenameError(['EINVAL', 'ENOSYS'].includes(code) ? 'ENOTSUP' : code, source, destination)
		}
	}
})

function throwRenameError(code: string, source: string, destination: string): never {
	throw Object.assign(new Error(`${code}: rename '${source}' -> '${destination}'`), { code })
}
