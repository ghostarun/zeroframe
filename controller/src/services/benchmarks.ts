import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BenchmarkVerdictEntry {
  id: string;
  sourcePath: string;
  isDemo: boolean;
  modifiedAt: string;
  data: Record<string, unknown>;
}

/**
 * Reads Phase 0 320 Hz PresentMon benchmark verdict JSON files from:
 * - zeroframe/bench/runs/<run>/benchmark-verdict.json
 * - zeroframe/bench/demo-report/benchmark-verdict.json
 */
export function loadBenchmarkVerdicts(benchRootDir?: string): BenchmarkVerdictEntry[] {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultFromDist = path.resolve(currentDir, '..', '..', '..', '..', 'bench');
  const defaultFromSrc = path.resolve(currentDir, '..', '..', '..', 'bench');
  const root =
    benchRootDir ?? (fs.existsSync(defaultFromDist) ? defaultFromDist : defaultFromSrc);

  const results: BenchmarkVerdictEntry[] = [];
  if (!fs.existsSync(root)) return results;

  const tryReadVerdict = (id: string, filePath: string, isDemo: boolean) => {
    if (!fs.existsSync(filePath)) return;
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(raw) as Record<string, unknown>;
      const stat = fs.statSync(filePath);
      results.push({
        id,
        sourcePath: filePath,
        isDemo,
        modifiedAt: stat.mtime.toISOString(),
        data,
      });
    } catch {
      // Skip corrupt JSON files safely
    }
  };

  // Check demo-report/benchmark-verdict.json
  tryReadVerdict(
    'demo-report',
    path.join(root, 'demo-report', 'benchmark-verdict.json'),
    true,
  );

  // Check runs/*/benchmark-verdict.json
  const runsDir = path.join(root, 'runs');
  if (fs.existsSync(runsDir)) {
    try {
      const entries = fs.readdirSync(runsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        tryReadVerdict(
          entry.name,
          path.join(runsDir, entry.name, 'benchmark-verdict.json'),
          false,
        );
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  // Real benchmark runs first (newest first), then demo report
  results.sort((a, b) => {
    if (a.isDemo !== b.isDemo) return a.isDemo ? 1 : -1;
    return b.modifiedAt.localeCompare(a.modifiedAt);
  });

  return results;
}
