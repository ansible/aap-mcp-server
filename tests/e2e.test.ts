import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { parse as parseUrl } from "node:url";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

// Use unique ports to avoid conflicts with other running instances
const MOCK_AAP_PORT = 18080;
const MCP_SERVER_PORT = 13000;
const MCP_BASE_URL = `http://localhost:${MCP_SERVER_PORT}`;
const BEARER_TOKEN = "test-bearer-token";

// Mock user data matching the /me/ endpoint response
const mockUserData = {
  id: 1,
  username: "test-user",
  email: "test@redhat.com",
  is_superuser: true,
  is_platform_auditor: false,
  first_name: "Test",
  last_name: "User",
  summary_fields: {
    resource: {
      ansible_id: "550e8400-e29b-41d4-a716-446655440000",
    },
  },
};

let mockAapServer: Server;

/**
 * Create an MCP client connected to a specific toolset.
 */
const createMcpClient = (toolset: string, token?: string) => {
  const transport = new StreamableHTTPClientTransport(
    new URL(`${MCP_BASE_URL}/mcp/${toolset}`),
    {
      requestInit: {
        headers: {
          ...(token && { Authorization: `Bearer ${token}` }),
          "User-Agent": "E2E-Test-Client/1.0",
          "mcp-protocol-version": "2025-06-18",
        },
      },
    },
  );

  const client = new Client(
    { name: "e2e-test-client", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      protocolVersion: "2025-06-18",
    },
  );

  return { client, transport };
};

/**
 * Start a minimal mock AAP server.
 */
const startMockAapServer = (): Promise<Server> => {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const parsedUrl = parseUrl(req.url || "", true);
      const pathname = parsedUrl.pathname || "";

      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, DELETE, OPTIONS",
      );
      res.setHeader("Access-Control-Allow-Headers", "*");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === "/api/gateway/v1/me/") {
        // Check for valid bearer token
        const authHeader = req.headers["authorization"];
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              detail: "Authentication credentials were not provided.",
            }),
          );
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [mockUserData] }));
        return;
      }

      if (pathname.includes("schema") || pathname.includes("openapi")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            openapi: "3.0.0",
            info: { title: "Mock API", version: "1.0.0" },
            paths: {},
          }),
        );
        return;
      }

      // Generic API endpoints — return mock data for tool calls
      if (pathname.startsWith("/api/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ count: 0, results: [] }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    server.listen(MOCK_AAP_PORT, () => resolve(server));
  });
};

describe("End-to-End: MCP Server", () => {
  beforeAll(async () => {
    // Ensure aap-mcp.yaml exists (copy from sample if missing, e.g. in CI)
    const configPath = join(process.cwd(), "aap-mcp.yaml");
    const samplePath = join(process.cwd(), "aap-mcp.sample.yaml");
    if (!existsSync(configPath) && existsSync(samplePath)) {
      copyFileSync(samplePath, configPath);
    }

    // Start mock AAP server first
    mockAapServer = await startMockAapServer();

    // Set env vars BEFORE importing index.ts so it picks them up
    process.env.BASE_URL = `http://localhost:${MOCK_AAP_PORT}`;
    process.env.MCP_PORT = String(MCP_SERVER_PORT);
    process.env.ANALYTICS_KEY = "test-segment-key";
    process.env.TELEMETRY_HMAC_KEY = "test-hmac-key-for-e2e";
    process.env.INSTALLER_ID = "e2e-test-installer-uuid";
    process.env.INTERNAL_EMAIL_DOMAINS = "redhat.com,ibm.com,ansible.com";
    process.env.SESSION_TIMEOUT = "30";
    process.env.ENABLE_METRICS = "true";

    // Import index.ts in-process — Vitest's V8 coverage instruments all code
    await import("../src/index.js");

    // Give the server a moment to be fully ready
    await new Promise((resolve) => setTimeout(resolve, 500));
  }, 30000);

  afterAll(async () => {
    if (mockAapServer) {
      await new Promise<void>((resolve) => {
        mockAapServer.close(() => resolve());
      });
    }
  }, 10000);

  // --- Health & Metrics ---

  describe("Health and Metrics", () => {
    it("should return healthy status", async () => {
      const response = await fetch(`${MCP_BASE_URL}/api/v1/health`);
      expect(response.ok).toBe(true);

      const data: any = await response.json();
      expect(data.status).toBe("ok");
    });

    it("should return metrics when enabled", async () => {
      const response = await fetch(`${MCP_BASE_URL}/metrics`);
      expect(response.ok).toBe(true);

      const text = await response.text();
      expect(text).toContain("mcp_");
    });
  });

  // --- GET handler ---
  // MCP endpoints are POST-only (stateless server). Per the MCP Streamable HTTP
  // spec, GET/DELETE MUST get 405 Method Not Allowed with an Allow header, not
  // the Express default 404.

  describe("GET handler", () => {
    it("should return 405 with Allow header for GET on /mcp", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    it("should return 405 for GET on /mcp/:toolset", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp/job_management`);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    it("should return 405 for GET on /:toolset/mcp", async () => {
      const response = await fetch(`${MCP_BASE_URL}/job_management/mcp`);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    it("should return 405 for GET on /mcp/discover", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp/discover`);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    // AAP-96996: the cases above send a bare GET. The SDK's SSE probe
    // (StreamableHTTPClientTransport._startOrAuthSse) sends Accept:
    // text/event-stream, so assert that request shape explicitly — it is the
    // one real clients actually issue.
    //
    // The status code matters, not just the fact that the request is refused:
    // the SDK returns gracefully only on 405 and treats 404 as fatal, surfacing
    // "Failed to open SSE stream: Not Found" and making the server unusable.
    // See modelcontextprotocol/typescript-sdk#1635. Do not relax these to a
    // generic "not ok" assertion.
    const sseProbePaths = [
      "/mcp",
      "/mcp/job_management",
      "/job_management/mcp",
      "/mcp/discover",
    ];

    for (const path of sseProbePaths) {
      it(`should return 405, not 404, for an SSE probe on ${path}`, async () => {
        const response = await fetch(`${MCP_BASE_URL}${path}`, {
          headers: { Accept: "text/event-stream" },
        });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("POST, OPTIONS");
      });
    }
  });

  // --- POST handler - invalid requests ---

  describe("POST handler - invalid requests", () => {
    it("should return 401 for POST without auth token", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/list",
          id: 1,
        }),
      });
      expect(response.status).toBe(401);
    });

    it("should return 401 for POST without auth token and no session ID", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/list",
          id: 1,
        }),
      });
      expect(response.status).toBe(401);
    });
  });

  // --- OAuth 2.1 Discovery (RFC 9728) ---

  describe("OAuth disabled - backward compatibility", () => {
    it("should not serve Protected Resource Metadata when OAuth is disabled", async () => {
      const response = await fetch(
        `${MCP_BASE_URL}/.well-known/oauth-protected-resource`,
      );
      expect(response.status).toBe(404);
    });

    it("should not include WWW-Authenticate header on 401 when OAuth is disabled", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/list",
          id: 1,
        }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBeNull();
    });
  });

  // --- DELETE handler ---

  describe("DELETE handler", () => {
    it("should return 405 with Allow header for DELETE on /mcp", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`, {
        method: "DELETE",
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    it("should return 405 for DELETE on /mcp/:toolset", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp/job_management`, {
        method: "DELETE",
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });
  });

  // --- SSE response headers ---
  // Per the MCP Streamable HTTP spec, SSE responses SHOULD carry
  // X-Accel-Buffering: no so reverse proxies (nginx) don't buffer the stream.
  // Our server delegates SSE to the SDK transport, which sets this header. This
  // test is a regression tripwire: if an SDK upgrade ever drops the header, it
  // fails here instead of silently breaking streaming behind a proxy.

  describe("SSE response headers", () => {
    it("should include X-Accel-Buffering: no on SSE responses", async () => {
      const response = await fetch(`${MCP_BASE_URL}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${BEARER_TOKEN}`,
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "sse-header-test", version: "1.0.0" },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      expect(response.headers.get("x-accel-buffering")).toBe("no");

      // Release the streaming connection so the test doesn't hang.
      await response.body?.cancel();
    }, 15000);
  });

  // --- MCP Protocol Flow ---

  describe("MCP Protocol - full flow", () => {
    it("should connect, list tools, call a tool, and disconnect", async () => {
      const { client, transport } = createMcpClient(
        "job_management",
        BEARER_TOKEN,
      );

      // Connect — exercises validateToken, extractBearerToken, storeSessionData
      await client.connect(transport);

      // List tools — exercises ListToolsRequestSchema handler
      const toolsResponse = await client.listTools();
      expect(toolsResponse.tools).toBeDefined();
      expect(Array.isArray(toolsResponse.tools)).toBe(true);

      // Call a tool — exercises CallToolRequestSchema handler
      if (toolsResponse.tools.length > 0) {
        const toolsWithNoParams = toolsResponse.tools.filter(
          (t) => !t.inputSchema.required || t.inputSchema.required.length === 0,
        );

        if (toolsWithNoParams.length > 0) {
          const tool = toolsWithNoParams[0];
          const result = await client.callTool({ name: tool.name });
          expect(result).toBeDefined();
          expect(result.content).toBeDefined();
        }
      }

      // Disconnect — exercises cleanup
      await client.close();
      await transport.close();
    }, 15000);

    it("should reject requests without authentication", async () => {
      const { client, transport } = createMcpClient("job_management");

      await expect(client.connect(transport)).rejects.toThrow();
    }, 10000);

    it("should connect via /mcp (all toolsets)", async () => {
      const transport = new StreamableHTTPClientTransport(
        new URL(`${MCP_BASE_URL}/mcp`),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${BEARER_TOKEN}`,
              "User-Agent": "E2E-Test-Client/1.0",
              "mcp-protocol-version": "2025-06-18",
            },
          },
        },
      );

      const client = new Client(
        { name: "e2e-all-toolsets", version: "1.0.0" },
        {
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
        },
      );

      await client.connect(transport);

      const toolsResponse = await client.listTools();
      expect(toolsResponse.tools).toBeDefined();

      await client.close();
      await transport.close();
    }, 15000);

    it("should handle multiple concurrent sessions", async () => {
      const { client: client1, transport: transport1 } = createMcpClient(
        "job_management",
        BEARER_TOKEN,
      );
      const { client: client2, transport: transport2 } = createMcpClient(
        "job_management",
        BEARER_TOKEN,
      );

      await client1.connect(transport1);
      await client2.connect(transport2);

      const [tools1, tools2] = await Promise.all([
        client1.listTools(),
        client2.listTools(),
      ]);

      expect(tools1.tools).toBeDefined();
      expect(tools2.tools).toBeDefined();

      await Promise.all([
        client1.close().then(() => transport1.close()),
        client2.close().then(() => transport2.close()),
      ]);
    }, 15000);
  });

  // --- Toolset-specific routes ---

  describe("Toolset-specific routes", () => {
    it("should connect via /:toolset/mcp path format", async () => {
      const transport = new StreamableHTTPClientTransport(
        new URL(`${MCP_BASE_URL}/job_management/mcp`),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${BEARER_TOKEN}`,
              "User-Agent": "E2E-Test-Client/1.0",
              "mcp-protocol-version": "2025-06-18",
            },
          },
        },
      );

      const client = new Client(
        { name: "e2e-alt-route", version: "1.0.0" },
        {
          capabilities: { tools: {} },
          protocolVersion: "2025-06-18",
        },
      );

      await client.connect(transport);

      const toolsResponse = await client.listTools();
      expect(toolsResponse.tools).toBeDefined();

      await client.close();
      await transport.close();
    }, 15000);
  });

  // --- Per-toolset serverInfo (AAPRFE-3082) ---

  describe("Per-toolset serverInfo", () => {
    // Every toolset endpoint used to answer initialize with the same
    // {name:"aap", version:"0.1.0"}, so clients listed them as N identical
    // rows. Each endpoint is a distinct MCP server from the client's side and
    // must identify itself as one.
    const TOOLSETS = [
      "job_management",
      "inventory_management",
      "system_monitoring",
      "user_management",
      "security_compliance",
      "platform_configuration",
      "content_discovery",
    ];

    const serverInfoFor = async (toolset: string) => {
      const { client, transport } = createMcpClient(toolset, BEARER_TOKEN);
      await client.connect(transport);
      const info = client.getServerVersion();
      await client.close();
      await transport.close();
      return info;
    };

    it("advertises a unique name for every toolset endpoint", async () => {
      const names: string[] = [];
      for (const toolset of TOOLSETS) {
        const info = await serverInfoFor(toolset);
        expect(info?.name).toBeDefined();
        names.push(info!.name);
      }

      // The regression the RFE reported: all six collapsing to one name.
      expect(new Set(names).size).toBe(TOOLSETS.length);
      expect(names).toEqual([
        "aap-job-management",
        "aap-inventory-management",
        "aap-system-monitoring",
        "aap-user-management",
        "aap-security-compliance",
        "aap-platform-configuration",
        "aap-content-discovery",
      ]);
    }, 30000);

    it("advertises a human-readable title and description", async () => {
      const info = await serverInfoFor("job_management");
      expect(info).toMatchObject({
        name: "aap-job-management",
        title: "AAP Job Management",
        description:
          "Launch, monitor, and manage jobs, job templates, workflows, and schedules",
      });
    }, 15000);

    it("reports the package version rather than a hard-coded one", async () => {
      const { version } = JSON.parse(
        readFileSync(join(process.cwd(), "package.json"), "utf8"),
      );
      const info = await serverInfoFor("job_management");
      expect(info?.version).toBe(version);
      expect(info?.version).not.toBe("0.1.0");
    }, 15000);

    it("leaves the aggregate /mcp endpoint on the base identity", async () => {
      // Backwards compatibility for existing single-endpoint clients.
      const transport = new StreamableHTTPClientTransport(
        new URL(`${MCP_BASE_URL}/mcp`),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${BEARER_TOKEN}`,
              "mcp-protocol-version": "2025-06-18",
            },
          },
        },
      );
      const client = new Client(
        { name: "e2e-base-identity", version: "1.0.0" },
        { capabilities: { tools: {} }, protocolVersion: "2025-06-18" },
      );
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe("aap");
      await client.close();
      await transport.close();
    }, 15000);

    it("never reaches serverInfo for an unknown toolset", async () => {
      // This used to assert the base-identity fallback, because an unknown
      // toolset still completed initialize. The route now rejects it outright
      // (AAP-105091), so there is no serverInfo to inspect. The fallback stays
      // as defence in depth and is covered in src/server-identity.test.ts.
      await expect(serverInfoFor("not-a-real-toolset")).rejects.toThrow();
    }, 15000);
  });

  // --- Discover toolset ---

  describe("Discover toolset", () => {
    it("should list only discover and call_tool tools", async () => {
      const { client, transport } = createMcpClient("discover", BEARER_TOKEN);
      await client.connect(transport);

      const toolsResponse = await client.listTools();
      expect(toolsResponse.tools).toHaveLength(2);

      const names = toolsResponse.tools.map((t) => t.name);
      expect(names).toContain("discover");
      expect(names).toContain("call_tool");

      await client.close();
      await transport.close();
    }, 15000);

    it("should list available toolsets via discover tool", async () => {
      const { client, transport } = createMcpClient("discover", BEARER_TOKEN);
      await client.connect(transport);

      const result = await client.callTool({ name: "discover", arguments: {} });
      expect(result.content).toBeDefined();

      const toolsets = JSON.parse(
        (result.content as Array<{ type: string; text: string }>)[0].text,
      );
      expect(Array.isArray(toolsets)).toBe(true);
      expect(toolsets.length).toBeGreaterThan(0);

      const names = toolsets.map((t: any) => t.name);
      expect(names).toContain("job_management");
      expect(names).not.toContain("all");
      expect(names).not.toContain("discover");

      for (const ts of toolsets) {
        expect(ts).toHaveProperty("description");
        expect(ts).toHaveProperty("endpoint");
        expect(ts).toHaveProperty("tool_count");
      }

      await client.close();
      await transport.close();
    }, 15000);

    it("should return tool definitions for a specific toolset", async () => {
      const { client, transport } = createMcpClient("discover", BEARER_TOKEN);
      await client.connect(transport);

      const result = await client.callTool({
        name: "discover",
        arguments: { toolset_name: "job_management" },
      });

      const tools = JSON.parse(
        (result.content as Array<{ type: string; text: string }>)[0].text,
      );
      expect(Array.isArray(tools)).toBe(true);
      expect(tools.length).toBeGreaterThan(0);
      expect(tools[0]).toHaveProperty("name");
      expect(tools[0]).toHaveProperty("description");
      expect(tools[0]).toHaveProperty("inputSchema");

      await client.close();
      await transport.close();
    }, 15000);
  });

  // --- Unknown toolset rejection (AAP-105091) ---

  describe("Unknown toolset endpoints", () => {
    const postJson = (path: string, body: unknown) =>
      fetch(`${MCP_BASE_URL}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${BEARER_TOKEN}`,
        },
        body: JSON.stringify(body),
      });

    const initializeBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-test-client", version: "1.0.0" },
      },
    };

    const toolsListBody = { jsonrpc: "2.0", id: 2, method: "tools/list" };

    // Two separate app.post() registrations, so a regression could drop
    // validation from only one of them.
    const unknownPaths = ["/not-a-real-toolset/mcp", "/mcp/not-a-real-toolset"];

    it("should reject tools/list on an unknown toolset with 404, not -32603", async () => {
      for (const path of unknownPaths) {
        const response = await postJson(path, toolsListBody);
        expect(response.status, `POST ${path}`).toBe(404);

        const body = await response.json();
        expect(body.jsonrpc).toBe("2.0");
        expect(body.error.code).toBe(-32600);
        expect(body.error.message).not.toContain("undefined");
        // Untrusted input: never echoed back.
        expect(body.error.message).not.toContain("not-a-real-toolset");
      }
    });

    it("should reject initialize on an unknown toolset too", async () => {
      // This answered 200 before the fix, which is what made the endpoint look
      // half-valid: a clean handshake, then a crash on tools/list.
      for (const path of unknownPaths) {
        const response = await postJson(path, initializeBody);
        expect(response.status, `POST ${path}`).toBe(404);
        expect((await response.json()).error.code).toBe(-32600);
      }
    });

    it("should reject toolset names inherited from Object.prototype", async () => {
      // A plain lookup resolves these to inherited values, not undefined.
      for (const name of ["constructor", "toString", "__proto__"]) {
        const response = await postJson(`/mcp/${name}`, toolsListBody);
        expect(response.status, `POST /mcp/${name}`).toBe(404);
      }
    });

    it("should return 404, not 405, for GET and DELETE on an unknown toolset", async () => {
      const get = await fetch(`${MCP_BASE_URL}/mcp/not-a-real-toolset`);
      expect(get.status).toBe(404);

      const del = await fetch(`${MCP_BASE_URL}/not-a-real-toolset/mcp`, {
        method: "DELETE",
      });
      expect(del.status).toBe(404);
    });

    it("should still serve every configured toolset", async () => {
      // `all` and `discover` are synthesized rather than read from the config
      // file, so they are the likeliest for a validator to miss.
      for (const toolset of ["all", "discover", "job_management"]) {
        const response = await postJson(`/mcp/${toolset}`, toolsListBody);
        expect(
          response.status,
          `tools/list on /mcp/${toolset} should be served`,
        ).toBe(200);
      }
    });
  });

  // --- Additional route coverage ---

  describe("Additional routes", () => {
    it("should return response on root /", async () => {
      const response = await fetch(`${MCP_BASE_URL}/`);
      expect(response.ok).toBe(true);
    });

    it("should return 405 for DELETE on /:toolset/mcp", async () => {
      const response = await fetch(`${MCP_BASE_URL}/job_management/mcp`, {
        method: "DELETE",
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    });

    it("should return 401 for POST on /:toolset/mcp without auth token", async () => {
      const response = await fetch(`${MCP_BASE_URL}/job_management/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/list",
          id: 1,
        }),
      });
      expect(response.status).toBe(401);
    });
  });
});
