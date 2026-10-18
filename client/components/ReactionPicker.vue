<template>
	<div
		v-if="isOpen"
		ref="picker"
		class="reaction-picker"
		:style="style"
		tabindex="-1"
		@click.stop
		@keydown.esc="close"
	>
		<input
			ref="search"
			v-model="query"
			class="reaction-search"
			type="text"
			placeholder="Search, or type any reaction and press Enter"
			aria-label="Search reactions"
			@keydown.enter.prevent="submitTyped"
		/>
		<div class="reaction-grid">
			<button
				v-for="entry in visible"
				:key="entry.emoji + entry.name"
				type="button"
				class="reaction-choice"
				:title="entry.name"
				:aria-label="`React with ${entry.name}`"
				@click="pick(entry.emoji)"
			>
				{{ entry.emoji }}
			</button>
			<p v-if="visible.length === 0" class="reaction-empty">
				No match. Press Enter to react with “{{ query }}”.
			</p>
		</div>
	</div>
</template>

<style>
.reaction-picker {
	position: absolute;
	z-index: 1000;
	width: 300px;
	padding: 6px;
	border-radius: 6px;
	background: var(--window-bg-color);
	border: 1px solid var(--body-color-muted);
	box-shadow: 0 2px 8px rgb(0 0 0 / 30%);
}

.reaction-picker .reaction-search {
	width: 100%;
	margin-bottom: 6px;
	padding: 4px 6px;
	border: 1px solid var(--body-color-muted);
	border-radius: 4px;
	background: var(--body-bg-color);
	color: var(--body-color);
	font-size: 0.85em;
}

.reaction-picker .reaction-grid {
	display: flex;
	flex-wrap: wrap;
	gap: 2px;
	max-height: 190px;
	overflow-y: auto;
}

.reaction-picker .reaction-choice {
	width: 32px;
	height: 32px;
	border: 0;
	border-radius: 4px;
	background: transparent;
	font-size: 20px;
	line-height: 1;
	cursor: pointer;
}

.reaction-picker .reaction-choice:hover,
.reaction-picker .reaction-choice:focus {
	background: rgb(127 127 127 / 25%);
}

.reaction-picker .reaction-empty {
	margin: 4px 2px;
	font-size: 0.8em;
	opacity: 0.7;
}
</style>

<script lang="ts">
import {computed, defineComponent, nextTick, onMounted, onUnmounted, ref} from "vue";
import eventbus from "../js/eventbus";
import {sendReaction} from "../js/helpers/reactions";
import emojiMap from "../js/helpers/simplemap.json";
import type {ClientChan, ClientMessage, ClientNetwork} from "../js/types";

// Shown before the user types anything. The full set is searchable below, but a
// reaction is a quick gesture and these are what people reach for.
const COMMON = [
	"👍",
	"👎",
	"😂",
	"❤️",
	"🔥",
	"🎉",
	"👀",
	"🤔",
	"😅",
	"😭",
	"🙏",
	"💯",
	"✅",
	"❌",
	"🚀",
	"🫡",
	"😍",
	"😎",
	"🤣",
	"😱",
	"🙃",
	"😴",
	"🤯",
	"🥲",
	"👏",
	"🤝",
	"💪",
	"🧠",
	"☕",
	"🍕",
	"🐧",
	"💀",
];

type Entry = {emoji: string; name: string};

export default defineComponent({
	name: "ReactionPicker",
	setup() {
		const isOpen = ref(false);
		const picker = ref<HTMLElement | null>(null);
		const search = ref<HTMLInputElement | null>(null);
		const style = ref({left: "0px", top: "0px"});
		const query = ref("");
		let target: {
			message: ClientMessage;
			channel: ClientChan;
			network: ClientNetwork;
		} | null = null;

		// simplemap.json is the same emoji data the message autocomplete uses,
		// keyed by :name:. Reusing it avoids shipping a second copy.
		const all: Entry[] = Object.entries(emojiMap as Record<string, string>).map(
			([name, emoji]) => ({emoji, name})
		);

		const visible = computed<Entry[]>(() => {
			const q = query.value.trim().toLowerCase();

			if (!q) {
				return COMMON.map((emoji) => ({emoji, name: emoji}));
			}

			return all.filter((e) => e.name.includes(q)).slice(0, 96);
		});

		const close = () => {
			isOpen.value = false;
			query.value = "";
			target = null;
			document.removeEventListener("click", close);
		};

		const open = (data: {
			message: ClientMessage;
			channel: ClientChan;
			network: ClientNetwork;
		}) => {
			target = data;
			isOpen.value = true;
			query.value = "";

			// The click that chose "Add reaction" in the context menu is still
			// propagating. Registering the dismiss handler now would catch that same
			// click and shut the picker before it is ever painted, which looks
			// exactly like the menu closing and nothing happening.
			setTimeout(() => document.addEventListener("click", close), 0);

			void nextTick(() => {
				const el = picker.value;

				if (!el) {
					return;
				}

				// Anchor to the message, then keep the whole picker on screen.
				const anchor = document.getElementById(`msg-${data.message.id}`);
				const box = anchor?.getBoundingClientRect();
				const left = Math.min(box?.left ?? 8, window.innerWidth - el.offsetWidth - 8);
				const above = (box?.top ?? 0) - el.offsetHeight - 4;
				const top =
					above > 8
						? above
						: Math.min(
								(box?.bottom ?? 0) + 4,
								window.innerHeight - el.offsetHeight - 8
						  );

				style.value = {left: `${Math.max(8, left)}px`, top: `${Math.max(8, top)}px`};
				search.value?.focus();
			});
		};

		const pick = (emoji: string) => {
			if (target) {
				sendReaction(target.network, target.channel, target.message, emoji, false);
			}

			close();
		};

		// The spec puts no restriction on a reaction's value, so a typed word is
		// as valid as an emoji.
		const submitTyped = () => {
			const typed = query.value.trim();

			if (typed) {
				pick(visible.value.length === 1 ? visible.value[0].emoji : typed);
			}
		};

		onMounted(() => {
			eventbus.on("reaction:pick", open);
			eventbus.on("escapekey", close);
		});

		onUnmounted(() => {
			eventbus.off("reaction:pick", open);
			eventbus.off("escapekey", close);
			document.removeEventListener("click", close);
		});

		return {isOpen, picker, search, style, query, visible, pick, submitTyped, close};
	},
});
</script>
