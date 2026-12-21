import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const compiler = join(repositoryRoot, "node_modules/typescript/bin/tsc");
const rounds = Number(process.env.MEASURE_ROUNDS ?? 3);
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("MEASURE_ROUNDS must be a positive integer");

interface Workload {
  modules: number;
  entries: number;
  overrides?: number;
  independent?: boolean;
}

const workloads: Workload[] = [
  { modules: 1, entries: 1 },
  { modules: 1, entries: 10 },
  { modules: 1, entries: 40 },
  { modules: 1, entries: 100 },
  { modules: 5, entries: 40 },
  { modules: 5, entries: 40, overrides: 9 },
  { modules: 40, entries: 10 },
  { modules: 40, entries: 5, independent: true },
];

const consumerImports = 'import { createContainer, createModule } from "terrain-di";';

function isAsyncEntry(index: number) {
  return index % 4 === 3;
}

function registrations(layer: string, previousLayer: string | undefined, entries: number): string[] {
  const seed = previousLayer ? `(r) => r.${previousLayer}.service0() + 1` : "() => 1";
  const calls = [`.single({ service0: ${seed} })`];
  // Sync providers can only depend on earlier sync entries.
  let lastSyncEntry = "service0";
  for (let index = 1; index < entries; index++) {
    const name = `service${index}`;
    const provider = `(r) => r.${layer}.${lastSyncEntry}() + 1`;
    if (isAsyncEntry(index)) {
      calls.push(`.singleAsync({ ${name}: async ${provider} }, { dispose: value => { value.toFixed(); } })`);
      continue;
    }
    const method = index % 4 === 2 ? "factory" : "single";
    const options = index % 4 === 1 ? ", { eager: true }" : "";
    calls.push(`.${method}({ ${name}: ${provider} }${options})`);
    lastSyncEntry = name;
  }
  return calls;
}

function consumerSource({ modules, entries, overrides = 0, independent = false }: Workload) {
  const layers = Array.from({ length: modules }, (_, index) => `Layer${index}`);
  const lines = [consumerImports];
  for (const [index, layer] of layers.entries()) {
    const previous = independent ? undefined : layers[index - 1];
    const uses = previous ? `{ uses: [${previous}] }, ` : "";
    lines.push(
      `const ${layer} = createModule("${layer}", ${uses}m => m`,
      ...registrations(layer, previous, entries),
      ");",
    );
  }

  const parts = [...layers];
  if (overrides) {
    const target = layers.at(-1)!;
    lines.push(`const fake = ${target}.override(o => o`);
    for (let index = 1; index <= overrides; index++) {
      const provider = `(r) => r.${target}.service0()`;
      lines.push(
        isAsyncEntry(index)
          ? `.withAsync({ service${index}: async ${provider} })`
          : `.with({ service${index}: ${provider} })`,
      );
    }
    lines.push(");");
    parts.push("fake");
  }
  lines.push(`const app = createContainer({ parts: [${parts.join(", ")}] });`);
  for (const layer of layers) lines.push(`app.${layer}.service${entries - 1}();`);
  return lines.join("\n");
}

function measure(directory: string, label: string, source: string) {
  writeFileSync(join(directory, "consumer.ts"), source);
  const result = spawnSync(
    "node",
    [compiler, "-p", ".", "--extendedDiagnostics", "--pretty", "false", "--locale", "en"],
    {
      cwd: directory,
      encoding: "utf8",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Type check failed for ${label}\n${result.stdout}${result.stderr}`);

  function diagnostic(pattern: RegExp): number {
    const match = result.stdout.match(pattern);
    if (!match) throw new Error(`Missing compiler diagnostic ${pattern}\n${result.stdout}`);
    return Number(match[1]);
  }
  return {
    instantiations: diagnostic(/^Instantiations:\s+(\d+)\s*$/m),
    checkMs: Math.round(diagnostic(/^Check time:\s+(\d+(?:\.\d+)?)s\s*$/m) * 1000),
    memoryKiB: diagnostic(/^Memory used:\s+(\d+)K\s*$/m),
  };
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function spread(values: number[]) {
  return `${median(values)} [${Math.min(...values)}, ${Math.max(...values)}]`;
}

function prepareConsumer(directory: string) {
  execFileSync(
    join(repositoryRoot, "node_modules/.bin/tsdown"),
    ["--out-dir", join(directory, "dist"), "--logLevel", "silent"],
    {
      cwd: repositoryRoot,
      stdio: "inherit",
    },
  );
  writeFileSync(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: [],
        paths: { "terrain-di": ["./dist/index.d.ts"] },
      },
      files: ["consumer.ts"],
    }),
  );
}

function benchmark(directory: string) {
  const nodeVersion = execFileSync("node", ["--version"], { encoding: "utf8" }).trim();
  const compilerVersion = execFileSync("node", [compiler, "--version"], { encoding: "utf8" }).trim();
  console.log(`Node ${nodeVersion} · TypeScript ${compilerVersion} · rounds=${rounds}`);
  prepareConsumer(directory);

  type Sample = ReturnType<typeof measure>;
  const baseline: Sample[] = [];
  const results = workloads.map((workload) => {
    const shape = workload.independent ? "independent" : workload.modules > 1 ? "chained" : "single";
    const overrides = workload.overrides ? ` + ${workload.overrides} overrides` : "";
    const label = `${workload.modules} x ${workload.entries} ${shape}${overrides}`;
    const samples: Sample[] = [];
    return { label, source: consumerSource(workload), samples };
  });
  for (let round = 0; round < rounds; round++) {
    baseline.push(measure(directory, "import only", consumerImports));
    for (const { label, source, samples } of results) samples.push(measure(directory, label, source));
  }

  const baseCount = median(baseline.map((sample) => sample.instantiations));
  const baseTime = median(baseline.map((sample) => sample.checkMs));
  const baseMemory = median(baseline.map((sample) => sample.memoryKiB));
  console.log(`Import-only baseline (median) · ${baseCount} instantiations · ${baseTime} ms · ${baseMemory} KiB`);
  console.log("Change from baseline · median [min, max] · modules x entries per module");
  console.table(
    results.map(({ label, samples }) => ({
      workload: label,
      instantiations: median(samples.map((sample) => sample.instantiations)) - baseCount,
      "check ms": spread(samples.map((sample) => sample.checkMs - baseTime)),
      "memory KiB": spread(samples.map((sample) => sample.memoryKiB - baseMemory)),
    })),
  );
}

const directory = mkdtempSync(join(tmpdir(), "terrain-types-"));
try {
  benchmark(directory);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
