// Loads docs/api/openapi.yaml and docs/api/ws-protocol.schema.json.
// The WebSocket schema reuses shapes from the OpenAPI components through
// `openapi.yaml#/components/schemas/X` references; resolveWsSchema inlines them
// into the schema's own $defs so every tool sees one self-contained document.
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('yaml');

const API_DIR = path.resolve(__dirname, '..', 'docs', 'api');
const OPENAPI_REF = 'openapi.yaml#/components/schemas/';
const LOCAL_REF = '#/components/schemas/';

function loadOpenApi() {
  return parse(fs.readFileSync(path.join(API_DIR, 'openapi.yaml'), 'utf8'));
}

function loadWsSchema() {
  return JSON.parse(fs.readFileSync(path.join(API_DIR, 'ws-protocol.schema.json'), 'utf8'));
}

// Copies a schema, pointing $refs at `#/$defs/<Name>`.
function rewriteRefs(node, onRef) {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, onRef));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      if (value.startsWith(OPENAPI_REF) || value.startsWith(LOCAL_REF)) {
        const name = value.slice(value.lastIndexOf('/') + 1);
        onRef(name);
        out[key] = `#/$defs/${name}`;
        continue;
      }
    }
    out[key] = rewriteRefs(value, onRef);
  }
  return out;
}

function resolveWsSchema(ws = loadWsSchema(), openapi = loadOpenApi()) {
  const schemas = openapi.components.schemas;
  const defs = {};
  const queue = [];
  const note = (name) => {
    if (!(name in defs) && !queue.includes(name)) queue.push(name);
  };

  for (const [name, def] of Object.entries(ws.$defs)) {
    if (typeof def.$ref === 'string' && def.$ref.startsWith(OPENAPI_REF)) {
      const target = def.$ref.slice(OPENAPI_REF.length);
      if (!schemas[target]) throw new Error(`ws schema references unknown OpenAPI schema ${target}`);
      // Keep the local name; the body is the OpenAPI schema.
      defs[name] = { title: name, ...rewriteRefs(schemas[target], note) };
    } else {
      defs[name] = rewriteRefs(def, note);
    }
  }
  while (queue.length) {
    const name = queue.shift();
    if (name in defs) continue;
    if (!schemas[name]) throw new Error(`unknown OpenAPI schema ${name}`);
    defs[name] = { title: name, ...rewriteRefs(schemas[name], note) };
  }
  return { ...ws, $defs: defs };
}

module.exports = { API_DIR, loadOpenApi, loadWsSchema, resolveWsSchema };
