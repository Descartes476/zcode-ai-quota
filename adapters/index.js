import * as chatgpt from './chatgpt.js'
import * as deepseek from './deepseek.js'
import * as deepseekAccount from './deepseek-account.js'
import * as litellm from './litellm.js'
import * as openai from './openai.js'
import * as zaiCoding from './zai-coding.js'

/** 适配器注册表：新增 provider 只要在这里挂一行。 */
export const ADAPTERS = new Map([
  [chatgpt.type, chatgpt],
  [deepseek.type, deepseek],
  [deepseekAccount.type, deepseekAccount],
  [litellm.type, litellm],
  [openai.type, openai],
  [zaiCoding.type, zaiCoding],
])

export function getAdapter(type) {
  return ADAPTERS.get(String(type ?? ''))
}

export function adapterTypes() {
  return [...ADAPTERS.keys()]
}
