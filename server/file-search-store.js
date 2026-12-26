/**
 * OpenAI file search store for teaching docs and uploaded knowledge.
 * Creates one persistent vector store and keeps it in data/file-search.json.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import fetch from 'node-fetch'
import * as joeKnowledge from './joe-knowledge.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STATE_FILE = path.join(__dirname, '..', 'data', 'file-search.json')
const STORE_NAME = 'axon-knowledge'

function apiKey() {
  return String(process.env.OPENAI_API_KEY || '').trim()
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { vectorStoreId: null, files: {} }
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8')
}

async function openai(method, url, body, headers = {}) {
  const key = apiKey()
  if (!key) throw new Error('OPENAI_API_KEY is not set on the server.')
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(isForm || !body ? {} : { 'Content-Type': 'application/json' }),
      ...headers
    },
    body: isForm ? body : body ? JSON.stringify(body) : undefined
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data?.error?.message || `OpenAI file search failed (${response.status})`)
  }
  return data
}

async function waitForFile(storeId, fileId) {
  for (let i = 0; i < 30; i++) {
    const status = await openai('GET', `https://api.openai.com/v1/vector_stores/${storeId}/files/${fileId}`)
    if (status.status === 'completed') return status
    if (status.status === 'failed' || status.status === 'cancelled') {
      throw new Error('File search indexing failed.')
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('File search indexing timed out.')
}

export async function ensureStore() {
  const state = readState()
  if (state.vectorStoreId) return state
  const created = await openai('POST', 'https://api.openai.com/v1/vector_stores', { name: STORE_NAME })
  const next = { vectorStoreId: created.id, files: {} }
  writeState(next)
  return next
}

export function vectorStoreIds() {
  const state = readState()
  return state.vectorStoreId && Object.keys(state.files || {}).length
    ? [state.vectorStoreId]
    : []
}

export async function addTextDoc(localId, name, text) {
  const clean = String(text || '').trim()
  if (!clean) return null
  const state = await ensureStore()
  if (state.files[localId]?.fileId) return state.files[localId]

  const form = new FormData()
  form.append('purpose', 'assistants')
  form.append('file', new Blob([clean], { type: 'text/plain' }), `${String(name || localId).replace(/[^\w.-]+/g, '_')}.txt`)
  const uploaded = await openai('POST', 'https://api.openai.com/v1/files', form)
  await openai('POST', `https://api.openai.com/v1/vector_stores/${state.vectorStoreId}/files`, {
    file_id: uploaded.id
  })
  await waitForFile(state.vectorStoreId, uploaded.id)
  state.files[localId] = { fileId: uploaded.id, name: name || localId }
  writeState(state)
  return state.files[localId]
}

export async function removeDoc(localId) {
  const state = readState()
  const entry = state.files?.[localId]
  if (!entry) return false
  if (state.vectorStoreId && entry.fileId) {
    try {
      await openai('DELETE', `https://api.openai.com/v1/vector_stores/${state.vectorStoreId}/files/${entry.fileId}`)
    } catch { /* keep going */ }
    try {
      await openai('DELETE', `https://api.openai.com/v1/files/${entry.fileId}`)
    } catch { /* keep going */ }
  }
  delete state.files[localId]
  writeState(state)
  return true
}

export async function syncKnowledge() {
  if (!apiKey()) return readState()
  await ensureStore()
  const docs = joeKnowledge.listDocs()
  for (const doc of docs) {
    const text = fs.readFileSync(path.join(joeKnowledge.ROOT, doc.id), 'utf8')
    try {
      await addTextDoc(doc.id, doc.name, text)
    } catch (error) {
      console.error('File search sync failed:', doc.id, error.message)
    }
  }
  return readState()
}

export async function ensureReady() {
  if (!apiKey()) return readState()
  try {
    return await syncKnowledge()
  } catch (error) {
    console.error('File search store unavailable:', error.message)
    return readState()
  }
}
