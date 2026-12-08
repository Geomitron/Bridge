import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { Injectable, signal, computed } from '@angular/core'

import _ from 'lodash'
import { catchError, filter, MonoTypeOperatorFunction, retry, tap, throwError, timer } from 'rxjs'
import { Difficulty, Instrument } from 'scan-chart'
import { environment } from 'src-angular/environments/environment'
import { AdvancedSearch, ChartData, SearchResult } from 'src-shared/interfaces/search.interface'
import { DrumTypeName } from 'src-shared/UtilFunctions'

/*
 * Bridge searches through version 1 of the Chorus Encore API, `POST /v1/search` and `POST /v1/search/advanced`. The
 * comments below cite the sections of its reference: https://docs.enchor.us/share/t5o47xcvg9/p/chorus-encore-api-mw9yIWymT0
 */

const resultsPerPage = 25

/** How many times a failed search is resent, when its failure is likely to pass. */
const maxSearchRetries = 4
/** The wait before a failed search is first resent. Each later resend waits twice as long. */
const firstSearchRetryDelayMs = 1000
/** A search the API asks to hold off for longer than this fails instead of waiting. */
const maxSearchRetryDelayMs = 30000

/**
 * Resends a failed search only when its failure is likely to pass: the API answered 503 because it is shedding load,
 * or no response arrived (status 0, such as a dropped connection). Each resend waits at least as long as the API's
 * backoff headers ask, and twice as long as the one before. Every other failure fails at once: a 4xx, a 500, or a
 * 504 (the search ran too long, and would again). A search that a newer search replaced is not resent. The API
 * reference's "Limits" section describes these answers.
 */
function retryTransientSearchFailures<T>(isSuperseded: () => boolean): MonoTypeOperatorFunction<T> {
	return retry({
		count: maxSearchRetries,
		delay: (err: unknown, retryCount: number) => {
			if (!(err instanceof HttpErrorResponse) || (err.status !== 0 && err.status !== 503)) {
				return throwError(() => err)
			}
			const delayMs = Math.max(getRequestedBackoffMs(err), firstSearchRetryDelayMs * 2 ** (retryCount - 1))
			if (delayMs > maxSearchRetryDelayMs) {
				return throwError(() => err)
			}
			// A search replaced during the wait ends without a result or an error: the newer search owns the loading state.
			return timer(delayMs).pipe(filter(() => !isSuperseded()))
		},
	})
}

/** @returns the wait the API asked for in its `X-Search-Backoff-Ms` (milliseconds) or `Retry-After` (seconds) header, or 0. */
function getRequestedBackoffMs(err: HttpErrorResponse) {
	const backoffMs = Number(err.headers.get('X-Search-Backoff-Ms'))
	if (Number.isFinite(backoffMs) && backoffMs > 0) {
		return backoffMs
	}
	const retryAfterSeconds = Number(err.headers.get('Retry-After'))
	return Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 0
}

/** One invalid field of a search the API rejected. `message` is meant to be shown to the user as the API sent it. */
export interface AdvancedSearchError {
	message: string
	path: (string | number)[]
}

function isAdvancedSearchError(value: unknown): value is AdvancedSearchError {
	return _.isPlainObject(value)
		&& typeof (value as Partial<AdvancedSearchError>).message === 'string'
		&& Array.isArray((value as Partial<AdvancedSearchError>).path)
		&& (value as AdvancedSearchError).path.every(part => typeof part === 'string' || typeof part === 'number')
}

/**
 * @returns the invalid fields in the API's 400 response body `{ message: { message, path }[] }` (the API reference's
 * "Limits" section), or none if `body` has another shape.
 */
function parseAdvancedSearchErrors(body: unknown): AdvancedSearchError[] {
	const messages = _.isPlainObject(body) ? (body as { message?: unknown }).message : undefined
	return Array.isArray(messages) ? messages.filter(isAdvancedSearchError) : []
}

@Injectable({
	providedIn: 'root',
})
export class SearchService {

	readonly searchLoading = signal(false)
	readonly songsResponse = signal<Partial<SearchResult>>({})
	readonly currentPage = signal(1)
	readonly isDefaultSearch = signal(true)
	readonly isAdvancedSearch = signal(false)
	readonly lastAdvancedSearch = signal<AdvancedSearch | null>(null)
	/** What the API rejected in the last advanced search. Empty when that search was accepted, and after any other search. */
	readonly advancedSearchErrors = signal<AdvancedSearchError[]>([])

	readonly groupedSongs = signal<ChartData[][]>([])

	readonly availableIcons = signal<string[]>([])

	// Form control signals
	readonly searchValue = signal('')
	readonly instrument = signal<Instrument | null>(
		(localStorage.getItem('instrument') === 'null' ? null : localStorage.getItem('instrument')) as Instrument | null
	)
	readonly difficulty = signal<Difficulty | null>(
		(localStorage.getItem('difficulty') === 'null' ? null : localStorage.getItem('difficulty')) as Difficulty | null
	)
	readonly drumType = signal<DrumTypeName | null>(
		(localStorage.getItem('drumType') === 'null' ? null : localStorage.getItem('drumType')) as DrumTypeName | null
	)
	readonly drumsReviewed = signal<boolean>((localStorage.getItem('drumsReviewed') ?? 'false') === 'true')

	readonly sortDirection = signal<'asc' | 'desc'>('asc')
	readonly sortColumn = signal<'name' | 'artist' | 'album' | 'genre' | 'year' | 'charter' | 'length' | 'modifiedTime' | null>(null)

	// Signal for notifying components of search events
	readonly searchEvent = signal<{ type: 'new' | 'update'; response: Partial<SearchResult> } | null>(null)

	readonly areMorePages = computed(() => {
		const response = this.songsResponse()
		const songs = this.groupedSongs()
		return response?.page && songs.length === response.page * resultsPerPage
	})

	/** Counts the searches started, so that a failed search can tell a newer one replaced it. */
	private latestSearchId = 0

	constructor(private http: HttpClient) {
		this.http.get<{ "name": string; "sha1": string }[]>('https://sources.clonehero.net/icons.json').subscribe(result => {
			this.availableIcons.set(result.map(r => r.name))
		})

		// Perform initial search
		setTimeout(() => {
			this.search().subscribe()
		}, 0)
	}

	setInstrument(value: Instrument | null) {
		this.instrument.set(value)
		localStorage.setItem('instrument', `${value}`)
		if (this.songsResponse().page) {
			this.search(this.searchValue() || '*').subscribe()
		}
	}

	setDifficulty(value: Difficulty | null) {
		this.difficulty.set(value)
		localStorage.setItem('difficulty', `${value}`)
		if (this.songsResponse().page) {
			this.search(this.searchValue() || '*').subscribe()
		}
	}

	setDrumType(value: DrumTypeName | null) {
		this.drumType.set(value)
		localStorage.setItem('drumType', `${value}`)
		if (this.songsResponse().page) {
			this.search(this.searchValue() || '*').subscribe()
		}
	}

	setDrumsReviewed(value: boolean) {
		this.drumsReviewed.set(value)
		localStorage.setItem('drumsReviewed', `${value}`)
		if (this.songsResponse()?.page) {
			this.search(this.searchValue() || '*').subscribe()
		}
	}

	/**
	 * General search, `POST /v1/search` (the API reference's "General search" section).
	 *
	 * If fetching the next page, set `nextPage=true` to incremement the page count in the search.
	 *
	 * Leave the search term blank to fetch the songs with charts most recently added.
	 */
	public search(search = '*', nextPage = false) {
		this.searchLoading.set(true)
		this.isDefaultSearch.set(search === '*')
		this.isAdvancedSearch.set(false)
		this.advancedSearchErrors.set([])

		if (nextPage) {
			this.currentPage.update(p => p + 1)
		} else {
			this.currentPage.set(1)
		}

		const searchId = ++this.latestSearchId
		return this.http.post<SearchResult>(`${environment.apiUrl}/v1/search`, {
			search,
			per_page: resultsPerPage,
			page: this.currentPage(),
			instrument: this.instrument(),
			difficulty: this.difficulty(),
			drumType: this.drumType(),
			drumsReviewed: this.drumsReviewed(),
			sort: this.sortColumn() !== null ? { type: this.sortColumn(), direction: this.sortDirection() } : null,
			source: 'bridge',
		}).pipe(
			retryTransientSearchFailures(() => searchId !== this.latestSearchId),
			catchError(err => {
				this.searchLoading.set(false)
				console.log(err)
				return throwError(() => err)
			}),
			tap(response => {
				this.searchLoading.set(false)

				if (!nextPage) {
					// Don't reload results if they are the same
					if (this.groupedSongs().length > 0 && hasSameResults(this.songsResponse(), response)) {
						return
					} else {
						this.groupedSongs.set([])
					}
				}
				this.songsResponse.set(response)

				const newGroups = _.chain(response.data)
					.groupBy(c => c.songId ?? -1 * c.chartId)
					.values()
					.value()

				this.groupedSongs.update(songs => [...songs, ...newGroups])

				this.searchEvent.set({
					type: nextPage ? 'update' : 'new',
					response,
				})
			})
		)
	}

	/** Advanced search, `POST /v1/search/advanced` (the API reference's "Advanced search" section). */
	public advancedSearch(search: AdvancedSearch, nextPage = false) {
		this.searchLoading.set(true)
		this.isDefaultSearch.set(false)
		this.isAdvancedSearch.set(true)
		this.lastAdvancedSearch.set(search)
		this.advancedSearchErrors.set([])

		if (nextPage) {
			this.currentPage.update(p => p + 1)
		} else {
			this.currentPage.set(1)
		}

		const searchId = ++this.latestSearchId
		return this.http.post<{ data: SearchResult['data']; found: number }>(`${environment.apiUrl}/v1/search/advanced`, {
			per_page: resultsPerPage,
			page: this.currentPage(),
			...search,
		}).pipe(
			retryTransientSearchFailures(() => searchId !== this.latestSearchId),
			catchError(err => {
				this.searchLoading.set(false)
				console.log(err)
				if (err.status === 400) {
					this.showRejectedAdvancedSearch(err.error)
				}
				return throwError(() => err)
			}),
			tap(response => {
				this.searchLoading.set(false)

				if (!nextPage) {
					// Don't reload results if they are the same
					if (this.groupedSongs().length > 0 && hasSameResults(this.songsResponse(), response)) {
						return
					} else {
						this.groupedSongs.set([])
					}
				}

				this.songsResponse.set(response)

				const newGroups = _.chain(response.data)
					.groupBy(c => c.songId ?? -1 * c.chartId)
					.values()
					.value()

				this.groupedSongs.update(songs => [...songs, ...newGroups])

				this.searchEvent.set({
					type: nextPage ? 'update' : 'new',
					response,
				})
			})
		)
	}

	/** Shows why the API rejected an advanced search, and clears the results of the search before it, which no longer match the form. */
	private showRejectedAdvancedSearch(body: unknown) {
		this.advancedSearchErrors.set(parseAdvancedSearchErrors(body))
		const response = { found: 0, data: [] }
		this.groupedSongs.set([])
		this.songsResponse.set(response)
		this.searchEvent.set({ type: 'new', response })
	}

	public getNextSearchPage() {
		if (this.areMorePages() && !this.searchLoading()) {
			if (this.isAdvancedSearch()) {
				this.advancedSearch(this.lastAdvancedSearch()!, true).subscribe()
			} else {
				this.search(this.searchValue() || '*', true).subscribe()
			}
		}
	}

	public reloadSearch() {
		if (this.isAdvancedSearch()) {
			const lastSearch = this.lastAdvancedSearch()!
			lastSearch.sort = this.sortColumn() !== null ? { type: this.sortColumn()!, direction: this.sortDirection() } : null
			this.lastAdvancedSearch.set(lastSearch)
			this.advancedSearch(lastSearch, false).subscribe()
		} else {
			this.search(this.searchValue() || '*', false).subscribe()
		}
	}
}

/**
 * @returns true if `next` has the same charts in the same order, and the same `found` count, as `current`.
 * Changing only the sort returns the same charts in a new order, so the order counts.
 */
function hasSameResults(current: Partial<SearchResult>, next: Pick<SearchResult, 'data' | 'found'>) {
	return current.found === next.found
		&& _.isEqual(current.data?.map(chart => chart.chartId), next.data.map(chart => chart.chartId))
}
