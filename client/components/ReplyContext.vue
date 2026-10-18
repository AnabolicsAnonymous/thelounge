<template>
	<component
		:is="parentInHistory ? 'div' : 'span'"
		:class="[
			'reply-context',
			{
				disabled: !parentInHistory,
				tooltipped: !parentInHistory,
				'tooltipped-e': !parentInHistory,
			},
		]"
		:role="parentInHistory ? 'button' : undefined"
		:tabindex="parentInHistory ? 0 : undefined"
		:aria-label="!parentInHistory ? 'Original message is no longer in scrollback' : undefined"
		@click="onClick"
		@keydown.enter.prevent="parentInHistory ? $emit('scroll-to-parent') : undefined"
		@keydown.space.prevent="parentInHistory ? $emit('scroll-to-parent') : undefined"
	>
		<span class="reply-context-icon" aria-hidden="true" />
		<template v-if="message.replyToNick">
			<span class="reply-context-nick">{{ message.replyToNick }}</span>
			<span v-if="message.replyToText" class="reply-context-text">{{
				message.replyToText
			}}</span>
		</template>
		<span v-else class="reply-context-unknown">In reply to a message</span>
	</component>
</template>

<script lang="ts">
import {defineComponent, PropType} from "vue";
import type {ClientMessage} from "../js/types";

export default defineComponent({
	name: "ReplyContext",
	props: {
		message: {type: Object as PropType<ClientMessage>, required: true},
		parentInHistory: {type: Boolean, required: true},
	},
	emits: ["scroll-to-parent"],
	setup(props, {emit}) {
		// Only swallow the click when there is something to scroll to. A disabled
		// preview still occupies the top of .content, and in the search-results
		// window the row wrapper listens for clicks to jump to the message — an
		// unconditional .stop would eat that click and emit nothing.
		const onClick = (e: MouseEvent) => {
			if (!props.parentInHistory) {
				return;
			}

			e.stopPropagation();
			emit("scroll-to-parent");
		};

		return {
			onClick,
		};
	},
});
</script>
