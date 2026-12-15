import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, it } from 'vitest'

// Runs the built server (npm run build). It contacts no chain at start without ANTELOPE_CHAIN_ID or a signer.
it('tells MCP clients the version in package.json', async () => {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/index.js'], env: { ANTELOPE_URL: 'http://127.0.0.1:9' }, stderr: 'ignore',
  }))
  try {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(client.getServerVersion()).toMatchObject({ name: 'antelope-mcp', version })
  } finally {
    await client.close()
  }
})
