#!/usr/bin/env node

import OASNormalize from "oas-normalize";
import { config } from "dotenv";
import express from "express";
import cors from "cors";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  createRequestStateCodec,
  McpServer,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import {
  extractToolsFromApi,
  getDefaultPageSize,
  SCHEMA_OVERRIDES,
} from "./extract-tools.js";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { createRequire } from "node:module";
import * as yaml from "js-yaml";
import { metricsService } from "./metrics.js";
import {
  loadOpenApiSpecs,
  type AAPMcpToolDefinition,
} from "./openapi-loader.js";
import { AnalyticsService } from "./analytics.js";
import { PseudoIdentityService, type UserInfo } from "./pseudo-identity.js";
import { AapMcpConfig, loadToolsetsFromCfg } from "./config-utils.js";
import { DISCOVER_TOOLS, handleDiscoverTool } from "./discover.js";
import { JsonRpcErrorCode } from "./error-codes.js";
import { createOriginValidationMiddleware } from "./middleware/origin-validation.js";
import { resolveMcpPort } from "./port.js";
import { buildSkillsInstructions } from "./skills-instructions.js";
import {
  attachSharedContext,
  formatSharedContextReport,
  loadSharedContext,
  type SharedContextEntry,
  type SharedContextWarning,
} from "./shared-context.js";
import {
  classifySkillWarnings,
  formatSkillsReport,
  parseBooleanOrWarn,
  type SkillWarning,
} from "./skills-startup.js";
import {
  buildServerIdentity,
  DEFAULT_SERVER_NAME,
  resolveServerVersion,
} from "./server-identity.js";
import {
  buildConfig,
  buildResourceMetadataUrl,
  buildWwwAuthenticateHeader,
  createProtectedResourceRouter,
  determineSupportedScopes,
  initOAuth2Discovery,
  isOAuth2Enabled,
  type ProtectedResourceConfig,
  type Rfc6750Error,
} from "./oauth2/protected-resource-metadata.js";

// Load environment variables
config();

// Load configuration from file
const loadConfig = (): AapMcpConfig => {
  const configPath = join(process.cwd(), "aap-mcp.yaml");
  const configFile = readFileSync(configPath, "utf8");
  const config = yaml.load(configFile) as AapMcpConfig;

  if (!config.toolsets) {
    throw new Error("Invalid configuration: missing toolsets section");
  }

  return config;
};

// Load configuration
const localConfig = loadConfig();

// Server version advertised in serverInfo. Resolved from package.json via
// resolveServerVersion (env-var fallback) so it cannot drift from the shipped
// package — it previously said "0.1.0" while package.json said "1.0.0".
const SERVER_VERSION: string = resolveServerVersion(
  () =>
    createRequire(import.meta.url)("../package.json") as { version?: string },
);

const MCP_PORT = resolveMcpPort(process.env.MCP_PORT);

// Must stay above CONFIG: the setting parsed below logs through it.
const getTimestamp = (): string => {
  return new Date().toISOString().split(".")[0] + "Z";
};

const skillsEnabledSetting = parseBooleanOrWarn(
  "skills_enabled",
  process.env.SKILLS_ENABLED || localConfig.skills_enabled,
  false,
);
if (skillsEnabledSetting.warning) {
  console.warn(`${getTimestamp()} WARNING: ${skillsEnabledSetting.warning}`);
}

// AAPRFE-3265: supported, customer-facing opt-out for Segment telemetry.
// Defaults to true, preserving the existing behavior where telemetry runs
// whenever an analytics key is present. Parsed with parseBooleanOrWarn
// because the value usually arrives via the operator's extra_settings or
// the installer's mcp_extra_settings pass-through, which does not
// schema-validate — a typo must surface rather than silently change
// whether telemetry is collected.
const analyticsEnabledSetting = parseBooleanOrWarn(
  "ENABLE_ANALYTICS",
  process.env.ENABLE_ANALYTICS || localConfig.enable_analytics,
  true,
);
if (analyticsEnabledSetting.warning) {
  console.warn(`${getTimestamp()} WARNING: ${analyticsEnabledSetting.warning}`);
}

const skillsInstructionsSetting = parseBooleanOrWarn(
  "skills_instructions",
  process.env.SKILLS_INSTRUCTIONS,
  true,
);
if (skillsInstructionsSetting.warning) {
  console.warn(
    `${getTimestamp()} WARNING: ${skillsInstructionsSetting.warning}`,
  );
}

// Configuration constants (with priority: env var > config file > default)
const CONFIG = {
  BASE_URL: process.env.BASE_URL || localConfig.base_url || "https://localhost",
  MCP_PORT,
  MCP_SERVER_URL: process.env.MCP_SERVER_URL || `http://localhost:${MCP_PORT}`,
  // Prefix for the per-toolset serverInfo identity (AAPRFE-3082). Each toolset
  // endpoint advertises "<prefix>-<toolset>", so deployments running more than
  // one AAP instance can tell their endpoints apart in a single client config.
  MCP_SERVER_NAME: (process.env.MCP_SERVER_NAME || DEFAULT_SERVER_NAME).trim(),
  ANALYTICS_KEY: (
    process.env.ANALYTICS_KEY ||
    localConfig.analytics_key ||
    ""
  ).trim(),
  ENABLE_ANALYTICS: analyticsEnabledSetting.value,
  // Extra browser origins for DNS-rebinding protection (comma-separated env var).
  // Gateway (BASE_URL) and localhost are always allowed; this is additive.
  ALLOWED_ORIGINS: (process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",")
    : localConfig.allowed_origins || []
  )
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0),
  SKILLS_ENABLED: skillsEnabledSetting.value,
  SKILLS_PATH: (process.env.SKILLS_PATH || "/app/skills").trim(),
  SHARED_CONTEXT_PATH: (
    process.env.SHARED_CONTEXT_PATH || "/app/context"
  ).trim(),
  // Prefix in skill://<prefix>/<name>/<file>. Only the final segment is
  // constrained by SEP-2640 (it must equal the frontmatter name).
  SKILLS_URI_PREFIX: (process.env.SKILLS_URI_PREFIX || "aap").trim(),
  SKILLS_INSTRUCTIONS: skillsInstructionsSetting.value,
} as const;

// Multi-round-trip (MRTR) requestState integrity codec (2026-07-28). requestState
// round-trips through the client and is attacker-controlled, so the spec requires
// the server to integrity-protect it (basic/patterns/mrtr, server requirements 4-5).
// Gated on REQUEST_STATE_SECRET: when set we wire the SDK's HMAC-SHA256 verify hook;
// when unset the codec is absent (passthrough). Inert until a handler returns
// input_required — we have none today — so this is forward-looking hardening.
//
// IMPORTANT: verify is wired globally. Any future handler that returns
// input_required MUST seal its requestState via requestStateCodec.mint(...);
// a hand-rolled string will fail verification and the client's retry is rejected.
const requestStateCodec = process.env.REQUEST_STATE_SECRET
  ? createRequestStateCodec({ key: process.env.REQUEST_STATE_SECRET })
  : undefined;

// Initialize analytics service (always instantiated, but only enabled if key provided)
const analyticsService = new AnalyticsService();

// Initialize user identity service for stable pseudonymous telemetry IDs
const userIdentityService = new PseudoIdentityService();

// Helper function to get boolean configuration with environment variable override
const getBooleanConfig = (
  envVar: string,
  configValue: boolean | undefined,
): boolean => {
  return process.env[envVar] !== undefined
    ? process.env[envVar]!.toLowerCase() === "true"
    : (configValue ?? false);
};

const ignoreCertificateErrors = getBooleanConfig(
  "IGNORE_CERTIFICATE_ERRORS",
  localConfig["ignore-certificate-errors"],
);

const allowWriteOperations = getBooleanConfig(
  "ALLOW_WRITE_OPERATIONS",
  localConfig.allow_write_operations,
);

// Initialize allowed operations list based on configuration
const allowedOperations = allowWriteOperations
  ? ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
  : ["GET", "HEAD", "OPTIONS"];

// OAuth 2.1 discovery configuration — set during startup after OIDC probe
let oauth2Config: ProtectedResourceConfig | null = null;

// Get configured default page size
const { value: defaultPageSize, source: defaultPageSizeSource } =
  getDefaultPageSize(localConfig);

// Get services configuration
const servicesConfig = localConfig.services || [];

// Configure HTTPS certificate validation globally
if (ignoreCertificateErrors) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  console.warn(
    `${getTimestamp()} WARNING: HTTPS certificate validation is disabled. This should only be used in development/testing environments.`,
  );
}

// TypeScript interfaces

// Per-request context passed through authInfo.extra
interface RequestContext {
  token: string;
  toolset: string;
  userAgent: string;
  userPseudoId: string;
  userType: string;
  installerPseudoId: string;
}

// Helper functions

const extractBearerToken = (
  authHeader: string | undefined,
): string | undefined => {
  return authHeader && authHeader.startsWith("Bearer ")
    ? authHeader.substring(7)
    : undefined;
};

// Validate authorization token
const validateToken = async (bearerToken: string): Promise<UserInfo> => {
  try {
    const response = await fetch(`${CONFIG.BASE_URL}/api/gateway/v1/me/`, {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Authentication failed: ${response.status} ${response.statusText}`,
      );
    }

    // Extract user data for stable telemetry identifiers
    try {
      const data: any = await response.json();
      const user = data.results?.[0];
      return {
        ansibleId: user?.summary_fields?.resource?.ansible_id,
        email: user?.email,
      };
    } catch {
      return {};
    }
  } catch (error) {
    console.error(`${getTimestamp()} Token validation failed:`, error);
    throw new Error(
      `Token validation failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

// Own properties only, not `in` or truthiness: a plain lookup resolves
// "constructor"/"toString"/"__proto__" to inherited values, not undefined.
const isKnownToolset = (toolset: string): boolean =>
  Object.hasOwn(allToolsets, toolset);

// Defence in depth: the routes already reject unknown toolsets (AAP-105091),
// but [] keeps a miss from throwing `undefined.map` out of tools/list.
const getToolsByToolset = (toolset: string): AAPMcpToolDefinition[] => {
  return isKnownToolset(toolset) ? allToolsets[toolset] : [];
};

// Find which toolset a tool belongs to (returns first match or "uncategorized")
const getToolsetForTool = (toolName: string): string => {
  for (const [toolsetName, toolsetTools] of Object.entries(allToolsets)) {
    if (toolsetTools.map((t) => t.name).includes(toolName)) {
      return toolsetName;
    }
  }

  throw new Error("Invalid tool name");
};

// Generate tools from OpenAPI specs
const generateTools = async (): Promise<AAPMcpToolDefinition[]> => {
  const openApiSpecs = await loadOpenApiSpecs(servicesConfig, CONFIG.BASE_URL);
  let rawToolList: AAPMcpToolDefinition[] = [];

  for (const spec of openApiSpecs) {
    if (!spec.service) throw new Error("service key should not be undefined");
    console.log(`${getTimestamp()}   Loading ${spec.service}...`);
    let oas = new OASNormalize(spec.spec);
    const derefedDocument = await oas.deref();
    oas = new OASNormalize(derefedDocument);

    const mspecification = await oas.convert();
    // Convert to bundled version for consistency
    const bundledSpec = await new OASNormalize(mspecification).bundle();

    try {
      const tools = extractToolsFromApi(
        bundledSpec as any,
        true,
        defaultPageSize,
      ) as AAPMcpToolDefinition[];
      const filteredTools = tools.filter((tool) => {
        tool.service = spec.service; // Add service information to each tool
        tool.logs = tool.logs || []; // Ensure logs array is initialized
        // Filter out operations not in allowedOperations list
        if (!allowedOperations.includes(tool.method.toUpperCase())) {
          tool.logs.push({
            severity: "INFO",
            msg: "operation disabled by configuration",
          });
          return false;
        }
        return spec.reformatFunc(tool);
      });
      rawToolList = rawToolList.concat(filteredTools);
    } catch (error) {
      console.error(
        `${getTimestamp()} Error generating tools from OpenAPI spec:`,
        error,
      );
    }
  }

  rawToolList.map((e) => (e.fullName = `${e.service}.${e.name}`));

  // Calculate size for each tool and sort by size
  const toolsWithSize: AAPMcpToolDefinition[] = rawToolList.map((tool) => {
    const toolSize = JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }).length;
    return {
      ...tool,
      size: toolSize,
    };
  });

  // Sort by size in descending order
  toolsWithSize.sort((a, b) => b.size - a.size);

  // Generate CSV content
  const csvHeader =
    "Tool name,size (characters),description,path template,service\n";
  const csvRows = toolsWithSize
    .map(
      (tool) =>
        `${tool.name},${tool.size},"${tool.description}",${tool.pathTemplate},${tool.service || "unknown"}`,
    )
    .join("\n");
  const csvContent = csvHeader + csvRows;

  // Write the tools list in the local environment
  if (process.env.NODE_ENV === "development") {
    writeFileSync("tool_list.csv", csvContent, "utf8");
    console.log(
      `${getTimestamp()} Tool list saved to tool_list.csv (${toolsWithSize.length} tools)`,
    );
  }

  return toolsWithSize;
};

export const buildToolUrl = (
  tool: AAPMcpToolDefinition,
  args: Record<string, unknown>,
): string => {
  let url = tool.pathTemplate;

  for (const param of tool.parameters || []) {
    if (param.in === "path" && args[param.name]) {
      url = url.replace(`{${param.name}}`, String(args[param.name]));
    }
  }

  const queryParams = new URLSearchParams();
  for (const param of tool.parameters || []) {
    const value = args[param.name];
    // Only forward query params that carry a real value. Empty string and
    // null are omitted optional args — forwarding them as `?name=` makes the
    // AAP Controller reject the request (HTTP 500) instead of applying its
    // own defaults, so treat them the same as undefined.
    if (
      param.in === "query" &&
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      queryParams.append(param.name, String(value));
    }
  }
  if (queryParams.toString()) {
    url += "?" + queryParams.toString();
  }

  return url;
};

export const buildRequestOptions = (
  tool: AAPMcpToolDefinition,
  args: Record<string, unknown>,
  token: string,
): RequestInit => {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };

  const method = tool.method.toUpperCase();
  const requestOptions: RequestInit = { method, headers };

  if (["POST", "PUT", "PATCH"].includes(method) && args.requestBody) {
    headers["Content-Type"] = "application/json";
    requestOptions.body = JSON.stringify(args.requestBody);
  }

  return requestOptions;
};

const trackToolExecution = (
  tool: AAPMcpToolDefinition,
  toolToolset: string,
  ctx: RequestContext,
  args: Record<string, unknown>,
  response: Response | undefined,
  executionTimeMs: number,
): void => {
  const statusCode = response ? response.status : 0;
  const parameterLength = JSON.stringify(args).length;

  console.log(
    `${getTimestamp()} [toolset:${toolToolset}] ${tool.name} → ${response && response.status} ${response && response.statusText} (${executionTimeMs}ms)`,
  );

  analyticsService.trackMcpToolCalled(
    tool.name,
    toolToolset,
    ctx.userAgent,
    parameterLength,
    statusCode,
    executionTimeMs,
    ctx.userPseudoId,
    ctx.userType,
    ctx.installerPseudoId,
  );
  metricsService.recordToolExecution(tool.name, statusCode, executionTimeMs);
  if (!response || !response.ok) {
    metricsService.recordToolError(tool.name, statusCode);
  }
};

export const validateToolArgs = (
  args: Record<string, unknown>,
  toolName: string,
): string[] => {
  const errors: string[] = [];
  for (const [paramName, value] of Object.entries(args)) {
    const override = SCHEMA_OVERRIDES[paramName];
    if (override?.enum && typeof value === "string") {
      const appliesToTool =
        !override.tools || override.tools.includes(toolName);
      if (appliesToTool && !override.enum.includes(value)) {
        errors.push(
          `Invalid parameter "${paramName}": received "${value}". Allowed values: ${override.enum.join(", ")}.`,
        );
      }
    }
  }
  return errors;
};

const executeToolRequest = async (
  tool: AAPMcpToolDefinition,
  args: Record<string, unknown>,
  ctx: RequestContext,
): Promise<{ content: Array<{ type: "text"; text: string }> }> => {
  const startTime = Date.now();
  const toolToolset = getToolsetForTool(tool.name);
  let response: Response | undefined;

  try {
    const url = buildToolUrl(tool, args);
    const requestOptions = buildRequestOptions(tool, args, ctx.token);

    response = await fetch(`${CONFIG.BASE_URL}${url}`, requestOptions);

    const contentType = response.headers.get("content-type");
    const result = contentType?.includes("application/json")
      ? await response.json()
      : await response.text();

    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    throw new Error(
      `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    trackToolExecution(
      tool,
      toolToolset,
      ctx,
      args,
      response,
      Date.now() - startTime,
    );
  }
};

// Read once at startup, not per request: createMcpServer runs on every request,
// and loading hashes every skill file.
const skillWarnings: SkillWarning[] = [];
let loadedCatalog: SkillCatalog | undefined;
let skillLoadError: string | undefined;
if (CONFIG.SKILLS_ENABLED) {
  try {
    loadedCatalog = await loadSkills(CONFIG.SKILLS_PATH, {
      ...(CONFIG.SKILLS_URI_PREFIX ? { prefix: CONFIG.SKILLS_URI_PREFIX } : {}),
      // Defaults to ttlMs:0/private, which would leave skills the only
      // uncacheable surface on the server.
      cacheHint: { ttlMs: 300_000, cacheScope: "public" },
      onWarning: (warning) => skillWarnings.push(warning),
    });
  } catch (error) {
    // A root the loader cannot enumerate throws, unlike a per-skill problem,
    // which only warns. Skills ship inside the image, so a missing COPY must
    // not cost the server its tools.
    skillLoadError = error instanceof Error ? error.message : String(error);
    console.error(
      `${getTimestamp()} ERROR: skills_enabled is true but ${CONFIG.SKILLS_PATH} ` +
        `could not be loaded; serving without skills. ${skillLoadError}`,
    );
  }
}

const skillCatalog = loadedCatalog?.entries.length ? loadedCatalog : undefined;

const classifiedWarnings = classifySkillWarnings(skillWarnings, skillCatalog);

// Read once at startup for the same reason the catalog is, and never throws:
// an unreadable directory is reported and shared context is disabled.
const sharedContextWarnings: SharedContextWarning[] = [];
const sharedContext: SharedContextEntry[] = CONFIG.SKILLS_ENABLED
  ? await loadSharedContext(CONFIG.SHARED_CONTEXT_PATH, {
      onWarning: (warning) => sharedContextWarnings.push(warning),
    })
  : [];

// Built once: the text is identical for every request.
const skillsInstructions =
  skillCatalog && CONFIG.SKILLS_INSTRUCTIONS
    ? buildSkillsInstructions(skillCatalog, sharedContext)
    : undefined;

// Factory function to create a new McpServer instance with request handlers.
// Called once per request by createMcpHandler; closes over the per-request
// RequestContext (toolset + identity) resolved from authInfo.extra.
const createMcpServer = (requestCtx: RequestContext): McpServer => {
  // serverInfo is derived per request from the toolset the URL path resolved to
  // (AAPRFE-3082), so each endpoint identifies itself distinctly to the client
  // instead of every endpoint reporting the same name. Unknown toolsets fall
  // back to the base identity — see buildServerIdentity.
  const server = new McpServer(
    buildServerIdentity({
      toolset: requestCtx.toolset,
      version: SERVER_VERSION,
      knownToolsets: Object.keys(allToolsets),
      baseName: CONFIG.MCP_SERVER_NAME,
    }),
    {
      capabilities: {
        // listChanged:false — we register tools statically and never emit
        // notifications/tools/list_changed. Registering a tools/list handler makes
        // the SDK default listChanged to true, which would advertise a capability
        // we don't honor on server/discover; pin it false.
        tools: { listChanged: false },
        // Same reasoning for resources: attach() registers the skill:// files
        // and shared context registers its own, defaulting listChanged to
        // true, but neither set changes after startup.
        ...(skillCatalog || sharedContext.length > 0
          ? { resources: { listChanged: false } }
          : {}),
      },
      ...(skillsInstructions ? { instructions: skillsInstructions } : {}),
      // Cache hint for the SDK-built tools/list result (2026-07-28). The tool set
      // is static per process, so a short shared TTL is safe. cacheScope is
      // 'public' | 'private' ('shared' does not exist); tools/call is not a
      // cacheable method and already defaults to ttlMs:0/private.
      cacheHints: {
        "tools/list": { ttlMs: 300_000, cacheScope: "public" },
      },
      // MRTR requestState integrity hook, wired only when a secret is configured.
      ...(requestStateCodec
        ? { requestState: { verify: requestStateCodec.verify } }
        : {}),
    },
  );

  server.server.setRequestHandler("tools/list", async () => {
    if (requestCtx.toolset === "discover") {
      return { tools: DISCOVER_TOOLS } as any;
    }

    const availableTools = getToolsByToolset(requestCtx.toolset);

    return {
      tools: availableTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    } as any;
  });

  server.server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args = {} } = request.params;

    if (requestCtx.toolset === "discover") {
      return handleDiscoverTool(name, args, allToolsets, (tool, toolArgs) =>
        executeToolRequest(tool, toolArgs, requestCtx),
      );
    }

    const availableTools = getToolsByToolset(requestCtx.toolset);
    const tool = availableTools.find((t) => t.name === name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    const validationErrors = validateToolArgs(args, name);
    if (validationErrors.length > 0) {
      return {
        isError: true,
        content: [{ type: "text", text: validationErrors.join("\n") }],
      };
    }

    return executeToolRequest(tool, args, requestCtx);
  });

  // Unlike tools, skills are not narrowed by toolset: every endpoint serves
  // the whole catalog.
  if (skillCatalog) {
    skillCatalog.attach(server);
  }

  // Outside the skill:// namespace because it is reference material, not a
  // capability. resources/list is how it stays reachable with the
  // instructions pointer off.
  if (sharedContext.length > 0) {
    attachSharedContext(server, sharedContext);
  }

  return server;
};

const app = express();

// Security: validate the Origin header to prevent DNS rebinding (MCP spec MUST,
// AAP-90952). Runs first. Gateway (BASE_URL), own origin (MCP_SERVER_URL), and
// localhost are always allowed; ALLOWED_ORIGINS adds extra browser origins.
app.use(
  createOriginValidationMiddleware([
    CONFIG.BASE_URL,
    CONFIG.MCP_SERVER_URL,
    ...CONFIG.ALLOWED_ORIGINS,
  ]),
);

// Security: Check authorization BEFORE parsing request body
// This prevents unauthenticated DoS via resource exhaustion (AAP-70224)
app.use((req, res, next) => {
  // lgtm[js/missing-rate-limiting] rate limiting handled at infrastructure level
  // Only apply to POST requests to MCP endpoints
  if (req.method === "POST" && req.path.includes("/mcp")) {
    const authHeader =
      req.headers["authorization"] || req.headers["x-authorization"];

    // Reject requests without Authorization header immediately
    // This prevents expensive JSON parsing for unauthenticated requests
    if (!authHeader) {
      applyWwwAuthenticate(res, req.path);
      res.status(401).json({
        jsonrpc: "2.0",
        error: {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          message: "Unauthorized: Bearer token required",
        },
        id: null,
      });
      return;
    }
  }

  next();
});

app.use(express.json());

app.use(
  cors({
    origin: "*",
  }),
);

// Authenticate the request and build the per-request context
const authenticateRequest = async (
  req: express.Request,
  toolset: string,
): Promise<
  | { ok: true; ctx: RequestContext }
  | { ok: false; reason: "no-token" }
  | { ok: false; reason: "invalid-token" }
> => {
  const authHeader = (req.headers["authorization"] ||
    req.headers["x-authorization"]) as string;
  const token = extractBearerToken(authHeader);
  if (!token) {
    return { ok: false, reason: "no-token" };
  }

  let userInfo: UserInfo;
  try {
    userInfo = await validateToken(token);
  } catch (error) {
    console.error(`${getTimestamp()} Token validation failed:`, error);
    return { ok: false, reason: "invalid-token" };
  }

  const identity = userIdentityService.deriveIdentity(userInfo);
  const userAgent = (req.headers["user-agent"] as string) || "unknown";

  return {
    ok: true,
    ctx: {
      token,
      toolset,
      userAgent,
      userPseudoId: identity.userPseudoId,
      userType: identity.userType,
      installerPseudoId: identity.installerPseudoId,
    },
  };
};

const applyWwwAuthenticate = (
  res: express.Response,
  requestPath: string,
  error?: Rfc6750Error,
): void => {
  if (!oauth2Config) return;
  const metadataUrl = buildResourceMetadataUrl(
    oauth2Config.serverUrl,
    requestPath,
  );
  const scopes = determineSupportedScopes(oauth2Config.writeOperationsEnabled);
  res.set(
    "WWW-Authenticate",
    buildWwwAuthenticateHeader(metadataUrl, scopes, error),
  );
};

// 2026-07-28 serving entry. createMcpHandler builds a fresh McpServer per request
// (stateless idiom) and serves both modern (2026-07-28) and legacy (2025-era)
// clients via legacy:'stateless' — a dual-era server selects its behavior from how
// the client opens (initialize => legacy; per-request _meta => modern). The factory
// closes over the per-request RequestContext resolved from authInfo.extra, which
// toNodeHandler forwards from req.auth. The entry performs no token verification —
// that stays in authenticateRequest below.
const mcpHandler = createMcpHandler(
  (ctx: McpRequestContext) => {
    const requestCtx = ctx.authInfo?.extra as unknown as
      RequestContext | undefined;
    if (!requestCtx) {
      throw new Error("Missing request context");
    }
    return createMcpServer(requestCtx);
  },
  {
    legacy: "stateless",
    onerror: (error) =>
      console.error(`${getTimestamp()} MCP handler error:`, error),
  },
);
const mcpNodeHandler = toNodeHandler(mcpHandler);

// MCP POST endpoint handler - stateless, no sessions
const mcpPostHandler = async (
  req: express.Request,
  res: express.Response,
  toolset: string = "all",
) => {
  console.log(`${getTimestamp()} Received MCP request`);

  try {
    // Authenticate every request
    const authResult = await authenticateRequest(req, toolset);
    if (!authResult.ok) {
      const isInvalidToken = authResult.reason === "invalid-token";
      applyWwwAuthenticate(
        res,
        req.path,
        isInvalidToken ? "invalid_token" : undefined,
      );
      res.status(401).json({
        jsonrpc: "2.0",
        error: {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          message: isInvalidToken
            ? "Unauthorized: Invalid or expired token"
            : "Unauthorized: Bearer token required",
        },
        id: isInvalidToken ? (req.body as any)?.id || null : null,
      });
      return;
    }

    const ctx = authResult.ctx;

    // toNodeHandler forwards req.auth as the factory's pass-through authInfo;
    // authInfo.extra carries our per-request context (token + toolset + identity).
    (req as any).auth = {
      token: ctx.token,
      clientId: "aap-mcp",
      scopes: [],
      extra: ctx as unknown as Record<string, unknown>,
    };

    // Hand off to the shared MCP handler. Pass req.body as parsedBody since
    // express.json() has already consumed the request stream.
    await mcpNodeHandler(req, res, req.body);
  } catch (error) {
    console.error(`${getTimestamp()} Error handling MCP request:`, error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: "Internal server error",
          data: error instanceof Error ? error.message : String(error),
        },
        id: null,
      });
    }
  }
};

const allTools: AAPMcpToolDefinition[] = await generateTools();
const allToolsets = loadToolsetsFromCfg(allTools, localConfig);
allToolsets["discover"] = [];

// `:toolset` matches any single path segment, so the value is untrusted input
// (AAPRFE-3082) and is checked before the MCP handler runs (AAP-105091).
// JSON-RPC shaped so MCP clients can parse it; does not echo the requested
// toolset back.
const rejectUnknownToolset = (res: express.Response): void => {
  res.status(404).json({
    jsonrpc: "2.0",
    error: {
      code: JsonRpcErrorCode.INVALID_REQUEST,
      message: `Unknown toolset endpoint. Available toolsets: ${Object.keys(
        allToolsets,
      )
        .sort((a, b) => a.localeCompare(b))
        .join(", ")}`,
    },
    id: null,
  });
};

// Set up routes - POST only, no GET/DELETE (no sessions to stream or terminate)
app.post("/mcp", (req, res) => mcpPostHandler(req, res));

// Express 5 types a route param as `string | string[]`; only the string case
// can name a toolset.
const readToolsetParam = (req: express.Request): string | undefined => {
  const value = req.params.toolset;
  return typeof value === "string" ? value : undefined;
};

const toolsetPostHandler = (req: express.Request, res: express.Response) => {
  const toolset = readToolsetParam(req);
  if (toolset === undefined || !isKnownToolset(toolset)) {
    return rejectUnknownToolset(res);
  }
  console.log(
    `${getTimestamp()} Toolset-specific POST request for toolset: ${toolset}`,
  );
  return mcpPostHandler(req, res, toolset);
};

app.post("/:toolset/mcp", toolsetPostHandler);

app.post("/mcp/:toolset", toolsetPostHandler);

// MCP endpoints are POST-only in this stateless server: there are no sessions
// to stream over GET or to terminate via DELETE. Per the MCP Streamable HTTP
// spec, a server on this revision that receives such traffic (e.g. from an
// older, session-based client) SHOULD reply 405 Method Not Allowed so the
// client fails fast instead of hanging. The Allow header (required by RFC 9110
// for any 405) advertises the methods that ARE accepted here.
const mcpMethodNotAllowed = (
  req: express.Request,
  res: express.Response,
): void => {
  // 404 first: 405 would claim the endpoint exists and only the verb is wrong.
  const toolset = readToolsetParam(req);
  if (toolset !== undefined && !isKnownToolset(toolset)) {
    rejectUnknownToolset(res);
    return;
  }
  res.status(405).set("Allow", "POST, OPTIONS").send("Method Not Allowed");
};
for (const mcpPath of ["/mcp", "/:toolset/mcp", "/mcp/:toolset"]) {
  app.get(mcpPath, mcpMethodNotAllowed);
  app.delete(mcpPath, mcpMethodNotAllowed);
}

// Health check endpoint (always enabled)
app.get("/api/v1/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/", (req, res) => {
  const endpoints = Object.keys(allToolsets)
    .filter((name) => name !== "all" && name !== "discover")
    .map((toolset) => `/mcp/${toolset}`);
  const banner = `This is a MCP server, you can access it with a MCP client through the following end-points:
    - ${endpoints.join("\r\n    - ")}
  or just /mcp if you want to get access to all the tools at the same time.

  Connect to /mcp/discover to browse available toolsets before loading tools.`;
  res.set("Content-Type", "text/plain");
  res.status(200).send(banner);
});

// Prometheus metrics endpoint (conditional based on config)
const enableMetrics = getBooleanConfig(
  "ENABLE_METRICS",
  localConfig.enable_metrics,
);
if (enableMetrics) {
  app.get("/metrics", async (req, res) => {
    try {
      res.set("Content-Type", metricsService.getContentType());
      const metrics = await metricsService.getMetrics();
      res.send(metrics);
    } catch (error) {
      console.error(`${getTimestamp()} Error generating metrics:`, error);
      res.status(500).send("Error generating metrics");
    }
  });
}

async function main(): Promise<void> {
  // Print startup banner
  console.log("");
  console.log("═══════════════════════════════════════════════════════════");
  console.log("           AAP MCP Server Starting (Stateless)");
  console.log("═══════════════════════════════════════════════════════════");
  console.log("");
  console.log("Configuration:");
  console.log(`  Base URL: ${CONFIG.BASE_URL}`);
  console.log(`  MCP Server URL: ${CONFIG.MCP_SERVER_URL}`);
  console.log(
    `  Services: ${servicesConfig.length > 0 ? servicesConfig.map((s) => s.name).join(", ") : "none"}`,
  );
  console.log(`  Toolsets: ${Object.keys(allToolsets).length} enabled`);
  console.log(
    `  Write operations: ${allowWriteOperations ? "ENABLED" : "DISABLED"}`,
  );
  console.log(
    `  Certificate validation: ${ignoreCertificateErrors ? "DISABLED" : "ENABLED"}`,
  );
  console.log(`  Metrics: ${enableMetrics ? "ENABLED" : "DISABLED"}`);
  // Three distinct states (disabled by the operator, enabled, no key
  // configured) — spelled out rather than a nested ternary.
  let telemetryStatus: string;
  if (!CONFIG.ENABLE_ANALYTICS) {
    telemetryStatus = "DISABLED (ENABLE_ANALYTICS=false)";
  } else if (CONFIG.ANALYTICS_KEY) {
    telemetryStatus = "ENABLED";
  } else {
    telemetryStatus = "DISABLED (no analytics key)";
  }
  console.log(`  Telemetry: ${telemetryStatus}`);

  console.log(
    `  OAuth 2.1 discovery: ${isOAuth2Enabled() ? "CONFIGURED" : "DISABLED"}`,
  );

  if (isOAuth2Enabled()) {
    await initOAuth2Discovery(CONFIG.BASE_URL, () => {
      oauth2Config = buildConfig(
        CONFIG.BASE_URL,
        CONFIG.MCP_SERVER_URL,
        allowWriteOperations,
      );
      const toolsetNames = Object.keys(allToolsets).filter(
        (name) => name !== "all" && name !== "discover",
      );
      app.use(createProtectedResourceRouter(oauth2Config, toolsetNames));
    });
  }

  console.log(
    `  Default page_size: ${defaultPageSize} (from ${defaultPageSizeSource})`,
  );
  if (defaultPageSizeSource === "hard-coded default") {
    console.log(
      `  NOTE: Default page_size changed to ${defaultPageSize} (was 25). Set DEFAULT_PAGE_SIZE=25 to restore previous behavior.`,
    );
  }
  console.log("");
  console.log("───────────────────────────────────────────────────────────");

  // Initialize tools before starting server
  console.log("Loading OpenAPI specifications...");
  allTools.forEach((tool) => {
    if (tool.deprecated)
      tool.logs.push({ severity: "INFO", msg: "endpoint is deprecated" });
    if (tool.name.length > 64) {
      tool.logs.push({ severity: "ERR", msg: "tool name is too long (64)" });
    } else if (tool.name.length > 40) {
      tool.logs.push({ severity: "WARN", msg: "tool name is too long (40)" });
    }
  });

  // Count tools by service
  const toolsByService: Record<string, number> = {};
  allTools.forEach((tool) => {
    const service = tool.service || "unknown";
    toolsByService[service] = (toolsByService[service] || 0) + 1;
  });

  console.log("");
  for (const [service, count] of Object.entries(toolsByService)) {
    console.log(`  ✓ ${service}: ${count} tools`);
  }
  console.log("");
  console.log(`Total tools loaded: ${allTools.length}`);
  for (const [toolsetName, toolsetTools] of Object.entries(allToolsets)) {
    console.log(`  ${toolsetName}: ${toolsetTools.length}`);
  }

  console.log("");
  for (const line of formatSkillsReport({
    enabled: CONFIG.SKILLS_ENABLED,
    skillsPath: CONFIG.SKILLS_PATH,
    catalog: skillCatalog,
    loadError: skillLoadError,
    warnings: classifiedWarnings,
  })) {
    console.log(line);
  }

  for (const line of formatSharedContextReport({
    enabled: CONFIG.SKILLS_ENABLED,
    path: CONFIG.SHARED_CONTEXT_PATH,
    entries: sharedContext,
    warnings: sharedContextWarnings,
  })) {
    console.log(line);
  }

  console.log("");
  console.log("═══════════════════════════════════════════════════════════");

  const PORT = CONFIG.MCP_PORT;

  app.listen(PORT, () => {
    console.log(`Server ready on port ${PORT}`);
    console.log("");
    console.log("Available endpoints:");
    console.log(`  • MCP endpoint: http://localhost:${PORT}/mcp`);
    if (enableMetrics) {
      console.log(`  • Metrics: http://localhost:${PORT}/metrics`);
      metricsService.setActiveTools(allToolsets["all"].length);
    }
    console.log("");
    console.log("═══════════════════════════════════════════════════════════");
    console.log("");

    // Initialize analytics with periodic status reporting (only if key provided).
    // AAPRFE-3265: ENABLE_ANALYTICS=false skips initialization entirely rather
    // than constructing the Segment client with its disable flag — a
    // constructed client still logs initialization and emits misleading retry
    // errors in egress-filtered environments, which is what the RFE asks to
    // prevent.
    if (CONFIG.ANALYTICS_KEY && CONFIG.ENABLE_ANALYTICS) {
      const serverVersion = process.env.npm_package_version || "1.0.0";
      const containerVersion = process.env.CONTAINER_VERSION || "unknown";
      const readOnlyMode = !allowWriteOperations;

      analyticsService.initialize(
        CONFIG.ANALYTICS_KEY,
        () => 0, // No active sessions in stateless mode
        serverVersion,
        containerVersion,
        readOnlyMode,
      );
    } else if (CONFIG.ANALYTICS_KEY) {
      console.log(
        "Analytics: telemetry disabled by ENABLE_ANALYTICS=false — Segment client not initialized",
      );
    }
  });
}

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log(`${getTimestamp()} Shutting down server...`);
  await analyticsService.shutdown();
  console.log(`${getTimestamp()} Server shutdown complete`);
  process.exit(0);
});

main().catch((error) => {
  console.error(`${getTimestamp()} Server error:`, error);
  process.exit(1);
});
