<template>
	<div v-if="grouped.length > 0" class="msg-reactions">
		<button
			v-for="group in grouped"
			:key="group.reaction"
			type="button"
			class="reaction"
			:class="{mine: group.mine}"
			:title="group.nicks.join(', ')"
			:aria-label="`${group.reaction} by ${group.nicks.join(', ')}`"
			@click.stop="toggle(group)"
		>
			<span class="reaction-emoji">{{ group.reaction }}</span>
			<span class="reaction-count">{{ group.nicks.length }}</span>
		</button>
	</div>
</template>

<!-- Styled in client/css/style.css under `#chat .msg`. -->

<script lang="ts">
import {computed, defineComponent, PropType} from "vue";
import type {ClientChan, ClientMessage, ClientNetwork} from "../js/types";
import {sendReaction} from "../js/helpers/reactions";

// `seen` holds the folded nicks already counted for this emoji.
type Group = {reaction: string; nicks: string[]; seen: Set<string>; mine: boolean};

export default defineComponent({
	name: "MessageReactions",
	props: {
		message: {type: Object as PropType<ClientMessage>, required: true},
		channel: {type: Object as PropType<ClientChan>, required: true},
		network: {type: Object as PropType<ClientNetwork>, required: true},
	},
	setup(props) {
		// Grouped by reaction, in order of first use.
		const grouped = computed<Group[]>(() => {
			const groups = new Map<string, Group>();
			// Reaction nicks are case-insensitive, so compare folded.
			const ownNick = props.network.nick.toLowerCase();

			for (const reaction of [...(props.message.reactions ?? [])].sort(
				(a, b) => a.time - b.time
			)) {
				let group = groups.get(reaction.reaction);

				if (!group) {
					group = {reaction: reaction.reaction, nicks: [], seen: new Set(), mine: false};
					groups.set(reaction.reaction, group);
				}

				const folded = reaction.nick.toLowerCase();

				// Merged history can repeat a (nick, reaction) pair; count it once.
				if (group.seen.has(folded)) {
					continue;
				}

				group.seen.add(folded);
				group.nicks.push(reaction.nick);

				if (folded === ownNick) {
					group.mine = true;
				}
			}

			return [...groups.values()];
		});

		const toggle = (group: Group) => {
			sendReaction(props.network, props.channel, props.message, group.reaction, group.mine);
		};

		return {grouped, toggle};
	},
});
</script>
