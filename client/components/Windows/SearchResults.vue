<template>
	<div id="chat-container" class="window">
		<div
			id="chat"
			:class="{
				'time-seconds': store.state.settings.showSeconds,
				'time-12h': store.state.settings.use12hClock,
			}"
		>
			<div
				class="chat-view"
				data-type="search-results"
				aria-label="Search results"
				role="tabpanel"
			>
				<div v-if="network && channel" class="header">
					<SidebarToggle />
					<span class="title"
						>Searching in <span class="channel-name">{{ channel.name }}</span> for</span
					>
					<span class="topic">{{ route.query.q }}</span>
					<MessageSearchForm :network="network" :channel="channel" />
					<button
						class="close"
						aria-label="Close search window"
						title="Close search window"
						@click="closeSearch"
					/>
				</div>
				<div v-if="network && channel" class="chat-content">
					<div ref="chat" class="chat" tabindex="-1">
						<!-- What the observer watches. Deliberately not the button: the
						     button is sticky, so it never leaves the viewport and would
						     report itself as intersecting for ever. -->
						<div ref="topSentinel" class="search-sentinel" aria-hidden="true" />

						<div v-show="moreResultsAvailable" class="show-more">
							<button
								ref="loadMoreButton"
								:disabled="
									!!store.state.messageSearchPendingQuery ||
									!store.state.isConnected
								"
								class="btn"
								@click="loadOlder"
							>
								<span v-if="store.state.messageSearchPendingQuery">Loading…</span>
								<span v-else-if="store.state.messageSearchPartial">Try again</span>
								<span v-else>Show older messages</span>
							</button>
						</div>

						<div v-if="isSearching && !messages.length" class="search-status">
							Searching…
						</div>
						<div v-else-if="showNoResults" class="search-status">No results found.</div>
						<div v-if="store.state.messageSearchPartial" class="search-notice">
							The server gave up on this search before it finished, so this is not the
							whole answer. Use “Try again” to keep looking further back, or narrow
							the term.
						</div>
						<div
							class="messages"
							role="log"
							aria-live="polite"
							aria-relevant="additions"
						>
							<div
								v-for="(message, id) in messages"
								:key="message.id"
								class="result"
								@click="jump(message, $event)"
							>
								<DateMarker
									v-if="shouldDisplayDateMarker(message, id)"
									:key="message.id + '-date'"
									:message="message"
								/>
								<Message
									:key="message.id"
									:channel="channel"
									:network="network"
									:message="message"
									:data-id="message.id"
								/>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	</div>
</template>

<style>
.channel-name {
	font-weight: 700;
}

.chat-view[data-type="search-results"] .result {
	cursor: pointer;
}
</style>

<script lang="ts">
import socket from "../../js/socket";
import eventbus from "../../js/eventbus";

import SidebarToggle from "../SidebarToggle.vue";
import Message from "../Message.vue";
import MessageSearchForm from "../MessageSearchForm.vue";
import DateMarker from "../DateMarker.vue";
import {watch, computed, defineComponent, nextTick, ref, onMounted, onUnmounted} from "vue";
import type {ClientMessage} from "../../js/types";

import {useStore} from "../../js/store";
import {useRoute, useRouter} from "vue-router";
import {switchToChannel} from "../../js/router";
import {SearchCursor, SearchQuery} from "../../../shared/types/storage";

// Rows the store returns per page. A page that comes back full means it stopped
// at the limit, so there is more to fetch.
const SEARCH_PAGE_SIZE = 100;

// The next page starts loading this far before the user actually reaches the
// oldest result, so scrolling up stays continuous instead of stopping dead at
// the top of the list while a request goes out.
const AUTOLOAD_MARGIN = "300px 0px 0px 0px";

export default defineComponent({
	name: "SearchResults",
	components: {
		SidebarToggle,
		Message,
		DateMarker,
		MessageSearchForm,
	},
	setup() {
		const store = useStore();
		const route = useRoute();
		const router = useRouter();

		const chat = ref<HTMLDivElement>();

		const loadMoreButton = ref<HTMLButtonElement>();
		const topSentinel = ref<HTMLDivElement>();
		const resultsObserver = ref<IntersectionObserver | null>(null);
		// The observer is bound to a root element for its lifetime, and the scroll
		// container is behind a v-if, so it can be swapped out under us.
		const observedRoot = ref<HTMLDivElement | null>(null);

		const offset = ref(0);
		const oldScrollTop = ref(0);
		const oldChatHeight = ref(0);

		const messages = computed(() => {
			const results = store.state.messageSearchResults?.results;

			if (!results) {
				return [];
			}

			return results;
		});

		const chan = computed(() => {
			const chanId = parseInt(String(route.params.id || ""), 10);
			return store.getters.findChannel(chanId);
		});

		const network = computed(() => {
			if (!chan.value) {
				return null;
			}

			return chan.value.network;
		});

		const channel = computed(() => {
			if (!chan.value) {
				return null;
			}

			return chan.value.channel;
		});

		const searchTerm = computed(() => String(route.query.q || ""));

		const isSearching = computed(() => !!store.state.messageSearchPendingQuery);

		// A response for the current query has landed. Until it has there is
		// nothing to call empty, and the store nulls the page size when a new
		// search starts — which is what keeps "No results found." from flashing
		// over a search, or over an auto-load, that is still in flight.
		const hasResponse = computed(() => store.state.messageSearchPageSize !== null);

		// Not shown for a partial page: the server stopped early rather than
		// reaching the end, so "no results" would be a claim it never made.
		const showNoResults = computed(
			() =>
				!messages.value.length &&
				!isSearching.value &&
				hasResponse.value &&
				!store.state.messageSearchPartial
		);

		// Where the next (older) page resumes from. Results are oldest first, so
		// the oldest row we hold is messages[0]. Undefined means we have nothing to
		// resume from, which happens when a first page timed out before it found
		// anything — the only way on from there is to run the search again.
		const nextCursor = computed<SearchCursor | undefined>(() => {
			const oldest = messages.value[0];

			if (!oldest || oldest.dbId === undefined) {
				return undefined;
			}

			return {time: new Date(oldest.time).getTime(), id: oldest.dbId};
		});

		const moreResultsAvailable = computed(() => {
			const pageSize = store.state.messageSearchPageSize;

			// Nothing has come back yet, so there is nothing to page from either.
			if (pageSize === null) {
				return false;
			}

			// A timed-out page is not the end of the history, it is the server
			// giving up part way through one. Hiding the control here is what left
			// the user stuck with no way to ask for the rest.
			if (store.state.messageSearchPartial) {
				return true;
			}

			// The store tells us how many rows the last page held. A short page is
			// the end of the history; the accumulated result count cannot say that,
			// because an empty page leaves it unchanged.
			if (pageSize < SEARCH_PAGE_SIZE) {
				return false;
			}

			// Paging is keyset now, so without a storage id on the oldest result
			// there is nothing to resume from.
			return nextCursor.value !== undefined;
		});

		// Scrolling to the top must not re-fire a statement that just timed out —
		// it would time out again, once per scroll, against a multi-million row
		// table. After a partial page the user has to ask for it deliberately.
		const canAutoLoad = computed(
			() =>
				moreResultsAvailable.value &&
				!store.state.messageSearchPartial &&
				nextCursor.value !== undefined
		);

		const setActiveChannel = () => {
			if (!chan.value) {
				return;
			}

			store.commit("activeChannel", chan.value);
		};

		const closeSearch = () => {
			if (!channel.value) {
				return;
			}

			switchToChannel(channel.value);
		};

		const shouldDisplayDateMarker = (message: ClientMessage, id: number) => {
			const previousMessage = messages.value[id - 1];

			if (!previousMessage) {
				return true;
			}

			return new Date(previousMessage.time).getDay() !== new Date(message.time).getDay();
		};

		const clearSearchState = () => {
			offset.value = 0;
			store.commit("messageSearchResults", null);
			store.commit("messageSearchPendingQuery", null);
			store.commit("messageSearchLastQuery", null);
			store.commit("messageSearchPageSize", null);
			store.commit("messageSearchPartial", false);
			store.commit("messageSearchJumpedTo", null);
		};

		const jumpToBottom = async () => {
			await nextTick();

			const el = chat.value;

			if (!el) {
				return;
			}

			el.scrollTop = el.scrollHeight;
		};

		// Put the user back on the result they jumped from rather than at the
		// bottom of a list they had already scrolled through. The id is passed in
		// rather than read from the store, because the caller clears the marker as
		// it consumes it and this runs after an await.
		const restoreScrollPosition = async (jumpedTo: number | null) => {
			await nextTick();

			const el = chat.value;

			if (!el) {
				return;
			}

			const target =
				jumpedTo === null ? null : el.querySelector(`#msg-${CSS.escape(String(jumpedTo))}`);

			if (target) {
				target.scrollIntoView({block: "center"});
				return;
			}

			el.scrollTop = el.scrollHeight;
		};

		const resultsMatchRoute = () => {
			const last = store.state.messageSearchLastQuery;

			return !!(
				last &&
				network.value &&
				channel.value &&
				last.networkUuid === network.value.uuid &&
				last.channelName === channel.value.name &&
				last.searchTerm === searchTerm.value
			);
		};

		const doSearch = (force = false) => {
			// Route watchers are pre-flush: Vue runs them when the route ref changes,
			// which is BEFORE it unmounts this component. So navigating away — which
			// is exactly what clicking a result to jump does — fires the query
			// watcher one last time while we are still mounted, with the route
			// already pointing elsewhere. Without this guard that final call runs a
			// search for an empty term and wipes the results we are about to come
			// back to.
			if (route.name !== "SearchResults") {
				return;
			}

			if (!network.value || !channel.value) {
				return;
			}

			const jumpedTo = store.state.messageSearchJumpedTo;

			// Returning from a jump remounts this component with the same query.
			// Re-running the search would make the user pay for the whole scan a
			// second time for results we are still holding, so reuse them; the
			// jumped-from marker is what tells us this is a return and not a fresh
			// visit that should see messages sent in the meantime.
			if (
				!force &&
				jumpedTo !== null &&
				store.state.messageSearchResults &&
				!store.state.messageSearchPendingQuery &&
				resultsMatchRoute()
			) {
				offset.value = store.state.messageSearchLastQuery?.offset ?? 0;

				// Consume the marker: it means "this one visit is a return from a
				// jump". Left set, it would still be there on the next visit to the
				// same query and serve those stale results instead of searching.
				store.commit("messageSearchJumpedTo", null);
				void restoreScrollPosition(jumpedTo);
				return;
			}

			clearSearchState(); // this is a new search, so we need to clear anything before that
			const query: SearchQuery = {
				networkUuid: network.value.uuid,
				channelName: channel.value.name,
				searchTerm: searchTerm.value,
				offset: offset.value,
			};
			store.commit("messageSearchPendingQuery", query);
			socket.emit("search", query);
		};

		const reSearch = () => doSearch(true);

		const loadOlder = () => {
			if (!network.value || !channel.value || !moreResultsAvailable.value) {
				return;
			}

			// One page in flight at a time. The observer can fire repeatedly while a
			// request is out — a resize, a prepend, the user scrolling — and every
			// extra emit is another index walk over the whole channel.
			if (store.state.messageSearchPendingQuery || !store.state.isConnected) {
				return;
			}

			const cursor = nextCursor.value;

			// Only reachable after a first page that timed out with nothing in it,
			// so there is no row to resume from and "older" means the search itself.
			if (!cursor) {
				doSearch(true);
				return;
			}

			// Still bumped, but only to seed the display ids of the next page; the
			// cursor below is what actually moves the window.
			offset.value += SEARCH_PAGE_SIZE;

			if (chat.value) {
				oldScrollTop.value = chat.value.scrollTop;
				oldChatHeight.value = chat.value.scrollHeight;
			}

			const query: SearchQuery = {
				networkUuid: network.value.uuid,
				channelName: channel.value.name,
				searchTerm: searchTerm.value,
				offset: offset.value,
				before: cursor,
			};
			store.commit("messageSearchPendingQuery", query);
			socket.emit("search", query);
		};

		const onSentinelObserved = (entries: IntersectionObserverEntry[]) => {
			for (const entry of entries) {
				if (entry.isIntersecting) {
					loadOlder();
				}
			}
		};

		// Rebinds the observer to the current scroll container and, more
		// importantly, re-arms it. An IntersectionObserver only reports *changes*,
		// so a sentinel that never left the viewport after a load would never
		// report again and paging would stall at whatever the first page left on
		// screen; unobserve/observe re-delivers the current state instead.
		const syncObserver = async () => {
			await nextTick();

			const el = chat.value;
			const sentinel = topSentinel.value;

			if (!el || !sentinel || !window.IntersectionObserver) {
				return;
			}

			if (!resultsObserver.value || observedRoot.value !== el) {
				resultsObserver.value?.disconnect();
				resultsObserver.value = new window.IntersectionObserver(onSentinelObserved, {
					root: el,
					rootMargin: AUTOLOAD_MARGIN,
				});
				observedRoot.value = el;
			}

			resultsObserver.value.unobserve(sentinel);

			if (!canAutoLoad.value) {
				return;
			}

			resultsObserver.value.observe(sentinel);
		};

		const jump = (message: ClientMessage, event: MouseEvent) => {
			// A click that ends a text selection, or that lands on a link or a nick,
			// belongs to that element. Same rule Message.vue applies before opening
			// its context menu.
			const target = event.target as HTMLElement | null;

			if (
				(window.getSelection()?.toString().length ?? 0) > 0 ||
				target?.closest("a, img, .user")
			) {
				return;
			}

			if (!chan.value) {
				return;
			}

			const query: {dbId?: string; msgid?: string; from: string} = {from: "search"};

			if (message.dbId !== undefined) {
				query.dbId = String(message.dbId);
			} else if (message.msgid) {
				query.msgid = message.msgid;
			} else {
				// Nothing to look the message up by, so a jump could only land on the
				// "no longer stored" empty state.
				return;
			}

			store.commit("messageSearchJumpedTo", message.id);

			void router.push({
				name: "MessageContext",
				params: {id: String(chan.value.channel.id)},
				query,
			});
		};

		watch(
			() => route.params.id,
			() => {
				doSearch();
				setActiveChannel();
			}
		);

		watch(
			() => route.query,
			() => {
				doSearch();
				setActiveChannel();
			}
		);

		watch(messages, async () => {
			if (!offset.value) {
				await jumpToBottom();
			} else {
				await nextTick();

				const el = chat.value;

				if (el) {
					// Hold the viewport still over the content the user was already
					// reading: the prepended page grew the scroll height above them.
					const currentChatHeight = el.scrollHeight;
					el.scrollTop = oldScrollTop.value + currentChatHeight - oldChatHeight.value;
				}
			}

			// Only after the scroll has been fixed up, so the sentinel is measured
			// where it ends up rather than where the prepend briefly put it.
			await syncObserver();
		});

		// Reconnecting hands us a new socket, and the answer to a search issued on
		// the old one is never delivered — socket-events/search.ts drops the
		// pending query for that reason. Without this the view sits empty with no
		// spinner and no results until the user retypes the query.
		watch(
			() => store.state.isConnected,
			(connected) => {
				if (
					connected &&
					!store.state.messageSearchResults &&
					!store.state.messageSearchPendingQuery
				) {
					doSearch(true);
				}
			}
		);

		// Covers both ends of "there is more to fetch": arm the observer once a
		// first page says so, and drop it the moment a page says the history ran
		// out, so an idle search view is not holding an observer for nothing.
		watch(canAutoLoad, () => {
			void syncObserver();
		});

		onMounted(() => {
			setActiveChannel();
			doSearch();

			void syncObserver();

			eventbus.on("escapekey", closeSearch);
			eventbus.on("re-search", reSearch);
		});

		onUnmounted(() => {
			resultsObserver.value?.disconnect();
			resultsObserver.value = null;
			observedRoot.value = null;

			eventbus.off("escapekey", closeSearch);
			eventbus.off("re-search", reSearch);
			// Deliberately not clearing the results: jumping to a message unmounts
			// this view, and throwing them away here means the way back is a second
			// full search. clearSearchState() runs when the query actually changes.
		});

		return {
			chat,
			loadMoreButton,
			topSentinel,
			messages,
			moreResultsAvailable,
			isSearching,
			showNoResults,
			network,
			channel,
			route,
			offset,
			store,
			setActiveChannel,
			closeSearch,
			shouldDisplayDateMarker,
			doSearch,
			loadOlder,
			jumpToBottom,
			jump,
		};
	},
});
</script>
