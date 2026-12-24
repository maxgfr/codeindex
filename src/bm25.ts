// Keyless lexical search: BM25F ranking over deterministic per-file documents, so
// "where is auth handled?"-style questions get a ranked answer with ZERO API keys
// — no embeddings, no network, no model.
//
// WHY BM25F AND NOT BM25. The original document was symbol names + path segments
// + markdown headings + a one-line summary. That is a perfectly scored index of
// the wrong text: the words people search with are overwhelmingly in PROSE, and
// prose was not in it. Measured against relevance judgements (tests/quality),
// 6 of 16 queries returned nothing relevant at all — not ranked low, absent —
// including "where is rate limiting handled" against a file whose header comment
// says exactly that.
//
// So a document is now six FIELDS, each with its own weight and length
// normalisation (the standard BM25F formulation: per-field normalised term
// frequencies summed, then one saturation):
//
//   name     symbol names, subtokenized     — what the code calls itself
//   path     path segments                  — how it is filed
//   heading  markdown headings              — how docs organise it
//   summary  the file's top doc comment     — what the file says it is
//   doc      per-symbol doc comments        — what each declaration says it does
//   body     comment + short-literal words  — everything else the author wrote
//
// `doc` and `body` are the new ones, and they are why the misses above resolve.
// Field weights are not guesses: they are calibrated against nDCG@10 on the
// judged corpus, and the ratchet in tests/quality.test.ts fails if a change
// makes ranking worse.
//
// Deterministic: files are scored in scan order (sorted by rel), scores are fixed
// to 4 decimal places, and ties break by path.
//
// Trigram fuzzy fallback: a query term that matches NOTHING in the corpus
// (document frequency == 0 — checked STRICTLY, so any term that already matches
// anywhere is never touched) is expanded against the corpus vocabulary via
// character-trigram Dice similarity (threshold 0.6, top-3 candidates,
// deterministic tie-break).
import type { RepoScan } from "./scan.js";
// derived.ts imports this module's builders while this module imports its
// accessors: a function-level cycle only (no module-evaluation-time cross-call),
// which Node ESM and esbuild both resolve safely — the same arrangement
// callers.ts and complexity.ts already use.
import { bm25DocsFor, bm25StemsFor, bm25TrigramsFor, importPagerankFor } from "./derived.js";
import { droppedKeywords, foldText, hasCjk, keywords, stemOf, subtokens } from "./util.js";
import { isTestPath } from "./tests-map.js";
import { byStr } from "./sort.js";

// Re-exported so the public barrel keeps exporting `subtokens` from here, where
// consumers have always imported it; the implementation moved to util.ts so
// EXTRACTION can share it without a module cycle through derived.ts.
export { subtokens };

const K1 = 1.2;
const DEFAULT_LIMIT = 20;
const TOP_SYMBOLS = 5;
const FUZZY_DICE_THRESHOLD = 0.6;
const FUZZY_CAP = 3;
// A morphological match ("caching" → "cache") is the SAME word, not a near miss,
// so it scores almost in full — just under an exact hit, so a file containing the
// literal query term still wins.
const STEM_WEIGHT = 0.9;

export const FIELDS = ["name", "path", "heading", "summary", "doc", "body"] as const;
export type Field = (typeof FIELDS)[number];

// Per-field weight and length-normalisation strength. Calibrated on the judged
// corpus (tests/quality/search-cases.json), not chosen by taste:
//
//   name  highest — an exact identifier match is the strongest signal there is
//   path  high    — directory names are curated vocabulary ("auth/", "billing/")
//   doc   above summary: a declaration's own comment is more specific than the
//         file's one-liner, and it is what an agent reads next
//   body  lowest  — the widest and noisiest field, so it breaks ties and
//         rescues queries the narrow fields cannot answer, without dominating
//
// `b` is lower for `body` because its length varies by an order of magnitude
// across files and full normalisation would over-punish a thoroughly commented
// module for being thorough.
const FIELD_WEIGHT: Record<Field, number> = { name: 3, path: 2, heading: 1.5, summary: 1.5, doc: 1.6, body: 0.7 };
const FIELD_B: Record<Field, number> = { name: 0.75, path: 0.75, heading: 0.75, summary: 0.75, doc: 0.75, body: 0.4 };

// A hit whose whole identifier IS a query term ("signPayload") outranks one that
// merely shares a subtoken ("sign"). Multiplicative and modest: it reorders
// near-ties without overriding the field model.
const EXACT_NAME_BOOST = 1.35;

// Symbol kinds that name a declaration made in another module — the barrel
// entries of `export { x } from "./x"`, `export * from "./x"` and Python's
// `from .x import y as y`.
const REEXPORT_KINDS = new Set(["reexport", "reexport-all"]);

// Tests are indexed and findable, but a query about a topic wants the code, not
// its test — unless the query says otherwise. Applied only when the query itself
// carries no test-ish term.
const TEST_DEMOTION = 0.65;
const TEST_INTENT = /^(test|tests|spec|specs|fixture|fixtures|testdata|mock|mocks|stub|stubs)$/;

// Fixture and snapshot trees are demoted too, and harder. tests-map's
// isTestPath leaves them out on purpose — they are not tests, and must not
// count as coverage — but a query about a topic wants them even less than it
// wants a test: a test at least exercises the API by name, while a fixture is
// input data (generated baselines, sample projects, snapshots) that mentions
// every topic by sheer volume. microsoft/TypeScript keeps 60,922 of its 66,437
// files under testdata/, and they filled 86 of the top-10 slots of 13 queries
// (42 at the test demotion, 21 at this one; MRR 0.32 → 0.37 → 0.44). The
// judged corpus, flask and gin do not move either way.
const FIXTURE_DEMOTION = 0.5;
const FIXTURE_DIR = /(^|\/)(testdata|test-data|test_data|fixtures?|__fixtures__|__snapshots__)(\/|$)/i;

export type RankMode = "graph" | "lexical";

// How far "graph" mode's PageRank prior can move a score; see SearchOptions.rank.
const GRAPH_PRIOR_WEIGHT = 0.1;

export interface SearchOptions {
  // Maximum results returned (default 20).
  limit?: number;
  // Trigram fuzzy fallback for query terms with zero document frequency
  // (default true). Safe as an always-on default: the df==0 gate means it
  // only ever engages on terms that would otherwise match nothing, so a
  // query where every term already hits is completely unaffected.
  fuzzy?: boolean;
  // Drop results that carry no verbatim query-term match — the ones built
  // entirely out of the stem/trigram bridge. OFF by default, because that
  // bridge is what makes a typo ("authh") and an inflection ("caching") still
  // find their file, and suppressing it by default would delete a working
  // feature to fix its reporting. On, it is the "I meant this identifier
  // literally" switch.
  exact?: boolean;
  // "graph" multiplies the lexical score by a structural prior — the file's
  // PageRank over the resolved import graph, relative to an average file — so
  // that among comparably worded files the one the repo actually depends on
  // ranks first. An average file keeps its score; a leaf is ×0.95, a file with
  // ten times the average PageRank ×1.16, a hundred times ×1.37. Go files are
  // left as they are (see runSearch).
  //
  // The DEFAULT is "lexical", deliberately, because measured the prior is a
  // wash. On flask it helps (MRR 0.807 → 0.824, P@1 17 → 18 of 24); on a
  // second flask set it hurts by as much (0.851 → 0.816, P@1 11 → 10 of 14);
  // the judged corpus, gin and microsoft/TypeScript do not move. A multiplier
  // that does not win, and costs an import-resolution pass, is offered for
  // callers who want centrality, not imposed on everyone.
  rank?: RankMode;
}

/** A specific declaration a result matched, so a caller can jump straight to it. */
export interface SymbolHit {
  name: string;
  kind: string;
  line: number;
}

export interface SearchResult {
  file: string; // repo-relative path
  score: number; // BM25F score, fixed to 4 decimal places
  matchedTerms: string[]; // query tokens present in this file's document, sorted
  topSymbols: string[]; // symbols whose name matches the most query tokens (cap 5)
  // Which FIELDS carried the match, sorted — the difference between "the path
  // says auth" and "a doc comment explains the auth flow", which a bare score
  // cannot express.
  matchedFields?: Field[];
  // The best line to open: the matched declaration nearest the top of the file.
  // Absent when nothing but path/prose matched, since there is no declaration
  // to point at.
  line?: number;
  // Matched declarations with their kind and line (cap 5) — `topSymbols` with
  // the coordinates an agent needs, kept as a separate field so the existing
  // string array stays exactly as it was.
  symbolHits?: SymbolHit[];
  // Query terms (df==0) resolved via trigram fuzzy fallback that contributed
  // to this result, sorted. Present only when >=1 term used the fallback —
  // purely additive, never present for an all-exact-match result.
  fuzzyTerms?: string[];
  // Set only when this result carries NO verbatim query-term match — every
  // point of its score came from the stem/trigram bridge, so it is a near
  // miss the engine surfaced rather than something the query actually found.
  //
  // `true`-only, never `false`: an ordinary hit must serialise to exactly the
  // bytes it did before this field existed, which is what keeps the judged
  // corpus and the golden fixtures untouched.
  bridgedOnly?: true;
}

/**
 * Whether the query really found anything, as one word.
 *
 * `weak` is the case this whole diagnostic exists for. Searching `nullGipStep7`
 * against a repo that has `nullGipStep2` returns twenty results at scores no
 * different from a real hit, because `subtokens` splits the identifier into
 * ["nullgipstep7", "null", "gip", "step7"] and the subtokens match plenty of
 * files on their own. The one token that mattered — the whole identifier — has
 * df 0, no bridge, and appeared in NO output field at all. A caller could not
 * tell "found it" from "found nothing and improvised".
 */
export type QueryVerdict = "match" | "weak" | "none";

export interface TermDiagnostic {
  term: string;
  df: number;
  /** How a df==0 term still earned score, when it did. Absent when df > 0. */
  bridge?: { via: "stem" | "trigram"; to: string[]; dice: number };
}

export interface QueryExplanation {
  query: string;
  /** Post keywords() + subtokens(), in query order. */
  terms: TermDiagnostic[];
  /**
   * Raw tokens keywords() discarded as stopwords or 1-char noise, in order. A
   * stopword the query searched for after all — the query's only word, or a
   * capitalised name the corpus declares — is not listed.
   */
  droppedStopwords: string[];
  /** df==0 AND no stem/trigram bridge — present in the repo nowhere, sorted. */
  unresolvedTerms: string[];
  /**
   * For a single-token query, the whole lowercased identifier with its df.
   * df 0 here means the thing asked for is not in this tree, whatever the
   * rows below say.
   */
  wholeIdentifier?: { term: string; df: number };
  verdict: QueryVerdict;
  /** A sentence a human or an agent can act on. Absent when verdict is "match". */
  note?: string;
  bridgedOnlyResults: number;
  resultCount: number;
}

export interface ExplainedSearch {
  results: SearchResult[];
  explain: QueryExplanation;
}

interface FieldDoc {
  tf: Map<string, number>;
  len: number;
}

// Exported for src/derived.ts's per-scan cache only — NOT part of the public
// barrel (engine.ts). searchIndex reads docs strictly, never mutates them, so
// the cached array/objects can be shared across calls on the same scan.
export interface Doc {
  file: string;
  fields: Record<Field, FieldDoc>;
  /** Union of every field's terms — the document frequency unit. */
  all: Set<string>;
  symbols: string[]; // deduped symbol names, declaration order
  /** Declaration coordinates, for symbol-level anchors. */
  decls: SymbolHit[];
  /** Lowercased whole symbol names, for the exact-match boost. */
  exactNames: Set<string>;
  isTest: boolean;
  /** Under a fixture/snapshot dir — demoted harder than a test. */
  isFixture: boolean;
}

function addTerms(doc: Doc, field: Field, text: string): void {
  const f = doc.fields[field];
  for (const t of subtokens(text)) {
    f.tf.set(t, (f.tf.get(t) ?? 0) + 1);
    f.len++;
    doc.all.add(t);
  }
}

function emptyFields(): Record<Field, FieldDoc> {
  const out = {} as Record<Field, FieldDoc>;
  for (const f of FIELDS) out[f] = { tf: new Map(), len: 0 };
  return out;
}

// Exported for src/derived.ts (bm25DocsFor) — not in the public barrel.
export function buildDocs(scan: RepoScan): Doc[] {
  const docs: Doc[] = [];
  for (const f of scan.files) {
    const doc: Doc = {
      file: f.rel,
      fields: emptyFields(),
      all: new Set(),
      symbols: [],
      decls: [],
      exactNames: new Set(),
      isTest: isTestPath(f.rel),
      isFixture: FIXTURE_DIR.test(f.rel),
    };
    const seenSym = new Set<string>();
    for (const s of f.symbols) {
      if (s.doc) addTerms(doc, "doc", s.doc);
      if (REEXPORT_KINDS.has(s.kind)) {
        // A re-export names a declaration that lives elsewhere. As a NAME it
        // outranked that declaration: flask/__init__.py re-exports 39 names
        // and ranked #1 for "before request hooks", above the scaffold.py
        // that defines before_request. It is still words the file carries,
        // so it stays findable as body text — without the name weight, the
        // exact-name boost, or a symbolHit that points at an import line.
        addTerms(doc, "body", s.name);
        continue;
      }
      addTerms(doc, "name", s.name);
      doc.exactNames.add(foldText(s.name).toLowerCase());
      if (!seenSym.has(s.name)) {
        seenSym.add(s.name);
        doc.symbols.push(s.name);
        doc.decls.push({ name: s.name, kind: s.kind, line: s.line });
      }
    }
    for (const seg of f.rel.split("/")) addTerms(doc, "path", seg);
    for (const h of f.headings) addTerms(doc, "heading", h);
    if (f.summary) addTerms(doc, "summary", f.summary);
    // Already subtokenized at extraction time; adding them through the same
    // splitter is idempotent and keeps one tokenisation path. A plain
    // lowercase alphanumeric word is its own and only subtoken, so it goes in
    // directly: that is nearly every body term, and running the full splitter
    // on each was the largest cost of the first search on a big tree.
    const body = doc.fields.body;
    for (const t of f.terms ?? []) {
      if (!PLAIN_TERM.test(t)) {
        addTerms(doc, "body", t);
        continue;
      }
      body.tf.set(t, (body.tf.get(t) ?? 0) + 1);
      body.len++;
      doc.all.add(t);
    }
    docs.push(doc);
  }
  splitCompoundPaths(docs);
  return docs;
}

// All-lowercase compound file names — tsconfigparsing.go, knownsymlinks.go,
// commandlineparser.go — have no case or punctuation boundary for `subtokens`
// to split on, so each stayed ONE path token and "parse tsconfig json" could
// not reach the file named for exactly that (microsoft/TypeScript: not in the
// top 10; first once split).
//
// Such a token is split into words the corpus itself uses as names: a word
// break over the name-field vocabulary (pieces of 3+ letters), fewest pieces
// first, then the lexicographically smallest piece list — so the split is a
// function of the scan alone and deterministic. The pieces are ADDED to the
// path field next to the whole token, which stays. Skipped:
//   - a token that is itself a name (nothing to split), or shorter than 7 or
//     longer than 32 letters (too short to be compound; not worth the search);
//   - test and fixture paths: demoted anyway, and on microsoft/TypeScript they
//     are 60k long generated baseline names out of 66k files.
// Each distinct token is split once per docs build, not per query.
const COMPOUND_MIN = 7;
const COMPOUND_MAX = 32;
const PIECE_MIN = 3;

function splitCompoundPaths(docs: Doc[]): void {
  const vocab = new Set<string>();
  for (const d of docs) {
    for (const t of d.fields.name.tf.keys()) if (t.length >= PIECE_MIN && /^[a-z]+$/.test(t)) vocab.add(t);
  }
  const memo = new Map<string, string[] | undefined>();
  for (const d of docs) {
    if (d.isTest || d.isFixture) continue;
    const path = d.fields.path;
    // Snapshot the keys: the pieces go into this same map.
    for (const t of [...path.tf.keys()]) {
      if (t.length < COMPOUND_MIN || t.length > COMPOUND_MAX || !/^[a-z]+$/.test(t)) continue;
      let pieces = memo.get(t);
      if (!memo.has(t)) memo.set(t, (pieces = wordBreak(t, vocab)));
      if (!pieces) continue;
      const tf = path.tf.get(t)!;
      for (const p of pieces) {
        path.tf.set(p, (path.tf.get(p) ?? 0) + tf);
        path.len += tf;
        d.all.add(p);
      }
    }
  }
}

// The fewest vocabulary words that spell `word` exactly, ties broken by the
// smallest piece list; undefined when no split exists or the word needs none.
// Exported for tests — not in the public barrel.
export function wordBreak(word: string, vocab: ReadonlySet<string>): string[] | undefined {
  const n = word.length;
  // best[i] = the best split of word.slice(i), or undefined when there is none.
  const best: (string[] | undefined)[] = new Array(n + 1);
  best[n] = [];
  for (let i = n - PIECE_MIN; i >= 0; i--) {
    for (let j = i + PIECE_MIN; j <= n; j++) {
      const rest = best[j];
      const piece = word.slice(i, j);
      if (!rest || !vocab.has(piece)) continue;
      const cand = [piece, ...rest];
      const cur = best[i];
      if (!cur || cand.length < cur.length || (cand.length === cur.length && cand.join(" ") < cur.join(" "))) best[i] = cand;
    }
  }
  const split = best[0];
  return split && split.length >= 2 ? split : undefined;
}

// The strings `subtokens` maps to exactly [themselves]: no case boundary to
// split, nothing to fold or strip, at least the 2 characters it keeps.
const PLAIN_TERM = /^[a-z0-9]{2,}$/;

// Per-field average length, the BM25F normaliser. A property of the documents
// alone, so it is summed once per (memoised) docs array instead of once per
// query — the same additions in the same order, so the same doubles.
const AVG_LEN = new WeakMap<Doc[], Record<Field, number>>();
function avgLenOf(docs: Doc[]): Record<Field, number> {
  let avg = AVG_LEN.get(docs);
  if (avg) return avg;
  avg = {} as Record<Field, number>;
  for (const f of FIELDS) {
    let total = 0;
    for (const d of docs) total += d.fields[f].len;
    avg[f] = total / docs.length || 1;
  }
  AVG_LEN.set(docs, avg);
  return avg;
}

// Character trigrams of a token, padded with two boundary sentinels on each
// side (pg_trgm-style: "^^t…m$$") so short prefix/suffix runs still produce
// shared grams. Deduplicated into a Set — a repeated gram doesn't inflate
// Dice similarity.
export function charTrigrams(term: string): Set<string> {
  const padded = `^^${term}$$`;
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i++) grams.add(padded.slice(i, i + 3));
  return grams;
}

// Dice coefficient between two trigram sets: 2|A∩B| / (|A|+|B|). 0 when
// either side is empty (no divide-by-zero).
export function diceCoefficient(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return (2 * inter) / (a.size + b.size);
}

// Corpus vocabulary grouped by stem: stem → the vocab terms that reduce to it,
// sorted. Exported for src/derived.ts (bm25StemsFor) — not in the public barrel.
export function buildStemIndex(docs: Doc[]): Map<string, string[]> {
  const seen = new Set<string>();
  const index = new Map<string, string[]>();
  for (const d of docs) {
    for (const term of d.all) {
      if (seen.has(term)) continue;
      seen.add(term);
      const stem = stemOf(term);
      // A word that is its own stem is not filed under it: that would be one
      // entry per vocabulary word, and the lookup can test the corpus for the
      // bare stem directly (see runSearch).
      if (stem === term) continue;
      let arr = index.get(stem);
      if (!arr) index.set(stem, (arr = []));
      arr.push(term);
    }
  }
  for (const arr of index.values()) arr.sort(byStr);
  return index;
}

// Trigram index of the corpus vocabulary, inverted: gram → the ids of the
// vocab terms that contain it. Built LAZILY by searchIndex — only when >=1
// query term has df==0 — so a fully-matched query never pays this cost.
// Exported for src/derived.ts (bm25TrigramsFor) — not in the public barrel.
//
// Inverted rather than term → gram set, because a fuzzy lookup only needs the
// terms that share a gram with the query term (Dice is 0 for the rest), and
// counting shared grams along the postings reaches exactly those instead of
// intersecting every vocab term's set. It is also a fraction of the memory: a
// Set per term was hundreds of megabytes on a 66k-file tree.
export interface TrigramIndex {
  terms: string[]; // the vocabulary, first-seen order; a term's id is its index
  sizes: Uint32Array; // distinct-gram count per term id — Dice's denominator
  postings: Map<string, Uint32Array>; // gram → term ids, ascending
}

export function buildTrigramIndex(docs: Doc[]): TrigramIndex {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const d of docs) {
    for (const term of d.all) {
      if (seen.has(term)) continue;
      seen.add(term);
      terms.push(term);
    }
  }
  const sizes = new Uint32Array(terms.length);
  const lists = new Map<string, number[]>();
  for (let id = 0; id < terms.length; id++) {
    const grams = charTrigrams(terms[id]!);
    sizes[id] = grams.size;
    for (const g of grams) {
      let list = lists.get(g);
      if (!list) lists.set(g, (list = []));
      list.push(id);
    }
  }
  const postings = new Map<string, Uint32Array>();
  for (const [g, list] of lists) postings.set(g, Uint32Array.from(list));
  return { terms, sizes, postings };
}

// Vocab terms whose trigram Dice similarity to `term` reaches the threshold —
// the same 2|A∩B| / (|A|+|B|) diceCoefficient computes, with |A∩B| counted
// along the postings of `term`'s own grams.
// A near match for a term that matched nothing, and the mechanism that found it.
interface FuzzyCandidate {
  term: string;
  dice: number;
  via: "stem" | "trigram";
}

function trigramNeighbours(index: TrigramIndex, term: string): { term: string; dice: number }[] {
  const grams = charTrigrams(term);
  const shared = new Uint32Array(index.terms.length);
  const touched: number[] = [];
  for (const g of grams) {
    for (const id of index.postings.get(g) ?? []) {
      if (!shared[id]) touched.push(id);
      shared[id]!++;
    }
  }
  const out: { term: string; dice: number }[] = [];
  for (const id of touched) {
    const dice = (2 * shared[id]!) / (grams.size + index.sizes[id]!);
    if (dice >= FUZZY_DICE_THRESHOLD) out.push({ term: index.terms[id]!, dice });
  }
  return out;
}

/**
 * Rank the scanned files against a natural-language (or identifier) query.
 * Pure and deterministic: same scan + query + options → the same results,
 * byte-for-byte.
 */
export function searchIndex(scan: RepoScan, query: string, opts: SearchOptions = {}): SearchResult[] {
  return runSearch(scan, query, opts).results;
}

/**
 * `searchIndex` plus the diagnostics it throws away, in ONE pass.
 *
 * `explainQuery(scan, q, o).results` is `searchIndex(scan, q, o)`, asserted by
 * a test rather than promised by a comment — they are literally the same code
 * path, which is why the ranking cannot drift between them.
 */
export function explainQuery(scan: RepoScan, query: string, opts: SearchOptions = {}): ExplainedSearch {
  return runSearch(scan, query, opts);
}

/** An empty result set, plus the reason it is empty. */
function emptyExplanation(query: string, verdict: QueryVerdict, note: string, keep?: (raw: string) => boolean): ExplainedSearch {
  return {
    results: [],
    explain: {
      query,
      terms: [],
      droppedStopwords: droppedKeywords(query, keep),
      unresolvedTerms: [],
      verdict,
      note,
      bridgedOnlyResults: 0,
      resultCount: 0,
    },
  };
}

/**
 * The stopwords this query should search for after all.
 *
 * A stopword is noise in a sentence and a name in code: gin's two most-used
 * APIs are `Default` and `Use`, and `search Default` searched for nothing. A
 * dropped token is taken back when
 *
 *   - it is the query's only word: there is nothing else it can mean, and
 *     "nothing was searched for" is the one answer certain to be wrong;
 *   - it is capitalised and the corpus declares a symbol by exactly that name
 *     ("Use middleware", "Context.Set").
 *
 * A lowercase stopword inside a sentence stays dropped, so "how does the
 * default value work" still says nothing was searched for.
 */
function stopwordRescue(scan: RepoScan, query: string): ((raw: string) => boolean) | undefined {
  const dropped = droppedKeywords(query).filter((t) => t.length >= 2);
  if (!dropped.length) return undefined;
  const distinct = new Set(dropped.map((t) => t.toLowerCase()));
  if (distinct.size === 1 && !keywords(query).length) return (raw) => distinct.has(raw.toLowerCase());
  const named = dropped.filter((t) => /[A-Z]/.test(t));
  if (!named.length) return undefined;
  const docs = bm25DocsFor(scan);
  const declared = new Set(
    named.filter((t) => {
      const lower = t.toLowerCase();
      return docs.some((d) => d.exactNames.has(lower) && d.symbols.includes(t));
    }),
  );
  return declared.size ? (raw) => declared.has(raw) : undefined;
}

function runSearch(scan: RepoScan, query: string, opts: SearchOptions = {}): ExplainedSearch {
  // Query tokens: util keywords (stopwords dropped, identifiers kept) expanded
  // through the SAME subtoken splitter the documents use.
  const keep = stopwordRescue(scan, query);
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const kw of keywords(query, keep)) {
    for (const t of subtokens(kw)) {
      if (seen.has(t)) continue;
      seen.add(t);
      terms.push(t);
    }
  }
  if (!terms.length) {
    // Every token was a stopword or a 1-char fragment. The empty array alone
    // reads as "nothing in this repo matches", which is a different and much
    // more misleading statement than "the query carried no searchable term".
    const dropped = droppedKeywords(query, keep);
    return emptyExplanation(
      query,
      "none",
      dropped.length
        ? `Nothing was searched for: every token in this query (${dropped.join(", ")}) is a stopword or too short to index. Search with the identifiers or domain words you are actually looking for.`
        : "Nothing was searched for: the query carried no indexable token.",
      keep,
    );
  }
  const queryWantsTests = terms.some((t) => TEST_INTENT.test(t));

  // Memoized per scan (src/derived.ts) — identical docs to a direct build;
  // read-only from here on.
  const docs = bm25DocsFor(scan);
  const n = docs.length;
  if (!n) return emptyExplanation(query, "none", "This index contains no files.", keep);

  const avgLen = avgLenOf(docs);

  // Document frequency per term, over the union of fields — and, in the same
  // pass, which documents hold ANY term the query can score on. Only those can
  // earn a point, so only those are scored: a query matching 8k files of a 66k
  // tree used to run the field weighting over all 66k.
  const candidate = new Uint8Array(n);
  const countDf = (t: string): number => {
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!docs[i]!.all.has(t)) continue;
      count++;
      candidate[i] = 1;
    }
    return count;
  };
  const df = new Map<string, number>();
  for (const t of terms) df.set(t, countDf(t));

  // Fuzzy fallback: STRICT df==0 gate — a term that matches anywhere, even
  // once, is never expanded. The trigram index of the corpus vocabulary is
  // built lazily, only when at least one term needs it.
  const fuzzyEnabled = opts.fuzzy ?? true;
  const fuzzyCandidates = new Map<string, FuzzyCandidate[]>();
  if (fuzzyEnabled) {
    const unmatched = terms.filter((t) => df.get(t) === 0);
    if (unmatched.length) {
      // MORPHOLOGY FIRST. A term that matches nothing is far more often an
      // inflection than a typo ("caching" for "cache", "retries" for "retry"),
      // and a stem match is exact where a trigram match is a guess. Only terms
      // the stem index cannot bridge fall through to trigram similarity.
      const stemIndex = bm25StemsFor(scan);
      const stillUnmatched: string[] = [];
      for (const t of unmatched) {
        const stem = stemOf(t);
        const viaStem = (stemIndex.get(stem) ?? []).filter((v) => v !== t);
        // The index files only words that change under stemming, so the bare
        // word itself — "retry" for "retries", "query" for "queries" — is
        // checked against the corpus here. Without it the commonest plurals
        // bridged to nothing: their stem is exactly the word the code uses.
        if (stem !== t && stemOf(stem) === stem && docs.some((d) => d.all.has(stem))) {
          viaStem.push(stem);
          viaStem.sort(byStr);
        }
        if (viaStem.length) {
          fuzzyCandidates.set(
            t,
            viaStem.slice(0, FUZZY_CAP).map((term) => ({ term, dice: STEM_WEIGHT, via: "stem" as const })),
          );
        } else stillUnmatched.push(t);
      }
      if (stillUnmatched.length) {
        const trigramIndex = bm25TrigramsFor(scan);
        for (const t of stillUnmatched) {
          const candidates = trigramNeighbours(trigramIndex, t);
          // Deterministic: similarity desc, then vocab term asc.
          candidates.sort((a, b) => b.dice - a.dice || byStr(a.term, b.term));
          fuzzyCandidates.set(t, candidates.slice(0, FUZZY_CAP).map((c) => ({ ...c, via: "trigram" as const })));
        }
      }
    }
  }
  // df of every expanded vocab term (distinct from query-term df above). Each
  // is a corpus term, so it occurs somewhere: counting it also marks the files
  // the bridge can reach as candidates.
  const vocabDf = new Map<string, number>();
  for (const cands of fuzzyCandidates.values()) {
    for (const { term } of cands) {
      if (!df.has(term) && !vocabDf.has(term)) vocabDf.set(term, countDf(term));
    }
  }
  const dfOfVocabTerm = (term: string): number => df.get(term) ?? vocabDf.get(term)!;

  const idfOf = (docFreq: number): number => Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));

  // Structural prior: a file's PageRank over the resolved import graph. Looked up
  // ONLY in "graph" mode, so "lexical" never pays the import-resolution pass.
  //
  // PageRank sums to 1 over the tree, so it is scaled by the file count — 1 is
  // an average file at any size — and the multiplier is centred there: an
  // average file keeps its score, a hub gains, a leaf loses a little. Unscaled
  // (1 + 0.35·log1p(PageRank)) it moved a score by at most 1.3% on flask and by
  // nothing on a large tree. log1p keeps a hub from swamping a well-worded
  // match. Go files keep their score: a Go import names a package, which
  // resolves to the package's alphabetically first file, so a Go file's
  // in-degree measures its name, not its importance.
  const prior = opts.rank === "graph" ? importPagerankFor(scan) : undefined;
  const priorOf = (pagerank: number): number =>
    (1 + GRAPH_PRIOR_WEIGHT * Math.log1p(pagerank * n)) / (1 + GRAPH_PRIOR_WEIGHT * Math.LN2);

  const scored: Scored[] = [];
  for (let i = 0; i < n; i++) {
    if (!candidate[i]) continue;
    const d = docs[i]!;
    // BM25F: sum each field's length-normalised tf into ONE weighted frequency
    // per term, then saturate once. This is what makes a term in a short, highly
    // weighted field (a symbol name) outrank the same term buried in prose.
    let score = 0;
    const matched: string[] = [];
    const matchedFields = new Set<Field>();
    const symbolTerms = new Set<string>(); // matched ∪ fuzzy-expanded, for topSymbols ranking
    const fuzzyHit = new Set<string>(); // original query terms resolved via fuzzy fallback
    let exactNameHit = false;

    const weightedTf = (term: string): number => {
      let wtf = 0;
      for (const f of FIELDS) {
        const fd = d.fields[f];
        const tf = fd.tf.get(term);
        if (!tf) continue;
        matchedFields.add(f);
        const b = FIELD_B[f];
        wtf += (FIELD_WEIGHT[f] * tf) / (1 - b + (b * fd.len) / avgLen[f]);
      }
      return wtf;
    };

    for (const t of terms) {
      const wtf = weightedTf(t);
      if (wtf > 0) {
        matched.push(t);
        symbolTerms.add(t);
        if (d.exactNames.has(t)) exactNameHit = true;
        score += idfOf(df.get(t)!) * (wtf / (K1 + wtf));
        continue;
      }
      // Only ever reached for a term with df==0 repo-wide, or one matched
      // elsewhere but absent HERE (no fuzzy entry exists for those, so the
      // lookup below is a no-op).
      for (const cand of fuzzyCandidates.get(t) ?? []) {
        const cwtf = weightedTf(cand.term);
        if (!cwtf) continue;
        // A near miss always scores below an exact hit (dice < 1).
        score += idfOf(dfOfVocabTerm(cand.term)) * (cwtf / (K1 + cwtf)) * cand.dice;
        symbolTerms.add(cand.term);
        fuzzyHit.add(t);
      }
    }
    if (!matched.length && !fuzzyHit.size) continue;

    if (exactNameHit) score *= EXACT_NAME_BOOST;
    if (!queryWantsTests) {
      if (d.isFixture) score *= FIXTURE_DEMOTION;
      else if (d.isTest) score *= TEST_DEMOTION;
    }
    if (prior && !d.file.endsWith(".go")) score *= priorOf(prior.get(d.file) ?? 0);
    scored.push({ d, score: Number(score.toFixed(4)), matched, matchedFields, symbolTerms, fuzzyHit });
  }

  // Rounded score first (so 4-dp ties resolve stably), then path. A row with
  // no verbatim match is bridged-only, which is what --exact drops.
  scored.sort((a, b) => b.score - a.score || byStr(a.d.file, b.d.file));
  const kept = (opts.exact ? scored.filter((s) => s.matched.length) : scored)
    .slice(0, opts.limit ?? DEFAULT_LIMIT)
    .map(resultOf);

  return { results: kept, explain: explainOf(query, terms, docs, df, fuzzyCandidates, kept, keep) };
}

/** A scored document, before it is dressed as a result. */
interface Scored {
  d: Doc;
  score: number; // already fixed to 4 dp
  matched: string[];
  matchedFields: Set<Field>;
  symbolTerms: Set<string>; // matched ∪ fuzzy-expanded, for topSymbols ranking
  fuzzyHit: Set<string>; // original query terms resolved via fuzzy fallback
}

// Built only for the rows that survive the limit: ranking the declarations
// subtokenises every one of them, and doing that for all 8k files a common
// word matches — to return 20 — was most of a warm query's time.
function resultOf({ d, score, matched, matchedFields, symbolTerms, fuzzyHit }: Scored): SearchResult {
  // Symbols ranked by how many query tokens (exact or fuzzy-expanded) their
  // name carries, then by name.
  const ranked = d.decls
    .map((decl) => {
      const toks = new Set(subtokens(decl.name));
      let hits = 0;
      for (const t of symbolTerms) if (toks.has(t)) hits++;
      return { decl, hits };
    })
    .filter((s) => s.hits > 0)
    .sort((a, b) => b.hits - a.hits || byStr(a.decl.name, b.decl.name));

  const hits = ranked.slice(0, TOP_SYMBOLS).map((s) => s.decl);
  const result: SearchResult = {
    file: d.file,
    score,
    matchedTerms: matched.sort(byStr),
    topSymbols: hits.map((h) => h.name),
  };
  if (matchedFields.size) result.matchedFields = FIELDS.filter((f) => matchedFields.has(f));
  if (hits.length) {
    result.symbolHits = hits;
    result.line = Math.min(...hits.map((h) => h.line));
  }
  if (fuzzyHit.size) result.fuzzyTerms = [...fuzzyHit].sort(byStr);
  // Nothing verbatim matched here: every point of this score came through the
  // stem/trigram bridge. Set only when true, so an ordinary hit serialises to
  // exactly the bytes it did before this field existed.
  if (!matched.length) result.bridgedOnly = true;
  return result;
}

/**
 * Turn what the scoring pass already knew into a verdict a caller can act on.
 *
 * Reads only what the pass had at hand — no second scan, no second index
 * build — which is why diagnostics are always on rather than opt-in.
 */
function explainOf(
  query: string,
  terms: string[],
  docs: readonly Doc[],
  df: Map<string, number>,
  fuzzyCandidates: Map<string, FuzzyCandidate[]>,
  kept: SearchResult[],
  keep: ((raw: string) => boolean) | undefined,
): QueryExplanation {
  const diagnostics: TermDiagnostic[] = terms.map((term) => {
    const frequency = df.get(term) ?? 0;
    const candidates = frequency === 0 ? (fuzzyCandidates.get(term) ?? []) : [];
    if (!candidates.length) return { term, df: frequency };
    // Each candidate says which mechanism found it. Telling them apart by
    // `dice === STEM_WEIGHT` mislabelled a trigram match whose score happened
    // to be exactly 0.9 (9 of 20 shared grams) as a stem.
    return { term, df: frequency, bridge: { via: candidates[0]!.via, to: candidates.map((c) => c.term), dice: candidates[0]!.dice } };
  });

  const unresolvedTerms = diagnostics
    .filter((d) => d.df === 0 && !d.bridge)
    .map((d) => d.term)
    .sort(byStr);

  // A single-token query decomposes into the whole identifier PLUS its parts,
  // and the whole identifier is subtokens()'s first output. It is the only term
  // that answers "does the thing I typed exist", and it is precisely the one
  // that vanishes without trace when it matches nothing.
  // A QUALIFIED name (`README.qqqzzzmissing`, `pkg::Type`, `a/b`) is one
  // token of several parts, and exists only where one file holds them all: its
  // first part alone used to stand for it, and `README.qqqzzzmissing` read as a
  // match on README.
  // Not for CJK: an unspaced run is a word or a whole sentence and nothing
  // tells which, so its bigrams are not the parts of one name — `如何计算遣散费`
  // is not missing because the repo never writes `如何` ("how").
  const single = !/\s/.test(query.trim()) && !hasCjk(query);
  const parts = single ? keywords(query, keep).map((k) => subtokens(k)[0]).filter((t): t is string => t !== undefined) : [];
  const wholeIdentifier = !single || !terms.length
    ? undefined
    : parts.length > 1
      ? { term: query.trim(), df: docs.filter((d) => parts.every((t) => d.all.has(t))).length }
      : { term: terms[0]!, df: df.get(terms[0]!) ?? 0 };

  const bridgedOnlyResults = kept.filter((r) => r.bridgedOnly).length;
  const allBridged = kept.length > 0 && bridgedOnlyResults === kept.length;
  const missingIdentifier = wholeIdentifier?.df === 0;

  const verdict: QueryVerdict = !kept.length ? "none" : missingIdentifier || allBridged ? "weak" : "match";

  const explain: QueryExplanation = {
    query,
    terms: diagnostics,
    droppedStopwords: droppedKeywords(query, keep),
    unresolvedTerms,
    ...(wholeIdentifier ? { wholeIdentifier } : {}),
    verdict,
    bridgedOnlyResults,
    resultCount: kept.length,
  };

  const note = noteFor(explain, missingIdentifier, allBridged);
  if (note) explain.note = note;
  return explain;
}

/** One actionable sentence, or nothing at all when the query genuinely matched. */
function noteFor(explain: QueryExplanation, missingIdentifier: boolean, allBridged: boolean): string | undefined {
  const { verdict, wholeIdentifier, resultCount, terms } = explain;
  if (verdict === "match") return undefined;

  if (!resultCount) {
    const missing = explain.unresolvedTerms;
    return missing.length
      ? `No file matches. ${missing.length === 1 ? "The term" : "The terms"} ${missing.join(", ")} ${missing.length === 1 ? "appears" : "appear"} nowhere in this index.`
      : "No file matches this query.";
  }

  if (missingIdentifier && wholeIdentifier) {
    // The headline case. Say the identifier is absent, then account for the
    // rows below — they matched its PARTS, which is why they look like answers.
    // And when the corpus holds a near neighbour, name it: "nullGipStep2 exists,
    // nullGipStep7 does not" is the whole answer to the question being asked.
    const parts = terms
      .filter((t) => t.term !== wholeIdentifier.term && t.df > 0)
      .map((t) => t.term)
      .join(", ");
    // A qualified name is not itself a term: its nearest neighbour is that
    // of its first missing part.
    const own = terms.find((t) => t.term === wholeIdentifier.term);
    const near = (own ? own.bridge?.to : terms.find((t) => t.df === 0 && t.bridge)?.bridge?.to) ?? [];
    const because = parts ? ` The ${resultCount} result${resultCount === 1 ? "" : "s"} below match only its parts (${parts}).` : "";
    const suggestion = near.length ? ` Closest indexed name${near.length === 1 ? "" : "s"}: ${near.join(", ")}.` : "";
    return `No file in this index defines or mentions "${wholeIdentifier.term}".${because}${suggestion} If you expected it here, check you are indexing the right branch or commit.`;
  }

  if (allBridged) {
    const bridged = terms.filter((t) => t.bridge);
    const spelled = bridged.map((t) => `"${t.term}" → ${t.bridge!.to.join(", ")}`).join("; ");
    return `Nothing matched verbatim. Every result below came from a near match: ${spelled}. Re-run with --exact to see only literal matches.`;
  }

  return undefined;
}
