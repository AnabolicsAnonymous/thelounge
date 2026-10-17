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
				data-type="message-context"
				aria-label="Message context"
				role="tabpanel"
			>
				<!-- Rendered even when the channel cannot be resolved: without it a
				     stale link is a blank page with no way out but the browser's own
				     back button. -->
				<div class="header">
					<SidebarToggle />
					<span v-if="channel" class="title"
						>Context in <span class="channel-name">{{ channel.name }}</span></span
					>
					<span v-else class="title">Context</span>
					<span class="topic">{{ anchorTime }}</span>
					<button class="btn context-action" @click="goBack">Back</button>
					<button v-if="channel" class="btn context-action" @click="jumpToPresent">
						Jump to present
					</button>
				</div>
				<div v-if="!channel" class="chat-content">
					<div class="chat" tabindex="-1">
						<div class="context-status">
							<p>That channel is no longer open, so its history cannot be shown.</p>
						</div>
					</div>
				</div>
				<div v-else class="chat-content">
					<div ref="chat" class="chat" tabindex="-1">
						<div v-show="canLoadOlder" class="show-more">
							<button
								class="btn"
								:disabled="loading || !store.state.isConnected"
								@click="loadOlder"
							>
								<span v-if="loading">Loading…</span>
								<span v-else>Show older messages</span>
							</button>
						</div>

						<div v-if="loading && !messages.length" class="context-status">
							Loading…
						</div>
						<!-- The whole point of this block: every way this view can come
						     back empty now says which one it was, with a way forward.
						     Silence here is what "I click and nothing happens" was. -->
						<div v-else-if="error" class="context-status context-error">
							<p>{{ error }}</p>
							<p class="context-actions">
								<button class="btn" @click="retry">Try again</button>
								<button class="btn" @click="goBack">Back</button>
							</p>
						</div>
						<div v-else-if="!messages.length" class="context-status">
							<p>There is nothing stored around that message.</p>
							<button class="btn" @click="goBack">Back</button>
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
								class="context-result"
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

						<div v-show="canLoadNewer" class="show-more">
							<button
								class="btn"
								:disabled="loading || !store.state.isConnected"
								@click="loadNewer"
							>
								<span v-if="loading">Loading…</span>
								<span v-else>Show newer messages</span>
							</button>
						</div>
					</div>
				</div>
			</div>
		</div>
	</div>
</template>

<style>
.chat-view[data-type="message-context"] .context-status {
	padding: 10px;
	text-align: center;
}

/* The error has to read as an error at a glance, or it is just more grey text
   in a view the user already believes is broken. */
.chat-view[data-type="message-context"] .context-error {
	color: #e74c3c;
}

.chat-view[data-type="message-context"] .context-actions {
	display: flex;
	gap: 5px;
	justify-content: center;
	margin-top: 10px;
}

.chat-view[data-type="message-context"] .header .context-action {
	margin: 0 0 0 5px;
	padding: 4px 6px;
	flex-shrink: 0;
}

/* style.css scopes every highlight rule to data-type="channel", so both the
   jumped-to flash and a real ping would render as nothing at all in this view.
   Values mirror those rules exactly. */
#chat .chat-view[data-type="message-context"] .msg.highlight {
	background-color: var(--highlight-bg-color);
	border-left: 5px solid var(--highlight-border-color);
}

/* The 5px border above would shift the text column, so the timestamp gives
   back exactly that much of its 24px base padding. */
#chat .chat-view[data-type="message-context"] .msg.highlight .time {
	padding-left: 19px;
	color: #696969;
}

#chat .chat-view[data-type="message-context"] .msg.highlight .content {
	border-left: 1px solid var(--highlight-bg-color);
}

/* The three rules above are more specific than the mobile reset in style.css,
   so they survive into the narrow layout unless spelled out again here. This
   mirrors exactly what that file already does for the channel view. */
@media (max-width: 479px) {
	#chat .chat-view[data-type="message-context"] .msg.highlight {
		padding-left: 5px;
	}

	#chat .chat-view[data-type="message-context"] .msg.highlight .time {
		padding-left: 0;
	}

	#chat .chat-view[data-type="message-context"] .msg.highlight .content {
		border-left: 0;
	}
}
</style>

<script lang="ts">
import eventbus from "../../js/eventbus";

import SidebarToggle from "../SidebarToggle.vue";
import Message from "../Message.vue";
import DateMarker from "../DateMarker.vue";
import localetime from "../../js/helpers/localetime";
import {computed, defineComponent, nextTick, onUnmounted, onMounted, ref, watch} from "vue";
import type {ClientMessage} from "../../js/types";

import {useStore} from "../../js/store";
import {useRoute, useRouter} from "vue-router";
import {switchToChannel} from "../../js/router";
import {
	CONTEXT_PAGE_SIZE,
	clearMessageContextError,
	messageContextError,
	requestMessageContext,
} from "../../js/socket-events/context";

// Monotonic across mounts, because a response from a previous visit must not be
// mistaken for the current one.
let nextRequestId = 1;

export default defineComponent({
	name: "MessageContext",
	components: {
		SidebarToggle,
		Message,
		DateMarker,
	},
	setup() {
		const store = useStore();
		const route = useRoute();
		const router = useRouter();

		const chat = ref<HTMLDivElement>();

		const oldScrollTop = ref(0);
		const oldChatHeight = ref(0);
		const restoreScrollAfterLoad = ref(false);
		const hasScrolledToAnchor = ref(false);

		let highlightTimer: ReturnType<typeof setTimeout> | null = null;

		const context = computed(() => store.state.messageContext);
		const messages = computed(() => context.value?.messages || []);
		const loading = computed(() => !!context.value?.loading);

		// Whatever went wrong last, in words. Owned by the socket-event module
		// because that is where the request is armed and where a timeout can fire
		// with no response to hang the reason off.
		const error = computed(() => messageContextError.value);

		const chan = computed(() => {
			const chanId = parseInt(String(route.params.id || ""), 10);
			return store.getters.findChannel(chanId);
		});

		const network = computed(() => chan.value?.network || null);
		const channel = computed(() => chan.value?.channel || null);

		const anchorMessage = computed(() => {
			const ctx = context.value;

			if (!ctx || !ctx.messages.length) {
				return null;
			}

			if (ctx.anchorDbId !== null) {
				const byDbId = ctx.messages.find((message) => message.dbId === ctx.anchorDbId);

				if (byDbId) {
					return byDbId;
				}
			}

			const msgid = route.query.msgid ? String(route.query.msgid) : null;

			if (msgid) {
				const byMsgid = ctx.messages.find((message) => message.msgid === msgid);

				if (byMsgid) {
					return byMsgid;
				}
			}

			// No row ids to match on. The window is centred on the anchor, so the
			// middle of it is the closest we can get.
			return ctx.messages[Math.floor(ctx.messages.length / 2)];
		});

		const anchorTime = computed(() =>
			anchorMessage.value ? localetime(anchorMessage.value.time) : ""
		);

		// Paging needs a storage id to resume from, so a message without one is a
		// dead end no matter what the store said about there being more.
		const canLoadOlder = computed(
			() =>
				!!context.value && !context.value.atOldest && messages.value[0]?.dbId !== undefined
		);

		const canLoadNewer = computed(
			() =>
				!!context.value &&
				!context.value.atNewest &&
				messages.value[messages.value.length - 1]?.dbId !== undefined
		);

		const setActiveChannel = () => {
			if (!chan.value) {
				return;
			}

			// router.ts drops activeChannel for anything that is not RoutedChat, and
			// without putting it back the sidebar loses its selection while this view
			// is open.
			store.commit("activeChannel", chan.value);
		};

		const shouldDisplayDateMarker = (message: ClientMessage, id: number) => {
			const previousMessage = messages.value[id - 1];

			if (!previousMessage) {
				return true;
			}

			return new Date(previousMessage.time).getDay() !== new Date(message.time).getDay();
		};

		const scrollToAnchor = () => {
			const el = chat.value;
			const anchor = anchorMessage.value;

			if (!el || !anchor) {
				return;
			}

			const target = el.querySelector(`#msg-${CSS.escape(String(anchor.id))}`);

			if (!target) {
				return;
			}

			const wasHighlighted = target.classList.contains("highlight");

			// No smooth scrolling here: this runs as the view appears, and the
			// position has to be final before the user sees it rather than animating
			// from wherever the fresh container happened to start.
			target.scrollIntoView({block: "center"});
			target.classList.add("highlight");

			if (highlightTimer !== null) {
				clearTimeout(highlightTimer);
			}

			highlightTimer = setTimeout(() => {
				highlightTimer = null;

				// Don't reset a highlight the message already had (a ping match)
				if (!wasHighlighted) {
					target.classList.remove("highlight");
				}
			}, 2000);
		};

		const load = () => {
			clearMessageContextError();

			if (!chan.value) {
				// The route points at a channel this client does not have. The
				// template says so; committing nothing here would leave whatever the
				// previous visit loaded on screen underneath that message.
				store.commit("clearMessageContext");
				return;
			}

			// Route query parameters are strings, so this is "12345" and has to be
			// converted before it goes anywhere near a comparison with a row id.
			const rawDbId = route.query.dbId ? Number(route.query.dbId) : NaN;
			const dbId = Number.isFinite(rawDbId) ? rawDbId : undefined;
			const msgid = route.query.msgid ? String(route.query.msgid) : undefined;
			const chanId = chan.value.channel.id;

			hasScrolledToAnchor.value = false;
			restoreScrollAfterLoad.value = false;

			if (dbId === undefined && !msgid) {
				// Nothing to look up, so there is nothing to wait for either. Said
				// out loud rather than shown as an empty window, because a link that
				// lost its query string looks identical to a message that is gone.
				store.commit("messageContext", {
					chanId,
					requestId: 0,
					direction: "initial",
					anchorDbId: null,
					messages: [],
					loading: false,
					atOldest: true,
					atNewest: true,
				});
				messageContextError.value =
					"This link does not say which message to jump to, so there is nothing to load.";
				return;
			}

			const requestId = nextRequestId++;

			store.commit("messageContext", {
				chanId,
				requestId,
				direction: "initial",
				anchorDbId: null,
				messages: [],
				loading: true,
				atOldest: false,
				atNewest: false,
			});

			requestMessageContext({
				target: chanId,
				dbId,
				msgid,
				before: CONTEXT_PAGE_SIZE,
				after: CONTEXT_PAGE_SIZE,
				requestId,
			});
		};

		const loadOlder = () => {
			const ctx = context.value;
			const oldest = messages.value[0];

			if (!ctx || ctx.loading || !chat.value || !oldest || oldest.dbId === undefined) {
				return;
			}

			oldScrollTop.value = chat.value.scrollTop;
			oldChatHeight.value = chat.value.scrollHeight;
			restoreScrollAfterLoad.value = true;

			const requestId = nextRequestId++;
			store.commit("messageContextPending", {requestId, direction: "older"});

			requestMessageContext({
				target: ctx.chanId,
				dbId: oldest.dbId,
				before: CONTEXT_PAGE_SIZE,
				after: 0,
				requestId,
			});
		};

		const loadNewer = () => {
			const ctx = context.value;
			const newest = messages.value[messages.value.length - 1];

			if (!ctx || ctx.loading || !newest || newest.dbId === undefined) {
				return;
			}

			const requestId = nextRequestId++;
			store.commit("messageContextPending", {requestId, direction: "newer"});

			requestMessageContext({
				target: ctx.chanId,
				dbId: newest.dbId,
				before: 0,
				after: CONTEXT_PAGE_SIZE,
				requestId,
			});
		};

		const goBack = () => {
			if (window.history.length > 1) {
				router.back();
				return;
			}

			if (channel.value) {
				switchToChannel(channel.value);
			}
		};

		const jumpToPresent = () => {
			if (channel.value) {
				switchToChannel(channel.value);
			}
		};

		// A failed jump is usually a transient one — a reconnect, a database that
		// was busy — so the user gets to ask again without retracing their search.
		const retry = () => {
			load();
		};

		watch(messages, async () => {
			if (!messages.value.length) {
				return;
			}

			if (!hasScrolledToAnchor.value) {
				hasScrolledToAnchor.value = true;
				await nextTick();
				scrollToAnchor();
				return;
			}

			if (restoreScrollAfterLoad.value) {
				restoreScrollAfterLoad.value = false;
				await nextTick();

				const el = chat.value;

				if (!el) {
					return;
				}

				// Prepending pushes everything down; keep the message the user was
				// looking at where it was.
				el.scrollTop = oldScrollTop.value + el.scrollHeight - oldChatHeight.value;
			}
		});

		// Vue Router reuses this component instance when only the query changes, so
		// a jump made from inside this view never re-runs onMounted and the view
		// would sit there showing the previous window.
		//
		// One watcher over all three, not one per source: jumping to a mention in
		// another channel changes the channel and the anchor together, and two
		// watchers would both fire in the same flush and buy two server windows
		// for one navigation, the first of which is then thrown away.
		watch(
			() => [route.params.id, route.query.dbId, route.query.msgid] as const,
			() => {
				setActiveChannel();
				load();
			}
		);

		onMounted(() => {
			setActiveChannel();
			load();

			eventbus.on("escapekey", goBack);
		});

		onUnmounted(() => {
			eventbus.off("escapekey", goBack);

			if (highlightTimer !== null) {
				clearTimeout(highlightTimer);
			}

			// Also disarms the pending timeout, so leaving the view cannot leave a
			// timer behind that fires an error into the next visit.
			clearMessageContextError();
			store.commit("clearMessageContext");
		});

		return {
			chat,
			store,
			route,
			network,
			channel,
			messages,
			loading,
			error,
			anchorTime,
			canLoadOlder,
			canLoadNewer,
			shouldDisplayDateMarker,
			loadOlder,
			loadNewer,
			goBack,
			jumpToPresent,
			retry,
		};
	},
});
</script>
