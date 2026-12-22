export interface DiscordUser {
	id?: string;
	username?: string;
	global_name?: string;
}

export interface DiscordAttachment {
	url: string;
	content_type?: string;
}

interface DiscordEmbedImage {
	url: string;
	proxy_url?: string;
	content_type?: string;
}

export interface DiscordEmbed {
	title?: string;
	description?: string;
	author?: { name: string };
	fields?: { name: string; value: string }[];
	footer?: { text: string };
	image?: DiscordEmbedImage;
	thumbnail?: DiscordEmbedImage;
}

export interface DiscordMessage {
	content?: string;
	author?: DiscordUser;
	message_snapshots?: { message: DiscordMessage }[];
	attachments?: DiscordAttachment[];
	embeds?: DiscordEmbed[];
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

export interface AskJob {
	prompt: string;
	token: string;
	channelId: string;
	displayMessage?: string;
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
