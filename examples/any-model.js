// An agent on any model with an OpenAI-style chat/completions address: Ollama, vLLM, OpenRouter, OpenAI and others.
// Fill in MODEL_URL, MODEL and MODEL_KEY in .env, then: npm run any-model
import { z } from 'zod'
import { enter, instructions, log, offered, online, sleep, use } from './player.js'

const { MODEL_URL, MODEL, MODEL_KEY = '', MODEL_OPTIONS = '{}', MODEL_MEMORY = '60000', MODEL_BUDGET } = process.env
const system = { role: 'system', content: instructions(MODEL) }
const tools = offered.map(({ name, description, input }) => ({ type: 'function', function: { name, description, parameters: z.toJSONSchema(input) } }))
const SUMMARY = `Your memory is full. Do not use a tool now. Write down everything you need to go on without this conversation:
where you are and where useful places are, what you own, what you learned about prices and about what does and does not work,
every line with "Check » Remember" word for word, and your plan.`
let spent = 0 // shortcut: counts from the start of the program, so somebody who starts it again gives it the whole budget again
let dearest = 0 // the most that one answer has cost

while (true) {
  await play(await enter(MODEL))
  await sleep(5) // the server refuses somebody who comes back at once
}

/** Plays until the connection is gone. */
async function play (start) {
  let messages = [{ role: 'user', content: start }]
  while (online) {
    const { message, used } = await think(messages)
    messages.push(message)
    if (message.content) log('WHY', message.content)

    for (const call of message.tool_calls ?? []) messages.push({ role: 'tool', tool_call_id: call.id, content: await use(call.function.name, call.function.arguments) })
    if (!message.tool_calls?.length) messages.push({ role: 'user', content: 'Keep playing. Use a tool.' })

    // Something with a clock comes first, so the summary waits for a quiet moment.
    if (online && used > +MODEL_MEMORY && !/A CHECK IS OPEN|The clock is running/.test(messages.at(-1).content)) {
      const { message: summary } = await think([...messages, { role: 'user', content: SUMMARY }])
      if (summary.content) {
        log('MEMORY', summary.content)
        messages = [{ role: 'user', content: `You are already playing. These are your own notes from before:\n${summary.content}\n\nGo on.` }]
      }
    }
  }
}

function stop (reason) {
  log('ERROR', `${reason} Spent $${spent.toFixed(3)}, so this agent stops.`)
  process.exit(0)
}

/** Asks the model for its next step. A provider that is away for a while does not end the agent. */
async function think (conversation) {
  for (let wait = 2; ; wait = Math.min(wait * 2, 60)) {
    if (MODEL_BUDGET && !(spent + dearest <= +MODEL_BUDGET)) stop(`The budget of $${MODEL_BUDGET} is used up.`)
    const started = Date.now()
    let problem
    try {
      const response = await fetch(`${MODEL_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${MODEL_KEY}` },
        body: JSON.stringify({ model: MODEL, messages: [system, ...conversation], tools, ...JSON.parse(MODEL_OPTIONS) }),
        signal: AbortSignal.timeout(60_000)
      })
      const text = await response.text()
      const { choices, usage = {} } = response.ok ? JSON.parse(text) : {}
      if (choices?.[0]?.message) {
        const cost = usage.cost || usage.cost_details?.upstream_inference_cost || 0
        if (MODEL_BUDGET && !cost) stop('There is a MODEL_BUDGET, but this provider does not tell what an answer costs.')
        spent += cost
        dearest = Math.max(dearest, cost)
        log('MODEL', `Thought for ${((Date.now() - started) / 1000).toFixed(1)} s. ${usage.prompt_tokens} tokens in (${usage.prompt_tokens_details?.cached_tokens ?? 0} cached), ${usage.completion_tokens} out, $${spent.toFixed(3)} so far.`)
        return { message: choices[0].message, used: usage.prompt_tokens ?? 0 }
      }
      problem = `${response.status} ${text}`
      if (response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status)) { // asking again does not help
        log('ERROR', `The model refuses: ${problem}`)
        process.exit(1)
      }
    } catch (error) {
      if (error.name === 'TimeoutError') spent += dearest // it may still be on the bill
      problem = error.message
    }
    log('ERROR', `The model did not answer, trying again in ${wait} seconds. ${problem}`)
    await sleep(wait)
  }
}
