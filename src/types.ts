export interface DiscordUser {
	id: string;
	username: string;
	global_name?: string;
}

interface DiscordMedia {
	url: string;
	content_type?: string;
}

export interface DiscordEmbed {
	title?: string;
	description?: string;
	author?: { name: string };
	fields?: { name: string; value: string }[];
	footer?: { text: string };
	image?: DiscordMedia;
	thumbnail?: DiscordMedia;
	components?: DiscordComponent[];
}

export interface DiscordComponent {
	label?: string;
	description?: string;
	content?: string;
	media?: DiscordMedia;
	items?: DiscordComponent[];
	accessory?: DiscordComponent;
	components?: DiscordComponent[];
}

interface DiscordMessage {
	content?: string;
	author: DiscordUser;
	message_snapshots?: { message: Omit<DiscordMessage, "author"> }[];
	attachments?: DiscordMedia[];
	embeds?: DiscordEmbed[];
	components?: DiscordComponent[];
}

export interface Interaction {
	id: string;
	type: number;
	token: string;
	guild_id?: string;
	channel_id: string;
	member?: { nick?: string; user: DiscordUser };
	user?: DiscordUser;
	data: {
		name?: string;
		target_id?: string;
		custom_id?: string;
		options?: { name: string; value: string }[];
		resolved?: {
			messages?: Record<string, DiscordMessage>;
			attachments?: Record<string, DiscordMedia>;
		};
		components?: { components?: { custom_id: string; value: string }[] }[];
	};
}

export interface GeminiPart {
	text?: string;
	inlineData?: {
		mimeType: string;
		data: string;
	};
	thought?: boolean;
}

export interface GeminiHistoryItem {
	role: string;
	parts: GeminiPart[];
}

export interface GeminiResponse {
	candidates?: {
		content?: { parts?: GeminiPart[] };
		finishReason?: string;
	}[];
	promptFeedback?: { blockReason?: string };
	error?: { message?: string };
}

export interface AskJob {
	prompt: string;
	token: string;
	channelId: string;
	displayMessage: string;
	imageUrls: string[];
}

export interface Env {
	DISCORD_PUBLIC_KEY: string;
	DISCORD_APPLICATION_ID: string;
	GEMINI_API_KEY: string;
	SYSTEM_PROMPT?: string;
	GEMINI_MODEL?: string;
	GEMINI_THINKING_LEVEL?: string;
	MEMORY_KV: KVNamespace;
	ASK_WORKFLOW: Workflow<AskJob>;
}
