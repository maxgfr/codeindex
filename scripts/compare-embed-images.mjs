// Same vectors from two builds of the embedding image?
//   node scripts/compare-embed-images.mjs <reference-image> <candidate-image>
// Embedding indexes hold vectors of the image that built them and are searched
// with those of the image that runs today, so an update of docker/embed must
// not move them: every text's two vectors have a cosine of at least 0.9999.
import { spawnSync } from "node:child_process";

const MIN_COSINE = 0.9999;
const [reference, candidate] = process.argv.slice(2);
if (!reference || !candidate) throw new Error("usage: compare-embed-images.mjs <reference-image> <candidate-image>");

const TEXTS = [
  "authentication checks the user identity",
  "a cat naps in the sun",
  "function resolveImport(fromRel: string, spec: string): Resolution",
  "export class HttpServer extends EventEmitter",
  "SELECT id, name FROM users WHERE deleted_at IS NULL",
  "parse JSON",
  "x",
  "",
  "0123456789 0x1F 3.14159",
  "snake_case_name camelCaseName PascalCaseName kebab-case-name",
  "déjà vu à l'école, où êtes-vous ?",
  "日本語のコメント",
  "emoji \u{1F600} and symbols → ≥ ∞",
  "line one\nline two\n\n\ttabbed",
  "retry the request with exponential backoff until the deadline passes",
  "deletes every expired session from the cache",
  // Longer than the model's window: truncated the same way.
  "the quick brown fox jumps over the lazy dog ".repeat(80),
];

function docker(...args) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`docker ${args.join(" ")}\n${r.stderr}`);
  return r.stdout.trim();
}

// An image compared with itself always passes: the two must differ, and the log
// says which two builds the result is about.
function identify(image) {
  if (spawnSync("docker", ["image", "inspect", image]).status !== 0) docker("pull", "-q", image);
  const id = docker("image", "inspect", image, "--format", "{{.Id}}");
  console.log(`${image}: ${id}, built ${docker("image", "inspect", image, "--format", "{{.Created}}")}`);
  return id;
}
if (identify(reference) === identify(candidate)) throw new Error("both names are the same image: nothing to compare");

// The texts in one batch, then one by one: padding is part of the input.
async function vectorsOf(image) {
  const id = docker("run", "-d", "-p", "127.0.0.1::8756", image);
  try {
    const base = `http://${docker("port", id, "8756/tcp").split("\n")[0]}`;
    for (let i = 0; ; i++) {
      const up = await fetch(`${base}/healthz`).then((r) => r.ok, () => false);
      if (up) break;
      if (i === 120) throw new Error(`${image}: /healthz never answered\n${spawnSync("docker", ["logs", id], { encoding: "utf8" }).stderr}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const embed = async (texts) => {
      const r = await fetch(`${base}/embed`, { method: "POST", body: JSON.stringify({ texts }) });
      if (!r.ok) throw new Error(`${image}: /embed answered ${r.status} ${await r.text()}`);
      const { vectors } = await r.json();
      // Nothing compared with nothing has moved: an image that answers less
      // than it was asked is not the same as the other.
      const isVector = (v) => Array.isArray(v) && v.length > 0 && v.every(Number.isFinite);
      if (!Array.isArray(vectors) || vectors.length !== texts.length || !vectors.every(isVector)) {
        throw new Error(`${image}: /embed did not answer one vector per text`);
      }
      return vectors;
    };
    const vectors = await embed(TEXTS);
    for (const text of TEXTS) vectors.push(...(await embed([text])));
    return vectors;
  } finally {
    docker("rm", "-f", id);
  }
}

const cosine = (a, b) => {
  if (a.length !== b.length) return NaN;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot / (Math.hypot(...a) * Math.hypot(...b));
};

const a = await vectorsOf(reference);
const b = await vectorsOf(candidate);
let worst = 1;
let identical = 0;
for (let i = 0; i < a.length; i++) {
  const c = cosine(a[i], b[i]);
  if (JSON.stringify(a[i]) === JSON.stringify(b[i])) identical++;
  if (!(c >= MIN_COSINE)) console.log(`MOVED ${c} (${i < TEXTS.length ? "batch" : "alone"}) ${JSON.stringify(TEXTS[i % TEXTS.length].slice(0, 60))}`);
  // NaN stays the lowest: nothing compares below it, and nothing makes up for it.
  if (Number.isNaN(c) || c < worst) worst = c;
}
console.log(`${process.arch}: ${a.length} vectors, ${identical} identical, lowest cosine ${worst}`);
if (a.length !== b.length || !(worst >= MIN_COSINE)) process.exit(1);
