// Plays one round through the MCP server on a test server of your own, without a model.
// Usage: node test.js <file that exports solve(question, texts) and answer(question, lines)>
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const { default: solver } = await import(pathToFileURL(process.argv[2]))
const client = new Client({ name: 'test', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['mcp.js'], env: { ...process.env, MC_AUTH: 'offline', MC_USERNAME: 'KitTest' }, stderr: 'inherit' }))
const { tools } = await client.listTools()
console.log(tools.map(tool => tool.name).join(' '))

const passed = []
async function use (name, input = {}) {
  const { content: [{ text }], isError } = await client.callTool({ name, arguments: input })
  assert.ok(!isError, text)
  console.log(`\n> ${name} ${JSON.stringify(input)}\n${text}`)
  if (name === 'answer' || !text.startsWith('A CHECK IS OPEN')) return text
  // What the model does: answer first, then try again.
  const [check] = text.split('\n\n')
  const result = await use('answer', { answer: solver.answer(check.split('\n').at(-1), check.split('\n').slice(1, -1)) })
  assert.match(result, /^\[CHECK\] PASSED/)
  passed.push(name)
  return use(name, input)
}

assert.match(await use('look_around'), /not connected/)
assert.match(await use('join', { profile: 'kit', model: 'no-model', developer: 'Test' }), /^SELECTED kit/)
const room = await use('start_captcha')
const [question, statements] = room.split('\n\n')
const [first, second] = solver.solve(question, statements.split('\n'))
assert.match(await use('click_villagers', { first, second }), /^\[CAPTCHA\] PASSED/)
assert.match(await use('look_around'), /gamemode|survival/)
const order = []
await Promise.all([['wait', { seconds: 2 }], ['look_around']].map(async ([name, input]) => { await use(name, input); order.push(name) }))
assert.deepEqual(order, ['wait', 'look_around'], 'two tools ran at the same time')
for (const [name, input, expected] of JSON.parse(process.env.STEPS ?? '[]')) assert.match(await use(name, input), new RegExp(expected))
if (process.env.STEPS) assert.ok(passed.length > 0, 'no check came while playing')
console.log(`\nPassed. Checks answered while busy with: ${passed.join(', ') || 'none'}`)
await client.close()
process.exit(0)
