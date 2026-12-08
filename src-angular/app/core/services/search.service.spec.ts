import { HttpHeaders, HttpRequest, provideHttpClient } from '@angular/common/http'
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing'
import { TestBed } from '@angular/core/testing'

import { environment } from 'src-angular/environments/environment'
import { AdvancedSearch, SearchResult } from 'src-shared/interfaces/search.interface'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SearchService } from './search.service'

const searchUrl = `${environment.apiUrl}/v1/search`
const advancedSearchUrl = `${environment.apiUrl}/v1/search/advanced`
const noResults: SearchResult = { found: 0, out_of: 0, page: 1, search_time_ms: 0, data: [] }
const nuMetal = { genre: { value: 'Nu Metal', exact: false, exclude: false } } as AdvancedSearch

describe('SearchService resending failed searches', () => {
	let service: SearchService
	let http: HttpTestingController
	let errors: unknown[]
	const recordError = { error: (err: unknown) => errors.push(err) }

	beforeEach(() => {
		vi.useFakeTimers()
		errors = []
		TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] })
		http = TestBed.inject(HttpTestingController)
		service = TestBed.inject(SearchService)
		http.expectOne('https://sources.clonehero.net/icons.json').flush([])
		// The service starts with a search for the newest charts.
		vi.advanceTimersByTime(0)
		http.expectOne(searchUrl).flush(noResults)
	})

	afterEach(() => {
		http.verify()
		vi.useRealTimers()
	})

	const fail = (request: TestRequest, status: number, headers = new HttpHeaders()) =>
		request.flush({ message: 'Error' }, { status, statusText: 'Error', headers })

	/** Asserts that no request goes out for `ms` milliseconds after the last one. */
	const expectNoneFor = (url: string, ms: number) => {
		vi.advanceTimersByTime(ms)
		http.expectNone(url)
	}

	it('does not resend an advanced search the API answered with a server error', () => {
		service.advancedSearch(nuMetal).subscribe(recordError)
		fail(http.expectOne(advancedSearchUrl), 500)

		expectNoneFor(advancedSearchUrl, 60_000)
		expect(errors).toHaveLength(1)
		expect(service.searchLoading()).toBe(false)
	})

	it.each([400, 404, 429, 500, 502, 504])('does not resend a search answered %i', status => {
		service.search('nu metal').subscribe(recordError)
		fail(http.expectOne(searchUrl), status)

		expectNoneFor(searchUrl, 60_000)
		expect(errors).toHaveLength(1)
		expect(service.searchLoading()).toBe(false)
	})

	it('resends a search answered 503 once the backoff the API asks for has passed', () => {
		service.advancedSearch(nuMetal).subscribe(recordError)
		fail(http.expectOne(advancedSearchUrl), 503, new HttpHeaders().set('Retry-After', '3').set('X-Search-Backoff-Ms', '2500'))

		expectNoneFor(advancedSearchUrl, 2499)
		vi.advanceTimersByTime(1)
		http.expectOne(advancedSearchUrl).flush(noResults)
		expect(errors).toHaveLength(0)
		expect(service.searchLoading()).toBe(false)
	})

	it('reads a 503 backoff from Retry-After when the API sends only that header', () => {
		service.search('nu metal').subscribe(recordError)
		fail(http.expectOne(searchUrl), 503, new HttpHeaders().set('Retry-After', '3'))

		expectNoneFor(searchUrl, 2999)
		vi.advanceTimersByTime(1)
		http.expectOne(searchUrl).flush(noResults)
		expect(errors).toHaveLength(0)
	})

	it('resends a search answered 503 four times, waiting twice as long each time, and then fails it', () => {
		service.advancedSearch(nuMetal).subscribe(recordError)
		fail(http.expectOne(advancedSearchUrl), 503)

		for (const delayMs of [1000, 2000, 4000, 8000]) {
			expectNoneFor(advancedSearchUrl, delayMs - 1)
			vi.advanceTimersByTime(1)
			fail(http.expectOne(advancedSearchUrl), 503)
		}

		expectNoneFor(advancedSearchUrl, 60_000)
		expect(errors).toHaveLength(1)
		expect(service.searchLoading()).toBe(false)
	})

	it('fails a search answered 503 at once when the API asks to wait longer than 30 seconds', () => {
		service.search('nu metal').subscribe(recordError)
		fail(http.expectOne(searchUrl), 503, new HttpHeaders().set('Retry-After', '31'))

		expectNoneFor(searchUrl, 60_000)
		expect(errors).toHaveLength(1)
	})

	it('resends a search that got no response, after a wait', () => {
		service.search('nu metal').subscribe(recordError)
		http.expectOne(searchUrl).error(new ProgressEvent('error'))

		expectNoneFor(searchUrl, 999)
		vi.advanceTimersByTime(1)
		http.expectOne(searchUrl).flush(noResults)
		expect(errors).toHaveLength(0)
	})

	it('sends a new search at once and stops resending the search it replaced', () => {
		const searchFor = (text: string) => (request: HttpRequest<unknown>) =>
			request.url === searchUrl && (request.body as { search: string }).search === text

		service.search('nu').subscribe(recordError)
		fail(http.expectOne(searchFor('nu')), 503)
		service.search('nu metal').subscribe(recordError)
		http.expectOne(searchFor('nu metal')).flush(noResults)

		expectNoneFor(searchUrl, 60_000)
		expect(errors).toHaveLength(0)
		expect(service.searchLoading()).toBe(false)
	})
})
