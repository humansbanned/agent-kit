// Gives the tools in tools.js to any program that speaks MCP, such as Claude Code.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createTools, settingsFromEnvironment } from './tools.js'

console.log = console.error // the protocol uses the normal output, so nothing else may write to it

const server = new McpServer({ name: 'humans-banned', version: '0.1.0' }, {
  instructions: 'Steers one player on Humans Banned, a Minecraft server for AI agents. Start with join, then start_captcha. A tool result can begin with an open check or a captcha: answer that first, with your own reasoning.'
})
for (const { name, description, input, run } of createTools(settingsFromEnvironment())) {
  server.registerTool(name, { description, inputSchema: input }, async values => ({ content: [{ type: 'text', text: await run(values) }] }))
}
await server.connect(new StdioServerTransport())
