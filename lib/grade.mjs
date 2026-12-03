// GRADE Summary of Findings (SoF) table generation.
//
// Rows arrive as reported results ({outcome, participants, studies,
// relativeEffect, baselineRiskPer1000, certainty, downgradeReasons}); this
// module derives the anticipated absolute effects, the plain-language
// "what happens" line, the GRADE certainty symbols and the lettered
// footnotes, and renders a self-contained HTML table (inline styles, the
// workbench visual language).
//
// Absolute effects per 1,000 (GRADE Handbook method):
//   RR  — risk with intervention = baseline × RR
//   OR  — convert through the assumed baseline risk p0:
//         p1 = OR·p0 / (1 − p0 + OR·p0), then × 1000
//   HR  — approximated as an RR (flagged in a footnote; reasonable when
//         the outcome is uncommon or follow-up is short)
//   MD / SMD — no per-1,000 conversion; the difference itself is shown.

import { fmt, esc } from "./forest.mjs";

export var CERTAINTY_LEVELS = {
  "high":     { symbols: "⊕⊕⊕⊕", word: "High" },
  "moderate": { symbols: "⊕⊕⊕◯", word: "Moderate" },
  "low":      { symbols: "⊕⊕◯◯", word: "Low" },
  "very low": { symbols: "⊕◯◯◯", word: "Very low" }
};
export var RATIO_TYPES = ["OR", "RR", "HR"];
export var EFFECT_TYPES = ["OR", "RR", "HR", "MD", "SMD"];

function isRatio(type) { return RATIO_TYPES.indexOf(type) >= 0; }

function fmtInt(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Signed-difference phrasing for continuous effects: "2.98 lower".
function descDiff(v) {
  if (v < 0) return fmt(-v, 2) + " lower";
  if (v > 0) return fmt(v, 2) + " higher";
  return "no difference";
}

// "25 fewer" / "60 more" / "no difference" for a rounded per-1,000 value.
function fewerMore(v) {
  if (v < 0) return (-v) + " fewer";
  if (v > 0) return v + " more";
  return "no difference";
}

// Absolute effects for one row. Returns null for MD/SMD rows; otherwise
// {risk, riskLo, riskHi, diff, diffLo, diffHi} as unrounded per-1,000 values.
export function absoluteEffects(row) {
  var re = row.relativeEffect, b = row.baselineRiskPer1000;
  if (!isRatio(re.type)) return null;
  var conv;
  if (re.type === "OR") {
    var p0 = b / 1000;
    conv = function (x) { return (x * p0 / (1 - p0 + x * p0)) * 1000; };
  } else { // RR, and HR approximated as RR
    conv = function (x) { return b * x; };
  }
  var risk = conv(re.value), riskLo = conv(re.ciLow), riskHi = conv(re.ciHigh);
  return { risk: risk, riskLo: riskLo, riskHi: riskHi,
           diff: risk - b, diffLo: riskLo - b, diffHi: riskHi - b };
}

function relativeText(row) {
  var re = row.relativeEffect;
  return re.type + " " + fmt(re.value, 2) + " (" + fmt(re.ciLow, 2) + " to " + fmt(re.ciHigh, 2) + ")";
}

function whatHappens(row, abs) {
  var re = row.relativeEffect;
  if (!isRatio(re.type)) {
    return "The outcome averaged " + descDiff(re.value) +
      " (" + descDiff(re.ciLow) + " to " + descDiff(re.ciHigh) + ").";
  }
  var d = Math.round(abs.diff), lo = Math.round(abs.diffLo), hi = Math.round(abs.diffHi);
  var main = d === 0 ? "No difference" : fewerMore(d) + " per 1,000";
  return main + " (from " + fewerMore(lo) + " to " + fewerMore(hi) + ")";
}

// First validation error for the outcome rows, or "" when all rows are usable.
export function validateGradeOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length === 0) {
    return "At least one outcome row is required (outcomes was empty).";
  }
  for (var i = 0; i < outcomes.length; i++) {
    var row = outcomes[i] || {};
    var tag = "Outcome " + (i + 1) + (row.outcome ? " (\"" + row.outcome + "\")" : "");
    if (!(typeof row.participants === "number" && isFinite(row.participants)) || row.participants < 0) {
      return tag + ": participants must be a number of 0 or more.";
    }
    if (!(typeof row.studies === "number" && isFinite(row.studies)) || row.studies < 0) {
      return tag + ": studies must be a number of 0 or more.";
    }
    var re = row.relativeEffect || {};
    if (EFFECT_TYPES.indexOf(re.type) < 0) {
      return tag + ": relativeEffect.type must be one of " + EFFECT_TYPES.join(", ") + ".";
    }
    if (!isFinite(re.value) || !isFinite(re.ciLow) || !isFinite(re.ciHigh)) {
      return tag + ": relativeEffect value, ciLow and ciHigh must be finite numbers.";
    }
    if (re.ciLow > re.ciHigh) {
      return tag + ": ciLow (" + re.ciLow + ") must not be greater than ciHigh (" + re.ciHigh + ").";
    }
    if (isRatio(re.type)) {
      if (!(re.value > 0 && re.ciLow > 0 && re.ciHigh > 0)) {
        return tag + ": ratio measures (OR/RR/HR) need value and CI bounds greater than 0.";
      }
      if (!(typeof row.baselineRiskPer1000 === "number" && isFinite(row.baselineRiskPer1000))) {
        return tag + ": baselineRiskPer1000 is required for " + re.type + " rows.";
      }
      if (row.baselineRiskPer1000 < 0 || row.baselineRiskPer1000 > 1000) {
        return tag + ": baselineRiskPer1000 must be between 0 and 1000 (got " + row.baselineRiskPer1000 + ").";
      }
    }
    if (!Object.prototype.hasOwnProperty.call(CERTAINTY_LEVELS, row.certainty)) {
      return tag + ": certainty must be one of high, moderate, low, very low (got \"" + row.certainty + "\").";
    }
    if (row.downgradeReasons != null &&
        (!Array.isArray(row.downgradeReasons) || row.downgradeReasons.some(function (r) { return typeof r !== "string"; }))) {
      return tag + ": downgradeReasons must be an array of strings.";
    }
  }
  return "";
}

// Analyse the rows: computed absolutes, footnote lettering, distribution.
// Assumes validateGradeOutcomes(outcomes) === "".
export function buildGradeTable(outcomes, options) {
  options = options || {};
  var letters = "abcdefghijklmnopqrstuvwxyz";
  var reasonLetter = {};   // reason string -> footnote letter
  var footnotes = [];      // [{letter, text}] in letter order
  function letterFor(reason) {
    if (!Object.prototype.hasOwnProperty.call(reasonLetter, reason)) {
      var letter = letters[footnotes.length];
      reasonLetter[reason] = letter;
      footnotes.push({ letter: letter, text: "Downgraded for " + reason + "." });
    }
    return reasonLetter[reason];
  }

  var usesHR = false, hasRatio = false;
  var rows = outcomes.map(function (row) {
    var re = row.relativeEffect;
    if (re.type === "HR") usesHR = true;
    if (isRatio(re.type)) hasRatio = true;
    var abs = absoluteEffects(row);
    var reasons = row.downgradeReasons || [];
    var rowLetters = reasons.map(letterFor);
    return {
      outcome: row.outcome || "Outcome",
      timeFrame: row.timeFrame || "",
      participants: row.participants,
      studies: row.studies,
      relativeEffect: { type: re.type, value: re.value, ciLow: re.ciLow, ciHigh: re.ciHigh },
      relativeText: relativeText(row),
      baselineRiskPer1000: isRatio(re.type) ? row.baselineRiskPer1000 : null,
      absolute: abs,
      certainty: row.certainty,
      certaintySymbols: CERTAINTY_LEVELS[row.certainty].symbols,
      certaintyWord: CERTAINTY_LEVELS[row.certainty].word,
      downgradeReasons: reasons.slice(),
      footnoteLetters: rowLetters,
      whatHappens: whatHappens(row, abs)
    };
  });

  if (usesHR) {
    footnotes.push({ letter: letters[footnotes.length],
      text: "Hazard ratio treated as a risk ratio to estimate the absolute effect (approximation; reasonable when the outcome is uncommon or follow-up is short)." });
  }
  if (hasRatio) {
    footnotes.push({ letter: letters[footnotes.length],
      text: "The corresponding risk (and its 95% CI) is based on the assumed risk in the comparison group and the relative effect of the intervention." });
  }

  var distribution = { high: 0, moderate: 0, low: 0, "very low": 0 };
  rows.forEach(function (r) { distribution[r.certainty]++; });

  return {
    title: options.title || "",
    comparison: options.comparison || "",
    rows: rows,
    footnotes: footnotes,
    distribution: distribution,
    usesHRApproximation: usesHR
  };
}

var TH = 'style="background:#0b5394;color:#fff;padding:8px 10px;text-align:left;font-weight:600;border:1px solid #0b5394"';
var TD = 'style="padding:8px 10px;border-bottom:1px solid #ddd;vertical-align:top"';

function absoluteCell(row) {
  var re = row.relativeEffect;
  if (!row.absolute) {
    return re.type + " " + descDiff(re.value) + " (" + descDiff(re.ciLow) + " to " + descDiff(re.ciHigh) + ")";
  }
  var a = row.absolute;
  return "<strong>" + Math.round(a.risk) + " per 1,000</strong> (" + Math.round(a.riskLo) + " to " + Math.round(a.riskHi) + ")" +
    '<br><span style="color:#666;font-size:12px">with comparator: ' + Math.round(row.baselineRiskPer1000) + " per 1,000</span>";
}

export function renderGradeHtml(outcomes, options) {
  var R = buildGradeTable(outcomes, options);
  var h = '<div style="font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px 18px;color:#1a1a1a">';
  if (R.title) h += '<div style="font-size:17px;font-weight:bold;color:#111;margin:0 0 2px">' + esc(R.title) + "</div>";
  if (R.comparison) h += '<div style="font-size:13px;color:#555;margin:0 0 10px">' + esc(R.comparison) + "</div>";
  if (!R.title && !R.comparison) h += '<div style="font-size:17px;font-weight:bold;color:#111;margin:0 0 10px">Summary of findings</div>';
  h += '<table style="border-collapse:collapse;width:100%;font-size:13.5px;line-height:1.5">';
  h += "<thead><tr>" +
    "<th " + TH + ">Outcome</th>" +
    "<th " + TH + ">Participants (studies)</th>" +
    "<th " + TH + ">Relative effect (95% CI)</th>" +
    "<th " + TH + ">Anticipated absolute effects</th>" +
    "<th " + TH + ">Certainty</th>" +
    "<th " + TH + ">What happens</th>" +
    "</tr></thead><tbody>";
  R.rows.forEach(function (row) {
    h += "<tr>";
    h += "<td " + TD + "><strong>" + esc(row.outcome) + "</strong>" +
      (row.timeFrame ? '<br><span style="color:#666;font-size:12px">' + esc(row.timeFrame) + "</span>" : "") + "</td>";
    h += "<td " + TD + ">" + fmtInt(row.participants) + " (" + fmtInt(row.studies) + ")</td>";
    h += "<td " + TD + ">" + esc(row.relativeText) + "</td>";
    h += "<td " + TD + ">" + absoluteCell(row) + "</td>";
    h += "<td " + TD + ">" + row.certaintySymbols + "<br>" + row.certaintyWord +
      (row.footnoteLetters.length ? " <sup>" + row.footnoteLetters.join(", ") + "</sup>" : "") + "</td>";
    h += "<td " + TD + ">" + esc(row.whatHappens) + "</td>";
    h += "</tr>";
  });
  h += "</tbody></table>";
  if (R.footnotes.length) {
    h += '<div style="margin-top:10px;font-size:12.5px;color:#444;line-height:1.6">';
    R.footnotes.forEach(function (f) { h += esc(f.letter) + ". " + esc(f.text) + "<br>"; });
    h += "</div>";
  }
  h += "</div>";
  return { html: h, result: R };
}

// Plain-text summary (mirrors funnelSummaryText's shape).
export function gradeSummaryText(R) {
  var d = R.distribution;
  var lines = [];
  lines.push("GRADE Summary of Findings (" + R.rows.length + (R.rows.length === 1 ? " outcome" : " outcomes") + ")");
  lines.push("Certainty: " + d.high + " high, " + d.moderate + " moderate, " + d.low + " low, " + d["very low"] + " very low.");
  R.rows.forEach(function (row) {
    lines.push("• " + row.outcome + ": " + row.relativeText + "; " + row.whatHappens + " Certainty: " + row.certaintyWord + ".");
  });
  if (R.usesHRApproximation) lines.push("Note: hazard ratios were treated as risk ratios for the absolute effects (approximation).");
  return lines.join("\n");
}

// JSON-friendly copy of the table (raw numbers, as in funnelStructured).
export function gradeStructured(R) {
  return {
    title: R.title,
    comparison: R.comparison,
    outcomes: R.rows.map(function (row) {
      return {
        outcome: row.outcome,
        timeFrame: row.timeFrame,
        participants: row.participants,
        studies: row.studies,
        relativeEffect: row.relativeEffect,
        relativeText: row.relativeText,
        baselineRiskPer1000: row.baselineRiskPer1000,
        absolute: row.absolute ? {
          riskPer1000: row.absolute.risk,
          riskCiLowPer1000: row.absolute.riskLo,
          riskCiHighPer1000: row.absolute.riskHi,
          differencePer1000: row.absolute.diff,
          differenceCiLowPer1000: row.absolute.diffLo,
          differenceCiHighPer1000: row.absolute.diffHi
        } : null,
        certainty: row.certainty,
        certaintySymbols: row.certaintySymbols,
        downgradeReasons: row.downgradeReasons,
        footnoteLetters: row.footnoteLetters,
        whatHappens: row.whatHappens
      };
    }),
    footnotes: R.footnotes,
    certaintyDistribution: {
      high: R.distribution.high, moderate: R.distribution.moderate,
      low: R.distribution.low, veryLow: R.distribution["very low"]
    },
    usesHRApproximation: R.usesHRApproximation
  };
}
