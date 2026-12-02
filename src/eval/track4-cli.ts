import fs from "node:fs";
import path from "node:path";
import { runTrack4OfflineComparison } from "./track4-runner.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let outDir: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) {
      outDir = path.resolve(args[i + 1]);
      i += 1;
    }
  }

  const result = await runTrack4OfflineComparison();
  process.stdout.write(result.markdown + "\n");
  process.stdout.write(
    JSON.stringify({ bare: result.bareSummary, sheetlens_v2: result.sheetlensV2Summary }, null, 2) + "\n",
  );

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "track4_comparison.md"), result.markdown, "utf8");
    fs.writeFileSync(
      path.join(outDir, "track4_results.json"),
      JSON.stringify(
        {
          bareSummary: result.bareSummary,
          sheetlensV2Summary: result.sheetlensV2Summary,
          scores: result.scores,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
