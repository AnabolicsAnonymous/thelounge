import {ref, watch} from "vue";

import socket from "../socket";
import {store} from "../store";
import type {MessageContextRequest, MessageContextResponse} from "../../../shared/types/storage";

// How many messages we ask for on each side of the anchor. Also the yardstick
// for "the store ran out": a side that comes back short has no more history.
export const CONTEXT_PAGE_SIZE = 100;

// How long to wait before calling a context request lost. The store's own
// statement timeout is 10s and the connection pool can queue behind other work,
// so this has to be comfortably longer than a slow-but-working request; it only
// exists to make sure the view stops claiming to be loading something that is
// never going to arrive.
const CONTEXT_TIMEOUT_MS = 30000;

// Why the last context request produced no messages, in words the user can act
// on. A null error is not the same as no error: it means "nothing has gone
// wrong", whereas the store having no `error` field at all is why this lives
// here rather than in messageContext.
//
// Kept outside the store deliberately — this is transport state, owned by the
// same module that owns the request/response correlation, and it has to be
// cleared by whoever arms the timeout.
export const messageContextError = ref<string | null>(null);

let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

function clearTimeoutHandle() {
	if (timeoutHandle !== null) {
		clearTimeout(timeoutHandle);
		timeoutHandle = null;
	}
}

// Stop waiting and say why. The context is left non-loading with no messages so
// the view drops its spinner; the reason is what turns a blank screen into an
// explanation.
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

// The single way to ask for a window. Emitting from the component directly is
// what left the view able to wait for ever: nothing armed a timeout, so a
// request the server dropped, or one sent over a socket that was not connected,
// showed as "Loading…" with no end and no explanation.
export function requestMessageContext(request: MessageContextRequest) {
	clearTimeoutHandle();
	messageContextError.value = null;

	if (!store.state.isConnected) {
		// Emitting now would buffer the request until reconnect and answer it
		// against a context the user has long since navigated away from.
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

	// An initial window, a "show older" and a "show newer" all arrive as the same
	// shape, and two jumps in the same channel are otherwise indistinguishable,
	// so the echoed requestId is the only thing that identifies a response. A
	// slow first response would otherwise overwrite a fast second one.
	//
	// requestId is compared loosely on purpose: it crosses the socket as JSON and
	// a proxy or a future caller that stringifies it must not silently strand
	// every response, which reads to the user as the jump never happening.
	if (!context || Number(context.requestId) !== Number(response.requestId)) {
		return;
	}

	if (Number(response.chan) !== Number(context.chanId)) {
		return;
	}

	clearTimeoutHandle();

	const messages = response.messages || [];

	// The server explains its own empty answers now. Keep the reason even when it
	// arrives alongside messages: a partial window with a note is more use than a
	// window that quietly pretends nothing went wrong.
	messageContextError.value = response.error ?? null;

	// Where the anchor sits in the returned window tells us how much history the
	// store had on either side of it. When the anchor cannot be located (a store
	// that does not return dbId), we deliberately claim neither end: the paging
	// buttons already hide themselves when the edge message has no dbId to page
	// from, so a false "there is more" is harmless while a false "that is all"
	// would hide history that exists.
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

	// Initial window. Messages are kept even when the anchor could not be pinned
	// down: the store resolved the surrounding conversation, and throwing it away
	// because we cannot highlight one line in it is how a working jump used to
	// render as "that message is no longer stored".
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

// A request that was in flight when the socket dropped can never be answered:
// the reconnect handler clears socket.sendBuffer, so it is not retried, and the
// server's reply has nowhere to land. Without this the view would sit on its
// spinner until the 30s timeout, blaming the store for a network problem.
watch(
	() => store.state.isConnected,
	(connected) => {
		if (!connected && timeoutHandle !== null) {
			fail("The connection dropped before that message could be loaded. Try again.");
		}
	}
);
