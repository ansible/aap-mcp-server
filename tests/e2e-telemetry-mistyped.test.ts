import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { type Server } from "node:http";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startMockAapServer } from "./helpers/mock-aap.js";

// AAPRFE-3265: ENABLE_ANALYTICS reaches the server through the operator's
// extra_settings / installer's mcp_extra_settings pass-through, which does
// not schema-validate. A mistyped value must surface as a warning and keep
// the default (telemetry on) rather than silently changing what is
// collected.

const MOCK_AAP_PORT = 18392;
const MCP_SERVER_PORT = 13312;

let mockAapServer: Server;
let createdConfig = false;
const consoleLogs: string[] = [];
const consoleWarnings: string[] = [];

describe("End-to-End: mistyped ENABLE_ANALYTICS falls back to the default", () => {
  const originalLog = console.log;
  const originalWarn = console.warn;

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
    console.warn = (...args: unknown[]) => {
      consoleWarnings.push(args.join(" "));
      originalWarn(...args);
    };

    mockAapServer = await startMockAapServer(MOCK_AAP_PORT);

    process.env.BASE_URL = `http://localhost:${MOCK_AAP_PORT}`;
    process.env.MCP_PORT = String(MCP_SERVER_PORT);
    process.env.ANALYTICS_KEY = "test-segment-key";
    process.env.ENABLE_ANALYTICS = "flase";

    await import("../src/index.js");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }, 30000);

  afterAll(async () => {
    console.log = originalLog;
    console.warn = originalWarn;
    if (mockAapServer) {
      await new Promise<void>((resolve) =>
        mockAapServer.close(() => resolve()),
      );
    }
    if (createdConfig) {
      rmSync(join(process.cwd(), "aap-mcp.yaml"), { force: true });
    }
  }, 10000);

  it("warns about the unrecognised value", () => {
    const warning = consoleWarnings.find((line) =>
      line.includes('ENABLE_ANALYTICS="flase"'),
    );
    expect(warning).toBeDefined();
    expect(warning).toContain("Falling back to true");
  });

  it("falls back to the default, keeping telemetry enabled", () => {
    const banner = consoleLogs.find((line) =>
      line.includes("Telemetry: ENABLED"),
    );
    expect(banner).toBeDefined();
    expect(
      consoleLogs.some((line) =>
        line.includes("Analytics: Telemetry initialized successfully"),
      ),
    ).toBe(true);
  });
});
