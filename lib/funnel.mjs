// Funnel-plot statistics + SVG rendering. Studies arrive already on the
// analysis scale ({label, effect, se}) — e.g. log odds ratios — so no
// measure conversion happens here (unlike forest.mjs, which recovers SEs
// from reported CIs).
//
// Statistics:
//   pooled     — fixed-effect inverse-variance estimate (or a caller-supplied
//                override, e.g. a random-effects estimate, used only to centre
//                the plot and the pseudo confidence limits)
//   Egger      — OLS regression of the standard normal deviate (effect/se)
//                on precision (1/se); the intercept is tested against 0 with
//                a t distribution on k−2 df
//   Begg       — Kendall's tau (tau-b) between effect and variance, with the
//                tie-corrected null variance and a continuity correction
//
// The t-distribution tail uses the regularised incomplete beta function
// (continued fraction, Numerical Recipes betacf/betai); the normal tail
// reuses gammaQ via forest.mjs, as elsewhere in this codebase.

import { Z975, normTwoSidedP, fmt, fmtP, esc } from "./forest.mjs";

function gammln(xx) {
  var cof = [76.18009172947146, -86.50532032941677, 24.01409824083091,
             -1.231739572450155, 0.001208650973866179, -0.000005395239384953];
  var x = xx, y = xx, tmp = x + 5.5, ser = 1.000000000190015, j;
  tmp -= (x + 0.5) * Math.log(tmp);
  for (j = 0; j < 6; j++) { ser += cof[j] / ++y; }
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
function betacf(a, b, x) {
  var MAXIT = 200, EPS = 3e-14, FPMIN = 1e-300;
  var qab = a + b, qap = a + 1, qam = a - 1;
  var c = 1, d = 1 - qab * x / qap, h, m;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d; h = d;
  for (m = 1; m <= MAXIT; m++) {
    var m2 = 2 * m, aa, del;
    aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function betai(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  var bt = Math.exp(gammln(a + b) - gammln(a) - gammln(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
}
// Two-sided p-value for a Student t statistic.
export function tTwoSidedP(t, df) {
  if (!isFinite(t) || !(df > 0)) return NaN;
  return betai(df / 2, 0.5, df / (df + t * t));
}

// Egger's regression test. pts: [{effect, se}].
function eggerTest(pts) {
  var k = pts.length, i;
  var xs = pts.map(function (p) { return 1 / p.se; });
  var ys = pts.map(function (p) { return p.effect / p.se; });
  var mx = 0, my = 0;
  for (i = 0; i < k; i++) { mx += xs[i]; my += ys[i]; }
  mx /= k; my /= k;
  var Sxx = 0, Sxy = 0;
  for (i = 0; i < k; i++) { Sxx += (xs[i] - mx) * (xs[i] - mx); Sxy += (xs[i] - mx) * (ys[i] - my); }
  var out = { intercept: NaN, seIntercept: NaN, slope: NaN, seSlope: NaN, t: NaN, df: k - 2, p: NaN };
  if (!(Sxx > 0) || k < 3) return out; // all SEs identical → regression undefined
  var slope = Sxy / Sxx, intercept = my - slope * mx;
  var sse = 0;
  for (i = 0; i < k; i++) { var r = ys[i] - (intercept + slope * xs[i]); sse += r * r; }
  var s2 = sse / (k - 2);
  out.slope = slope;
  out.intercept = intercept;
  out.seSlope = Math.sqrt(s2 / Sxx);
  out.seIntercept = Math.sqrt(s2 * (1 / k + mx * mx / Sxx));
  out.t = intercept / out.seIntercept;
  out.p = tTwoSidedP(out.t, k - 2);
  return out;
}

function tieGroupSizes(values) {
  var counts = {}, out = [];
  values.forEach(function (v) { var key = String(v); counts[key] = (counts[key] || 0) + 1; });
  Object.keys(counts).forEach(function (key) { if (counts[key] > 1) out.push(counts[key]); });
  return out;
}
function tieSum(groups, f) {
  var s = 0;
  groups.forEach(function (t) { s += f(t); });
  return s;
}

// Begg's rank-correlation test: Kendall's tau-b between effect and variance.
function beggTest(pts) {
  var n = pts.length, i, j, S = 0;
  for (i = 0; i < n; i++) {
    for (j = i + 1; j < n; j++) {
      S += Math.sign((pts[i].effect - pts[j].effect) * (pts[i].v - pts[j].v));
    }
  }
  var tE = tieGroupSizes(pts.map(function (p) { return p.effect; }));
  var tV = tieGroupSizes(pts.map(function (p) { return p.v; }));
  var n0 = n * (n - 1) / 2;
  var tx = tieSum(tE, function (t) { return t * (t - 1) / 2; });
  var ty = tieSum(tV, function (t) { return t * (t - 1) / 2; });
  var den = Math.sqrt((n0 - tx) * (n0 - ty));
  var tau = den > 0 ? S / den : NaN;
  var varS = (n * (n - 1) * (2 * n + 5)
    - tieSum(tE, function (t) { return t * (t - 1) * (2 * t + 5); })
    - tieSum(tV, function (t) { return t * (t - 1) * (2 * t + 5); })) / 18
    + (tieSum(tE, function (t) { return t * (t - 1) * (t - 2); }) * tieSum(tV, function (t) { return t * (t - 1) * (t - 2); })) / (9 * n * (n - 1) * (n - 2))
    + (tieSum(tE, function (t) { return t * (t - 1); }) * tieSum(tV, function (t) { return t * (t - 1); })) / (2 * n * (n - 1));
  var z = NaN;
  if (varS > 0) z = S === 0 ? 0 : Math.sign(S) * (Math.abs(S) - 1) / Math.sqrt(varS);
  return { tau: tau, S: S, z: z, p: normTwoSidedP(z) };
}

// studies: [{label, effect, se}] on the analysis scale.
// pooledOverride: optional number; centres the plot (Egger/Begg unaffected).
export function analyseFunnel(studies, pooledOverride) {
  var pts = studies.map(function (s) {
    return { label: s.label, effect: s.effect, se: s.se, v: s.se * s.se, w: 1 / (s.se * s.se) };
  });
  var k = pts.length, i, sw = 0, swt = 0;
  for (i = 0; i < k; i++) { sw += pts[i].w; swt += pts[i].w * pts[i].effect; }
  var estF = swt / sw, seF = Math.sqrt(1 / sw);
  var pooled;
  if (pooledOverride != null && isFinite(pooledOverride)) {
    pooled = { est: pooledOverride, se: NaN, lo: NaN, hi: NaN, z: NaN, p: NaN, source: "override" };
  } else {
    var z = estF / seF;
    pooled = { est: estF, se: seF, lo: estF - Z975 * seF, hi: estF + Z975 * seF,
               z: z, p: normTwoSidedP(z), source: "fixed" };
  }
  return { studies: pts, k: k, pooled: pooled, egger: eggerTest(pts), begg: beggTest(pts) };
}

export function funnelInterpretation(R) {
  var parts = [];
  if (!isFinite(R.egger.p)) {
    parts.push("Egger's test could not be estimated (all studies share the same standard error, so the regression on precision is undefined).");
  } else if (R.egger.p < 0.05) {
    parts.push("Egger's test indicates funnel-plot asymmetry (intercept = " + fmt(R.egger.intercept, 2) + ", p = " + fmtP(R.egger.p) + "): small-study effects are present. Publication bias is one possible cause — heterogeneity and lower methodological quality in small studies are others — so investigate before concluding.");
  } else {
    parts.push("Egger's test shows no statistically significant funnel-plot asymmetry (intercept = " + fmt(R.egger.intercept, 2) + ", p = " + fmtP(R.egger.p) + ").");
  }
  if (R.k < 10) {
    parts.push("Caution: k = " + R.k + " is below 10 studies — funnel-plot asymmetry tests are underpowered and the plot itself is hard to read with so few studies, so treat this result as weak evidence either way.");
  }
  return parts.join(" ");
}

// Plain-text summary (mirrors forestSummaryText's shape).
export function funnelSummaryText(R) {
  var lines = [];
  lines.push("Funnel plot & small-study effects (k = " + R.k + ", effects on the analysis scale)");
  if (R.pooled.source === "override") {
    lines.push("Pooled effect (supplied by caller): " + fmt(R.pooled.est, 3) + " — the plot and its pseudo 95% confidence limits are centred on this value.");
  } else {
    lines.push("Pooled effect (fixed-effect, inverse variance): " + fmt(R.pooled.est, 3) + " [95% CI " + fmt(R.pooled.lo, 3) + " to " + fmt(R.pooled.hi, 3) + "], z = " + fmt(R.pooled.z, 2) + ", p = " + fmtP(R.pooled.p));
  }
  lines.push("Egger's regression test: intercept = " + fmt(R.egger.intercept, 3) + " (SE " + fmt(R.egger.seIntercept, 3) + "), t = " + fmt(R.egger.t, 2) + " (df = " + R.egger.df + "), p = " + fmtP(R.egger.p));
  lines.push("Begg's rank correlation: Kendall's τ = " + fmt(R.begg.tau, 3) + ", z = " + fmt(R.begg.z, 2) + ", p = " + fmtP(R.begg.p));
  lines.push("Interpretation: " + funnelInterpretation(R));
  return lines.join("\n");
}

// JSON-friendly copy of the analysis (raw numbers, as in forestStructured).
export function funnelStructured(R) {
  return {
    k: R.k,
    pooledEffect: {
      estimate: R.pooled.est, se: R.pooled.se, ciLower: R.pooled.lo, ciUpper: R.pooled.hi,
      z: R.pooled.z, pValue: R.pooled.p, source: R.pooled.source
    },
    egger: {
      intercept: R.egger.intercept, seIntercept: R.egger.seIntercept, slope: R.egger.slope,
      t: R.egger.t, df: R.egger.df, pValue: R.egger.p
    },
    begg: { tau: R.begg.tau, z: R.begg.z, pValue: R.begg.p },
    studies: R.studies.map(function (s) { return { label: s.label, effect: s.effect, se: s.se }; })
  };
}

function niceTicks(lo, hi) {
  var range = hi - lo, rough = range / 5, mag = Math.pow(10, Math.floor(Math.log10(rough)));
  var norm = rough / mag, step;
  if (norm < 1.5) step = mag; else if (norm < 3.5) step = 2 * mag; else if (norm < 7.5) step = 5 * mag; else step = 10 * mag;
  var ticks = [], t = Math.ceil(lo / step) * step;
  for (; t <= hi + 1e-12; t += step) ticks.push(parseFloat(t.toPrecision(10)));
  return ticks;
}
function tickLabel(v) { return String(parseFloat(v.toPrecision(6))); }

// Render the funnel plot SVG. Effect on the x-axis, standard error on an
// inverted y-axis (0 at the top), pseudo 95% confidence limits as diagonal
// lines at pooled ± 1.96·se. Returns { svg, height, result }.
export function renderFunnelSvg(studies, pooledOverride) {
  var R = analyseFunnel(studies, pooledOverride);
  var centre = R.pooled.est;
  var seMax = 0, devMax = 0, i;
  R.studies.forEach(function (s) {
    seMax = Math.max(seMax, s.se);
    devMax = Math.max(devMax, Math.abs(s.effect - centre));
  });
  seMax *= 1.08;
  var half = Math.max(Z975 * seMax, devMax) * 1.12 || 0.5;
  var aLo = centre - half, aHi = centre + half;

  var W = 760, plotX0 = 64, plotX1 = 736, plotY0 = 44, plotY1 = 444;
  var H = plotY1 + 50;
  function X(e) { return plotX0 + (e - aLo) / (aHi - aLo) * (plotX1 - plotX0); }
  function Y(se) { return plotY0 + se / seMax * (plotY1 - plotY0); }
  var xCentre = X(centre);

  var xTicks = niceTicks(aLo, aHi);
  var yTicks = niceTicks(0, seMax);

  var s = '<svg id="funnelSvg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + " " + H + '">';
  s += '<rect x="0" y="0" width="' + W + '" height="' + H + '" fill="#ffffff"/>';
  s += '<text x="0" y="26" font-size="14" font-weight="bold" fill="#111">Funnel plot</text>';
  s += '<text x="' + W + '" y="26" text-anchor="end" font-size="12.5" fill="#555">k = ' + R.k + " studies</text>";
  s += '<line x1="0" y1="36" x2="' + W + '" y2="36" stroke="#333" stroke-width="1.2"/>';

  // horizontal gridlines + SE tick labels
  yTicks.forEach(function (t) {
    var y = Y(t);
    s += '<line x1="' + plotX0 + '" y1="' + y + '" x2="' + plotX1 + '" y2="' + y + '" stroke="#eee" stroke-width="1"/>';
    s += '<text x="' + (plotX0 - 8) + '" y="' + (y + 4) + '" text-anchor="end" font-size="12.5" fill="#333">' + tickLabel(t) + "</text>";
  });
  // vertical gridlines at x ticks
  xTicks.forEach(function (t) {
    var x = X(t);
    s += '<line x1="' + x + '" y1="' + plotY0 + '" x2="' + x + '" y2="' + plotY1 + '" stroke="#eee" stroke-width="1"/>';
  });
  // null line at 0, when in range
  if (aLo < 0 && aHi > 0) {
    s += '<line x1="' + X(0) + '" y1="' + plotY0 + '" x2="' + X(0) + '" y2="' + plotY1 + '" stroke="#999" stroke-width="1" stroke-dasharray="5 4"/>';
  }
  // pseudo 95% confidence limits
  s += '<line x1="' + xCentre + '" y1="' + plotY0 + '" x2="' + X(centre - Z975 * seMax) + '" y2="' + plotY1 + '" stroke="#999" stroke-width="1.2"/>';
  s += '<line x1="' + xCentre + '" y1="' + plotY0 + '" x2="' + X(centre + Z975 * seMax) + '" y2="' + plotY1 + '" stroke="#999" stroke-width="1.2"/>';
  // pooled-effect line
  s += '<line x1="' + xCentre + '" y1="' + plotY0 + '" x2="' + xCentre + '" y2="' + plotY1 + '" stroke="#0b5394" stroke-width="1.4"/>';
  s += '<text x="' + (xCentre + 6) + '" y="' + (plotY0 + 14) + '" font-size="11.5" fill="#0b5394">pooled = ' + fmt(centre, 2) + "</text>";

  // study points
  R.studies.forEach(function (st) {
    var cx = Math.min(Math.max(X(st.effect), plotX0), plotX1), cy = Y(st.se);
    s += '<circle cx="' + cx + '" cy="' + cy + '" r="4.5" fill="#0b5394"><title>' + esc(st.label) + ": " + fmt(st.effect, 3) + " (SE " + fmt(st.se, 3) + ")</title></circle>";
  });

  // axes
  s += '<line x1="' + plotX0 + '" y1="' + plotY0 + '" x2="' + plotX0 + '" y2="' + plotY1 + '" stroke="#333" stroke-width="1.2"/>';
  s += '<line x1="' + plotX0 + '" y1="' + plotY1 + '" x2="' + plotX1 + '" y2="' + plotY1 + '" stroke="#333" stroke-width="1.2"/>';
  xTicks.forEach(function (t) {
    var x = X(t);
    s += '<line x1="' + x + '" y1="' + plotY1 + '" x2="' + x + '" y2="' + (plotY1 + 6) + '" stroke="#333" stroke-width="1.2"/>';
    s += '<text x="' + x + '" y="' + (plotY1 + 22) + '" text-anchor="middle" font-size="12.5" fill="#333">' + tickLabel(t) + "</text>";
  });
  s += '<text x="' + ((plotX0 + plotX1) / 2) + '" y="' + (plotY1 + 42) + '" text-anchor="middle" font-size="12.5" fill="#555">Effect estimate (analysis scale)</text>';
  s += '<text transform="rotate(-90 18 ' + ((plotY0 + plotY1) / 2) + ')" x="18" y="' + ((plotY0 + plotY1) / 2) + '" text-anchor="middle" font-size="12.5" fill="#555">Standard error</text>';
  s += "</svg>";
  return { svg: s, height: H, result: R };
}
