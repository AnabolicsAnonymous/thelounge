import {ref, watch} from "vue";

import socket from "../socket";
import {store} from "../store";
import type {MessageContextRequest, MessageContextResponse} from "../../../shared/types/storage";

// Messages requested on each side of the anchor; a shorter side has no more history.
export const CONTEXT_PAGE_SIZE = 100;

// Must stay comfortably above the store's 10s statement timeout.
const CONTEXT_TIMEOUT_MS = 30000;

// Why the last context request produced no messages, in words the user can act on.
// Transport state, kept here with the request/response correlation.
export const messageContextError = ref<string | null>(null);

let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

function clearTimeoutHandle() {
	if (timeoutHandle !== null) {
		clearTimeout(timeoutHandle);
		timeoutHandle = null;
	}
}

// Stop waiting and say why.
function fail(reason: string) {
	clearTimeoutHandle();
	messageContextError.value = reason;

	const context = store.state.messageContext;

	if (!context) {
		return;
	}

	store.commit("messageContext", {
		...context,
		loading: false,
	});
}

// The single way to ask for a window; it arms the timeout.
export function requestMessageContext(request: MessageContextRequest) {
	clearTimeoutHandle();
	messageContextError.value = null;

	if (!store.state.isConnected) {
		// Emitting while disconnected would buffer a request that is stale by reconnect.
		fail("You are not connected to the server, so this message cannot be loaded.");
		return;
	}

	timeoutHandle = setTimeout(() => {
		timeoutHandle = null;
		fail("The server did not answer in time. Try again.");
	}, CONTEXT_TIMEOUT_MS);

	socket.emit("msg:context", request);
}

export function clearMessageContextError() {
	clearTimeoutHandle();
	messageContextError.value = null;
}

socket.on("msg:context", (response: MessageContextResponse & {error?: string}) => {
	const context = store.state.messageContext;

	// The echoed requestId is the only thing that tells responses apart, so a slow
	// reply cannot overwrite a newer one. It may arrive as a string.
	if (!context || Number(context.requestId) !== Number(response.requestId)) {
		return;
	}

	if (Number(response.chan) !== Number(context.chanId)) {
		return;
	}

	clearTimeoutHandle();

	const messages = response.messages || [];

	// Keep the server's reason even when messages came back too (partial window).
	messageContextError.value = response.error ?? null;

	// The anchor's position shows how much history exists on each side. If it
	// cannot be located, claim neither end: a false "more" is harmless, a false
	// "that is all" would hide history.
	const anchorIndex =
		response.anchorDbId === null || response.anchorDbId === undefined
			? -1
			: messages.findIndex((message) => message.dbId === response.anchorDbId);

	if (context.direction === "older") {
		const olderCount = anchorIndex >= 0 ? anchorIndex : CONTEXT_PAGE_SIZE;
		store.commit("prependMessageContext", {
			messages,
			atEnd: olderCount < CONTEXT_PAGE_SIZE,
		});
		return;
	}

	if (context.direction === "newer") {
		const newerCount = anchorIndex >= 0 ? messages.length - anchorIndex - 1 : CONTEXT_PAGE_SIZE;
		store.commit("appendMessageContext", {
			messages,
			atEnd: newerCount < CONTEXT_PAGE_SIZE,
		});
		return;
	}

	// Initial window. Keep the messages even if the anchor could not be located.
	store.commit("messageContext", {
		...context,
		anchorDbId: response.anchorDbId ?? null,
		messages,
		loading: false,
		atOldest: messages.length === 0 || (anchorIndex >= 0 && anchorIndex < CONTEXT_PAGE_SIZE),
		atNewest:
			messages.length === 0 ||
			(anchorIndex >= 0 && messages.length - anchorIndex - 1 < CONTEXT_PAGE_SIZE),
	});
});

// A request in flight when the socket drops is never answered, so fail it now.
watch(
	() => store.state.isConnected,
	(connected) => {
		if (!connected && timeoutHandle !== null) {
			fail("The connection dropped before that message could be loaded. Try again.");
		}
	}
);
