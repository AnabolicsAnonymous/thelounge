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
						<!-- Observed instead of the sticky button, which never leaves the viewport. -->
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

// Rows the store returns per page; a full page means there may be more.
const SEARCH_PAGE_SIZE = 100;

// The next page loads this far before the user reaches the oldest result.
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
		// The scroll container is behind a v-if, so it can be swapped out.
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

		// The store nulls the page size when a search starts, so "No results found."
		// does not show while a request is in flight.
		const hasResponse = computed(() => store.state.messageSearchPageSize !== null);

		// Not shown for a partial page: the server stopped early.
		const showNoResults = computed(
			() =>
				!messages.value.length &&
				!isSearching.value &&
				hasResponse.value &&
				!store.state.messageSearchPartial
		);

		// Where the next (older) page resumes from; results are oldest first.
		// Undefined when a first page timed out empty, so only a new search helps.
		const nextCursor = computed<SearchCursor | undefined>(() => {
			const oldest = messages.value[0];

			if (!oldest || oldest.dbId === undefined) {
				return undefined;
			}

			return {time: new Date(oldest.time).getTime(), id: oldest.dbId};
		});

		const moreResultsAvailable = computed(() => {
			const pageSize = store.state.messageSearchPageSize;

			if (pageSize === null) {
				return false;
			}

			// A timed-out page is not the end of the history.
			if (store.state.messageSearchPartial) {
				return true;
			}

			// A short page is the end of the history.
			if (pageSize < SEARCH_PAGE_SIZE) {
				return false;
			}

			// Paging is keyset: it needs a storage id on the oldest result.
			return nextCursor.value !== undefined;
		});

		// Do not auto-retry a page that timed out; the user asks explicitly.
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

		// Scrolls back to the result the user jumped from. The id is a parameter
		// because the caller clears the store marker before this runs.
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
			// This watcher still fires while navigating away, before unmount, with the
			// route already pointing elsewhere; do not search for an empty term then.
			if (route.name !== "SearchResults") {
				return;
			}

			if (!network.value || !channel.value) {
				return;
			}

			const jumpedTo = store.state.messageSearchJumpedTo;

			// Returning from a jump (marker set) reuses the held results.
			if (
				!force &&
				jumpedTo !== null &&
				store.state.messageSearchResults &&
				!store.state.messageSearchPendingQuery &&
				resultsMatchRoute()
			) {
				offset.value = store.state.messageSearchLastQuery?.offset ?? 0;

				// Consume the marker so the next visit searches afresh.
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

			// One page in flight at a time; the observer can fire repeatedly.
			if (store.state.messageSearchPendingQuery || !store.state.isConnected) {
				return;
			}

			const cursor = nextCursor.value;

			// No row to resume from (first page timed out empty): "older" re-runs the search.
			if (!cursor) {
				doSearch(true);
				return;
			}

			// Only seeds display ids; the cursor below moves the window.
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

		// Rebinds and re-arms the observer: it only reports changes, so unobserve/observe
		// re-delivers the current state when the sentinel is still in view.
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
			// Selections, links and nicks handle their own clicks.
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
				// Nothing to look the message up by.
				return;
			}

			store.commit("messageSearchJumpedTo", message.id);

			void router.push({
				name: "MessageContext",
				params: {id: String(chan.value.channel.id)},
				query,
			});
		};

		// One watcher, so a navigation that changes both runs one search.
		watch(
			() => [route.params.id, route.query] as const,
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
					// Keep the viewport still after the prepend.
					const currentChatHeight = el.scrollHeight;
					el.scrollTop = oldScrollTop.value + currentChatHeight - oldChatHeight.value;
				}
			}

			// After the scroll fix-up, so the sentinel is measured in its final place.
			await syncObserver();
		});

		// A search sent on the old socket is never answered after a reconnect; re-run it.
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

		// Arm the observer while more pages exist; drop it once the history runs out.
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
			// Results are kept for the way back from a jump; clearSearchState() runs when the query changes.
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
