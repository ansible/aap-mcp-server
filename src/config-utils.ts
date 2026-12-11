import type { AAPMcpToolDefinition, ServiceConfig } from "./openapi-loader.js";

export interface AapMcpConfig {
  record_api_queries?: boolean;
  "ignore-certificate-errors"?: boolean;
  enable_metrics?: boolean;
  allow_write_operations?: boolean;
  base_url?: string;
  session_timeout?: number;
  "default-page-size"?: number;
  services?: ServiceConfig[];
  toolsets: Record<string, string[]>;
  analytics_key?: string;
  // number because js-yaml delivers an unquoted YAML 0 as a number; the
  // parser handles (and warns on) that domain rather than crashing on it.
  enable_analytics?: boolean | string | number;
  allowed_origins?: string[];
  skills_enabled?: boolean | string;
}

/**
 * Parse a boolean setting, reporting an unrecognised value rather than
 * silently defaulting. These arrive through the installers' generic
 * pass-through (env vars, extra_settings) or hand-edited YAML, neither of
 * which schema-validates, so this is the only place a typo can surface.
 */
export const parseBooleanOrWarn = (
  name: string,
  raw: string | boolean | number | undefined,
  fallback: boolean,
): { value: boolean; warning?: string } => {
  // Unquoted in YAML this arrives already parsed; from the environment, and
  // from a quoted YAML value, it is a string. YAML numbers (an unquoted 0
  // spelling "false", a common habit) are neither: reject with a warning
  // rather than calling string methods on them — that used to crash at
  // module load, before the server bound any port.
  if (typeof raw === "boolean") return { value: raw };
  // JSON.stringify quotes and escapes the raw value: an operator-set string
  // containing quotes or newlines cannot forge log lines.
  const unrecognized = (): { value: boolean; warning: string } => ({
    value: fallback,
    warning:
      `${name}=${JSON.stringify(raw)} is not a recognised value ` +
      `(accepted: true, false). Falling back to ${fallback}.`,
  });
  if (raw !== undefined && typeof raw !== "string") return unrecognized();
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "true" || value === "false") {
    return { value: value === "true" };
  }
  if (value === "") return { value: fallback };
  return unrecognized();
};

/**
 * Handle duplicate tool names within a toolset by renaming them to include
 * the service name with a hyphen separator (e.g., "controller-settings_list").
 *
 * @param tools - Array of tools to process
 * @returns Array of tools with duplicates renamed
 */
const handleDuplicateNames = (
  tools: AAPMcpToolDefinition[],
): AAPMcpToolDefinition[] => {
  // Group tools by name
  const nameGroups = new Map<string, AAPMcpToolDefinition[]>();

  tools.forEach((tool) => {
    const existing = nameGroups.get(tool.name) || [];
    existing.push(tool);
    nameGroups.set(tool.name, existing);
  });

  // Find duplicates and rename them
  nameGroups.forEach((group, name) => {
    if (group.length > 1) {
      // Multiple tools with the same name - need to rename
      group.forEach((tool) => {
        if (tool.service) {
          tool.name = `${tool.service}-${name}`;
        }
      });
    }
  });

  return tools;
};

/**
 * Load toolsets from configuration, creating the 'all' toolset that contains
 * all tools from all configured toolsets with deduplication by tool name.
 *
 * When duplicate tool names are found within a toolset, they are renamed to
 * include the service name with a hyphen (e.g., "controller-settings_list").
 *
 * @param allTools - Array of all available tools
 * @param localConfig - Configuration object containing toolsets
 * @returns Record of toolset names to arrays of tool definitions
 */
export const loadToolsetsFromCfg = (
  allTools: AAPMcpToolDefinition[],
  localConfig: AapMcpConfig,
): Record<string, AAPMcpToolDefinition[]> => {
  const entries = Object.entries(localConfig.toolsets).map(
    ([name, cfgToolList]) => {
      const filteredTools = allTools.filter((t) =>
        cfgToolList.includes(t.fullName),
      );
      // Handle duplicate names within this toolset
      return [name, handleDuplicateNames(filteredTools)];
    },
  );

  const allListWithDup = entries
    .map((e) => e[1])
    .flat() as AAPMcpToolDefinition[];

  const allList = allListWithDup.reduce((acc: AAPMcpToolDefinition[], e) => {
    const existingToolsByName: string[] = acc.map((t) => t.name);
    if (!existingToolsByName.includes(e.name)) acc.push(e);
    return acc;
  }, [] as AAPMcpToolDefinition[]);

  // Handle duplicates in the "all" toolset as well
  const allListWithoutDuplicates = handleDuplicateNames(allList);

  // Inject the "all" toolset
  const allToolsets = Object.fromEntries([
    ...entries,
    ...[["all", allListWithoutDuplicates]],
  ]);

  return allToolsets;
};
