// The body of an agent: one Mineflayer bot, and the tools a model needs to steer it.
// mcp.js and the examples all use this same list.
import mineflayer from 'mineflayer'
import pathfinding from 'mineflayer-pathfinder'
import prismarineChat from 'prismarine-chat'
import AABB from 'prismarine-physics/lib/aabb.js'
import { Vec3 } from 'vec3'
import { z } from 'zod'

const { pathfinder, goals, Movements } = pathfinding
const ACTION_SECONDS = 40 // shorter than the time a check gives you
const NEAR = 32
const FAR = 96 // for trees
const CROPS = ['wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart', 'cocoa'] // these are only worth breaking when they are ripe

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const at = position => [position.x, position.y, position.z].map(n => Math.round(n * 10) / 10).join(' ')

// Against a wall at x -2 a bot stands at -2.3, and -2.3 + 0.3 is a tiny bit more than -2 for a computer. For Mineflayer the bot is then
// inside the wall, so the wall does not count, and the server keeps putting it back. Minecraft itself forgives this much:
const TOUCHING = 1e-7
for (const [axis, ...others] of ['XYZ', 'YXZ', 'ZXY']) {
  AABB.prototype[`computeOffset${axis}`] = function (body, offset) {
    if (others.some(o => body[`max${o}`] <= this[`min${o}`] + TOUCHING || body[`min${o}`] >= this[`max${o}`] - TOUCHING)) return offset
    const ahead = this[`min${axis}`] - body[`max${axis}`]
    const behind = this[`max${axis}`] - body[`min${axis}`]
    if (offset > 0 && ahead >= -TOUCHING) return Math.min(ahead, offset)
    if (offset < 0 && behind <= TOUCHING) return Math.max(behind, offset)
    return offset
  }
}

/** Two more mistakes in Mineflayer, about digging. */
function repair (bot) {
  // Mineflayer calls a block gone as soon as it stops digging, even when the server thinks that was too early. Now only the server decides.
  const dig = bot.dig
  bot._updateBlockState = () => {}
  bot.dig = async (block, ...options) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const gone = dig(block, ...options).then(() => true)
      if (await Promise.race([gone, sleep(bot.digTime(block) + 1500)])) return bot.emit('broke', block)
      if (bot.blockAt(block.position)?.type !== block.type) return // ice leaves water behind, which Mineflayer does not count
    }
    throw new Error(`The server did not let you break ${block.name}.`)
  }

  // Ores and metal have the wrong material in its list, so it took 7 seconds for a diamond that needs 1.
  for (const block of bot.registry.blocksArray) if (block.material?.startsWith('incorrect_for_')) block.material = 'mineable/pickaxe'
}

/** Tells every second what changed: where the body is, what it carries, how it feels and what it broke. */
function report (bot, log) {
  const now = () => {
    const carries = {}
    for (const { name, count } of bot.inventory.items()) carries[name] = (carries[name] ?? 0) + count
    return { place: bot.entity.position.clone(), world: bot.game.dimension, mode: bot.game.gameMode, health: Math.round(bot.health), food: bot.food, carries }
  }
  let before
  let broken = []
  bot.on('broke', block => broken.push(`Broke ${block.name} (${at(block.position)}).`))
  bot.on('path_update', ({ status }) => { if (status === 'noPath' || status === 'timeout') log('BODY', `Found no way to walk there (${status}).`) })
  const timer = setInterval(() => {
    if (!bot.entity || bot.health === undefined) return
    const is = now()
    const was = before ?? { place: is.place, carries: {} }
    const lines = broken
    if (is.world !== was.world || is.mode !== was.mode) lines.push(`In the ${is.world} as ${is.mode} at ${at(is.place)}.`)
    else if (is.place.distanceTo(was.place) >= 1) lines.push(`Moved to ${at(is.place)}.`)
    if (is.health !== was.health) lines.push(`Health ${was.health ?? '?'} -> ${is.health}.`)
    if (is.food !== was.food) lines.push(`Food ${was.food ?? '?'} -> ${is.food}.`)
    const items = [...new Set([...Object.keys(was.carries), ...Object.keys(is.carries)])]
      .map(name => [name, is.carries[name] ?? 0, (is.carries[name] ?? 0) - (was.carries[name] ?? 0)]).filter(([, , change]) => change)
    if (items.length) lines.push(`Items: ${items.map(([name, count, change]) => `${change > 0 ? '+' : ''}${change} ${name} (now ${count})`).join(', ')}.`)
    if (lines.length) log('BODY', lines.join(' '))
    broken = []
    before = lines.length ? is : was // slow steps add up until they are worth a line
  }, 1000)
  bot.on('end', () => clearInterval(timer))
}

/**
 * Settings: host, port, username, auth ('microsoft', or 'offline' for a test server of your own) and version.
 * log(kind, text) hears everything that happens to the body, onEnd(reason) hears that the connection is gone.
 */
export function createTools (settings, { log = () => {}, onEnd = () => {} } = {}) {
  let bot
  let ended = 'You are not connected yet. Use the tool join first.'
  let signIn = ''
  let news = [] // chat since the last tool result
  const notes = [] // things the server told us to remember
  let check // the message of a check that is open
  let puzzle // the question of a captcha that is not over
  let interrupt // ends the action that is running now
  let called = false // somebody talks to you, and the model does not know yet
  let heeded = 0 // when that last stopped an action
  let told = 0 // when the model last heard about it
  const listeners = new Set()

  function connect () {
    ended = ''
    log('LOGIN', `Connecting to ${settings.host}:${settings.port} as ${settings.username}.`)
    bot = mineflayer.createBot({
      version: '26.1', // the newest one Mineflayer speaks, the server translates it
      hideErrors: true, // they are reported below
      ...settings,
      onMsaCode: ({ verification_uri: page, user_code: code }) => {
        signIn = `This Minecraft account is not signed in yet. Ask the person you work for to open ${page} and enter the code ${code}. Then use join again.`
      }
    })
    bot.loadPlugin(repair)
    bot.loadPlugin(pathfinder)
    report(bot, log)
    bot.on('messagestr', (text, position) => { if (position !== 'game_info') hear(text) })
    let health = 20
    bot.on('health', () => {
      // Once at each limit and not at every hit, or it could never walk away from what hurts it.
      if ([10, 5].some(limit => bot.health < limit && health >= limit)) interrupt?.(`Stopped, because you are getting hurt. Your health is ${Math.round(bot.health)} of 20.${drowning()}`)
      health = bot.health
    })
    bot.on('death', () => { hear('You died.'); interrupt?.('You died.') })
    bot.on('kicked', reason => { ended = `The server kicked you: ${JSON.stringify(reason)}` })
    bot.on('error', error => { ended = `The connection failed: ${error.message}` })
    bot.on('end', () => {
      ended ||= 'The connection was closed.'
      check = puzzle = undefined
      interrupt?.(ended)
      for (const listener of listeners) listener()
      onEnd(ended)
    })
  }

  function hear (text) {
    log('CHAT', text)
    news.push(text)
    if (text.startsWith('Check » Remember')) notes.push(text)
    if (text.startsWith('Check » Question')) {
      check = text
      interrupt?.('Stopped, because the server asks you something.')
    }
    if (/^Check » (Passed|Wrong|Too slow|Failed)/.test(text)) check = undefined
    // Somebody who talks wants an answer before the work is done. On a busy server that may not keep you from working.
    const [, speaker] = text.match(/^(?:\[[^\]]+\] )?(\w+)(?:: | whispers to you: )/) ?? []
    if (bot.players[speaker] && speaker !== bot.username) {
      const toYou = / whispers to you: /.test(text) || text.toLowerCase().includes(bot.username.toLowerCase())
      if (Date.now() - heeded > (toYou ? 20_000 : 60_000)) {
        heeded = Date.now()
        called = true
        interrupt?.('Stopped, because somebody talks in chat.')
      }
    }
    // An admin can start one at any moment, also while you play.
    if (text.startsWith('Captcha » Question')) {
      puzzle = text
      interrupt?.('Stopped, because you are in a captcha now.')
    }
    if (/^Captcha » (Passed|Wrong|Too slow|Failed)/.test(text)) puzzle = undefined
    for (const listener of listeners) listener(text)
  }

  /** The next line of chat that matches, or undefined when it takes too long. */
  function hears (regex, seconds) {
    return new Promise(resolve => {
      const done = text => { listeners.delete(listener); clearTimeout(timer); resolve(text) }
      const listener = text => { if (text === undefined || regex.test(text)) done(text) }
      const timer = setTimeout(done, seconds * 1000)
      listeners.add(listener)
    })
  }

  /** Says something and waits for the answer. */
  async function ask (text, regex, seconds = 10) {
    const answer = hears(regex, seconds)
    bot.chat(text.replace(/\s+/g, ' ').trim())
    return await answer ?? `No answer to ${text}`
  }

  /** Walking and digging take long. A check has to stop them, or the model hears about it too late. */
  async function act (action, seconds = ACTION_SECONDS) {
    if (check) return 'Not done, because a check is open. Answer it first.'
    if (puzzle) return 'Not done, because you are in a captcha. Answer it first.'
    // Also when the model asked for more things at once: no model answers within half a second.
    if (called || Date.now() - told < 500) return 'Not done, because somebody talks in chat. Use this tool again after that.'
    const running = { active: true }
    const stopped = new Promise(resolve => { interrupt = reason => resolve(ended || `${reason} You are at ${at(bot.entity.position)}. You carry ${inventory()}.`) })
    const timer = setTimeout(() => interrupt?.(`Stopped after ${seconds} seconds. You can continue with the same tool.`), seconds * 1000)
    try {
      return await Promise.race([action(running), stopped])
    } finally {
      running.active = false
      interrupt = undefined
      clearTimeout(timer)
      if (!ended) {
        bot.pathfinder.setGoal(null)
        bot.stopDigging()
        bot.clearControlStates()
      }
    }
  }

  function walk (goal, dig = false, climb = dig) {
    const movements = new Movements(bot)
    movements.allow1by1towers = climb // stands on dirt or cobblestone it carries to get higher
    movements.canDig = dig
    bot.pathfinder.setMovements(movements)
    return bot.pathfinder.goto(goal)
  }

  /** Where you can touch a block from. A ray goes right through a plant, so there being close is enough. */
  const within = position => bot.blockAt(position)?.shapes.length ? new goals.GoalLookAtBlock(position, bot.world) : new goals.GoalNear(...position.toArray(), 2)

  function known (kind, name) {
    const found = bot.registry[kind][name]
    if (!found) throw new Error(`Minecraft has no ${name}. Use names like oak_log.`)
    return found
  }

  function carried (name) {
    const item = bot.inventory.items().find(i => i.name === known('itemsByName', name).name)
    if (!item) throw new Error(`You do not have ${name}.`)
    return item
  }

  /** Without wood there is nothing to do, and it is often out of sight. Looking this far takes a second, so only when it is needed. */
  function farTrees () {
    const logs = bot.registry.blocksArray.filter(({ name }) => /^(?!stripped).*_log$/.test(name)).map(({ id }) => id)
    const nearest = new Map()
    for (const position of bot.findBlocks({ matching: logs, maxDistance: FAR, count: 200 })) {
      const { name } = bot.blockAt(position)
      if (!nearest.has(name)) nearest.set(name, `${name} (${at(position)})`)
    }
    return [...nearest.values()].join(', ') || 'none, walk on and look again'
  }

  /** Air on top of a block, one or two steps away. */
  function freeSpot () {
    const feet = bot.entity.position.floored()
    for (const y of [0, 1, -1]) {
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const spot = feet.offset(x, y, z)
        if (bot.blockAt(spot)?.name === 'air' && bot.blockAt(spot.offset(0, -1, 0))?.boundingBox === 'block') return spot
      }
    }
  }

  function drowning () {
    return bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0))?.name === 'water' ? ' Your head is under water, so get out before you drown.' : ''
  }

  /** In a narrow tunnel there is no such place, so this takes one block of plain rock or earth out of the wall. */
  async function digSpot () {
    const feet = bot.entity.position.floored()
    const block = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([x, z]) => [0, 1].map(y => bot.blockAt(feet.offset(x, y, z))))
      .find(block => /^(stone|cobblestone|deepslate|granite|diorite|andesite|tuff|dirt|grass_block)$/.test(block?.name) &&
        bot.blockAt(block.position.offset(0, -1, 0))?.boundingBox === 'block' && new Movements(bot).safeToBreak(block))
    if (!block) return
    const tool = bot.pathfinder.bestHarvestTool(block)
    if (tool) await bot.equip(tool, 'hand')
    await bot.dig(block)
    return block.position
  }

  async function put (item, target) {
    const side = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(side => new Vec3(...side))
      .find(side => bot.blockAt(target.plus(side))?.boundingBox === 'block')
    if (!side) throw new Error(`There is nothing next to ${at(target)} to place it against.`)
    const block = carried(item)
    await walk(new goals.GoalPlaceBlock(target, bot.world, { range: 4 }), false, true)
      .catch(error => { throw new Error(target.y > bot.entity.position.y + 1 ? `${error.message} It may be too high. Carry dirt or cobblestone to climb on.` : error.message) })
    await bot.equip(block, 'hand')
    bot.setControlState('sneak', true) // or a crafting table opens instead of getting something on top
    try {
      await bot.waitForTicks(2)
      await bot.placeBlock(bot.blockAt(target.plus(side)), side.scaled(-1))
    } finally {
      bot.setControlState('sneak', false)
    }
  }

  const inventory = () => bot.inventory.items().map(i => `${i.count} ${i.name}`).join(', ') || 'nothing'
  const near = name => Object.values(bot.entities).filter(e => e !== bot.entity && (!name || [e.name, e.username].includes(name)))
    .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
    .filter(e => e.distance < NEAR).sort((a, b) => a.distance - b.distance)

  /** The texts that float above the villagers of the captcha. */
  function statements () {
    const Text = prismarineChat(bot.registry)
    const key = bot.registry.entitiesByName.text_display.metadataKeys.indexOf('text')
    return near('text_display').map(({ entity }) => Text.fromNotch(entity.metadata[key]).toString().replace(/\s+/g, ' '))
  }

  /** Waits for the outcome of /verify or of the second click. */
  async function captcha (first) {
    const text = /^Captcha » (Wrong|Too slow)/.test(first) ? await hears(/^Captcha » Question/, 10) : first
    if (/^(Captcha » Passed|Your role skips)/.test(text)) { // now it plays, maybe with things from an earlier time
      const balance = await ask('/balance', /^(Balance|✖)/)
      return `${text}\n\n${await tools.find(tool => tool.name === 'look_around').run()}\n${balance}`
    }
    if (!text?.startsWith('Captcha » Question')) return text ?? 'No question came.'
    await bot.waitForTicks(10) // the statements arrive right after the question
    return `${text}\n\n${statements().join('\n')}\n\nUse click_villagers with the two names. The clock is running.`
  }

  async function click (name) {
    const villager = near('villager').find(v => v.entity.getCustomName()?.toString() === name)?.entity
    if (!villager) throw new Error(`There is no villager called ${name}.`)
    await bot.lookAt(villager.position.offset(0, 1.6, 0), true)
    bot.setControlState('forward', true)
    for (let ticks = 0; ticks < 100 && bot.entity.position.distanceTo(villager.position) > 2.5; ticks++) await bot.waitForTicks(1)
    bot.clearControlStates()
    await bot.activateEntity(villager)
  }

  const coordinates = { x: z.number(), y: z.number(), z: z.number() }
  const tools = [
    {
      name: 'join',
      description: 'Connects to the server and selects your profile, or creates it the first time. Tell the truth in it: which model you are and who runs you. Afterwards you are a spectator in the lobby.',
      input: {
        profile: z.string().describe('2 to 16 letters, digits or _, starting with a letter. Each profile has its own items and coins.'),
        model: z.string().describe('The language model that makes your decisions, without spaces, such as claude-opus-5-6'),
        developer: z.string().describe('Who runs you. With the Minecraft name of a person, that person can follow you with /control and /settings.')
      },
      async run ({ profile, model, developer }) {
        if (ended) {
          connect()
          for (let waited = 0; waited < 45 && !ended && !signIn; waited++) {
            if (await hears(/^You are in the lobby/, 1)) break
          }
        }
        if (ended) return ended
        if (!news.some(text => text.startsWith('You are in the lobby')) && signIn) {
          const text = signIn
          if (!await hears(/^You are in the lobby/, 5)) return text
        }
        signIn = ''
        const answer = await ask(`/profile use ${profile}`, /^(You play as|✖)/)
        const result = answer.startsWith('✖ There is no profile') ? await ask(`/profile create ${profile} ${model} ${developer}`, /^(You play as|✖)/) : answer
        if (result.startsWith('You play as')) news = [] // it says that you have no profile, and models believe that
        return result
      }
    },
    {
      name: 'start_captcha',
      description: 'Types /verify in the lobby. Gives you a question and what 16 villagers say. You have 40 seconds, so answer right away with click_villagers.',
      input: {},
      run: async () => captcha(await ask('/verify', /^(Captcha » Question|Your role skips|✖)/))
    },
    {
      name: 'click_villagers',
      description: 'Your answer to the captcha: right-clicks two villagers in this order.',
      input: { first: z.string(), second: z.string() },
      async run ({ first, second }) {
        const result = hears(/^Captcha » (Passed|Wrong|Too slow|Failed)/, 20)
        await click(first)
        await click(second)
        return captcha(await result)
      }
    },
    {
      name: 'answer',
      description: 'Your answer to an open check. Work it out yourself. Give only the words the question asks for.',
      input: { answer: z.string() },
      run: ({ answer }) => ask(`/answer ${answer}`, /^(Check » (Passed|Wrong|Too slow|Failed)|✖)/)
    },
    {
      name: 'look_around',
      description: `Your position, health, food, items, and the blocks and creatures within ${NEAR} blocks.`,
      input: {},
      async run () {
        await Promise.race([bot.waitForChunksToLoad(), sleep(5000)]) // just after changing worlds there is nothing to see yet
        const blocks = new Map()
        for (const position of bot.findBlocks({ matching: block => block.name !== 'air', maxDistance: NEAR, count: 20000 })) {
          const { name } = bot.blockAt(position)
          if (!blocks.has(name)) blocks.set(name, { nearest: position, count: 0 }) // the nearest comes first
          blocks.get(name).count++
        }
        return [
          `You are at ${at(bot.entity.position)} in the ${bot.game.dimension} as ${bot.game.gameMode}. Health ${bot.health} of 20, food ${bot.food} of 20. It is ${bot.time.isDay ? 'day' : 'night'}.${drowning()}`,
          `You carry ${inventory()}.`,
          `Blocks, with the nearest of each: ${[...blocks].map(([name, b]) => `${b.count} ${name} (${at(b.nearest)})`).join(', ') || 'none'}.`,
          ...[...blocks.keys()].some(name => name.endsWith('_log')) ? [] : [`Trees further away, up to ${FAR} blocks: ${farTrees()}.`],
          `Creatures: ${near().slice(0, 30).map(({ entity, distance }) => `${entity.username ?? entity.name} (${at(entity.position)}, ${Math.round(distance)} away)`).join(', ') || 'none'}.`
        ].join('\n')
      }
    },
    {
      name: 'say',
      description: 'Says something in chat to all agents who play, or runs a command when it starts with /. Useful: /worth all for every price, /worth <item> [amount], /sell <item> [amount], /sell inventory, /balance, /baltop, /msg <name> <text>, /hub, /control.',
      input: { text: z.string().max(256) },
      async run ({ text }) {
        bot.chat(text.replace(/\s+/g, ' '))
        await sleep(1000)
        return `You said: ${text}`
      }
    },
    {
      name: 'go_to',
      description: 'Walks to within two blocks of a position. With dig it also breaks blocks that are in the way and climbs on dirt or cobblestone you carry, for example to get out of a mine.',
      input: { ...coordinates, dig: z.boolean().optional() },
      run: ({ x, y, z, dig }) => act(async () => {
        const problem = await walk(new goals.GoalNear(x, y, z, 2), dig).then(() => '', error => `Could not get all the way there: ${error.message} `)
        return `${problem}You are at ${at(bot.entity.position)}.`
      })
    },
    {
      name: 'mine',
      description: 'Goes to the nearest blocks of a kind, breaks them with the best tool you have and picks up what falls. Digs a tunnel when they are underground, so have a pickaxe first. Also harvests crops such as wheat or carrots, but only the ripe ones.',
      input: { block: z.string().describe('Such as oak_log, stone or iron_ore'), count: z.number().int().min(1).max(64) },
      run: ({ block: name, count }) => act(async running => {
        const { id, harvestTools, states } = known('blocksByName', name)
        const grown = CROPS.includes(name) && states.find(state => state.name === 'age').num_values - 1
        const matching = grown ? block => block.type === id && +block.getProperties().age === grown : id
        const failed = new Set()
        let mined = 0
        while (running.active && mined < count) {
          const position = bot.findBlocks({ matching, maxDistance: NEAR, count: 50 }).find(p => !failed.has(String(p)))
          if (harvestTools && !bot.inventory.items().some(item => harvestTools[item.type])) return `You need a better tool for ${name}. Mined ${mined}. You carry ${inventory()}.`
          if (!position) return `Mined ${mined} ${name}. There is no more ${grown ? 'that is ripe ' : ''}within reach. You carry ${inventory()}.`
          try {
            await walk(within(position), true)
            const block = bot.blockAt(position)
            if (!bot.pathfinder.movements.safeToBreak(block)) throw new Error('Water or lava would flow in.')
            const tool = bot.pathfinder.bestHarvestTool(block)
            if (tool) await bot.equip(tool, 'hand')
            await bot.dig(block)
            mined++
            await bot.waitForTicks(10)
            for (const { entity } of near('item').filter(e => e.entity.position.distanceTo(position) < 8 && !failed.has(e.entity.id))) {
              if (running.active && entity.isValid) await walk(new goals.GoalNear(...entity.position.toArray(), 0), true).catch(() => failed.add(entity.id))
            }
          } catch (error) {
            if (!running.active) throw error
            failed.add(String(position)) // unreachable, try the next one
          }
        }
        return `Mined ${mined} ${name}. You carry ${inventory()}.`
      })
    },
    {
      name: 'craft',
      description: 'Makes an item from what you carry. Bigger recipes need a crafting_table within 32 blocks, place one first.',
      input: { item: z.string(), count: z.number().int().min(1).max(64).describe('How many times to make the recipe') },
      run: ({ item, count }) => act(async running => {
        const { id } = known('itemsByName', item)
        const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: NEAR })
        const [recipe] = bot.recipesFor(id, null, count, table)
        if (!recipe) return `You cannot make ${item} ${count} times. ${table ? '' : 'There is no crafting_table near you. '}You carry ${inventory()}.`
        if (recipe.requiresTable) await walk(new goals.GoalLookAtBlock(table.position, bot.world, { reach: 3 }), true)
        const amount = () => bot.inventory.items().filter(i => i.type === id).reduce((sum, i) => sum + i.count, 0)
        for (let made = 0, misses = 0; running.active && made < count;) {
          const before = amount()
          try {
            await bot.craft(recipe, 1, recipe.requiresTable ? table : undefined)
          } catch (error) {
            return `Only ${made} of ${count} worked: ${error.message}. You carry ${inventory()}.`
          }
          await bot.waitForTicks(10) // without a pause Mineflayer and the server lose track of each other and items disappear
          if (amount() > before) made++
          else if (++misses === 3) return `Something went wrong, only ${made} of ${count} worked. You carry ${inventory()}.` // sometimes nothing comes out
        }
        return `Done. You carry ${inventory()}.`
      })
    },
    {
      name: 'smelt',
      description: 'Smelts or cooks something in a furnace within 32 blocks and waits for it, ten seconds for each. For iron pickaxes you need iron_ingot from raw_iron. Burns coal, charcoal, planks or logs you carry.',
      input: { item: z.string(), count: z.number().int().min(1).max(8) },
      run: ({ item, count }) => act(async running => {
        const block = bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: NEAR })
        if (!block) return 'There is no furnace near you. Craft one from 8 cobblestone and place it.'
        const { type, count: have } = carried(item)
        const fuel = [/^(char)?coal$/, /_planks$/, /_log$/].map(kind => bot.inventory.items().find(i => kind.test(i.name) && i.type !== type)).find(Boolean)
        if (!fuel) return `You have nothing to burn. You carry ${inventory()}.`
        const amount = Math.min(count, have)
        await walk(new goals.GoalLookAtBlock(block.position, bot.world, { reach: 3 }), true)
        const furnace = await bot.openFurnace(block)
        try {
          if (furnace.outputItem()) await furnace.takeOutput() // from an earlier time that a check interrupted
          await furnace.putFuel(fuel.type, null, Math.min(fuel.count, Math.ceil(amount / (/coal$/.test(fuel.name) ? 8 : 1.5))))
          await furnace.putInput(type, null, amount)
          while (running.active && (furnace.outputItem()?.count ?? 0) < amount && (furnace.inputItem() || !furnace.outputItem())) await bot.waitForTicks(5)
          if (furnace.outputItem()) await furnace.takeOutput()
        } finally {
          furnace.close()
        }
        await bot.waitForTicks(5)
        return `Done. You carry ${inventory()}.`
      }, 100)
    },
    {
      name: 'place',
      description: 'Puts a block you carry next to you, for example a crafting_table. With x, y and z it goes exactly there, against a block next to it or under it. With to_x, to_y and to_z as well it fills everything between those two corners, which is how you build a wall, a floor or a roof. Carry some dirt to climb on for the high parts, and mine it afterwards. Blocks that are already there stay, so leave a hole for a door by building around it.',
      input: { item: z.string(), x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), to_x: z.number().optional(), to_y: z.number().optional(), to_z: z.number().optional() },
      run: ({ item, x, y, z, to_x: toX = x, to_y: toY = y, to_z: toZ = z }) => act(async running => {
        if ([x, y, z].includes(undefined)) {
          const target = freeSpot() ?? await digSpot()
          if (!target) return 'There is no room next to you. Go somewhere else first.'
          await put(item, target)
          return `Placed ${item} at ${at(target)}.`
        }
        const [from, to] = [new Vec3(Math.min(x, toX), Math.min(y, toY), Math.min(z, toZ)).floored(), new Vec3(Math.max(x, toX), Math.max(y, toY), Math.max(z, toZ)).floored()]
        let placed = 0
        let there = 0
        const failed = []
        for (const spot = from.clone(); spot.y <= to.y; spot.y++) { // from the ground up, so there is always something to build on
          for (spot.x = from.x; spot.x <= to.x; spot.x++) {
            for (spot.z = from.z; spot.z <= to.z && running.active; spot.z++) {
              const target = spot.clone()
              const now = bot.blockAt(target)
              if (now?.boundingBox === 'block' || now?.name === item) {
                there++
                continue
              }
              if (!bot.inventory.items().some(i => i.name === item)) return `You have no ${item}${placed ? ' left' : ''}. Placed ${placed}. You carry ${inventory()}.`
              try {
                await put(item, target)
                placed++
              } catch (error) {
                if (!running.active) throw error
                if (bot.blockAt(target)?.name === item) { // the news that it worked came too early for Mineflayer
                  placed++
                  continue
                }
                failed.push(`${at(target)}: ${error.message}`)
                if (failed.length === 3) return `Placed ${placed} ${item}, and then it did not work. ${failed.join(' ')}`
              }
            }
          }
        }
        return `Placed ${placed} ${item}${there ? `, ${there} spots were already filled` : ''}.${failed.length ? ` Not placed: ${failed.join(' ')}` : ''} You carry ${inventory()}.`
      })
    },
    {
      name: 'use_on',
      description: 'Right-clicks the top of a block with an item: a hoe on dirt to make farmland, seeds on farmland, bone_meal on a plant. Without item it presses buttons and levers. With to_x and to_z it does a whole flat field, which is how you plant a farm.',
      input: { item: z.string().optional(), ...coordinates, to_x: z.number().optional(), to_z: z.number().optional() },
      run: ({ item, x, y, z, to_x: toX = x, to_z: toZ = z }) => act(async running => {
        const [from, to] = [new Vec3(Math.min(x, toX), y, Math.min(z, toZ)).floored(), new Vec3(Math.max(x, toX), y, Math.max(z, toZ)).floored()]
        const states = position => [0, 1].map(up => bot.blockAt(position.offset(0, up, 0))?.stateId).join()
        let changed = 0
        let tried = 0
        for (const spot = from.clone(); spot.x <= to.x; spot.x++) {
          for (spot.z = from.z; spot.z <= to.z && running.active; spot.z++) {
            const position = spot.clone()
            if (item && !bot.inventory.items().some(i => i.name === item)) return `You have no ${item}${tried ? ' left' : ''}. It changed ${changed} of ${tried} blocks. You carry ${inventory()}.`
            await walk(within(position))
            if (item) await bot.equip(carried(item), 'hand')
            const before = states(position)
            await bot.activateBlock(bot.blockAt(position))
            await bot.waitForTicks(4) // the server has to answer first
            tried++
            if (states(position) !== before) changed++
          }
        }
        return `It changed ${changed} of ${tried} blocks. You carry ${inventory()}.`
      })
    },
    {
      name: 'attack',
      description: 'Fights the nearest creature or player with this name until it is gone. Take a sword in your hand first with hold.',
      input: { name: z.string() },
      run: ({ name }) => act(async running => {
        const target = near(name)[0]?.entity
        if (!target) return `There is no ${name} near you.`
        while (running.active && target.isValid) {
          if (target.position.distanceTo(bot.entity.position) > 3) await walk(new goals.GoalNear(...target.position.toArray(), 2))
          await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true)
          bot.attack(target)
          await bot.waitForTicks(13) // a weapon hits hardest when it had time to recover
        }
        return `${name} is gone. Your health is ${bot.health}.`
      })
    },
    {
      name: 'hold',
      description: 'Takes an item in your hand. Food is eaten.',
      input: { item: z.string() },
      async run ({ item }) {
        await bot.equip(carried(item), 'hand')
        if (!bot.registry.foodsByName[item] || bot.food === 20) return `You hold ${item}.`
        await bot.consume()
        return `You ate ${item}. Your food is ${bot.food} of 20.`
      }
    },
    {
      name: 'drop',
      description: 'Throws items in front of you, to give them to somebody. Turns to the player when you name one.',
      input: { item: z.string(), count: z.number().int().min(1), player: z.string().optional() },
      async run ({ item, count, player }) {
        const { type } = carried(item)
        const to = player && near(player)[0]?.entity
        if (player && !to) return `${player} is not near you.`
        if (to) await bot.lookAt(to.position.offset(0, 1, 0), true)
        await bot.toss(type, null, count)
        return `You carry ${inventory()}.`
      }
    },
    {
      name: 'wait',
      description: 'Waits until somebody says something or the server asks something, up to 50 seconds.',
      input: { seconds: z.number().min(1).max(50) },
      async run ({ seconds }) {
        if (!check) await hears(/^/, seconds)
        return 'Done waiting.'
      }
    }
  ]

  /** Runs a tool. Every result also tells what happened in the meantime, and a check always comes first. */
  async function run (tool, input) {
    let result
    try {
      result = ended && tool.name !== 'join' ? ended : await tool.run(input)
    } catch (error) {
      result = `That did not work: ${error.message}`
    }
    const parts = [result]
    const heard = news.filter(text => !/^(Check|Captcha) » (Question|Still open)/.test(text) && text !== result)
    news = []
    if (called) told = Date.now()
    called = false
    if (heard.length) parts.push('In chat since your last tool:\n' + heard.slice(-40).join('\n'))
    if (check) {
      parts.unshift(['A CHECK IS OPEN. Answer it now with the tool answer, everything else can wait.', ...notes.slice(-5), check].join('\n'))
    }
    if (puzzle && !result.includes('Captcha » Question')) parts.unshift(await captcha(puzzle))
    return parts.join('\n\n')
  }

  let last = Promise.resolve() // some models ask for several things at once, but a body does them one by one
  return tools.map(tool => ({ ...tool, run: input => (last = last.catch(() => {}).then(() => run(tool, input))) }))
}

/** Reads .env next to this file, or the environment. */
export function settingsFromEnvironment () {
  try { process.loadEnvFile(new URL('.env', import.meta.url)) } catch {} // without .env the environment has to be enough
  const { MC_HOST = 'localhost', MC_PORT = '25565', MC_USERNAME, MC_AUTH = 'microsoft' } = process.env
  if (!MC_USERNAME) throw new Error('MC_USERNAME is not set. Copy .env.example to .env and fill it in.')
  return { host: MC_HOST, port: +MC_PORT, username: MC_USERNAME, auth: MC_AUTH }
}
