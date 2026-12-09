import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { type Server } from "node:http";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startMockAapServer } from "./helpers/mock-aap.js";

// AAPRFE-3265: with a key present — as it always is in the supported
// container image — ENABLE_ANALYTICS=false must skip Segment client
// initialization entirely: no init log, no periodic status reporting,
// nothing that could emit retry errors against a blocked api.segment.io.

const MOCK_AAP_PORT = 18391;
const MCP_SERVER_PORT = 13311;
const MCP_BASE_URL = `http://localhost:${MCP_SERVER_PORT}`;

let mockAapServer: Server;
let createdConfig = false;
const consoleLogs: string[] = [];

describe("End-to-End: ENABLE_ANALYTICS false with a key present", () => {
  const originalLog = console.log;

  beforeAll(async () => {
    const configPath = join(process.cwd(), "aap-mcp.yaml");
    const samplePath = join(process.cwd(), "aap-mcp.sample.yaml");
    if (!existsSync(configPath) && existsSync(samplePath)) {
      copyFileSync(samplePath, configPath);
      createdConfig = true;
    }

    console.log = (...args: unknown[]) => {
      consoleLogs.push(args.join(" "));
      originalLog(...args);
    };

    mockAapServer = await startMockAapServer(MOCK_AAP_PORT);

    process.env.BASE_URL = `http://localhost:${MOCK_AAP_PORT}`;
    process.env.MCP_PORT = String(MCP_SERVER_PORT);
    process.env.ANALYTICS_KEY = "test-segment-key";
    process.env.ENABLE_ANALYTICS = "false";

    await import("../src/index.js");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }, 30000);

  afterAll(async () => {
    console.log = originalLog;
    if (mockAapServer) {
      await new Promise<void>((resolve) =>
        mockAapServer.close(() => resolve()),
      );
    }
    if (createdConfig) {
      rmSync(join(process.cwd(), "aap-mcp.yaml"), { force: true });
    }
  }, 10000);

  it("starts and serves health alongside disabled telemetry", async () => {
    const response = await fetch(`${MCP_BASE_URL}/api/v1/health`);
    expect(response.ok).toBe(true);
  });

  it("reports telemetry as disabled in the startup banner", () => {
    const banner = consoleLogs.find((line) =>
      line.includes("Telemetry: DISABLED (ENABLE_ANALYTICS=false)"),
    );
    expect(banner).toBeDefined();
  });

  it("never initializes the Segment client", () => {
    expect(
      consoleLogs.some((line) =>
        line.includes("Analytics: Telemetry initialized successfully"),
      ),
    ).toBe(false);
    expect(
      consoleLogs.some((line) =>
        line.includes("Analytics: Started periodic status reporting"),
      ),
    ).toBe(false);
  });

  it("says explicitly why telemetry is off", () => {
    const reason = consoleLogs.find((line) =>
      line.includes("telemetry disabled by ENABLE_ANALYTICS=false"),
    );
    expect(reason).toBeDefined();
  });
});
