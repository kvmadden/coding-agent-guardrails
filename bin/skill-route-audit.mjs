#!/usr/bin/env node
// CLI audit for skill-trigger retrieval metrics and sibling description collisions.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BM25_K1,
  DEFAULT_BM25_B,
  DEFAULT_HYBRID_ALPHA,
  DEFAULT_TRIGGER_THRESHOLD,
  DEFAULT_COLLISION_THRESHOLD,
  buildSkillIndex,
  detectSiblingCollisions,
  evaluateRoutingBenchmark,
  loadSkillsFromPlugin,
  loadBenchmarkCasesFromFile,
} from '../src/skillRoutingBenchmark.mjs';

function parseArgs(argv) {
  const opts = {
    json: false,
    alpha: DEFAULT_HYBRID_ALPHA,
    threshold: DEFAULT_TRIGGER_THRESHOLD,
    collisionThreshold: DEFAULT_COLLISION_THRESHOLD,
    root: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--alpha' && argv[i + 1]) opts.alpha = Number(argv[++i]);
    else if (arg === '--threshold' && argv[i + 1]) opts.threshold = Number(argv[++i]);
    else if (arg === '--collision-threshold' && argv[i + 1]) opts.collisionThreshold = Number(argv[++i]);
    else if (!arg.startsWith('--') && !opts.root) opts.root = arg;
  }
  return opts;
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.root ? path.resolve(opts.root) : process.cwd();
  const skills = loadSkillsFromPlugin(root);
  const index = buildSkillIndex(skills);
  const collisionAudit = detectSiblingCollisions(index, {
    alpha: opts.alpha,
    collisionThreshold: opts.collisionThreshold,
  });

  const candidateFiles = [
    path.join(root, 'tests', 'fire-test-phrases.json'),
    ...(fs.existsSync(path.join(root, 'tests', 'routing'))
      ? fs.readdirSync(path.join(root, 'tests', 'routing'))
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => path.join(root, 'tests', 'routing', name))
      : []),
  ].filter((filePath) => fs.existsSync(filePath));

  const datasets = candidateFiles.map((filePath) => {
    const cases = loadBenchmarkCasesFromFile(filePath);
    const metrics = evaluateRoutingBenchmark(index, cases, {
      alpha: opts.alpha,
      triggerThreshold: opts.threshold,
    });
    return {
      file: path.basename(filePath),
      totalCases: cases.length,
      positiveCount: metrics.positiveCount,
      benignCount: metrics.benignCount,
      negativeConstraintCount: metrics.negativeConstraintCount,
      recallAt1: metrics.recallAt1,
      unthresholdedRecallAt1: metrics.unthresholdedRecallAt1,
      precisionAt1: metrics.precisionAt1,
      mrr: metrics.mrr,
      falseTriggerRate: metrics.falseTriggerRate,
      forbiddenTriggerRate: metrics.forbiddenTriggerRate,
      top2Margin: metrics.top2Margin,
      confusionMatrix: metrics.confusionMatrix,
    };
  });

  const payload = {
    parameters: {
      bm25K1: DEFAULT_BM25_K1,
      bm25B: DEFAULT_BM25_B,
      hybridAlpha: opts.alpha,
      triggerThreshold: opts.threshold,
      collisionThreshold: opts.collisionThreshold,
    },
    skillCount: index.size,
    pairCount: collisionAudit.pairs.length,
    siblingCollisions: collisionAudit.collisions,
    topSimilarPairs: collisionAudit.pairs.slice(0, 5),
    datasets,
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(
    `Skill Routing Hybrid IR Audit (BM25 k1=${DEFAULT_BM25_K1}, b=${DEFAULT_BM25_B}, char 3-gram TF-IDF alpha=${opts.alpha}, threshold=${opts.threshold})`,
  );
  console.log(`Indexed ${index.size} skills (${collisionAudit.pairs.length} skill pairs).\n`);

  for (const ds of datasets) {
    console.log(
      `${ds.file}: Recall@1 ${pct(ds.recallAt1)} (unthresholded ${pct(ds.unthresholdedRecallAt1)}), `
      + `Precision@1 ${pct(ds.precisionAt1)}, MRR ${ds.mrr.toFixed(3)}, `
      + `mean Top-2 margin ${ds.top2Margin.meanPositive.toFixed(3)}, `
      + `benign False-Trigger Rate ${pct(ds.falseTriggerRate)} (${ds.benignCount} benign cases)`,
    );
  }

  console.log(`\nTop sibling description overlaps (collision flag >= ${opts.collisionThreshold}):`);
  for (const pair of collisionAudit.pairs.slice(0, 5)) {
    const badge = pair.hybridSimilarity >= opts.collisionThreshold ? 'COLLISION' : 'ok       ';
    console.log(
      `  [${badge}] ${pair.skillA} <-> ${pair.skillB}: hybrid=${pair.hybridSimilarity.toFixed(3)} `
      + `(BM25=${pair.bm25Overlap.toFixed(3)}, 3-gram=${pair.charTrigramCosine.toFixed(3)}) `
      + `shared=[${pair.sharedTerms.slice(0, 5).join(', ')}]`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
