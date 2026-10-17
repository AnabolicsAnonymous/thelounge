import socket from "../socket";
import {store} from "../store";
import type {SearchCursor} from "../../../shared/types/storage";

function sameCursor(a?: SearchCursor, b?: SearchCursor) {
	if (!a || !b) {
		return !a && !b;
	}

	return a.time === b.time && a.id === b.id;
}

socket.on("search:results", (response) => {
	const pendingQuery = store.state.messageSearchPendingQuery;

	if (
		!pendingQuery ||
		pendingQuery.channelName !== response.channelName ||
		pendingQuery.networkUuid !== response.networkUuid ||
		pendingQuery.offset !== response.offset ||
		pendingQuery.searchTerm !== response.searchTerm ||
		// The offset is only a display-id seed now, so two pages can legitimately
		// carry the same one. The cursor is what actually distinguishes them.
		!sameCursor(pendingQuery.before, response.before)
	) {
		// This is a response from a search that we are not interested in.
		// The user may have entered a different search while one was still in flight.
		// We can simply drop it on the floor.
		return;
	}

	store.commit("messageSearchPendingQuery", null);
	// The store tells us how many rows it found; an empty page means we reached
	// the end, which the accumulated result count cannot express.
	store.commit("messageSearchPageSize", response.pageSize ?? response.results.length);
	store.commit("messageSearchPartial", !!response.partial);
	store.commit("messageSearchLastQuery", {
		searchTerm: response.searchTerm,
		networkUuid: response.networkUuid,
		channelName: response.channelName,
		offset: response.offset,
		before: response.before,
	});

	if (store.state.messageSearchResults) {
		store.commit("addMessageSearchResults", response);
		return;
	}

	store.commit("messageSearchResults", {results: response.results});
});

// A search that was in flight when the socket dropped has no response coming:
// the server answers on the socket that asked, and reconnecting gives us a new
// one. Left set, the pending query keeps the pager disabled and blocks the
// scroll-triggered auto-load for the rest of the session, which looks exactly
// like search having run out of results.
function abandonPendingSearch() {
	if (store.state.messageSearchPendingQuery) {
		store.commit("messageSearchPendingQuery", null);
	}
}

socket.on("disconnect", abandonPendingSearch);
socket.on("connect_error", abandonPendingSearch);
