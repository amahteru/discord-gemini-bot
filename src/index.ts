import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { verifyKey } from "discord-interactions";
import type {
	AskJob,
	DiscordComponent,
	DiscordEmbed,
	DiscordMessage,
	DiscordUser,
	Env,
	GeminiHistoryItem,
	GeminiPart,
} from "./types";

async function sendDiscordMessage(
	env: Env,
	token: string,
	content: string,
	method: "PATCH" | "POST" = "PATCH",
): Promise<void> {
	const suffix = method === "PATCH" ? "/messages/@original" : "";
	const res = await fetch(
		`https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${token}${suffix}`,
		{
			method,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
		},
	);
	if (!res.ok) {
		console.error(
			`Failed to send Discord message (${method}):`,
			res.status,
			await res.text(),
		);
	}
}

function formatEmbed(embed: DiscordEmbed): string {
	return [
		embed.author?.name,
		embed.title,
		embed.description,
		...(embed.fields ?? []).map((field) => `${field.name}: ${field.value}`),
		embed.footer?.text,
	]
		.filter(Boolean)
		.join("\n");
}

function flattenComponents(
	components: DiscordComponent[] = [],
): DiscordComponent[] {
	return components.flatMap((component) => [
		component,
		...flattenComponents(component.components),
		...flattenComponents(component.accessory && [component.accessory]),
	]);
}

function extractTargetMessage(
	data: {
		target_id: string;
		resolved?: { messages?: Record<string, DiscordMessage> };
	},
	userObj: DiscordUser | undefined,
): { text: string; images: string[] } | null {
	const targetMsg = data.resolved?.messages?.[data.target_id];
	if (!targetMsg) return null;

	const targetAuthor =
		targetMsg.author?.global_name ||
		targetMsg.author?.username ||
		"Unknown User";

	const forwarded = targetMsg.message_snapshots?.[0]?.message;
	const embeds = [...(targetMsg.embeds ?? []), ...(forwarded?.embeds ?? [])];
	const components = flattenComponents([
		...(targetMsg.components ?? []),
		...(forwarded?.components ?? []),
	]);
	const content = [
		targetMsg.content || forwarded?.content,
		...embeds.map(formatEmbed),
		...components.map((component) => component.content),
	]
		.filter(Boolean)
		.join("\n\n");
	const media = [
		...(targetMsg.attachments ?? []),
		...(forwarded?.attachments ?? []),
		...embeds.flatMap((embed) => [embed.image, embed.thumbnail]),
		...components.flatMap((component) => [
			component.media,
			...(component.items ?? []).map((item) => item.media),
		]),
	]
		.filter((item) => item !== undefined)
		.filter((item) => (item.content_type ?? "image/").startsWith("image/"))
		.map((item) => item.proxy_url || item.url);
	const images = [...new Set(media)];

	if (!content.trim() && images.length === 0) return null;

	let text: string;
	if (userObj?.id && targetMsg.author?.id === userObj.id) {
		text = content;
	} else {
		text = `(引用了 ${targetAuthor} 的消息: "${content}")`;
	}

	return { text, images };
}

function emptyMessageResponse(): Response {
	return Response.json({
		type: 4,
		data: { content: "这条消息没有可读取的文字或图片。", flags: 64 },
	});
}

const HELP_TEXT = [
	"**使用方法**",
	"- `/ask`：向 AI 提问，可以附带一张图片。",
	"- `/clear`：清除本频道的记忆，默认需要「管理消息」权限。",
	"- `/help`：显示这份说明。",
	"",
	"**右键菜单**",
	"右键（手机上长按）一条消息，选择「应用」：",
	"- **Ask Bot**：把这条消息直接发给 AI。",
	"- **Quote & Ask**：引用这条消息，再输入你的问题。",
	"",
	"同一个频道里的所有人共用一份对话记忆。",
].join("\n");

function formatMessageLink(interaction: {
	guild_id?: string;
	channel_id: string;
	data: { target_id: string };
}): string {
	const { guild_id, channel_id, data } = interaction;
	return `> [原消息](https://discord.com/channels/${guild_id || "@me"}/${channel_id}/${data.target_id})`;
}

function formatQuestion(question: string): string {
	return `> **提问:** ${question.replaceAll("\n", "\n> ")}`;
}

function getInteractionContext(interaction: {
	channel_id: string;
	member?: { nick?: string; user?: DiscordUser };
	user?: DiscordUser;
}): { channelId: string; userObj: DiscordUser | undefined; userName: string } {
	const userObj = interaction.member?.user || interaction.user;
	const userName =
		interaction.member?.nick ||
		userObj?.global_name ||
		userObj?.username ||
		"Unknown";
	return { channelId: interaction.channel_id, userObj, userName };
}

async function startAsk(env: Env, id: string, job: AskJob): Promise<void> {
	try {
		await env.ASK_WORKFLOW.create({ id, params: job });
	} catch (e) {
		console.error("Failed to start ask workflow:", e);
		await sendReply(env, job.token, [
			job.displayMessage,
			"启动任务失败，请稍后再试。",
		]).catch((e) => console.error("Failed to send error reply:", e));
	}
}

export class AskWorkflow extends WorkflowEntrypoint<Env, AskJob> {
	async run(
		event: Readonly<WorkflowEvent<AskJob>>,
		step: WorkflowStep,
	): Promise<void> {
		await step.do(
			"ask",
			{ retries: { limit: 0, delay: 0 }, timeout: "3 minutes" },
			() => handleAskCommand(this.env, event.payload),
		);
	}
}

export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}

		const signature = request.headers.get("x-signature-ed25519");
		const timestamp = request.headers.get("x-signature-timestamp");
		const body = await request.text();

		if (!signature || !timestamp || !env.DISCORD_PUBLIC_KEY) {
			return new Response("Missing headers or configuration", { status: 401 });
		}

		const isValidRequest = await verifyKey(
			body,
			signature,
			timestamp,
			env.DISCORD_PUBLIC_KEY,
		);

		if (!isValidRequest) {
			return new Response("Bad request signature", { status: 401 });
		}

		const interaction = JSON.parse(body);

		if (interaction.type === 1) {
			return Response.json({ type: 1 });
		}

		if (interaction.type === 2) {
			const commandName = interaction.data.name;
			const { channelId, userObj, userName } =
				getInteractionContext(interaction);

			if (commandName === "clear") {
				await env.MEMORY_KV.delete(`history_${channelId}`);
				return Response.json({
					type: 4,
					data: { content: "已清除本频道的记忆。" },
				});
			}

			if (commandName === "help") {
				return Response.json({
					type: 4,
					data: { content: HELP_TEXT, flags: 64 },
				});
			}

			if (commandName === "Quote & Ask") {
				const extracted = extractTargetMessage(interaction.data, userObj);
				if (!extracted) return emptyMessageResponse();

				const quoteKey = `quote_${interaction.id}`;
				const quoteData = JSON.stringify({
					text: extracted.text,
					images: extracted.images,
					link: formatMessageLink(interaction),
				});
				ctx.waitUntil(
					env.MEMORY_KV.put(quoteKey, quoteData, {
						expirationTtl: 300,
					}).catch((e) => console.error("Failed to save quote to KV:", e)),
				);

				return Response.json({
					type: 9,
					data: {
						title: "引用并提问",
						custom_id: `quote_ask_modal:${quoteKey}`,
						components: [
							{
								type: 1,
								components: [
									{
										type: 4,
										custom_id: "question",
										label: "你的问题",
										style: 2,
										min_length: 1,
										max_length: 1000,
										required: true,
									},
								],
							},
						],
					},
				});
			}

			if (commandName === "ask" || commandName === "Ask Bot") {
				let prompt = "";
				let imageUrls: string[] = [];
				let displayMessage: string;

				if (commandName === "ask") {
					const options = interaction.data.options;
					prompt =
						options?.find(
							(opt: { name: string; value: string }) => opt.name === "问题",
						)?.value || "";
					const attachmentId = options?.find(
						(opt: { name: string; value: string }) => opt.name === "图片",
					)?.value;
					const attachment =
						interaction.data.resolved?.attachments?.[attachmentId];
					if (attachment) imageUrls.push(attachment.url);
					displayMessage = [
						formatQuestion(prompt),
						...imageUrls.map((url) => `[图片](${url})`),
					].join("\n");
				} else {
					const extracted = extractTargetMessage(interaction.data, userObj);
					if (!extracted) return emptyMessageResponse();
					prompt = extracted.text;
					imageUrls = extracted.images;
					displayMessage = formatMessageLink(interaction);
				}

				const finalPrompt = `[用户 ${userName}]: ${prompt || "[图片]"}`;
				ctx.waitUntil(
					startAsk(env, interaction.id, {
						prompt: finalPrompt,
						token: interaction.token,
						channelId,
						displayMessage,
						imageUrls,
					}),
				);

				return Response.json({ type: 5 });
			}
		}

		if (interaction.type === 5) {
			const customId = interaction.data?.custom_id;
			if (customId?.startsWith("quote_ask_modal:")) {
				const quoteKey = customId.substring("quote_ask_modal:".length);
				const { channelId, userName } = getInteractionContext(interaction);

				ctx.waitUntil(
					(async () => {
						try {
							let quotedText = "(无法获取引用的消息，可能已过期)";
							let imageUrls: string[] = [];
							let displayPrefix = "";
							const rawQuote = await env.MEMORY_KV.get(quoteKey);
							if (rawQuote) {
								const parsed = JSON.parse(rawQuote);
								quotedText = parsed.text;
								imageUrls = parsed.images;
								displayPrefix = `${parsed.link}\n`;
							}

							const components = interaction.data.components;
							let question = "";

							for (const row of components) {
								if (row.components) {
									for (const comp of row.components) {
										if (comp.custom_id === "question") {
											question = comp.value;
										}
									}
								}
							}

							const finalPrompt = `[用户 ${userName}]: ${question}\n\n${quotedText}`;
							await startAsk(env, interaction.id, {
								prompt: finalPrompt,
								token: interaction.token,
								channelId,
								displayMessage: displayPrefix + formatQuestion(question),
								imageUrls,
							});
						} catch (e) {
							console.error("Error in modal submit processing:", e);
							await sendDiscordMessage(
								env,
								interaction.token,
								"处理引用时发生内部错误。",
							).catch((e) => console.error("Failed to send error reply:", e));
						}
					})(),
				);

				return Response.json({ type: 5 });
			}
		}

		return new Response("Not found", { status: 404 });
	},
};

const MAX_ASK_TIME_MS = 120000;
const MAX_RETRIES = 2;
const MAX_HISTORY_LENGTH = 16;
const MAX_OUTPUT_TOKENS = 8192;

type ApiData = {
	candidates?: {
		content?: { parts?: { text?: string }[] };
		finishReason?: string;
	}[];
	error?: { message?: string };
};

async function loadHistory(
	env: Env,
	historyKey: string,
): Promise<GeminiHistoryItem[]> {
	const historyStr = await env.MEMORY_KV.get(historyKey);
	if (!historyStr) return [];
	try {
		return JSON.parse(historyStr);
	} catch (e) {
		console.error("Failed to parse history from KV:", e);
		return [];
	}
}

function sanitizeHistory(history: GeminiHistoryItem[]): GeminiHistoryItem[] {
	const sanitized: GeminiHistoryItem[] = [];
	let expectedRole = "user";
	for (
		let i = history.length - 1;
		i >= 0 && sanitized.length < MAX_HISTORY_LENGTH;
		i--
	) {
		const h = history[i];
		if (
			h?.role === expectedRole &&
			h.parts?.some((p: GeminiPart) => p.text?.trim())
		) {
			sanitized.unshift(h);
			expectedRole = expectedRole === "user" ? "model" : "user";
		}
	}
	if (sanitized.length > 0 && sanitized[0].role !== "user") {
		sanitized.shift();
	}
	return sanitized;
}

function buildApiRequest(
	env: Env,
	history: GeminiHistoryItem[],
): { url: string; headers: Record<string, string>; body: unknown } {
	const model = env.GEMINI_MODEL || "gemini-helium";
	const body: Record<string, unknown> = {
		contents: history,
		generationConfig: {
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			thinkingConfig: { thinkingLevel: env.GEMINI_THINKING_LEVEL || "low" },
		},
	};
	if (env.SYSTEM_PROMPT) {
		body.systemInstruction = {
			parts: [{ text: env.SYSTEM_PROMPT }],
		};
	}
	return {
		url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
		headers: {
			"Content-Type": "application/json",
			"x-goog-api-key": env.GEMINI_API_KEY,
		},
		body,
	};
}

function extractReply(
	apiRes: Response,
	apiData: ApiData | undefined,
): { replyText: string; isError: boolean } {
	if (!apiRes.ok) {
		console.error("API Error:", JSON.stringify(apiData, null, 2));
		if (apiRes.status === 429) {
			return {
				replyText: "抱歉，服务当前请求过多被限流，请稍候重试。",
				isError: true,
			};
		}
		return {
			replyText: `抱歉，AI 服务返回了错误 (${apiRes.status})，请稍后重试。`,
			isError: true,
		};
	}

	let replyText = "";
	const parts = apiData?.candidates?.[0]?.content?.parts;
	if (Array.isArray(parts)) {
		replyText = parts
			.filter((part: GeminiPart) => !part.thought)
			.map((part: GeminiPart) => part.text || "")
			.join("")
			.replace(/\$\\rightarrow\$/g, "->")
			.replace(/\$\\Rightarrow\$/g, "=>")
			.trim();
	}
	if (replyText) return { replyText, isError: false };

	const finishReason = apiData?.candidates?.[0]?.finishReason;
	if (finishReason === "MAX_TOKENS") {
		return {
			replyText:
				"抱歉，AI 在给出回答前就用完了输出长度上限，请简化问题或拆开提问。",
			isError: true,
		};
	}
	if (finishReason && finishReason !== "STOP") {
		return {
			replyText: `抱歉，内容生成被拦截。原因: ${finishReason}`,
			isError: true,
		};
	}
	console.error(
		"Gemini API Unexpected Response:",
		JSON.stringify(apiData, null, 2),
	);
	return {
		replyText: "抱歉，AI 返回了意外的响应格式，请稍后重试。",
		isError: true,
	};
}

async function sendReply(
	env: Env,
	token: string,
	sections: string[],
): Promise<void> {
	const chunks = splitMessageChunks(sections.join("\n\n"), 2000);

	await sendDiscordMessage(env, token, chunks[0]);
	for (const chunk of chunks.slice(1)) {
		await sendDiscordMessage(env, token, chunk, "POST");
	}
}

async function handleAskCommand(
	env: Env,
	{ prompt, token, channelId, displayMessage, imageUrls }: AskJob,
): Promise<void> {
	const startTime = Date.now();
	const timeLeft = () => MAX_ASK_TIME_MS - (Date.now() - startTime);
	try {
		const historyKey = `history_${channelId}`;

		const [storedHistory, images] = await Promise.all([
			loadHistory(env, historyKey),
			Promise.all(imageUrls.map(fetchImageAsBase64)),
		]);

		const userParts: GeminiPart[] = [{ text: prompt }];
		for (const imageData of images) {
			if (imageData) {
				userParts.push({ inlineData: imageData });
			}
		}
		storedHistory.push({ role: "user", parts: userParts });
		const history = sanitizeHistory(storedHistory);

		const apiRequest = buildApiRequest(env, history);
		const requestBody = JSON.stringify(apiRequest.body);

		let apiRes: Response;
		let apiData: ApiData | undefined;
		for (let attempt = 0; ; attempt++) {
			const res = await fetch(apiRequest.url, {
				method: "POST",
				headers: apiRequest.headers,
				body: requestBody,
				signal: AbortSignal.timeout(timeLeft()),
			});
			apiRes = res;
			apiData = await res.json<ApiData>().catch(() => ({
				error: { message: `Invalid JSON response: ${res.statusText}` },
			}));

			if (apiRes.status < 500 || attempt >= MAX_RETRIES || timeLeft() < 4000) {
				break;
			}
			console.warn(
				`API returned error status ${apiRes.status}, retrying ${attempt + 1}/${MAX_RETRIES}...`,
			);
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}

		const { replyText, isError } = extractReply(apiRes, apiData);

		const sections = [
			displayMessage,
			findOpenFence(replyText) ? `${replyText}\n\`\`\`` : replyText,
		];
		let saving: Promise<void> | undefined;
		if (!isError) {
			const historyToSave = [
				...history,
				{ role: "model", parts: [{ text: replyText }] },
			].map((h) => ({
				...h,
				parts: h.parts.filter((p: GeminiPart) => !p.inlineData),
			}));
			saving = env.MEMORY_KV.put(
				historyKey,
				JSON.stringify(historyToSave),
			).catch((e) => console.error("Failed to save history to KV:", e));

			if (apiData?.candidates?.[0]?.finishReason === "MAX_TOKENS") {
				sections.push("⚠️ 回答超出长度上限，后面的内容已被截断。");
			}
			const failedImages = images.filter((image) => !image).length;
			if (failedImages > 0) {
				sections.push(
					`⚠️ 有 ${failedImages} 张图片无法读取，AI 没有看到这些图片。`,
				);
			}
		}
		await sendReply(env, token, sections).catch((e) =>
			console.error("Failed to send reply:", e),
		);
		await saving;
	} catch (e) {
		console.error("Failed to handle ask command:", e);
		let errorMessage = "请求 AI 服务时发生网络错误。";
		if (e instanceof Error && e.name === "TimeoutError") {
			errorMessage = "请求超时，请稍后再试。";
		}
		await sendReply(env, token, [displayMessage, errorMessage]);
	}
}

function findOpenFence(text: string): string | undefined {
	const fences = text.match(/^[ \t]{0,12}```[^`\n]{0,50}$/gm) ?? [];
	return fences.length % 2 !== 0 ? fences.at(-1) : undefined;
}

function splitMessageChunks(text: string, maxLength: number): string[] {
	const chunks: string[] = [];
	const closingFence = "\n```";
	let remaining = text;

	while (remaining.length > maxLength) {
		const breakIndex = findSafeBreakPoint(
			remaining,
			maxLength - closingFence.length,
		);
		const chunk = remaining.substring(0, breakIndex);
		const rest = remaining.substring(breakIndex);
		const openFence = findOpenFence(chunk);

		if (openFence) {
			chunks.push(chunk + closingFence);
			const code = rest.replace(/^\n/, "");
			const closed = code.replace(/^[ \t]*```[ \t]*(\n+|$)/, "");
			remaining = closed === code ? `${openFence}\n${code}` : closed;
		} else {
			chunks.push(chunk);
			remaining = rest.replace(/^\n+/, "");
		}
	}
	if (remaining) chunks.push(remaining);

	return chunks;
}

function findSafeBreakPoint(text: string, maxLength: number): number {
	const candidate = text.substring(0, maxLength);

	if (findOpenFence(candidate)) {
		const lastFenceIndex = candidate.lastIndexOf("\n```");
		if (lastFenceIndex > maxLength * 0.3) {
			return lastFenceIndex;
		}
	}

	let breakIndex = candidate.lastIndexOf("\n");
	if (breakIndex < maxLength * 0.5) {
		breakIndex = maxLength;
	}

	return breakIndex;
}

const IMAGE_FETCH_TIMEOUT_MS = 5000;
const SUPPORTED_IMAGE_TYPE = /^image\/(png|jpeg|webp|heic|heif)\b/i;

async function fetchImageAsBase64(
	url: string,
): Promise<{ mimeType: string; data: string } | null> {
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
		});
		const mimeType = response.headers.get("content-type") || "image/jpeg";
		if (!response.ok || !SUPPORTED_IMAGE_TYPE.test(mimeType)) return null;

		const arrayBuffer = await response.arrayBuffer();
		const base64 = Buffer.from(arrayBuffer).toString("base64");
		return { mimeType, data: base64 };
	} catch (e) {
		console.error("Failed to fetch image:", e);
		return null;
	}
}
