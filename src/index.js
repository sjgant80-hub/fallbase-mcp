#!/usr/bin/env node
// @ai-native-solutions/fallbase-mcp
// MCP stdio server exposing the FallBase SDK as tools + resources.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { FallBase } from '@ai-native-solutions/fallbase-sdk';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const STATE_FILE = process.env.FALLBASE_STATE || './fallbase-state.json';

// ---- boot / persistence
let base;
try {
  if (existsSync(STATE_FILE)) {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    base = new FallBase(raw);
  } else {
    base = new FallBase();
  }
} catch (e) {
  console.error('[fallbase-mcp] state load failed, starting fresh:', e.message);
  base = new FallBase();
}
function persist() {
  try { writeFileSync(STATE_FILE, JSON.stringify(base.toJSON(), null, 2)); }
  catch (e) { console.error('[fallbase-mcp] persist failed:', e.message); }
}

// ---- server
const server = new Server(
  { name: 'fallbase-mcp', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {} } }
);

const TOOLS = [
  {
    name: 'query',
    description: 'Run a read-only SELECT against the database. Supports JOIN (INNER/LEFT), WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, DISTINCT, aggregates (COUNT/SUM/AVG/MIN/MAX), predicates (=/!=/</>/<=/>=, AND/OR/NOT, BETWEEN, IN, IS [NOT] NULL, LIKE with % and _).',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SELECT statement.' }
      },
      required: ['sql']
    }
  },
  {
    name: 'create_table',
    description: 'Create a new table. Column types: integer, real, text, boolean, date, json.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        columns: {
          type: 'array',
          description: 'Column definitions.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              type: { type: 'string', enum: ['integer','real','text','boolean','date','json'] },
              primary:  { type: 'boolean' },
              unique:   { type: 'boolean' },
              nullable: { type: 'boolean' },
              default:  {}
            },
            required: ['name','type']
          }
        }
      },
      required: ['name','columns']
    }
  },
  {
    name: 'insert',
    description: 'Insert a row. Integer primary keys auto-increment when omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string' },
        row:   { type: 'object' }
      },
      required: ['table','row']
    }
  },
  {
    name: 'list_tables',
    description: 'List all tables with row counts and column definitions.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'export_csv',
    description: 'Export a table as CSV text.',
    inputSchema: {
      type: 'object',
      properties: { table: { type: 'string' } },
      required: ['table']
    }
  },
  {
    name: 'import_csv',
    description: 'Import CSV text into a table. If create_table is true and the table does not exist, it will be created from the CSV header row.',
    inputSchema: {
      type: 'object',
      properties: {
        table:        { type: 'string' },
        csv:          { type: 'string' },
        create_table: { type: 'boolean', description: 'Create the table from headers if missing.' }
      },
      required: ['table','csv']
    }
  }
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    switch (name) {
      case 'query': {
        const rows = base.query(args.sql);
        return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
      }
      case 'create_table': {
        base.createTable(args.name, args.columns);
        persist();
        return { content: [{ type: 'text', text: 'created table: ' + args.name }] };
      }
      case 'insert': {
        const row = base.insert(args.table, args.row);
        persist();
        return { content: [{ type: 'text', text: JSON.stringify(row) }] };
      }
      case 'list_tables': {
        const summary = base.listTables().map(t => {
          const tbl = base.getTable(t.name);
          return {
            name: t.name,
            rows: t.rows,
            columns: tbl.cols.map(c => ({ name: c.name, type: c.type, primary: !!c.primary, nullable: c.nullable !== false }))
          };
        });
        return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
      }
      case 'export_csv': {
        return { content: [{ type: 'text', text: base.exportCSV(args.table) }] };
      }
      case 'import_csv': {
        const n = base.importCSV(args.table, args.csv, { createTable: !!args.create_table });
        persist();
        return { content: [{ type: 'text', text: 'imported ' + n + ' rows into ' + args.table }] };
      }
      default:
        return { content: [{ type: 'text', text: 'unknown tool: ' + name }], isError: true };
    }
  } catch (e) {
    return { content: [{ type: 'text', text: 'error: ' + e.message }], isError: true };
  }
});

// ---- resources
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const tables = base.listTables();
  return {
    resources: [
      { uri: 'fallbase://db', name: 'database snapshot (JSON)', mimeType: 'application/json' },
      ...tables.map(t => ({
        uri: 'fallbase://table/' + t.name,
        name: 'table: ' + t.name + ' (' + t.rows + ' rows)',
        mimeType: 'application/json'
      }))
    ]
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const uri = req.params.uri;
  if (uri === 'fallbase://db') {
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(base.toJSON(), null, 2) }] };
  }
  const m = uri.match(/^fallbase:\/\/table\/(.+)$/);
  if (m) {
    const t = base.getTable(m[1]);
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ cols: t.cols, rows: t.rows, indexes: Object.keys(t.indexes || {}), fks: t.fks || [] }, null, 2) }] };
  }
  throw new Error('unknown resource: ' + uri);
});

// ---- run
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[fallbase-mcp] v1.0.0 stdio · state file: ' + STATE_FILE);
