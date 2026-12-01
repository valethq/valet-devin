import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Display, PluginContext, Setting, SettingsContribution } from "@valethq/sdk";
import type { DevinConfig } from "../src/config";
import { hideAdaptive, hideFusion, permissionMode, registerSettings, utilityModel } from "../src/settings";
import { createUsage } from "../src/usage";
import { fakeCtx } from "./helpers";

function ctxWith(config: DevinConfig) {
  const { ctx } = fakeCtx({ command: ["true"], ...config });
  return ctx as unknown as PluginContext<DevinConfig>;
}

const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"));
const props: Record<string, { default?: unknown }> = Object.fromEntries(
  (manifest.settings.sections.inference.subsections as { items: (Setting | Display)[] }[])
    .flatMap((s) => s.items)
    .filter((s) => "input" in s)
    .map((s) => [s.id, { default: s.input.default }]),
);

describe("settings are config", () => {
  test("accessors fall back to the same defaults the manifest declares", () => {
    const ctx = ctxWith({});
    expect(permissionMode(ctx)).toBe(props.permissionMode?.default as "accept-edits");
    expect(hideFusion(ctx)).toBe(props.hideFusion?.default as boolean);
    expect(hideAdaptive(ctx)).toBe(props.hideAdaptive?.default as boolean);
    expect(utilityModel(ctx)).toEqual(props.utilityModel?.default as { model: string });
  });

  test("config values win; an empty utility model turns side jobs off", () => {
    const ctx = ctxWith({
      permissionMode: "plan",
      hideFusion: false,
      hideAdaptive: false,
      utilityModel: { model: " " },
    });
    expect(permissionMode(ctx)).toBe("plan");
    expect(hideFusion(ctx)).toBe(false);
    expect(hideAdaptive(ctx)).toBe(false);
    expect(utilityModel(ctx)).toBeUndefined();
  });

  test("the manifest no longer carries per-provider custom models", () => {
    expect(props.customModels).toBeUndefined();
  });

  test("the manifest provides the settings scope for the usage subsection", () => {
    expect(manifest.provides).toEqual(["inference@1", "settings@2"]);
  });

  test("setConfig updates what accessors read", () => {
    const { ctx, setConfig } = fakeCtx({ command: ["true"], permissionMode: "smart" });
    expect(permissionMode(ctx)).toBe("smart");
    setConfig({ permissionMode: "plan", hideFusion: false, utilityModel: { model: "swe-2" } });
    expect(permissionMode(ctx)).toBe("plan");
    expect(hideFusion(ctx)).toBe(false);
    expect(utilityModel(ctx)).toEqual({ model: "swe-2" });
  });
});

describe("usage on the settings page", () => {
  test("a runtime subsection: plan usage, refreshed on a timer, with a refresh action", async () => {
    const { ctx } = fakeCtx({ command: ["true"] });
    const usage = createUsage(ctx, {
      now: () => Date.parse("2026-11-19T12:00:00Z"),
      readCredentials: async () => ({ apiKey: "sk-1", apiServerUrl: "https://server.example.com" }),
      fetch: async () =>
        new Response(
          JSON.stringify({
            userStatus: {
              planStatus: {
                planInfo: { planName: "Max", hideDailyQuota: true },
                weeklyQuotaRemainingPercent: 99,
                weeklyQuotaResetAtUnix: "1795334400",
                overageBalanceMicros: "9803175",
              },
            },
          }),
          { status: 200 },
        ),
    });
    let panel: SettingsContribution | undefined;
    registerSettings(
      {
        ...ctx,
        scopes: {
          define() {},
          provide(_s: string, impl: SettingsContribution) {
            panel = impl;
            return { dispose() {} };
          },
        },
      } as unknown as PluginContext<DevinConfig>,
      async () => [],
      async () => {},
      usage,
    );
    const [sub] = (await panel?.subsections?.()) ?? [];
    expect(sub?.label).toBe("Plan usage");
    expect(sub?.refreshMs).toBe(15_000);
    const blocks = sub?.items ?? [];
    const text = JSON.stringify(blocks);
    expect(text).toContain('"text":"Max"');
    expect(text).toContain('"label":"Weekly"');
    expect(text).toContain("99% left");
    expect(text).toContain("Extra usage balance");
    expect(text).not.toContain('"label":"Daily"');
    await panel?.actions?.refresh?.({});
  });
});
