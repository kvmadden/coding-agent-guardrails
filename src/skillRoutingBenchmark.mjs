// Deterministic skill-trigger retrieval and confusion-matrix benchmark engine.
// Combines Okapi BM25 (k1 = 1.5, b = 0.75) with character 3-gram TF-IDF cosine
// similarity across skill name and visible description frontmatter.

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const DEFAULT_BM25_K1 = 1.5;
export const DEFAULT_BM25_B = 0.75;
export const DEFAULT_HYBRID_ALPHA = 0.5;
export const DEFAULT_TRIGGER_THRESHOLD = 0.16;
export const DEFAULT_COLLISION_THRESHOLD = 0.22;
export const LISTING_CAP = 1536;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with',
  'is', 'are', 'be', 'by', 'at', 'as', 'it', 'this', 'that', 'from',
  'use', 'when', 'do', 'not',
]);

function normalizeQuotesAndWhitespace(text) {
  return String(text ?? '')
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitSkillDescription(description) {
  const normalized = normalizeQuotesAndWhitespace(description);
  const match = normalized.match(/\bdo not use\b[\s\S]*?(?:\.(?=\s|$)|$)/i);
  if (!match) return { positive: normalized, anti: '' };
  const positive = `${normalized.slice(0, match.index)} ${normalized.slice(match.index + match[0].length)}`
    .replace(/\s+/g, ' ')
    .trim();
  return { positive, anti: match[0].trim() };
}

export function tokenizeWords(text) {
  const cleaned = normalizeQuotesAndWhitespace(text)
    .toLowerCase()
    .replace(/['"`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const rawTokens = cleaned.split(/\s+/).filter((tok) => tok.length >= 2);
  const filtered = rawTokens.filter((tok) => !STOPWORDS.has(tok));
  return filtered.length > 0 ? filtered : rawTokens;
}

export function extractCharTrigrams(text) {
  const cleaned = normalizeQuotesAndWhitespace(text)
    .toLowerCase()
    .replace(/[^a-z0-9_#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const counts = new Map();
  if (!cleaned) return counts;
  const padded = ` ${cleaned} `;
  if (padded.length < 3) {
    counts.set(padded, 1);
    return counts;
  }
  for (let i = 0; i <= padded.length - 3; i += 1) {
    const gram = padded.slice(i, i + 3);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

function countMap(tokens) {
  const counts = new Map();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function buildNormalizedTfIdfVector(gramCounts, idfMap, oovIdf) {
  const weights = new Map();
  let normSq = 0;
  for (const [gram, count] of gramCounts.entries()) {
    const tf = 1 + Math.log(count);
    const idf = idfMap.get(gram) ?? oovIdf;
    const w = tf * idf;
    weights.set(gram, w);
    normSq += w * w;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) return weights;
  const normalized = new Map();
  for (const [gram, w] of weights.entries()) {
    normalized.set(gram, w / norm);
  }
  return normalized;
}

function cosineNormalized(vecA, vecB) {
  if (vecA.size === 0 || vecB.size === 0) return 0;
  const [smaller, larger] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [key, valA] of smaller.entries()) {
    const valB = larger.get(key);
    if (valB !== undefined) dot += valA * valB;
  }
  return Math.max(0, Math.min(1, dot));
}

export function buildSkillIndex(skills, options = {}) {
  const listingCap = options.listingCap ?? LISTING_CAP;
  const includeAntiClause = Boolean(options.includeAntiClause);

  const docs = skills.map((skill) => {
    const slug = String(skill.slug ?? skill.name ?? '').trim();
    const rawName = String(skill.name ?? slug).trim();
    let listing = skill.whenToUse
      ? `${skill.description ?? ''} - ${skill.whenToUse}`
      : String(skill.description ?? '');
    if (listing.length > listingCap) {
      listing = `${listing.slice(0, listingCap - 1)}…`;
    }
    const { positive, anti } = splitSkillDescription(listing);
    const indexedDescription = includeAntiClause ? listing : (positive || listing);
    const slugWords = slug.replace(/[-_]+/g, ' ');
    const unqualifiedName = rawName.includes(':') ? rawName.split(':').slice(1).join(' ') : rawName;
    const extraName = unqualifiedName.replace(/[-_]+/g, ' ') !== slugWords ? unqualifiedName.replace(/[-_]+/g, ' ') : '';
    const combinedText = `${slugWords} ${extraName} ${indexedDescription}`.replace(/\s+/g, ' ').trim();
    const tokens = tokenizeWords(combinedText);
    const tf = countMap(tokens);
    const trigrams = extractCharTrigrams(combinedText);
    return {
      slug,
      name: rawName,
      listing,
      positive,
      anti,
      combinedText,
      tokens,
      docLength: tokens.length,
      tf,
      trigrams,
    };
  });

  const docCount = docs.length;
  const avgDocLength = docCount > 0
    ? docs.reduce((sum, doc) => sum + doc.docLength, 0) / docCount
    : 1;

  const wordDf = new Map();
  const trigramDf = new Map();
  for (const doc of docs) {
    for (const term of doc.tf.keys()) {
      wordDf.set(term, (wordDf.get(term) ?? 0) + 1);
    }
    for (const gram of doc.trigrams.keys()) {
      trigramDf.set(gram, (trigramDf.get(gram) ?? 0) + 1);
    }
  }

  // Robertson-Sparck Jones non-negative Okapi BM25 IDF: ln(1 + (N - df + 0.5) / (df + 0.5)).
  const bm25Idf = new Map();
  for (const [term, df] of wordDf.entries()) {
    bm25Idf.set(term, Math.log(1 + (docCount - df + 0.5) / (df + 0.5)));
  }
  const oovBm25Idf = Math.log(1 + (docCount + 0.5) / 0.5);

  // Smooth TF-IDF for character 3-grams: ln((1 + N) / (1 + df)) + 1.
  const trigramIdf = new Map();
  for (const [gram, df] of trigramDf.entries()) {
    trigramIdf.set(gram, Math.log((1 + docCount) / (1 + df)) + 1);
  }
  const oovTrigramIdf = Math.log(1 + docCount) + 1;

  for (const doc of docs) {
    doc.trigramVector = buildNormalizedTfIdfVector(doc.trigrams, trigramIdf, oovTrigramIdf);
  }

  return {
    size: docCount,
    avgDocLength: avgDocLength > 0 ? avgDocLength : 1,
    docs,
    bm25Idf,
    oovBm25Idf,
    trigramIdf,
    oovTrigramIdf,
  };
}

function rawAndNormalizedBm25(index, queryTf, doc, k1, b) {
  if (queryTf.size === 0 || doc.docLength === 0 || index.size === 0) {
    return { raw: 0, normalized: 0 };
  }
  let raw = 0;
  let queryMass = 0;
  const normFactor = 1 - b + b * (doc.docLength / index.avgDocLength);
  for (const [term, qf] of queryTf.entries()) {
    const idf = index.bm25Idf.get(term);
    if (idf !== undefined) {
      queryMass += qf * idf;
      const tf = doc.tf.get(term) ?? 0;
      if (tf > 0) {
        raw += qf * idf * ((tf * (k1 + 1)) / (tf + k1 * normFactor));
      }
    } else {
      queryMass += qf * index.oovBm25Idf;
    }
  }
  const denom = (k1 + 1) * queryMass;
  const normalized = denom > 0 ? Math.max(0, Math.min(1, raw / denom)) : 0;
  return { raw, normalized };
}

export function scoreQuery(index, query, options = {}) {
  const k1 = options.k1 ?? DEFAULT_BM25_K1;
  const b = options.b ?? DEFAULT_BM25_B;
  const alpha = options.alpha ?? DEFAULT_HYBRID_ALPHA;
  const triggerThreshold = options.triggerThreshold ?? DEFAULT_TRIGGER_THRESHOLD;

  const queryTokens = tokenizeWords(query);
  const queryTf = countMap(queryTokens);
  const queryTrigrams = extractCharTrigrams(query);
  const queryTrigramVector = buildNormalizedTfIdfVector(
    queryTrigrams,
    index.trigramIdf,
    index.oovTrigramIdf,
  );

  const rankings = index.docs.map((doc) => {
    const bm25Pair = rawAndNormalizedBm25(index, queryTf, doc, k1, b);
    const charTrigramCosine = cosineNormalized(queryTrigramVector, doc.trigramVector);
    const hybridScore = alpha * bm25Pair.normalized + (1 - alpha) * charTrigramCosine;
    return {
      slug: doc.slug,
      name: doc.name,
      bm25: bm25Pair.raw,
      bm25Normalized: bm25Pair.normalized,
      charTrigramCosine,
      hybridScore,
    };
  });

  rankings.sort((left, right) => (
    right.hybridScore - left.hybridScore
    || right.bm25 - left.bm25
    || left.slug.localeCompare(right.slug)
  ));

  const first = rankings[0] ?? null;
  const second = rankings[1] ?? null;
  const top1Score = first ? first.hybridScore : 0;
  const top2Score = second ? second.hybridScore : 0;
  const top2Margin = first ? Math.max(0, top1Score - top2Score) : 0;
  const tiedTop1 = Boolean(first && second && top1Score > 0 && Math.abs(top1Score - top2Score) <= 1e-12);
  const triggeredSkill = first && !tiedTop1 && top1Score >= triggerThreshold ? first.slug : null;

  return {
    query: String(query ?? ''),
    triggeredSkill,
    top1Skill: first ? first.slug : null,
    top1Score,
    top2Skill: second ? second.slug : null,
    top2Score,
    top2Margin,
    tiedTop1,
    rankings,
  };
}

export function detectSiblingCollisions(index, options = {}) {
  const k1 = options.k1 ?? DEFAULT_BM25_K1;
  const b = options.b ?? DEFAULT_BM25_B;
  const alpha = options.alpha ?? DEFAULT_HYBRID_ALPHA;
  const collisionThreshold = options.collisionThreshold ?? DEFAULT_COLLISION_THRESHOLD;

  const pairs = [];
  for (let i = 0; i < index.docs.length; i += 1) {
    const docA = index.docs[i];
    for (let j = i + 1; j < index.docs.length; j += 1) {
      const docB = index.docs[j];
      const charTrigramCosine = cosineNormalized(docA.trigramVector, docB.trigramVector);
      const ab = rawAndNormalizedBm25(index, docA.tf, docB, k1, b).normalized;
      const ba = rawAndNormalizedBm25(index, docB.tf, docA, k1, b).normalized;
      const bm25Overlap = 0.5 * (ab + ba);
      const hybridSimilarity = alpha * bm25Overlap + (1 - alpha) * charTrigramCosine;

      const sharedTerms = [...docA.tf.keys()]
        .filter((term) => docB.tf.has(term))
        .sort((t1, t2) => (index.bm25Idf.get(t2) ?? 0) - (index.bm25Idf.get(t1) ?? 0) || t1.localeCompare(t2))
        .slice(0, 8);

      const [skillA, skillB] = docA.slug <= docB.slug
        ? [docA.slug, docB.slug]
        : [docB.slug, docA.slug];

      pairs.push({
        skillA,
        skillB,
        hybridSimilarity,
        bm25Overlap,
        charTrigramCosine,
        sharedTerms,
      });
    }
  }

  pairs.sort((left, right) => (
    right.hybridSimilarity - left.hybridSimilarity
    || left.skillA.localeCompare(right.skillA)
    || left.skillB.localeCompare(right.skillB)
  ));

  const collisions = pairs.filter((pair) => pair.hybridSimilarity >= collisionThreshold);
  return {
    collisionThreshold,
    pairs,
    collisions,
  };
}

function summarizeMargins(values) {
  if (!values.length) return { mean: 0, median: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
  return {
    mean: sum / sorted.length,
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

function parseExpectation(expect) {
  const raw = String(expect ?? '').trim();
  if (!raw || raw === 'quiet') return { kind: 'quiet', skill: null };
  if (raw.startsWith('!')) {
    const forbidden = raw.slice(1).split('/')[0];
    return { kind: 'not_skill', skill: forbidden };
  }
  return { kind: 'positive', skill: raw.split('/')[0] };
}

export function evaluateRoutingBenchmark(index, cases, options = {}) {
  const triggerThreshold = options.triggerThreshold ?? DEFAULT_TRIGGER_THRESHOLD;
  const skillSlugs = index.docs.map((d) => d.slug);
  const labels = [...skillSlugs, 'quiet'];
  const matrix = {};
  for (const rowLabel of labels) {
    matrix[rowLabel] = {};
    for (const colLabel of labels) matrix[rowLabel][colLabel] = 0;
  }

  let positiveCount = 0;
  let routedHits = 0;
  let rank1Hits = 0;
  let reciprocalRankSum = 0;

  let benignCount = 0;
  let benignFalseTriggers = 0;

  let negativeConstraintCount = 0;
  let forbiddenTriggers = 0;

  let totalFiredEval = 0;
  let truePositiveFired = 0;

  const allMargins = [];
  const positiveMargins = [];
  const benignMargins = [];
  const caseResults = [];

  for (const item of cases) {
    const parsed = parseExpectation(item.expect);
    const scored = scoreQuery(index, item.phrase, { ...options, triggerThreshold });
    const predictedLabel = scored.triggeredSkill ?? 'quiet';
    allMargins.push(scored.top2Margin);

    let expectedRank = null;
    let pass = false;

    if (parsed.kind === 'positive') {
      positiveCount += 1;
      positiveMargins.push(scored.top2Margin);
      const targetEntry = scored.rankings.find((r) => r.slug === parsed.skill);
      if (targetEntry) {
        // Pessimistic rank on exact ties so tied scores never inflate MRR or Recall@1.
        const strictlyBetter = scored.rankings.filter((r) => r.hybridScore > targetEntry.hybridScore + 1e-12).length;
        const tiedPeers = scored.rankings.filter(
          (r) => r.slug !== parsed.skill && Math.abs(r.hybridScore - targetEntry.hybridScore) <= 1e-12,
        ).length;
        expectedRank = 1 + strictlyBetter + tiedPeers;
        reciprocalRankSum += 1 / expectedRank;
        if (expectedRank === 1) rank1Hits += 1;
      } else {
        expectedRank = index.size + 1;
      }

      if (scored.triggeredSkill !== null) {
        totalFiredEval += 1;
        if (scored.triggeredSkill === parsed.skill) truePositiveFired += 1;
      }
      if (scored.triggeredSkill === parsed.skill) {
        routedHits += 1;
        pass = true;
      }
      if (matrix[parsed.skill] && predictedLabel in matrix[parsed.skill]) {
        matrix[parsed.skill][predictedLabel] += 1;
      }
    } else if (parsed.kind === 'quiet') {
      benignCount += 1;
      benignMargins.push(scored.top2Margin);
      if (scored.triggeredSkill !== null) {
        benignFalseTriggers += 1;
        totalFiredEval += 1;
      } else {
        pass = true;
      }
      if (predictedLabel in matrix.quiet) {
        matrix.quiet[predictedLabel] += 1;
      }
    } else {
      negativeConstraintCount += 1;
      benignMargins.push(scored.top2Margin);
      if (scored.triggeredSkill === parsed.skill || scored.tiedTop1) {
        forbiddenTriggers += 1;
      } else {
        pass = true;
      }
    }

    caseResults.push({
      id: item.id,
      phrase: item.phrase,
      expect: item.expect,
      expectationKind: parsed.kind,
      expectedSkill: parsed.skill,
      predictedSkill: scored.triggeredSkill,
      top1Skill: scored.top1Skill,
      top1Score: scored.top1Score,
      top2Skill: scored.top2Skill,
      top2Score: scored.top2Score,
      top2Margin: scored.top2Margin,
      expectedRank,
      pass,
    });
  }

  const overallMargin = summarizeMargins(allMargins);
  const posMargin = summarizeMargins(positiveMargins);
  const benMargin = summarizeMargins(benignMargins);

  return {
    triggerThreshold,
    positiveCount,
    benignCount,
    negativeConstraintCount,
    recallAt1: positiveCount > 0 ? routedHits / positiveCount : 0,
    unthresholdedRecallAt1: positiveCount > 0 ? rank1Hits / positiveCount : 0,
    precisionAt1: totalFiredEval > 0 ? truePositiveFired / totalFiredEval : 0,
    mrr: positiveCount > 0 ? reciprocalRankSum / positiveCount : 0,
    falseTriggerRate: benignCount > 0 ? benignFalseTriggers / benignCount : 0,
    forbiddenTriggerRate: negativeConstraintCount > 0 ? forbiddenTriggers / negativeConstraintCount : 0,
    top2Margin: {
      ...overallMargin,
      meanPositive: posMargin.mean,
      meanBenign: benMargin.mean,
    },
    confusionMatrix: {
      labels,
      matrix,
    },
    caseResults,
  };
}

function parseSkillFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return {};
  return YAML.parse(match[1]) ?? {};
}

export function loadSkillsFromPlugin(root) {
  const pluginPath = path.join(root, '.claude-plugin', 'plugin.json');
  const pluginName = fs.existsSync(pluginPath)
    ? (JSON.parse(fs.readFileSync(pluginPath, 'utf8')).name ?? 'plugin')
    : 'plugin';
  const skillsDir = path.join(root, 'skills');
  if (!fs.existsSync(skillsDir)) return [];

  const skills = [];
  for (const dir of fs.readdirSync(skillsDir).sort()) {
    const skillFile = path.join(skillsDir, dir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    const data = parseSkillFrontmatter(fs.readFileSync(skillFile, 'utf8'));
    skills.push({
      slug: dir,
      name: `${pluginName}:${dir}`,
      description: String(data.description ?? ''),
      whenToUse: data.when_to_use ? String(data.when_to_use) : undefined,
    });
  }
  return skills;
}

export function loadBenchmarkCasesFromFile(filePath) {
  const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rawCases = doc.cases ?? doc.phrases ?? [];
  return rawCases.map((entry) => ({
    id: entry.id,
    phrase: entry.phrase,
    expect: entry.expect ?? (entry.expected_rule ? `${entry.expected_umbrella}/${entry.expected_rule}` : entry.expected_umbrella),
  }));
}
