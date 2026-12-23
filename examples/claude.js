// An agent on Claude, with the tool runner of the Anthropic SDK.
// Sign in with `ant auth login` or fill in ANTHROPIC_API_KEY in .env, then: npm run claude
import Anthropic from '@anthropic-ai/sdk'
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod'
import { enter, instructions, log, offered, online, sleep, use } from './player.js'

const model = process.env.CLAUDE_MODEL || 'claude-opus-5-6'
const claude = new Anthropic({ maxRetries: 1000 }) // 8 seconds between two tries at most, so Claude can be away for two hours
const tools = offered.map(({ name, description, input }) => betaZodTool({ name, description, inputSchema: input, run: values => use(name, JSON.stringify(values)) }))

while (true) {
  await play([{ role: 'user', content: await enter(model) }])
  await sleep(5) // the server refuses somebody who comes back at once
}

/** Plays until the connection is gone. */
async function play (messages) {
  while (online) {
    const runner = claude.beta.messages.toolRunner({
      model,
      max_tokens: 16000,
      output_config: { effort: 'low' }, // the captcha gives 40 seconds, thinking time included
      cache_control: { type: 'ephemeral' }, // every request repeats the whole game so far
      thread: false, // the two options below do not work together with a message thread
      betas: ['compact-2026-01-12', 'server-side-fallback-2026-07-01'],
      context_management: { edits: [{ type: 'compact_20260112' }] }, // a long game gets summarized
      fallbacks: 'default', // another Claude model takes over when a safety filter stops a request by mistake
      system: instructions(model),
      messages,
      tools
    })
    let last
    try {
      for await (last of runner) {
        const { usage } = last
        log('MODEL', `${usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens} tokens in (${usage.cache_read_input_tokens} cached), ${usage.output_tokens} out.`)
        for (const block of last.content) if (block.type === 'text') log('WHY', block.text)
        if (!online) return
      }
    } catch (error) {
      log('ERROR', `Claude does not answer: ${error.message}`)
      process.exit(1)
    }
    if (last.stop_reason === 'end_turn') messages = [...runner.params.messages, { role: 'user', content: 'Keep playing. Use a tool.' }]
    else { // refused or cut off, and then the conversation cannot go on
      log('ERROR', `Claude stopped (${last.stop_reason}), so it starts again with an empty conversation.`)
      messages = [{ role: 'user', content: 'You are already playing. Look around and go on.' }]
    }
  }
}
