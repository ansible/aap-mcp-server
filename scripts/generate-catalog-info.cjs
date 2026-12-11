/*
 * Generates catalog-info.yaml for the AAP MCP server.
 * Primitives = deduped union of the toolsets in aap-mcp.sample.yaml, with
 * descriptions looked up from each service's OpenAPI schema using the same
 * name normalization and description precedence the server applies
 * (openapi-loader.ts / extract-tools.ts). The header sections below are the
 * hand-maintained source of truth for metadata/spec; keep them in sync with
 * any manual catalog-info.yaml edits, or regeneration will revert them.
 *
 * Run: node scripts/generate-catalog-info.cjs
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "catalog-info.yaml");
const jsYaml = require(path.join(ROOT, "node_modules", "js-yaml"));

// js-yaml v4's load() only ever produces plain objects (safe by default);
// DEFAULT_SCHEMA is passed explicitly to make that unmistakable.
const loadYaml = (file) =>
  jsYaml.load(fs.readFileSync(file, "utf8"), { schema: jsYaml.DEFAULT_SCHEMA });

const SERVICE_FILES = {
  controller: "data/controller-schema.json",
  galaxy: "data/galaxy-openapi.json",
  gateway: "data/gateway-schema.json",
  eda: "data/eda-openapi.json",
  lightspeed: "data/lightspeed.json",
};

// Server-side tool-name normalization, mirrored from openapi-loader.ts
const GALAXY_PREFIXES = ["api_galaxy_v3_", "v3_"];
const LIGHTSPEED_NAME_MAP = { ai_chat_create: "aap_rag_search" };

// final tool name -> human description, per service
const ops = {};
for (const [svc, file] of Object.entries(SERVICE_FILES)) {
  const p = path.join(ROOT, file);
  const map = {};
  try {
    const spec = JSON.parse(fs.readFileSync(p, "utf8"));
    for (const [route, methods] of Object.entries(spec.paths || {})) {
      for (const op of Object.values(methods || {})) {
        if (!op || !op.operationId) continue;

        // Apply the same reformat rules the server applies per service.
        let name = op.operationId;
        if (svc === "controller") {
          name = name.replace(/^api_/, "");
        } else if (svc === "galaxy") {
          if (route.startsWith("/api/galaxy/_ui")) continue;
          const prefix = GALAXY_PREFIXES.find((pfx) => name.startsWith(pfx));
          if (!prefix) continue;
          name = name.slice(prefix.length);
        } else if (svc === "lightspeed") {
          if (name === "ai_streaming_chat_create") continue;
          name = LIGHTSPEED_NAME_MAP[name] || name;
        }

        // Mirror the server's description precedence: x-ai-description ||
        // summary || first paragraph of description (extract-tools.ts).
        const firstPara = op.description
          ? String(op.description).trim().split("\n\n")[0]
          : "";
        const text = String(
          op["x-ai-description"] || op.summary || firstPara || "",
        )
          .trim()
          .replace(/\s+/g, " ");
        if (text && !map[name]) map[name] = text;
      }
    }
  } catch (e) {
    console.error(`ERROR reading ${file}: ${e.message}`);
    process.exit(1);
  }
  ops[svc] = map;
}

const cfg = loadYaml(path.join(ROOT, "aap-mcp.sample.yaml"));

const seen = new Set();
const tools = [];
const missing = [];
for (const [toolset, list] of Object.entries(cfg.toolsets || {})) {
  for (const full of list) {
    if (seen.has(full)) continue;
    seen.add(full);
    const idx = full.indexOf(".");
    const svc = full.slice(0, idx);
    const op = full.slice(idx + 1);
    const desc = (ops[svc] || {})[op] || "";
    if (!desc) missing.push(full);
    tools.push({ toolset, full, desc });
  }
}

const q = (s) => JSON.stringify(String(s));
const primitives = tools
  .map((t) =>
    t.desc
      ? `    - type: tool\n      name: ${q(t.full)}\n      description: ${q(t.desc)}`
      : `    - type: tool\n      name: ${q(t.full)}`,
  )
  .join("\n");

const header = [
  "apiVersion: mcp/v1beta1",
  "kind: MCPServer",
  "metadata:",
  "  name: aap-mcp-server",
  "  title: Ansible Automation Platform MCP Server",
  "  description: >-",
  "    Ansible Automation Platform (AAP) MCP server. Proxies a deployment's",
  "    controller, gateway, Galaxy, event-driven automation, and Lightspeed",
  "    APIs to MCP clients as tools generated from the platform's OpenAPI",
  "    schemas. Ships curated toolset endpoints (job management, inventory",
  "    management, system monitoring, user management, security compliance,",
  "    platform configuration, content discovery) alongside an aggregate /mcp",
  "    endpoint. Clients authenticate with AAP tokens (Authorization: Bearer) or via OAuth.",
  "    Each deployment runs beside its own AAP instance, so connect using the",
  "    endpoint of the deployment you target \u2014 see the README for client",
  "    configuration and the container image for productized deployment.",
  "  annotations:",
  "    github.com/project-slug: ansible/aap-mcp-server",
  "  tags:",
  "    - ansible",
  "    - aap",
  "    - automation",
  "    - mcp-server",
  "  links:",
  "    - url: https://github.com/ansible/aap-mcp-server",
  "      title: Upstream repository",
  "      icon: github",
  "spec:",
  "  type: remote",
  "  lifecycle: ga",
  "  owner: group:redhat/aap-mcp-server",
  "  auth:",
  "    type: bearer",
  "  primitives:",
  "",
].join("\n");

fs.writeFileSync(OUT, header + primitives + "\n");
console.log(`toolsets: ${Object.keys(cfg.toolsets || {}).length}`);
console.log(`unique tools: ${tools.length}`);
console.log(`tools without summary in specs: ${missing.length}`);
if (missing.length) console.log("missing: " + missing.join(", "));
console.log(`wrote: ${OUT}`);
