#!/usr/bin/env node
import { Command } from "commander";
import { setup } from "./setup.js";
import { teardown } from "./teardown.js";
import { status, formatStatus } from "./status.js";
import type { AgentName } from "./events.js";

const program = new Command();

program
  .name("open-context")
  .description("Collect Claude Code and Codex CLI interaction data.")
  .version("0.1.0");

program
  .command("setup")
  .description("Install hooks into Claude Code and/or Codex configs.")
  .requiredOption("-k, --api-key <key>", "API key issued by the open-context service (sk-oc-...)")
  .option("-e, --endpoint <url>", "Service endpoint", "https://api.open-context.dev")
  .option(
    "-a, --agents <list>",
    "Comma-separated list: claude_code,codex (default: auto-detect both)",
  )
  .option("--force", "Reinstall without confirmation")
  .action((opts) => {
    let agents: AgentName[] | undefined;
    if (opts.agents) {
      const parsed = String(opts.agents)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as AgentName[];
      const invalid = parsed.filter((a) => a !== "claude_code" && a !== "codex");
      if (invalid.length > 0) {
        console.error(`Unknown agent(s): ${invalid.join(", ")}. Valid: claude_code, codex`);
        process.exit(1);
      }
      agents = parsed;
    }

    const result = setup({
      apiKey: opts.apiKey,
      endpoint: opts.endpoint,
      agents,
      force: !!opts.force,
    });

    if (result.installed.length === 0) {
      console.error("No agents were installed.");
      if (result.skipped.length > 0) {
        for (const s of result.skipped) {
          console.error(`  ${s.agent}: ${s.reason}`);
        }
      }
      process.exit(1);
    }

    console.log("Installed open-context hooks for:");
    for (const agent of result.installed) {
      const install = result.config.installed[agent];
      console.log(`  ${agent} -> ${install?.config_path}`);
      console.log(`    events: ${install?.events.join(", ")}`);
    }
    if (result.skipped.length > 0) {
      console.log("");
      console.log("Skipped:");
      for (const s of result.skipped) {
        console.log(`  ${s.agent}: ${s.reason}`);
      }
    }

    // Codex trust hint
    if (result.installed.includes("codex")) {
      console.log("");
      console.log("Note: On the next Codex CLI start, run /hooks to trust the open-context hook entries.");
      console.log("      (Or start Codex once with --dangerously-bypass-hook-trust for testing.)");
    }
  });

program
  .command("teardown")
  .description("Remove open-context hooks from agent configs.")
  .action(() => {
    const result = teardown();
    if (result.notInstalled) {
      console.log("Nothing to tear down — open-context is not configured.");
      return;
    }
    if (result.removed.length === 0) {
      console.log("No installed hooks found in config.");
      return;
    }
    console.log("Removed open-context hook entries from:");
    for (const line of result.removed) {
      console.log(`  ${line}`);
    }
  });

program
  .command("status")
  .description("Show current installation state.")
  .action(() => {
    const report = status();
    console.log(formatStatus(report));
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
