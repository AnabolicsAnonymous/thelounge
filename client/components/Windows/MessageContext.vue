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
				:data-chan-type="channel?.type"
				aria-label="Message context"
				role="tabpanel"
			>
				<!-- Rendered even when the channel cannot be resolved, so there is a way back. -->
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
						<!-- Says why the view came back empty. -->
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
	line-height: 1.2; /* the header's 45px line-height would stretch the button */
}

/* Mirrors the channel view's highlight rules (scoped to data-type="channel").
   In a query every message is a highlight, so only the anchor is marked. */
#chat .chat-view[data-type="message-context"]:not([data-chan-type="query"]) .msg.highlight,
#chat .chat-view[data-type="message-context"] .msg.context-anchor {
	background-color: var(--highlight-bg-color);
	border-left: 5px solid var(--highlight-border-color);
}

/* Offsets the 5px border so the text column does not shift. */
#chat .chat-view[data-type="message-context"]:not([data-chan-type="query"]) .msg.highlight .time,
#chat .chat-view[data-type="message-context"] .msg.context-anchor .time {
	padding-left: 19px;
	color: #696969;
}

#chat .chat-view[data-type="message-context"]:not([data-chan-type="query"]) .msg.highlight .content,
#chat .chat-view[data-type="message-context"] .msg.context-anchor .content {
	border-left: 1px solid var(--highlight-bg-color);
}

@media (max-width: 479px) {
	#chat .chat-view[data-type="message-context"]:not([data-chan-type="query"]) .msg.highlight,
	#chat .chat-view[data-type="message-context"] .msg.context-anchor {
		padding-left: 5px;
	}

	#chat
		.chat-view[data-type="message-context"]:not([data-chan-type="query"])
		.msg.highlight
		.time,
	#chat .chat-view[data-type="message-context"] .msg.context-anchor .time {
		padding-left: 0;
	}

	#chat
		.chat-view[data-type="message-context"]:not([data-chan-type="query"])
		.msg.highlight
		.content,
	#chat .chat-view[data-type="message-context"] .msg.context-anchor .content {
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

// Monotonic across mounts so a stale response is never taken for the current one.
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

		// Owned by the socket-event module, which also raises timeouts.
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

			// No row ids to match on; the window is centred on the anchor.
			return ctx.messages[Math.floor(ctx.messages.length / 2)];
		});

		const anchorTime = computed(() =>
			anchorMessage.value ? localetime(anchorMessage.value.time) : ""
		);

		// Paging resumes from a storage id.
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

			// router.ts clears activeChannel for non-RoutedChat routes; restore it for the sidebar.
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

			// Not smooth: the position must be final before the view is seen.
			target.scrollIntoView({block: "center"});
			target.classList.add("context-anchor");

			if (highlightTimer !== null) {
				clearTimeout(highlightTimer);
			}

			highlightTimer = setTimeout(() => {
				highlightTimer = null;
				target.classList.remove("context-anchor");
			}, 2000);
		};

		const load = () => {
			clearMessageContextError();

			if (!chan.value) {
				// Unknown channel: clear the previous visit's window; the template explains.
				store.commit("clearMessageContext");
				return;
			}

			// Route query parameters are strings.
			const rawDbId = route.query.dbId ? Number(route.query.dbId) : NaN;
			const dbId = Number.isFinite(rawDbId) ? rawDbId : undefined;
			const msgid = route.query.msgid ? String(route.query.msgid) : undefined;
			const chanId = chan.value.channel.id;

			hasScrolledToAnchor.value = false;
			restoreScrollAfterLoad.value = false;

			if (dbId === undefined && !msgid) {
				// Nothing to look up; report it rather than show an empty window.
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

		// Failures are usually transient, so allow a retry.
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

				// Keep the message the user was reading in place after the prepend.
				el.scrollTop = oldScrollTop.value + el.scrollHeight - oldChatHeight.value;
			}
		});

		// The component is reused when only the query changes, so onMounted does not
		// re-run. One watcher over all sources, so one navigation fetches one window.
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

			// Also disarms the pending timeout.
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
