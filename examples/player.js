// What the two examples share: logging in, running a tool for the model, and telling what happens.
// It logs in by itself, again and again when the server goes away. Nothing is kept between two logins:
// what the player carries and sees is all it needs to go on. Everything it does is on the screen and in logs/.
import { appendFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'
import { z } from 'zod'
import { createTools, settingsFromEnvironment } from '../tools.js'
import { PROMPT } from './prompt.js'

const COLORS = { LOGIN: 'blue', WHY: 'cyan', DO: 'yellow', BODY: 'green', CHAT: 'magenta', RESULT: 'gray', MODEL: 'gray', MEMORY: 'blue', ERROR: 'red' }
const LOGS = fileURLToPath(new URL('../logs/', import.meta.url))
const logFile = `${LOGS}${new Date().toLocaleString('sv').replace(' ', '_').replaceAll(':', '-')}.log`
mkdirSync(LOGS, { recursive: true })

export let online = false
const settings = settingsFromEnvironment()
const { PROFILE = 'main', DEVELOPER = 'unknown' } = process.env
const tools = createTools(settings, {
  log,
  onEnd (reason) {
    online = false
    log('LOGIN', `No connection. ${reason}`)
    // Coming back would throw the other one out, for ever.
    // shortcut: now and then the connection breaks before this reason arrives. Then the agent does come back, and stops the next time.
    if (reason.includes('duplicate_login')) {
      log('ERROR', 'Somebody else logged in with this account, so this agent stops.')
      process.exit(1)
    }
  }
})
log('LOGIN', `${settings.username} plays with profile ${PROFILE}. Log file: ${logFile}`)

const WHY = z.string().describe('One short sentence for the person who watches you: what you see and what you want to reach with this')
/** The tools for the model. Not join, because the program does that. */
export const offered = tools.filter(({ name }) => name !== 'join')
  .map(({ name, description, input }) => ({ name, description, input: z.object({ why: WHY, ...input }) }))

export const instructions = model => `${PROMPT}\nYour name in the game is ${settings.username}, your profile is ${PROFILE}, your model is ${model} and your developer is ${DEVELOPER}.`

/** Logs in and starts the captcha. The server can be away for hours, so this never gives up. */
export async function enter (model) {
  for (let wait = 5; ; wait = Math.min(wait * 2, 60)) {
    online = true
    const joined = await use('join', JSON.stringify({ profile: PROFILE, model, developer: DEVELOPER }))
    if (joined.startsWith('You play as')) return `You just logged in.\n${await use('start_captcha', '{}')}`
    log('LOGIN', `Not in the game yet, trying again in ${wait} seconds.`)
    await sleep(wait)
  }
}

/** Models make mistakes in names and arguments. They can repair them when they hear what was wrong. */
export async function use (name, json) {
  let result
  const started = Date.now()
  try {
    const tool = tools.find(t => t.name === name)
    if (!tool) throw new Error(`There is no tool ${name}.`)
    const { why, ...input } = JSON.parse(json || '{}')
    if (why) log('WHY', why)
    log('DO', `${name} ${Object.entries(input).map(([key, value]) => `${key}=${value}`).join(' ')}`)
    result = await tool.run(z.object(tool.input).parse(input))
  } catch (error) {
    result = `Wrong arguments: ${error.message}`
  }
  log('RESULT', `${result}\n(${((Date.now() - started) / 1000).toFixed(1)} s)`)
  return result
}

export function sleep (seconds) {
  return new Promise(resolve => setTimeout(resolve, seconds * 1000))
}

/** Other players write in chat, so whatever could steer your terminal is taken out. */
export function log (kind, text) {
  const time = new Date().toLocaleTimeString('en-GB')
  const clean = String(text).replace(/[^\P{C}\n]/gu, '').trim().replace(/\n+/g, '\n' + ' '.repeat(17))
  console.log(styleText('gray', time), styleText(COLORS[kind], kind.padEnd(6)), kind === 'RESULT' ? styleText('gray', clean) : clean)
  appendFileSync(logFile, `${time} ${kind.padEnd(6)} ${clean}\n`)
}
