#!/usr/bin/env python3
"""Independent reference computations for the metaworkbench-mcp self-test.

Implements the same published formulas with numpy/scipy, in a different
language/runtime from the Node port, so the self-test cross-checks the port
rather than restating it. Prints one JSON object to stdout.
"""
import json
import math

import numpy as np
from scipy import stats

Z975 = stats.norm.ppf(0.975)


def ceil_groups(raw, ratio, attrition):
    n1 = math.ceil(raw)
    n2 = math.ceil(raw * ratio)
    a1 = math.ceil(n1 / (1 - attrition))
    a2 = math.ceil(n2 / (1 - attrition))
    return {"raw1": raw, "n1": n1, "n2": n2, "total": n1 + n2,
            "adj1": a1, "adj2": a2, "adjTotal": a1 + a2}


def two_means(diff, sd1, sd2, alpha, power, ratio, attrition):
    za = stats.norm.ppf(1 - alpha / 2)
    zp = stats.norm.ppf(power)
    raw = (za + zp) ** 2 * (sd1 ** 2 + sd2 ** 2 / ratio) / diff ** 2
    return ceil_groups(raw, ratio, attrition)


def two_proportions(p1, p2, alpha, power, ratio, attrition):
    za = stats.norm.ppf(1 - alpha / 2)
    zp = stats.norm.ppf(power)
    pbar = (p1 + ratio * p2) / (1 + ratio)
    null_term = math.sqrt((1 + 1 / ratio) * pbar * (1 - pbar))
    alt_term = math.sqrt(p1 * (1 - p1) + p2 * (1 - p2) / ratio)
    raw = (za * null_term + zp * alt_term) ** 2 / (p1 - p2) ** 2
    return ceil_groups(raw, ratio, attrition)


def ni_binary(p_new, p_ref, margin, alpha, power, ratio, attrition):
    # lower event rate is better; distance from expected diff to NI boundary
    expected_diff = p_new - p_ref
    distance = margin - expected_diff
    var_term = p_new * (1 - p_new) + p_ref * (1 - p_ref) / ratio
    za = stats.norm.ppf(1 - alpha)
    zp = stats.norm.ppf(power)
    raw = (za + zp) ** 2 * var_term / distance ** 2
    return ceil_groups(raw, ratio, attrition)


def dl_pool(studies):
    """studies: list of (eff, lo, hi) on a ratio scale; pool log(effect)."""
    th = np.array([math.log(s[0]) for s in studies])
    se = np.array([(math.log(s[2]) - math.log(s[1])) / (2 * Z975) for s in studies])
    v = se ** 2
    w = 1 / v
    est_f = float(np.sum(w * th) / np.sum(w))
    se_f = float(math.sqrt(1 / np.sum(w)))
    q = float(np.sum(w * (th - est_f) ** 2))
    df = len(studies) - 1
    c = float(np.sum(w) - np.sum(w ** 2) / np.sum(w))
    tau2 = max(0.0, (q - df) / c) if df > 0 else 0.0
    i2 = max(0.0, (q - df) / q) * 100 if q > 0 else 0.0
    wr = 1 / (v + tau2)
    est_r = float(np.sum(wr * th) / np.sum(wr))
    se_r = float(math.sqrt(1 / np.sum(wr)))
    return {
        "fixed": {"est": math.exp(est_f), "lo": math.exp(est_f - Z975 * se_f),
                  "hi": math.exp(est_f + Z975 * se_f)},
        "random": {"est": math.exp(est_r), "lo": math.exp(est_r - Z975 * se_r),
                   "hi": math.exp(est_r + Z975 * se_r)},
        "Q": q, "df": df, "I2": i2, "tau2": tau2,
        "pQ": float(stats.chi2.sf(q, df)) if df > 0 else None,
    }


def funnel_reference(eff, se):
    """Funnel-plot reference: fixed-effect pooling, Egger (scipy linregress),
    Begg (hand-rolled Kendall tau-b with tie-corrected variance, matching the
    published Begg–Mazumdar formulas rather than scipy's exact kendalltau)."""
    eff = np.array(eff, dtype=float)
    se = np.array(se, dtype=float)
    v = se ** 2
    w = 1 / v
    est = float(np.sum(w * eff) / np.sum(w))
    se_p = float(math.sqrt(1 / np.sum(w)))
    z_p = est / se_p
    pooled = {"est": est, "se": se_p, "lo": est - Z975 * se_p, "hi": est + Z975 * se_p,
              "z": z_p, "p": float(2 * stats.norm.sf(abs(z_p)))}

    lr = stats.linregress(1 / se, eff / se)
    k = len(eff)
    t_e = float(lr.intercept / lr.intercept_stderr)
    egger = {"intercept": float(lr.intercept), "seIntercept": float(lr.intercept_stderr),
             "slope": float(lr.slope), "t": t_e, "df": k - 2,
             "p": float(2 * stats.t.sf(abs(t_e), k - 2))}

    n = k
    S = 0.0
    for i in range(n):
        for j in range(i + 1, n):
            S += float(np.sign((eff[i] - eff[j]) * (v[i] - v[j])))

    def tie_groups(values):
        counts = {}
        for x in values:
            counts[x] = counts.get(x, 0) + 1
        return [c for c in counts.values() if c > 1]

    def tie_sum(groups, f):
        return sum(f(t) for t in groups)

    t_e_g, t_v_g = tie_groups(eff), tie_groups(v)
    n0 = n * (n - 1) / 2
    tx = tie_sum(t_e_g, lambda t: t * (t - 1) / 2)
    ty = tie_sum(t_v_g, lambda t: t * (t - 1) / 2)
    tau = S / math.sqrt((n0 - tx) * (n0 - ty))
    var_s = (n * (n - 1) * (2 * n + 5)
             - tie_sum(t_e_g, lambda t: t * (t - 1) * (2 * t + 5))
             - tie_sum(t_v_g, lambda t: t * (t - 1) * (2 * t + 5))) / 18
    var_s += (tie_sum(t_e_g, lambda t: t * (t - 1) * (t - 2))
              * tie_sum(t_v_g, lambda t: t * (t - 1) * (t - 2))) / (9 * n * (n - 1) * (n - 2))
    var_s += (tie_sum(t_e_g, lambda t: t * (t - 1))
              * tie_sum(t_v_g, lambda t: t * (t - 1))) / (2 * n * (n - 1))
    z_b = 0.0 if S == 0 else math.copysign((abs(S) - 1) / math.sqrt(var_s), S)
    begg = {"tau": float(tau), "z": float(z_b),
            "p": float(math.erfc(abs(z_b) / math.sqrt(2)))}
    return {"pooled": pooled, "egger": egger, "begg": begg}


# Funnel datasets on the analysis scale (e.g. log OR): (effect, se) pairs.
FUNNEL_SYM = [(-0.24, 0.10), (-0.36, 0.14), (-0.27, 0.18), (-0.33, 0.22), (-0.29, 0.26),
              (-0.31, 0.30), (-0.26, 0.34), (-0.35, 0.38), (-0.28, 0.42), (-0.32, 0.46)]
FUNNEL_ASYM = [(-0.11, 0.08), (-0.035, 0.12), (-0.035, 0.16), (0.105, 0.21), (0.202, 0.26),
               (0.274, 0.32), (0.378, 0.38), (0.463, 0.45), (0.584, 0.52), (0.698, 0.60)]

def grade_reference(rows):
    """GRADE absolute effects per 1,000, computed straight from the GRADE
    Handbook formulas (independent of the Node port). MD/SMD rows -> None."""
    out = []
    for r in rows:
        t, b = r["type"], r.get("baseline")
        if t in ("RR", "HR"):
            conv = lambda x: b * x
        elif t == "OR":
            p0 = b / 1000.0
            conv = lambda x: (x * p0 / (1 - p0 + x * p0)) * 1000
        else:
            out.append(None)
            continue
        risk, lo, hi = conv(r["value"]), conv(r["ciLow"]), conv(r["ciHigh"])
        out.append({"risk": risk, "lo": lo, "hi": hi,
                    "diff": risk - b, "diffLo": lo - b, "diffHi": hi - b})
    return out


# GRADE rows shared with selftest.mjs (type, value, ciLow, ciHigh, baseline).
GRADE_ROWS = [
    {"type": "RR", "value": 0.75, "ciLow": 0.60, "ciHigh": 0.90, "baseline": 100},
    {"type": "OR", "value": 0.50, "ciLow": 0.35, "ciHigh": 0.72, "baseline": 200},
    {"type": "HR", "value": 1.40, "ciLow": 1.10, "ciHigh": 1.78, "baseline": 150},
    {"type": "MD", "value": -2.98, "ciLow": -3.55, "ciHigh": -2.41, "baseline": None},
]

TOY = [(0.70, 0.50, 0.98), (0.85, 0.60, 1.20), (0.60, 0.35, 1.03), (1.10, 0.75, 1.61)]
DEMO = [(0.55, 0.38, 0.80), (0.92, 0.68, 1.24), (0.64, 0.41, 0.99),
        (1.08, 0.79, 1.48), (0.78, 0.60, 1.01), (0.83, 0.66, 1.04)]

out = {
    "means_case": two_means(5, 10, 10, 0.05, 0.80, 1.0, 0.0),
    "props_case": two_proportions(0.20, 0.10, 0.05, 0.80, 1.0, 0.10),
    "ni_binary_case": ni_binary(0.12, 0.10, 0.05, 0.025, 0.80, 1.0, 0.0),
    "toy_pool": dl_pool(TOY),
    "demo_pool": dl_pool(DEMO),
    "funnel_sym": funnel_reference([p[0] for p in FUNNEL_SYM], [p[1] for p in FUNNEL_SYM]),
    "funnel_asym": funnel_reference([p[0] for p in FUNNEL_ASYM], [p[1] for p in FUNNEL_ASYM]),
    "grade_abs": grade_reference(GRADE_ROWS),
}
print(json.dumps(out))
