/** Characters that the .sng format doesn't allow in a file name. The slashes lead to other folders; on Windows, `:` names a hidden stream. */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARACTER = /[<>:"/\\|?*\x00-\x1f\x7f]/

/** Windows drops these from the end of a name, so the file would get another name. This includes the folders `.` and `..`. */
const DROPPED_ENDING = /[. ]$/

/** Windows opens a device instead of a file for these, with any extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(\.|$)/i

/**
 * Returns `true` if a file from a .sng file can be extracted to a folder under exactly this name, without leaving the folder.
 *
 * The .sng format sets these rules for every platform. This differs from it in two ways:
 * - Two consecutive periods are accepted where they are harmless, because the encoder doesn't enforce that rule.
 * - A name can't include a subfolder, because Chorus only makes .sng files of flat folders.
 */
export function isSafeFileName(name: string) {
	return name !== '' && !FORBIDDEN_CHARACTER.test(name) && !DROPPED_ENDING.test(name) && !WINDOWS_DEVICE.test(name)
}
