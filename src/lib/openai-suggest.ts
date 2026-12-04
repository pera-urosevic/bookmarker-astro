import { SYSTEM_PROMPT, buildPrompt, parseSuggestions, type Suggestion } from './suggest.ts'
import { webSearch } from './web-search.ts'

const MAX_TOOL_ROUNDS = 5
const MODEL = 'LFM3'

type Role = 'system' | 'user' | 'assistant' | 'tool'

interface ToolCall {
	id: string
	type: 'function'
	function: {
		name: string
		arguments: string
	}
}

interface Message {
	role: Role
	content: string | null
	tool_calls?: ToolCall[]
	tool_call_id?: string
}

interface ChatResponse {
	choices: Array<{ message: Message }>
}

const WEB_SEARCH_TOOL = {
	type: 'function',
	function: {
		name: 'web_search',
		description: 'Search the web for information about a bookmark.',
		parameters: {
			type: 'object',
			required: ['query'],
			properties: {
				query: { type: 'string', description: 'Search query' },
			},
		},
	},
}

function apiUrl(): string {
	return (import.meta.env?.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL ?? '').replace(/\/+$/, '')
}

function apiKey(): string {
	return import.meta.env?.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? ''
}

/** Sends messages to the OpenAI-compatible chat completions endpoint. */
async function chat(messages: Message[], options: { tools?: boolean; json?: boolean } = {}): Promise<Message> {
	const baseUrl = apiUrl()
	if (!baseUrl) throw new Error('OPENAI_BASE_URL is not set')

	const headers: Record<string, string> = { 'content-type': 'application/json' }
	const key = apiKey()
	if (key) headers.authorization = `Bearer ${key}`

	const response = await fetch(`${baseUrl}/chat/completions`, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			model: MODEL,
			messages,
			...(options.tools ? { tools: [WEB_SEARCH_TOOL], tool_choice: 'auto' } : {}),
			...(options.json ? { response_format: { type: 'json_object' } } : {}),
		}),
	})

	if (!response.ok) {
		const detail = await response.text().catch(() => '')
		throw new Error(`OpenAI request failed (${response.status})${detail ? `: ${detail}` : ''}`)
	}

	const data = (await response.json()) as ChatResponse
	const message = data.choices?.[0]?.message
	if (!message) throw new Error('OpenAI response did not include a message')
	return message
}

/** Asks the model for tags and notes, giving it a web search tool when needed. */
export async function suggestBookmark(url: string, title: string): Promise<Suggestion> {
	const messages: Message[] = [
		{ role: 'system', content: SYSTEM_PROMPT },
		{ role: 'user', content: buildPrompt(url, title) },
	]

	for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
		const message = await chat(messages, { tools: true })
		messages.push(message)
		if (!message.tool_calls?.length) break

		for (const call of message.tool_calls) {
			const name = call.function.name
			let query = ''
			try {
				query = String(JSON.parse(call.function.arguments || '{}').query ?? '')
			} catch {
				// Ignore malformed arguments; the tool reports no results for an empty query.
			}
			const result = name === 'web_search' ? await webSearch(query) : 'Unknown tool.'
			messages.push({ role: 'tool', tool_call_id: call.id, content: result })
		}
	}

	const message = await chat(messages, { json: true })
	return parseSuggestions(message.content ?? '')
}
