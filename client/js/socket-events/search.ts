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
		// The offset only seeds display ids; the cursor distinguishes pages.
		!sameCursor(pendingQuery.before, response.before)
	) {
		// This is a response from a search that we are not interested in.
		// The user may have entered a different search while one was still in flight.
		// We can simply drop it on the floor.
		return;
	}

	store.commit("messageSearchPendingQuery", null);
	// An empty page means the end; the accumulated count cannot show that.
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

// A search in flight when the socket drops is never answered; clear it so paging works.
function abandonPendingSearch() {
	if (store.state.messageSearchPendingQuery) {
		store.commit("messageSearchPendingQuery", null);
	}
}

socket.on("disconnect", abandonPendingSearch);
socket.on("connect_error", abandonPendingSearch);
