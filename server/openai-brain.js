/**
 * Locked OpenAI models for every brain in this application.
 * Voice: GPT-Live-1.2. Reasoning and text: GPT-6.2 Sol.
 * Older and mini models are not used.
 */

import fetch from 'node-fetch'

export const LIVE_MODEL = 'gpt-live-1.2'
export const BRAIN_MODEL = 'gpt-6.2-sol'
export const LIVE_VOICE = process.env.OPENAI_LIVE_VOICE || 'marin'

export function extractResponseText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim()
  }
  const chunks = []
  for (const item of data?.output || []) {
    if (item?.type !== 'message') continue
    for (const part of item.content || []) {
      if (part?.text) chunks.push(part.text)
    }
  }
  return chunks.join('\n').trim()
}

export function liveVoiceInstructions(fullPrompt) {
  const prompt = String(fullPrompt || '')
  const identity = prompt
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 20) || 'You are a calm, friendly voice assistant.'
  const filipino = /ALWAYS SPEAK FILIPINO/i.test(prompt)
  const language = filipino
    ? 'Speak Filipino (Tagalog). Natural Taglish is fine when the caller mixes in English words.'
    : 'Speak English.'
  return `${identity}
${language}
Speak warmly and naturally, at an unhurried pace. Be clear and direct, not overly cheerful.
If the user is frustrated, acknowledge it briefly and focus on the next helpful step.

Backchannel policy: Use moderate backchannels. Acknowledge naturally without competing with the main response.

Interruption policy: Stop speaking when the user interrupts. Listen to what they say.

Delegation policy:
Backend tools:
- Web search: look up current facts.
- File search: read uploaded documents.
- Memory: use what this visitor already told us.
- Business facts: use the stored rules and details for this site.

Delegate to the backend when:
- The request needs a backend capability or careful reasoning.
- A correction changes the work already requested.

Do not delegate when:
- You can answer from the conversation or a still-current result.
- You need a brief clarification to understand the request.

Delegate to the backend before giving an answer that depends on backend work.
Do not guess the result while waiting.`
}

export function backendInstructions(fullPrompt) {
  return `${String(fullPrompt || '').trim()}

TOOLS:
- Use web search for current prices, stock, news, weather, product pages, and any fact that can change.
- Use file search when uploaded documents may contain the answer.
- Prefer teaching docs, long-term memory, and tool results over guessing.
- Never invent prices, customers, revenue, or facts that are not in the conversation, memory, files, or search results.
- Return concise facts the voice can speak.`
}

export async function brainRespond({
  apiKey,
  instructions,
  input,
  tools,
  toolChoice = 'auto',
  effort = 'medium',
  maxOutputTokens = 800,
  json = false,
  previousResponseId
} = {}) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set on the server.')
  const body = {
    model: BRAIN_MODEL,
    reasoning: { effort },
    max_output_tokens: Math.max(16, maxOutputTokens),
    instructions: instructions || undefined,
    input
  }
  if (tools?.length) {
    body.tools = tools
    body.tool_choice = toolChoice
  }
  if (json) body.text = { format: { type: 'json_object' } }
  if (previousResponseId) body.previous_response_id = previousResponseId

  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data?.error?.message || `Responses call failed (${response.status})`)
  }
  return {
    data,
    text: extractResponseText(data),
    id: data.id || null,
    model: data.model || BRAIN_MODEL
  }
}

export function hostedTools({ webSearch = true, vectorStoreIds = [] } = {}) {
  const tools = []
  if (webSearch) tools.push({ type: 'web_search' })
  if (vectorStoreIds.length) {
    tools.push({ type: 'file_search', vector_store_ids: vectorStoreIds })
  }
  return tools
}
