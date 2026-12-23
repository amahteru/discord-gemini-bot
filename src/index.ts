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
	DiscordUser,
	Env,
	GeminiHistoryItem,
	GeminiPart,
	GeminiResponse,
	Interaction,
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
	if (res.status === 429) {
		const retryAfterMs = Number(res.headers.get("retry-after")) * 1000;
		await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
		return sendDiscordMessage(env, token, content, method);
	}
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
		...flattenComponents(component.items),
		...flattenComponents(component.accessory && [component.accessory]),
	]);
}

function extractTargetMessage(
	data: Interaction["data"],
	userObj: DiscordUser,
): { text: string; images: string[] } | null {
	const targetMsg = data.target_id && data.resolved?.messages?.[data.target_id];
	if (!targetMsg) return null;

	const targetAuthor =
		targetMsg.author.global_name || targetMsg.author.username;

	const forwarded = targetMsg.message_snapshots?.[0]?.message;
	const embeds = [...(targetMsg.embeds ?? []), ...(forwarded?.embeds ?? [])];
	const components = flattenComponents([
		...(targetMsg.components ?? []),
		...(forwarded?.components ?? []),
		...embeds.flatMap((embed) => embed.components ?? []),
	]);
	const content = [
		targetMsg.content || forwarded?.content,
		...embeds.map(formatEmbed),
		...components.flatMap((component) => [
			component.label,
			component.description,
			component.content,
		]),
	]
		.filter(Boolean)
		.join("\n\n");
	const media = [
		...(targetMsg.attachments ?? []),
		...(forwarded?.attachments ?? []),
		...embeds.flatMap((embed) => [embed.image, embed.thumbnail]),
		...components.map((component) => component.media),
	]
		.filter((item) => item !== undefined)
		.filter((item) => (item.content_type ?? "image/").startsWith("image/"))
		.map((item) => item.url);
	const images = [...new Set(media)];

	if (!content.trim() && images.length === 0) return null;

	let text: string;
	if (targetMsg.author.id === userObj.id) {
		text = content;
	} else {
		text = `(引用了 ${targetAuthor} 的消息: "${content}")`;
	}

	return { text, images };
}

function emptyMessageResponse(): Response {
	return Response.json({
		type: 4,
		data: { content: "这条消息没有可读取的文字或图片", flags: 64 },
	});
}

const QUOTE_MODAL_PREFIX = "quote_ask_modal:";

function getHistoryKey(channelId: string): string {
	return `history_${channelId}`;
}

const HELP_TEXT = [
	"**使用方法**",
	"- `/ask`：向 AI 提问，可以附带一张图片",
	"- `/clear`：清除本频道的记忆，默认需要「管理消息」权限",
	"- `/help`：显示这份说明",
	"",
	"**右键菜单**",
	"右键（手机上长按）一条消息，选择「应用」：",
	"- **Ask Bot**：把这条消息直接发给 AI",
	"- **Quote & Ask**：引用这条消息，再输入你的问题",
	"",
	"同一个频道里的所有人共用一份对话记忆",
].join("\n");

function formatMessageLink(interaction: Interaction): string {
	const { guild_id, channel_id, data } = interaction;
	return `> [原消息](https://discord.com/channels/${guild_id || "@me"}/${channel_id}/${data.target_id})`;
}

function formatQuestion(question: string): string {
	return `> **提问：** ${question.replaceAll("\n", "\n> ")}`;
}

function getInteractionContext(interaction: Interaction): {
	channelId: string;
	userObj: DiscordUser;
	userName: string;
} {
	const userObj = (interaction.member?.user ?? interaction.user) as DiscordUser;
	const userName =
		interaction.member?.nick || userObj.global_name || userObj.username;
	return { channelId: interaction.channel_id, userObj, userName };
}

async function startAsk(env: Env, id: string, job: AskJob): Promise<void> {
	try {
		await env.ASK_WORKFLOW.create({ id, params: job });
	} catch (e) {
		console.error("Failed to start ask workflow:", e);
		await sendReply(env, job.token, [
			job.displayMessage,
			"启动任务失败，请稍后重试",
		]).catch((e) => console.error("Failed to send error reply:", e));
	}
}

function openQuoteModal(
	env: Env,
	ctx: ExecutionContext,
	interaction: Interaction,
): Response {
	const { userObj } = getInteractionContext(interaction);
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
			expirationTtl: QUOTE_TTL_SECONDS,
		}).catch((e) => console.error("Failed to save quote to KV:", e)),
	);

	return Response.json({
		type: 9,
		data: {
			title: "引用并提问",
			custom_id: `${QUOTE_MODAL_PREFIX}${quoteKey}`,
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

function respondToAsk(
	env: Env,
	ctx: ExecutionContext,
	interaction: Interaction,
): Response {
	const { channelId, userObj, userName } = getInteractionContext(interaction);
	let prompt: string;
	let imageUrls: string[] = [];
	let displayMessage: string;

	if (interaction.data.name === "ask") {
		const { options, resolved } = interaction.data;
		prompt = options?.find((opt) => opt.name === "问题")?.value ?? "";
		const attachmentId = options?.find((opt) => opt.name === "图片")?.value;
		const attachment = attachmentId && resolved?.attachments?.[attachmentId];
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

	ctx.waitUntil(
		startAsk(env, interaction.id, {
			prompt: `[用户 ${userName}]: ${prompt || "[图片]"}`,
			token: interaction.token,
			channelId,
			displayMessage,
			imageUrls,
		}),
	);

	return Response.json({ type: 5 });
}

async function submitQuote(
	env: Env,
	interaction: Interaction,
	quoteKey: string,
): Promise<void> {
	try {
		const { channelId, userName } = getInteractionContext(interaction);
		let quotedText = "(无法获取引用的消息，可能已过期)";
		let imageUrls: string[] = [];
		let displayPrefix = "";
		const quote = await env.MEMORY_KV.get<{
			text: string;
			images: string[];
			link: string;
		}>(quoteKey, "json");
		if (quote) {
			quotedText = quote.text;
			imageUrls = quote.images;
			displayPrefix = `${quote.link}\n`;
		}

		const question =
			interaction.data.components
				?.flatMap((row) => row.components ?? [])
				.find((component) => component.custom_id === "question")?.value ?? "";

		await startAsk(env, interaction.id, {
			prompt: `[用户 ${userName}]: ${question}\n\n${quotedText}`,
			token: interaction.token,
			channelId,
			displayMessage: `${displayPrefix}${formatQuestion(question)}`,
			imageUrls,
		});
	} catch (e) {
		console.error("Failed to process quote submission:", e);
		await sendDiscordMessage(
			env,
			interaction.token,
			"处理引用失败，请稍后重试",
		).catch((e) => console.error("Failed to send error reply:", e));
	}
}

export class AskWorkflow extends WorkflowEntrypoint<Env, AskJob> {
	override async run(
		event: Readonly<WorkflowEvent<AskJob>>,
		step: WorkflowStep,
	): Promise<void> {
		await step.do("ask", { retries: { limit: 0, delay: 0 } }, () =>
			handleAskCommand(this.env, event.payload),
		);
	}
}

export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		const signature = request.headers.get("x-signature-ed25519") ?? "";
		const timestamp = request.headers.get("x-signature-timestamp") ?? "";
		const body = await request.text();

		const isValidRequest = await verifyKey(
			body,
			signature,
			timestamp,
			env.DISCORD_PUBLIC_KEY,
		);

		if (!isValidRequest) {
			return new Response("Bad request signature", { status: 401 });
		}

		const interaction: Interaction = JSON.parse(body);

		if (interaction.type === 1) {
			return Response.json({ type: 1 });
		}

		if (interaction.type === 2) {
			switch (interaction.data.name) {
				case "clear":
					await env.MEMORY_KV.delete(getHistoryKey(interaction.channel_id));
					return Response.json({
						type: 4,
						data: { content: "已清除本频道的记忆" },
					});
				case "help":
					return Response.json({
						type: 4,
						data: { content: HELP_TEXT, flags: 64 },
					});
				case "Quote & Ask":
					return openQuoteModal(env, ctx, interaction);
				case "ask":
				case "Ask Bot":
					return respondToAsk(env, ctx, interaction);
			}
		}

		if (interaction.type === 5) {
			const customId = interaction.data.custom_id;
			if (customId?.startsWith(QUOTE_MODAL_PREFIX)) {
				const quoteKey = customId.substring(QUOTE_MODAL_PREFIX.length);
				ctx.waitUntil(submitQuote(env, interaction, quoteKey));
				return Response.json({ type: 5 });
			}
		}

		return new Response("Not found", { status: 404 });
	},
};

const MAX_ASK_TIME_MS = 540000;
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 5000;
const MIN_RETRY_TIME_MS = 10000;
const IMAGE_FETCH_TIMEOUT_MS = 15000;
const MAX_HISTORY_ROUNDS = 10;
const MAX_OUTPUT_TOKENS = 32768;
const MAX_MESSAGE_LENGTH = 2000;
const QUOTE_TTL_SECONDS = 86400;

async function loadHistory(
	env: Env,
	historyKey: string,
): Promise<GeminiHistoryItem[]> {
	const history = await env.MEMORY_KV.get<GeminiHistoryItem[]>(
		historyKey,
		"json",
	);
	return (history ?? []).slice(-MAX_HISTORY_ROUNDS * 2);
}

function buildApiRequest(
	env: Env,
	history: GeminiHistoryItem[],
): { url: string; headers: Record<string, string>; body: unknown } {
	const model = env.GEMINI_MODEL || "gemini-helium";
	const body = {
		contents: history,
		generationConfig: {
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			thinkingConfig: {
				thinkingLevel: env.GEMINI_THINKING_LEVEL || "high",
				includeThoughts: true,
			},
		},
		systemInstruction: env.SYSTEM_PROMPT
			? { parts: [{ text: env.SYSTEM_PROMPT }] }
			: undefined,
	};
	return {
		url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
		headers: {
			"Content-Type": "application/json",
			"x-goog-api-key": env.GEMINI_API_KEY,
		},
		body,
	};
}

async function readGeminiResponse(apiRes: Response): Promise<GeminiResponse> {
	try {
		const text = await apiRes.text();
		if (!apiRes.ok) return JSON.parse(text);

		const chunks = text
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line): GeminiResponse => JSON.parse(line.substring(5)));
		const candidates = chunks.flatMap((chunk) => chunk.candidates ?? []);
		const parts = candidates.flatMap(
			(candidate) => candidate.content?.parts ?? [],
		);
		const finished = candidates.find((candidate) => candidate.finishReason);
		const blocked = chunks.find((chunk) => chunk.promptFeedback?.blockReason);
		if (!finished && !blocked) {
			return {
				error: chunks.at(-1)?.error ?? { message: "Incomplete stream" },
			};
		}
		return { ...blocked, candidates: [{ ...finished, content: { parts } }] };
	} catch (e) {
		if (e instanceof Error && e.name === "TimeoutError") throw e;
		return { error: { message: String(e) } };
	}
}

function extractReply(
	apiRes: Response,
	apiData: GeminiResponse,
): { replyText: string; isError: boolean } {
	if (!apiRes.ok) {
		console.error(
			"Failed to call Gemini API:",
			JSON.stringify(apiData, null, 2),
		);
		if (apiRes.status === 429) {
			return {
				replyText: "AI 服务请求过多，请稍后重试",
				isError: true,
			};
		}
		return {
			replyText: `AI 服务返回了错误 (${apiRes.status})，请稍后重试`,
			isError: true,
		};
	}
	if (apiData.error) {
		console.error("Failed to read Gemini stream:", apiData.error.message);
		return {
			replyText: "AI 服务的回答中途中断，请稍后重试",
			isError: true,
		};
	}

	const candidate = apiData.candidates?.[0];
	const replyText = (candidate?.content?.parts ?? [])
		.filter((part) => !part.thought)
		.map((part) => part.text)
		.join("")
		.replaceAll("$\\rightarrow$", "->")
		.replaceAll("$\\Rightarrow$", "=>")
		.trim();
	if (replyText) return { replyText, isError: false };

	const finishReason =
		candidate?.finishReason ?? apiData.promptFeedback?.blockReason;
	if (finishReason === "MAX_TOKENS") {
		return {
			replyText: "AI 还没给出回答就达到了输出长度上限，请简化问题或拆开提问",
			isError: true,
		};
	}
	if (finishReason && finishReason !== "STOP") {
		return {
			replyText: `AI 未能给出回答，原因：${finishReason}`,
			isError: true,
		};
	}
	console.error(
		"Failed to read Gemini response:",
		JSON.stringify(apiData, null, 2),
	);
	return {
		replyText: "AI 服务返回了意外的响应格式，请稍后重试",
		isError: true,
	};
}

async function sendReply(
	env: Env,
	token: string,
	sections: string[],
): Promise<void> {
	const chunks = splitMessageChunks(sections.join("\n\n"), MAX_MESSAGE_LENGTH);

	for (const [index, chunk] of chunks.entries()) {
		await sendDiscordMessage(env, token, chunk, index === 0 ? "PATCH" : "POST");
	}
}

async function handleAskCommand(
	env: Env,
	{ prompt, token, channelId, displayMessage, imageUrls }: AskJob,
): Promise<void> {
	const startTime = Date.now();
	const timeLeft = () => MAX_ASK_TIME_MS - (Date.now() - startTime);
	try {
		const historyKey = getHistoryKey(channelId);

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
		const history = [...storedHistory, { role: "user", parts: userParts }];

		const apiRequest = buildApiRequest(env, history);
		const requestBody = JSON.stringify(apiRequest.body);

		let apiRes: Response;
		let apiData: GeminiResponse;
		for (let attempt = 0; ; attempt++) {
			apiRes = await fetch(apiRequest.url, {
				method: "POST",
				headers: apiRequest.headers,
				body: requestBody,
				signal: AbortSignal.timeout(timeLeft()),
			});
			apiData = await readGeminiResponse(apiRes);

			const shouldRetry =
				apiRes.status >= 500 || (apiRes.ok && apiData.error !== undefined);
			if (
				!shouldRetry ||
				attempt >= MAX_RETRIES ||
				timeLeft() < MIN_RETRY_TIME_MS
			) {
				break;
			}
			console.warn(
				`API returned error status ${apiRes.status}, retrying ${attempt + 1}/${MAX_RETRIES}...`,
			);
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
		}

		const { replyText, isError } = extractReply(apiRes, apiData);

		const sections = [
			displayMessage,
			findOpenFence(replyText) ? `${replyText}\n\`\`\`` : replyText,
		];
		let saving: Promise<void> | undefined;
		if (!isError) {
			saving = loadHistory(env, historyKey)
				.then((latest) =>
					env.MEMORY_KV.put(
						historyKey,
						JSON.stringify([
							...latest,
							{ role: "user", parts: [{ text: prompt }] },
							{ role: "model", parts: [{ text: replyText }] },
						]),
					),
				)
				.catch((e) => console.error("Failed to save history to KV:", e));

			const finishReason = apiData.candidates?.[0]?.finishReason;
			if (finishReason !== "STOP") {
				sections.push(`回答中途中断，内容不完整，原因：${finishReason}`);
			}
			const failedImages = images.filter((image) => !image).length;
			if (failedImages > 0) {
				sections.push(`有 ${failedImages} 张图片无法读取，AI 没有看到这些图片`);
			}
		}
		await sendReply(env, token, sections).catch((e) =>
			console.error("Failed to send reply:", e),
		);
		await saving;
	} catch (e) {
		console.error("Failed to handle ask command:", e);
		let errorMessage = "请求 AI 服务失败，请稍后重试";
		if (e instanceof Error && e.name === "TimeoutError") {
			errorMessage = "请求 AI 服务超时，请稍后重试";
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
			chunks.push(`${chunk}${closingFence}`);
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

const SUPPORTED_IMAGE_TYPE = /^image\/(png|jpeg|webp|heic|heif)\b/i;

async function fetchImageAsBase64(
	url: string,
): Promise<{ mimeType: string; data: string } | null> {
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
		});
		const mimeType = res.headers.get("content-type") || "image/jpeg";
		if (!res.ok || !SUPPORTED_IMAGE_TYPE.test(mimeType)) return null;

		const arrayBuffer = await res.arrayBuffer();
		const base64 = Buffer.from(arrayBuffer).toString("base64");
		return { mimeType, data: base64 };
	} catch (e) {
		console.error("Failed to fetch image:", e);
		return null;
	}
}
