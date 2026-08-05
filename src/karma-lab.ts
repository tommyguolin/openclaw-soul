import path from "node:path";
import { resolveEgoStorePath } from "./ego-store.js";
import { summarizeKarmaState } from "./karma/lab.js";
import {
  runAcceleratedKarmaSimulation,
  runAdaptiveKarmaSimulation,
  runArchetypeKarmaSimulation,
} from "./karma/simulator.js";
import { KarmaStore, resolveKarmaStorePath } from "./karma/store.js";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  if (process.argv.includes("--simulate")) {
    const scenario = argument("--simulate");
    const report = scenario === "adaptive"
      ? await runAdaptiveKarmaSimulation()
      : scenario === "archetype"
        ? await runArchetypeKarmaSimulation()
        : await runAcceleratedKarmaSimulation();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.passed) process.exitCode = 1;
    return;
  }
  const explicit = argument("--store");
  const filePath = explicit ? path.resolve(explicit) : resolveKarmaStorePath(resolveEgoStorePath());
  const state = await new KarmaStore(filePath).load();
  process.stdout.write(`${JSON.stringify({ filePath, summary: summarizeKarmaState(state) }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`Karma Lab failed: ${String(error)}\n`);
  process.exitCode = 1;
});
