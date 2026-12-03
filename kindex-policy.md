## Kindex

Kindex (the `kindex` MCP server) is the durable memory layer. Only orchestrator
and plan start tags or write; their prompts carry that workflow. Every other
agent reads only.

Before an exploratory read, ask: locating, or using? Locating is a graph query —
where X lives, what depends on Y, what pattern we use, why A is this way. Read
files only for their contents.

- Take the narrowest read the graph points to. Do not sweep a directory when it
  named a file.
- Do not repeat a search or read that did not help.
