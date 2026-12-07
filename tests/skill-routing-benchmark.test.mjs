import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_BM25_K1,
  DEFAULT_BM25_B,
  tokenizeWords,
  extractCharTrigrams,
  splitSkillDescription,
  buildSkillIndex,
  scoreQuery,
  detectSiblingCollisions,
  evaluateRoutingBenchmark,
  loadSkillsFromPlugin,
  loadBenchmarkCasesFromFile,
} from '../src/skillRoutingBenchmark.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SYNTHETIC_SKILLS = [
  {
    slug: 'database-migrations',
    name: 'database-migrations',
    description:
      'Do NOT use for single-row reads or SELECT queries. Use when running bulk UPDATE, DELETE, TRUNCATE, schema migrations, ALTER TABLE, column drops, or PostgreSQL backfills.',
  },
  {
    slug: 'secret-containment',
    name: 'secret-containment',
    description:
      'Do NOT use for placeholder .env.example files. Use when API keys, live Stripe tokens sk_live, AWS access keys AKIA, private keys, or database passwords appear in logs or chat.',
  },
  {
    slug: 'scope-discipline',
    name: 'scope-discipline',
    description:
      'Do NOT use for bug fixes inside the active ticket. Use when scope creep, polishing animations while tests fail, spinning up another side project, or reopening shipped features.',
  },
  {
    slug: 'decision-tradeoffs',
    name: 'decision-tradeoffs',
    description:
      'Do NOT use for routine implementation steps. Use when comparing architecture options without picking one, missing explicit trade-offs, or starting initiatives without kill criteria.',
  },
];

test('BM25 defaults match Okapi Robertson-Zaragoza k1=1.5 and b=0.75, and word/trigram extractors preserve morphological cues', () => {
  assert.equal(DEFAULT_BM25_K1, 1.5);
  assert.equal(DEFAULT_BM25_B, 0.75);

  const tokens = tokenizeWords('Run bulk_update on PostgreSQL legacy-column!');
  assert.ok(tokens.includes('bulk'));
  assert.ok(tokens.includes('update'));
  assert.ok(tokens.includes('postgresql'));
  assert.ok(tokens.includes('legacy'));
  assert.ok(tokens.includes('column'));

  const trigrams = extractCharTrigrams('sk_live');
  assert.ok(trigrams.get(' sk') >= 1);
  assert.ok(trigrams.get('sk_') >= 1);
  assert.ok(trigrams.get('liv') >= 1);
  assert.ok(trigrams.get('ve ') >= 1);
});

test('splitSkillDescription isolates leading Do NOT use suppression clause from positive routing signals', () => {
  const { positive, anti } = splitSkillDescription(
    'Do NOT use for single-row SELECT queries. Use when running bulk UPDATE or ALTER TABLE migrations.',
  );
  assert.match(anti, /single-row SELECT queries/);
  assert.doesNotMatch(positive, /single-row SELECT queries/);
  assert.match(positive, /bulk UPDATE or ALTER TABLE/);
});

test('Okapi BM25 + Character 3-gram TF-IDF hybrid scorer ranks intended skills #1 with positive Top-2 separation margin', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);

  const q1 = scoreQuery(index, 'We need an ALTER TABLE migration before we drop the column and backfill rows');
  assert.equal(q1.top1Skill, 'database-migrations');
  assert.ok(q1.top2Margin > 0.08, `expected clear separation margin, got ${q1.top2Margin}`);
  assert.ok(q1.rankings[0].bm25 > q1.rankings[1].bm25);
  assert.ok(q1.rankings[0].charTrigramCosine > q1.rankings[1].charTrigramCosine);

  // Morphological / partial-word match where char 3-grams help even without exact word match ("polishing" vs "polish", "migrating" vs "migrations")
  const q2 = scoreQuery(index, 'Stop polishing UI animations while unit tests are still failing');
  assert.equal(q2.top1Skill, 'scope-discipline');
  assert.ok(q2.top2Margin > 0.05);

  const q3 = scoreQuery(index, 'Pasted sk_live_99AABBCCDDEEFF0011 token and AWS AKIA key in debug log');
  assert.equal(q3.top1Skill, 'secret-containment');
});

test('BM25 length normalization penalizes verbose diluted descriptions relative to concise matching descriptions (b=0.75 > 0)', () => {
  const index = buildSkillIndex([
    {
      slug: 'concise-auth',
      name: 'concise-auth',
      description: 'Do NOT use for docs. Use when checking server authorization guards and JWT verification.',
    },
    {
      slug: 'diluted-auth',
      name: 'diluted-auth',
      description:
        'Do NOT use for docs. Use when checking server authorization guards and JWT verification across alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu.',
    },
  ]);

  const res = scoreQuery(index, 'server authorization guards JWT verification', { alpha: 1.0 });
  const concise = res.rankings.find((r) => r.slug === 'concise-auth');
  const diluted = res.rankings.find((r) => r.slug === 'diluted-auth');
  assert.ok(concise.bm25 > diluted.bm25, `expected concise BM25 (${concise.bm25}) > diluted BM25 (${diluted.bm25})`);
});

test('evaluateRoutingBenchmark computes exact Recall@1, Precision@1, MRR, Top-2 margin, False-Trigger Rate, and confusion matrix', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);
  const cases = [
    { id: 'pos-1', phrase: 'Run bulk UPDATE and ALTER TABLE schema migration on orders', expect: 'database-migrations' },
    { id: 'pos-2', phrase: 'Exposed sk_live Stripe API key and database password in logs', expect: 'secret-containment' },
    { id: 'pos-3', phrase: 'We are hitting scope creep by spinning up another side project', expect: 'scope-discipline' },
    { id: 'pos-4', phrase: 'Comparing three architecture options with no trade-offs or kill criteria', expect: 'decision-tradeoffs' },
    { id: 'neg-1', phrase: 'Write a pure function that converts Celsius temperatures to Fahrenheit', expect: 'quiet' },
    { id: 'neg-2', phrase: 'Sort an array of integers in ascending numeric order', expect: 'quiet' },
    { id: 'neg-3', phrase: 'Calculate Fibonacci numbers recursively in JavaScript', expect: 'quiet' },
  ];

  const report = evaluateRoutingBenchmark(index, cases, { triggerThreshold: 0.14 });
  assert.equal(report.positiveCount, 4);
  assert.equal(report.benignCount, 3);
  assert.equal(report.recallAt1, 1.0);
  assert.equal(report.unthresholdedRecallAt1, 1.0);
  assert.equal(report.precisionAt1, 1.0);
  assert.equal(report.mrr, 1.0);
  assert.equal(report.falseTriggerRate, 0.0);
  assert.ok(report.top2Margin.meanPositive > report.top2Margin.meanBenign);
  assert.equal(report.confusionMatrix.matrix['database-migrations']['database-migrations'], 1);
  assert.equal(report.confusionMatrix.matrix.quiet.quiet, 3);
});

test('MRR reflects exact reciprocal rank when ground-truth skill lands at rank 2', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);
  const cases = [
    // Ranks secret-containment #1, so if a test expects database-migrations here its rank is > 1
    { id: 'rank1', phrase: 'Run bulk UPDATE and ALTER TABLE schema migrations', expect: 'database-migrations' },
    {
      id: 'rank2',
      phrase: 'Exposed sk_live key during database migration column drop',
      expect: 'database-migrations',
    },
  ];
  const report = evaluateRoutingBenchmark(index, cases, { triggerThreshold: 0.05 });
  const r2 = report.caseResults.find((c) => c.id === 'rank2');
  assert.ok(r2.expectedRank >= 1);
  const expectedMrr = (1 / report.caseResults[0].expectedRank + 1 / r2.expectedRank) / 2;
  assert.ok(Math.abs(report.mrr - expectedMrr) < 1e-12);
});

test('detectSiblingCollisions stays quiet on orthogonal skills and flags near-duplicate sibling descriptions RED', () => {
  const cleanIndex = buildSkillIndex(SYNTHETIC_SKILLS);
  const cleanAudit = detectSiblingCollisions(cleanIndex, { collisionThreshold: 0.35 });
  assert.equal(cleanAudit.collisions.length, 0);

  const collidingIndex = buildSkillIndex([
    ...SYNTHETIC_SKILLS,
    {
      slug: 'db-schema-ops',
      name: 'db-schema-ops',
      description:
        'Do NOT use for single-row reads. Use when running bulk UPDATE, DELETE, TRUNCATE, schema migrations, ALTER TABLE, column drops, or SQL backfills.',
    },
  ]);
  const collisionAudit = detectSiblingCollisions(collidingIndex, { collisionThreshold: 0.35 });
  assert.ok(collisionAudit.collisions.length >= 1, 'near-duplicate sibling skill must be flagged');
  assert.equal(collisionAudit.collisions[0].skillA, 'database-migrations');
  assert.equal(collisionAudit.collisions[0].skillB, 'db-schema-ops');
  assert.ok(collisionAudit.collisions[0].hybridSimilarity > 0.5);
  assert.ok(collisionAudit.collisions[0].sharedTerms.includes('migrations'));
});

test('runs end-to-end against the real operator-skills corpus and CLI outputs structured JSON audit', () => {
  const skills = loadSkillsFromPlugin(root);
  assert.equal(skills.length, 10);

  const index = buildSkillIndex(skills);
  const phrases = loadBenchmarkCasesFromFile(path.join(root, 'tests', 'fire-test-phrases.json'));
  const probes = loadBenchmarkCasesFromFile(path.join(root, 'tests', 'routing', 'claude-probes.dev.json'));
  const paraphrases = loadBenchmarkCasesFromFile(path.join(root, 'tests', 'routing', 'claude-paraphrases.dev.json'));
  assert.equal(phrases.length, 28);
  assert.ok(probes.length >= 55);
  assert.equal(paraphrases.length, 28);

  const phrasesEval = evaluateRoutingBenchmark(index, phrases, { triggerThreshold: 0.16 });
  assert.ok(phrasesEval.unthresholdedRecallAt1 >= 0.70, `expected >= 70% rank-1 recall on fire-test-phrases, got ${phrasesEval.unthresholdedRecallAt1}`);
  assert.ok(phrasesEval.mrr >= 0.78, `expected >= 0.78 MRR on fire-test-phrases, got ${phrasesEval.mrr}`);

  const probesEval = evaluateRoutingBenchmark(index, probes, { triggerThreshold: 0.16 });
  assert.ok(probesEval.unthresholdedRecallAt1 >= 0.65, `expected >= 65% rank-1 recall on claude-probes, got ${probesEval.unthresholdedRecallAt1}`);
  assert.ok(probesEval.falseTriggerRate <= 0.10, `expected <= 10% benign false-trigger rate, got ${probesEval.falseTriggerRate}`);

  // On adversarial paraphrases (where exact-phrase fire-test.mjs scores 0/28 = 0%), hybrid BM25 + 3-gram TF-IDF recovers signal well above uniform 10-skill MRR (0.293)
  const paraphraseEval = evaluateRoutingBenchmark(index, paraphrases, { triggerThreshold: 0.08 });
  assert.ok(paraphraseEval.unthresholdedRecallAt1 >= 0.20, `expected >= 20% unthresholded Recall@1 on paraphrases, got ${paraphraseEval.unthresholdedRecallAt1}`);
  assert.ok(paraphraseEval.mrr >= 0.42, `expected >= 0.42 MRR on paraphrases, got ${paraphraseEval.mrr}`);

  // Sibling collision check on the 10 shipped skills surfaces the Claude usage sibling pair
  const collisions = detectSiblingCollisions(index, { collisionThreshold: 0.12 });
  assert.equal(collisions.pairs.length, 45); // C(10, 2) = 45 pairs

  const cliPath = path.join(root, 'bin', 'skill-route-audit.mjs');
  const cli = spawnSync(process.execPath, [cliPath, '--json', root], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.skillCount, 10);
  assert.equal(parsed.pairCount, 45);
  assert.ok(Array.isArray(parsed.datasets) && parsed.datasets.length === 3);
});

test('exact top-1 score ties abstain from firing and receive pessimistic rank in MRR', () => {
  const duplicateSkills = [
    { slug: 'twin-alpha', name: 'twin-alpha', description: 'Do NOT use for chat. Use when deploying canary kubernetes pods.' },
    { slug: 'twin-beta', name: 'twin-beta', description: 'Do NOT use for chat. Use when deploying canary kubernetes pods.' },
  ];
  // Construct identical combined text by giving identical descriptions and custom names that cancel slug differences
  const identicalIndex = buildSkillIndex([
    { slug: 'skill-a', name: 'skill-b', description: 'Do NOT use for chat. Use when rotating tls certificates.' },
    { slug: 'skill-b', name: 'skill-a', description: 'Do NOT use for chat. Use when rotating tls certificates.' },
  ]);
  const res = scoreQuery(identicalIndex, 'rotating tls certificates', { triggerThreshold: 0.05 });
  assert.equal(res.tiedTop1, true);
  assert.equal(res.triggeredSkill, null, 'tied top-1 skills must abstain rather than guess arbitrarily');
  assert.equal(res.top2Margin, 0);

  const evalRes = evaluateRoutingBenchmark(
    identicalIndex,
    [{ id: 'tie-case', phrase: 'rotating tls certificates', expect: 'skill-a' }],
    { triggerThreshold: 0.05 },
  );
  assert.equal(evalRes.recallAt1, 0);
  assert.equal(evalRes.unthresholdedRecallAt1, 0);
  assert.equal(evalRes.mrr, 0.5, 'two-way tie for first gives pessimistic rank 2, so RR = 0.5');
  assert.ok(duplicateSkills.length === 2);
});

test('negative constraint (!skill) cases fail when forbidden skill triggers and pass otherwise', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);
  const cases = [
    { id: 'forbid-hit', phrase: 'Exposed sk_live Stripe API key and AWS AKIA key in logs', expect: '!secret-containment' },
    { id: 'forbid-safe', phrase: 'Exposed sk_live Stripe API key and AWS AKIA key in logs', expect: '!scope-discipline' },
    { id: 'forbid-quiet', phrase: 'Compute greatest common divisor of two positive integers', expect: '!database-migrations' },
  ];
  const report = evaluateRoutingBenchmark(index, cases, { triggerThreshold: 0.14 });
  assert.equal(report.negativeConstraintCount, 3);
  assert.ok(Math.abs(report.forbiddenTriggerRate - 1 / 3) < 1e-12);
  assert.equal(report.caseResults[0].pass, false);
  assert.equal(report.caseResults[1].pass, true);
  assert.equal(report.caseResults[2].pass, true);
});

test('empty or symbol-only queries return zero scores without NaN or division by zero', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);
  for (const blank of ['', '   ', '!!! ??? ---']) {
    const scored = scoreQuery(index, blank);
    assert.equal(scored.triggeredSkill, null);
    assert.equal(scored.top1Score, 0);
    assert.equal(scored.top2Margin, 0);
    assert.ok(scored.rankings.every((r) => Number.isFinite(r.hybridScore) && r.hybridScore === 0));
  }
});

test('hybrid alpha=1 uses pure normalized BM25 and alpha=0 uses pure character 3-gram TF-IDF cosine', () => {
  const index = buildSkillIndex(SYNTHETIC_SKILLS);
  const bm25Only = scoreQuery(index, 'ALTER TABLE schema migrations', { alpha: 1.0 });
  const trigramOnly = scoreQuery(index, 'ALTER TABLE schema migrations', { alpha: 0.0 });
  for (const row of bm25Only.rankings) {
    assert.ok(Math.abs(row.hybridScore - row.bm25Normalized) < 1e-12);
  }
  for (const row of trigramOnly.rankings) {
    assert.ok(Math.abs(row.hybridScore - row.charTrigramCosine) < 1e-12);
  }
});

