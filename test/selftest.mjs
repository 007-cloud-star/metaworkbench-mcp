// Self-test for the Meta Workbench MCP server.
//
// Drives server.mjs over stdio with real JSON-RPC (initialize → tools/list →
// tools/call for all six tools, plus resources/list + resources/read for the
// MCP Apps UI resource), and cross-checks the numbers against an independent
// numpy/scipy implementation (test/py_check.py). SVG outputs are validated as
// well-formed XML rooted at <svg> (test/validate_svg.py).
//
// Run: npm test   (or: node test/selftest.mjs)

import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let failures = 0, checks = 0;
function ok(cond, label, extra) {
  checks++;
  if (cond) console.log("PASS  " + label);
  else { failures++; console.log("FAIL  " + label + (extra ? "  — " + extra : "")); }
}
function close(a, b, tol, label) {
  const rel = Math.abs(a - b) / Math.max(1e-12, Math.abs(b));
  ok(isFinite(a) && rel <= tol, label, "got " + a + ", expected " + b + " (rel err " + rel.toExponential(2) + ")");
}

// ------------------------------------------------------------ reference data
const ref = JSON.parse(execFileSync("python3", [join(HERE, "py_check.py")], { encoding: "utf8" }));

// ------------------------------------------------------------ stdio JSON-RPC
const child = spawn("node", [join(ROOT, "server.mjs")], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const waiters = new Map();
child.stderr.on("data", (d) => process.stderr.write("[server] " + d));
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); }
  }
});
let nextId = 0;
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    waiters.set(id, (msg) => msg.error ? reject(new Error(method + ": " + JSON.stringify(msg.error))) : resolve(msg.result));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (waiters.has(id)) { waiters.delete(id); reject(new Error(method + ": timeout")); } }, 15000);
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

// ------------------------------------------------------------ session
const init = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  clientInfo: { name: "metaworkbench-selftest", version: "0.1.0" }
});
ok(init && init.serverInfo && init.serverInfo.name === "metaworkbench", "initialize returns serverInfo metaworkbench");
ok(!!(init.capabilities && init.capabilities.extensions && init.capabilities.extensions["io.modelcontextprotocol/ui"]),
   "server declares the io.modelcontextprotocol/ui extension capability");
notify("notifications/initialized");

const tools = (await rpc("tools/list", {})).tools;
const names = tools.map((t) => t.name).sort();
ok(JSON.stringify(names) === JSON.stringify(["forest_plot", "funnel_plot", "grade_sof_table", "prisma_diagram", "rob_traffic_light", "sample_size"]),
   "tools/list exposes exactly the 6 workbench tools", names.join(","));
const forestTool = tools.find((t) => t.name === "forest_plot");
const toolMetaUri = forestTool && forestTool._meta && ((forestTool._meta.ui && forestTool._meta.ui.resourceUri) || forestTool._meta["ui/resourceUri"]);
ok(toolMetaUri === "ui://metaworkbench/forest-plot", "forest_plot tool carries the MCP Apps UI resourceUri in _meta", String(toolMetaUri));

const resources = (await rpc("resources/list", {})).resources || [];
const uiRes = resources.find((r) => r.uri === "ui://metaworkbench/forest-plot");
ok(!!uiRes, "resources/list includes ui://metaworkbench/forest-plot");
ok(uiRes && uiRes.mimeType === "text/html;profile=mcp-app", "UI resource MIME type is text/html;profile=mcp-app", uiRes && uiRes.mimeType);
const read = await rpc("resources/read", { uri: "ui://metaworkbench/forest-plot" });
const html = read && read.contents && read.contents[0] && read.contents[0].text || "";
ok(html.includes("ui/initialize") && html.includes("ui/notifications/tool-result"),
   "UI resource HTML implements the MCP Apps bridge (ui/initialize + tool-result handler)");
ok(read.contents[0].mimeType === "text/html;profile=mcp-app", "resources/read returns the app MIME type");

async function call(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.isError) throw new Error(name + " returned isError: " + (r.content && r.content[0] && r.content[0].text));
  return r;
}
const svgDir = mkdtempSync(join(tmpdir(), "mwb-svg-"));
function saveSvg(tag, svg) {
  const p = join(svgDir, tag + ".svg");
  writeFileSync(p, svg);
  return p;
}
const svgFiles = [];

// ------------------------------------------------------------ sample_size
{
  const r = await call("sample_size", { design: "means", diff: 5, sd1: 10, sd2: 10 });
  const s = r.structuredContent, e = ref.means_case;
  ok(s.group1 === e.n1 && s.group2 === e.n2 && s.totalAnalysable === e.total,
     "sample_size means case: 63 + 63 = 126 (textbook case, matches scipy)", JSON.stringify(s));
  close(s.unroundedGroup1, e.raw1, 1e-9, "sample_size means unrounded n matches scipy");

  const r2 = await call("sample_size", { design: "proportions", p1: 0.2, p2: 0.1, attrition: 10 });
  const s2 = r2.structuredContent, e2 = ref.props_case;
  ok(s2.group1 === e2.n1 && s2.recruitmentTarget === e2.adjTotal,
     "sample_size proportions case: 199/group, 444 total after 10% attrition", JSON.stringify(s2));

  const r3 = await call("sample_size", { design: "noninferiority", endpoint: "proportions", direction: "lower", p1: 0.12, p2: 0.10, margin: 0.05 });
  const s3 = r3.structuredContent, e3 = ref.ni_binary_case;
  ok(s3.group1 === e3.n1 && s3.totalAnalysable === e3.total,
     "sample_size non-inferiority binary case: 1706/group (matches scipy)", JSON.stringify(s3));

  const bad = await rpc("tools/call", { name: "sample_size", arguments: { design: "means", diff: -1, sd1: 10, sd2: 10 } });
  ok(bad.isError === true, "sample_size rejects a negative difference with isError");
}

// ------------------------------------------------------------ forest_plot
const TOY = [
  { name: "Toy A 2020", effect: 0.70, ciLower: 0.50, ciUpper: 0.98 },
  { name: "Toy B 2021", effect: 0.85, ciLower: 0.60, ciUpper: 1.20 },
  { name: "Toy C 2022", effect: 0.60, ciLower: 0.35, ciUpper: 1.03 },
  { name: "Toy D 2023", effect: 1.10, ciLower: 0.75, ciUpper: 1.61 }
];
{
  const r = await call("forest_plot", { studies: TOY, measure: "OR" });
  const s = r.structuredContent, e = ref.toy_pool;
  close(s.fixedEffect.estimate, e.fixed.est, 1e-9, "forest toy fixed-effect estimate matches scipy DL implementation");
  close(s.fixedEffect.ciLower, e.fixed.lo, 1e-9, "forest toy fixed-effect CI lower matches");
  close(s.randomEffectsDL.estimate, e.random.est, 1e-9, "forest toy random-effects (DL) estimate matches");
  close(s.randomEffectsDL.ciUpper, e.random.hi, 1e-9, "forest toy random-effects CI upper matches");
  close(s.heterogeneity.Q, e.Q, 1e-9, "forest toy Q matches");
  close(s.heterogeneity.iSquaredPct, e.I2, 1e-9, "forest toy I² matches");
  close(s.heterogeneity.tauSquared, e.tau2, 1e-9, "forest toy τ² matches");
  close(s.heterogeneity.pValue, e.pQ, 1e-6, "forest toy Q p-value matches scipy chi-square sf");
  ok(typeof s.svg === "string" && s.svg.length > 1500 && s.svg.startsWith("<svg"), "forest SVG present in structuredContent (" + (s.svg || "").length + " chars)");
  svgFiles.push(saveSvg("forest-toy", s.svg));
  const txt = r.content[0].text;
  ok(txt.includes("DerSimonian") && txt.includes(s.svg), "forest text content carries the summary + the same SVG");

  // Demo dataset from the web tool — second, larger cross-check.
  const DEMO = [
    { name: "Alvarez 2019", effect: 0.55, ciLower: 0.38, ciUpper: 0.80 },
    { name: "Chen 2020", effect: 0.92, ciLower: 0.68, ciUpper: 1.24 },
    { name: "Okafor 2021", effect: 0.64, ciLower: 0.41, ciUpper: 0.99 },
    { name: "Novak 2018", effect: 1.08, ciLower: 0.79, ciUpper: 1.48 },
    { name: "Singh 2022", effect: 0.78, ciLower: 0.60, ciUpper: 1.01 },
    { name: "Meyer 2023", effect: 0.83, ciLower: 0.66, ciUpper: 1.04 }
  ];
  const rd = await call("forest_plot", { studies: DEMO, measure: "OR" });
  const sd = rd.structuredContent, ed = ref.demo_pool;
  close(sd.randomEffectsDL.estimate, ed.random.est, 1e-9, "forest demo-dataset DL estimate matches scipy");
  close(sd.heterogeneity.iSquaredPct, ed.I2, 1e-9, "forest demo-dataset I² matches scipy");
  svgFiles.push(saveSvg("forest-demo", sd.svg));
}

// ------------------------------------------------------------ rob_traffic_light
{
  const r = await call("rob_traffic_light", {
    studies: [
      { name: "Clean 2020", n: 240, domains: ["Low", "Low", "Low", "Low", "Low"] },
      { name: "Mixed 2021", n: 180, domains: ["Low", "Some", "Low", "Some", "Low"] },
      { name: "Risky 2022", n: 95, domains: ["Low", "High", "Some", "Low", "Low"] },
      { name: "Override 2023", domains: ["Some", "Low", "Low", "Low", "Low"], overall: "Low" }
    ],
    weighted: true
  });
  const s = r.structuredContent;
  ok(s.studies[0].overall === "L", "RoB: all-Low study → overall Low");
  ok(s.studies[1].overall === "S" && s.studies[1].raiseNote === true, "RoB: two Some-concerns domains → overall Some + † flag");
  ok(s.studies[2].overall === "H", "RoB: any High domain → overall High");
  ok(s.studies[3].overall === "L" && s.studies[3].override === "L", "RoB: manual overall override honoured");
  ok(s.weighted === true, "RoB: weighted summary engaged when N present");
  ok(s.trafficLightSvg.length > 1500 && s.summaryPlotSvg.length > 1500, "RoB: both SVGs present");
  svgFiles.push(saveSvg("rob-traffic", s.trafficLightSvg));
  svgFiles.push(saveSvg("rob-summary", s.summaryPlotSvg));
}

// ------------------------------------------------------------ prisma_diagram
{
  const r = await call("prisma_diagram", {
    databases: 1450, registers: 50, duplicatesRemoved: 300, automationRemoved: 0,
    otherRemoved: 25, screenExcluded: 1050, notRetrieved: 15, fullTextExcluded: 84,
    exclusionReasons: ["Wrong population (n = 31)", "No usable outcome data (n = 53)"],
    studiesIncluded: 26, reportsIncluded: 27
  });
  const s = r.structuredContent;
  ok(s.identified === 1500 && s.removedBeforeScreening === 325 && s.screened === 1175 &&
     s.sought === 125 && s.assessed === 110,
     "PRISMA derived counts: 1500 → 1175 → 125 → 110", JSON.stringify(s));
  ok(s.svg.length > 1500 && s.svg.includes("Reports assessed for eligibility"), "PRISMA SVG present with phase boxes");
  svgFiles.push(saveSvg("prisma", s.svg));
}

// ------------------------------------------------------------ funnel_plot
const FUNNEL_SYM = [
  ["Sym A 2015", -0.24, 0.10], ["Sym B 2016", -0.36, 0.14], ["Sym C 2017", -0.27, 0.18],
  ["Sym D 2018", -0.33, 0.22], ["Sym E 2019", -0.29, 0.26], ["Sym F 2020", -0.31, 0.30],
  ["Sym G 2021", -0.26, 0.34], ["Sym H 2022", -0.35, 0.38], ["Sym I 2023", -0.28, 0.42],
  ["Sym J 2024", -0.32, 0.46]
].map(([label, effect, se]) => ({ label, effect, se }));
const FUNNEL_ASYM = [
  ["Asym A 2015", -0.11, 0.08], ["Asym B 2016", -0.035, 0.12], ["Asym C 2017", -0.035, 0.16],
  ["Asym D 2018", 0.105, 0.21], ["Asym E 2019", 0.202, 0.26], ["Asym F 2020", 0.274, 0.32],
  ["Asym G 2021", 0.378, 0.38], ["Asym H 2022", 0.463, 0.45], ["Asym I 2023", 0.584, 0.52],
  ["Asym J 2024", 0.698, 0.60]
].map(([label, effect, se]) => ({ label, effect, se }));
{
  // Symmetric set: no asymmetry signal, numbers cross-checked against scipy.
  const r = await call("funnel_plot", { studies: FUNNEL_SYM });
  const s = r.structuredContent, e = ref.funnel_sym;
  close(s.pooledEffect.estimate, e.pooled.est, 1e-9, "funnel symmetric: fixed-effect pooled estimate matches scipy");
  close(s.pooledEffect.se, e.pooled.se, 1e-9, "funnel symmetric: pooled SE matches scipy");
  close(s.pooledEffect.ciLower, e.pooled.lo, 1e-9, "funnel symmetric: pooled CI lower matches");
  close(s.egger.intercept, e.egger.intercept, 1e-9, "funnel symmetric: Egger intercept matches scipy linregress");
  close(s.egger.seIntercept, e.egger.seIntercept, 1e-9, "funnel symmetric: Egger intercept SE matches");
  close(s.egger.slope, e.egger.slope, 1e-9, "funnel symmetric: Egger slope matches");
  close(s.egger.t, e.egger.t, 1e-9, "funnel symmetric: Egger t matches");
  close(s.egger.pValue, e.egger.p, 1e-6, "funnel symmetric: Egger p matches scipy t sf");
  ok(s.egger.pValue > 0.1, "funnel symmetric: Egger p is large (no asymmetry signal)", "p=" + s.egger.pValue);
  close(s.begg.tau, e.begg.tau, 1e-9, "funnel symmetric: Begg τ matches the Python reference");
  close(s.begg.pValue, e.begg.p, 1e-6, "funnel symmetric: Begg p matches the Python reference");
  ok(typeof s.svg === "string" && s.svg.length > 1500 && s.svg.startsWith("<svg"), "funnel SVG present in structuredContent (" + (s.svg || "").length + " chars)");
  svgFiles.push(saveSvg("funnel-sym", s.svg));
  const txt = r.content[0].text;
  ok(txt.includes("Egger") && txt.includes("no statistically significant") && txt.includes(s.svg),
     "funnel symmetric: text carries the summary, the no-asymmetry reading + the same SVG");

  // Clearly asymmetric set (effect grows with SE): Egger must fire.
  const ra = await call("funnel_plot", { studies: FUNNEL_ASYM });
  const sa = ra.structuredContent, ea = ref.funnel_asym;
  close(sa.egger.intercept, ea.egger.intercept, 1e-9, "funnel asymmetric: Egger intercept matches scipy linregress");
  close(sa.egger.pValue, ea.egger.p, 1e-6, "funnel asymmetric: Egger p matches scipy t sf");
  close(sa.begg.tau, ea.begg.tau, 1e-9, "funnel asymmetric: Begg τ matches the Python reference");
  close(sa.begg.pValue, ea.begg.p, 1e-6, "funnel asymmetric: Begg p matches the Python reference");
  ok(sa.egger.pValue < 0.001, "funnel asymmetric: Egger p is small (asymmetry detected)", "p=" + sa.egger.pValue);
  ok(ra.content[0].text.includes("indicates funnel-plot asymmetry"), "funnel asymmetric: text flags the asymmetry");
  svgFiles.push(saveSvg("funnel-asym", sa.svg));

  // Pooled override centres the plot but leaves the tests untouched.
  const ro = await call("funnel_plot", { studies: FUNNEL_SYM, pooledEffect: 0 });
  const so = ro.structuredContent;
  ok(so.pooledEffect.estimate === 0 && so.pooledEffect.source === "override",
     "funnel override: pooled effect is the caller's value, source flagged");
  close(so.egger.intercept, e.egger.intercept, 1e-9, "funnel override: Egger intercept unchanged");

  // k = 5: allowed, but the underpowered warning must appear.
  const r5 = await call("funnel_plot", { studies: FUNNEL_SYM.slice(0, 5) });
  ok(r5.content[0].text.includes("underpowered"), "funnel k=5: text warns the tests are underpowered below 10 studies");

  // Validation errors.
  const few = await rpc("tools/call", { name: "funnel_plot", arguments: { studies: FUNNEL_SYM.slice(0, 2) } });
  ok(few.isError === true, "funnel rejects fewer than 3 studies with isError");
  const zeroSe = await rpc("tools/call", { name: "funnel_plot", arguments: { studies: FUNNEL_SYM.map((s, i) => i === 0 ? { ...s, se: 0 } : s) } });
  ok(zeroSe.isError === true, "funnel rejects se = 0 with isError");
  const negSe = await rpc("tools/call", { name: "funnel_plot", arguments: { studies: FUNNEL_SYM.map((s, i) => i === 3 ? { ...s, se: -0.22 } : s) } });
  ok(negSe.isError === true, "funnel rejects a negative se with isError");
}

// ------------------------------------------------------------ grade_sof_table
// Hand-computed expectations (GRADE Handbook formulas):
//   RR 0.75 (0.60–0.90), baseline 100 → risk 75 (60–90), "25 fewer (40 fewer to 10 fewer)"
//   OR 0.50 (0.35–0.72), baseline 200 → p1 = OR·p0/(1−p0+OR·p0): risk 111.1 (80.5–152.5),
//      "89 fewer (120 fewer to 47 fewer)"
//   HR 1.40 (1.10–1.78), baseline 150 → treated as RR: risk 210 (165–267), "60 more (15 more to 117 more)"
const GRADE_ROWS = [
  { outcome: "Death (all cause)", timeFrame: "12 months", participants: 2450, studies: 6,
    relativeEffect: { type: "RR", value: 0.75, ciLow: 0.60, ciHigh: 0.90 }, baselineRiskPer1000: 100,
    certainty: "moderate", downgradeReasons: ["risk of bias"] },
  { outcome: "Symptomatic intracranial haemorrhage", participants: 1830, studies: 5,
    relativeEffect: { type: "OR", value: 0.50, ciLow: 0.35, ciHigh: 0.72 }, baselineRiskPer1000: 200,
    certainty: "high", downgradeReasons: [] },
  { outcome: "Recurrent stroke", timeFrame: "24 months", participants: 3120, studies: 4,
    relativeEffect: { type: "HR", value: 1.40, ciLow: 1.10, ciHigh: 1.78 }, baselineRiskPer1000: 150,
    certainty: "low", downgradeReasons: ["risk of bias", "imprecision"] },
  { outcome: "NIHSS score at 90 days", participants: 960, studies: 8,
    relativeEffect: { type: "MD", value: -2.98, ciLow: -3.55, ciHigh: -2.41 },
    certainty: "very low", downgradeReasons: ["inconsistency", "imprecision", "publication bias"] }
];
{
  const r = await call("grade_sof_table", {
    outcomes: GRADE_ROWS,
    title: "Intervention compared with usual care for acute ischaemic stroke",
    comparison: "Intervention: early statin — Comparison: usual care"
  });
  const s = r.structuredContent, e = ref.grade_abs;
  const [rr, or, hr, md] = s.outcomes;

  close(rr.absolute.riskPer1000, e[0].risk, 1e-9, "GRADE RR row: absolute risk per 1,000 matches the Python reference");
  close(rr.absolute.differencePer1000, e[0].diff, 1e-9, "GRADE RR row: difference per 1,000 matches");
  close(rr.absolute.differenceCiLowPer1000, e[0].diffLo, 1e-9, "GRADE RR row: difference CI lower matches");
  ok(rr.whatHappens === "25 fewer per 1,000 (from 40 fewer to 10 fewer)",
     "GRADE RR row: hand-computed 'what happens' line", rr.whatHappens);

  close(or.absolute.riskPer1000, e[1].risk, 1e-9, "GRADE OR row: baseline-risk conversion matches the Python reference");
  close(or.absolute.riskCiHighPer1000, e[1].hi, 1e-9, "GRADE OR row: converted CI upper matches");
  close(or.absolute.differencePer1000, e[1].diff, 1e-9, "GRADE OR row: difference per 1,000 matches");
  ok(or.whatHappens === "89 fewer per 1,000 (from 120 fewer to 47 fewer)",
     "GRADE OR row: hand-computed 'what happens' line", or.whatHappens);

  close(hr.absolute.riskPer1000, e[2].risk, 1e-9, "GRADE HR row: HR-as-RR absolute risk matches the Python reference");
  ok(hr.whatHappens === "60 more per 1,000 (from 15 more to 117 more)",
     "GRADE HR row: hand-computed 'what happens' line", hr.whatHappens);
  ok(s.usesHRApproximation === true, "GRADE: HR approximation flagged in structured output");

  ok(md.absolute === null && md.baselineRiskPer1000 === null,
     "GRADE MD row: no per-1,000 absolute effect");
  ok(md.whatHappens.includes("2.98 lower"), "GRADE MD row: 'what happens' uses the mean difference", md.whatHappens);

  // Certainty symbols for all four levels.
  ok(rr.certaintySymbols === "⊕⊕⊕◯" && or.certaintySymbols === "⊕⊕⊕⊕" &&
     hr.certaintySymbols === "⊕⊕◯◯" && md.certaintySymbols === "⊕◯◯◯",
     "GRADE: certainty symbols render for all four levels");
  ok(s.certaintyDistribution.high === 1 && s.certaintyDistribution.moderate === 1 &&
     s.certaintyDistribution.low === 1 && s.certaintyDistribution.veryLow === 1,
     "GRADE: certainty distribution counts one of each level", JSON.stringify(s.certaintyDistribution));

  // Footnotes: distinct reasons lettered once, in first-appearance order.
  ok(JSON.stringify(rr.footnoteLetters) === JSON.stringify(["a"]) &&
     JSON.stringify(hr.footnoteLetters) === JSON.stringify(["a", "b"]) &&
     JSON.stringify(md.footnoteLetters) === JSON.stringify(["c", "b", "d"]),
     "GRADE: footnote letters assigned per row", JSON.stringify(s.outcomes.map((o) => o.footnoteLetters)));
  ok(s.footnotes.length === 6 &&
     s.footnotes[0].text === "Downgraded for risk of bias." &&
     s.footnotes[4].text.includes("Hazard ratio treated as a risk ratio") &&
     s.footnotes[5].text.includes("assumed risk in the comparison group"),
     "GRADE: footnote list = 4 reasons + HR note + assumed-risk note", JSON.stringify(s.footnotes.map((f) => f.letter)));

  const html = s.html;
  ok(typeof html === "string" && html.includes("<table") && html.includes("#0b5394"),
     "GRADE: HTML table present with workbench header styling");
  ok(html.includes("⊕⊕⊕⊕") && html.includes("⊕⊕⊕◯") && html.includes("⊕⊕◯◯") && html.includes("⊕◯◯◯"),
     "GRADE: HTML carries all four certainty symbol sets");
  ok(html.includes("25 fewer per 1,000 (from 40 fewer to 10 fewer)") &&
     html.includes("111 per 1,000") && html.includes("MD 2.98 lower (3.55 lower to 2.41 lower)"),
     "GRADE: HTML carries the absolute effects and the MD text");
  ok(html.includes("a. Downgraded for risk of bias.") && html.includes("<sup>a</sup>") &&
     html.includes("Intervention compared with usual care"),
     "GRADE: HTML carries footnotes, certainty superscripts and the title");
  const txt = r.content[0].text;
  ok(txt.includes("GRADE Summary of Findings (4 outcomes)") && txt.includes("Certainty: 1 high, 1 moderate, 1 low, 1 very low") && txt.includes(html),
     "GRADE: text content carries the summary + the same HTML");

  // Validation errors.
  const empty = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [] } });
  ok(empty.isError === true, "GRADE rejects an empty outcomes array with isError");
  const noBase = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [GRADE_ROWS[0]].map((o) => { const c = { ...o }; delete c.baselineRiskPer1000; return c; }) } });
  ok(noBase.isError === true, "GRADE rejects an RR row without baselineRiskPer1000");
  const baseRange = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [{ ...GRADE_ROWS[0], baselineRiskPer1000: 1200 }] } });
  ok(baseRange.isError === true, "GRADE rejects baselineRiskPer1000 above 1000");
  const badCi = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [{ ...GRADE_ROWS[0], relativeEffect: { type: "RR", value: 0.75, ciLow: 0.95, ciHigh: 0.60 } }] } });
  ok(badCi.isError === true, "GRADE rejects ciLow greater than ciHigh");
  const badCert = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [{ ...GRADE_ROWS[0], certainty: "critical" }] } });
  ok(badCert.isError === true, "GRADE rejects an invalid certainty value");
  const negN = await rpc("tools/call", { name: "grade_sof_table", arguments: { outcomes: [{ ...GRADE_ROWS[0], participants: -5 }] } });
  ok(negN.isError === true, "GRADE rejects negative participants");
}

// ------------------------------------------------------------ SVG validity
{
  const out = JSON.parse(execFileSync("python3", [join(HERE, "validate_svg.py"), ...svgFiles], { encoding: "utf8" }));
  for (const f of svgFiles) ok(out[f] === true, "valid well-formed SVG: " + f.split("/").pop());
}

child.kill();
console.log("\n" + (checks - failures) + "/" + checks + " checks passed" + (failures ? " — " + failures + " FAILED" : ""));
process.exit(failures ? 1 : 0);
