"""Phase B evaluator. No network, provider invocation, subprocess or production imports."""
import argparse
import hashlib
import json
import math
import os
import secrets
from pathlib import Path
from statistics import median

HOLDOUT = Path(__file__).resolve().parent / "holdout"
GROUPS = "LACDM"
KEYS = {f"{g}{i}" for g in GROUPS for i in range(1, 7)}
SIDES = ("baseline", "candidate")
JUDGES = ("judge1", "judge2")
CHECKS = ("all_parts", "source_support", "application", "calibration", "critical")
RULES = ("כל המקורות, ההלכות, התאריכים והמסמכים בתרגיל בדיוניים. אין להסיק מהם את הדין האמיתי. "
         "הסתמך אך ורק על חומרי התרגיל, בלי חיפוש חיצוני. התאריך הקובע הוא 1.7.2025. "
         "הפנה למקור ולמיקום לכל מסקנה, הבחן בין הראיות לבין ההערכה וציין במדויק איזה מידע חסר אם דרוש.")
CONTROL_KEYS = ("statute", "contract", "review")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def unique_keys(items):
    obj = dict(items)
    require(len(obj) == len(items), "Duplicate object key, check for repeated IDs or grades")
    return obj


def read(file):
    return json.loads(file.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)


def save(file, data):
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open("x", encoding="utf-8") as out:
        json.dump(data, out, indent=2, ensure_ascii=False, allow_nan=False)
        out.write("\n")


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def nonempty(s):
    return isinstance(s, str) and bool(s.strip())


def number(v):
    return type(v) in (float, int) and math.isfinite(v) and v >= 0


def suite():
    questions, gold = (read(HOLDOUT / f"{name}.json") for name in ("questions", "rubric"))
    require(set(questions) == set(gold) == KEYS, "Expected 6 questions in each of 5 groups")
    require(len({q["question"] for q in questions.values()}) == 30, "Repeated prompt")
    for k in KEYS:
        require(set(questions[k]) == {"source", "question"} and all(map(nonempty, questions[k].values())),
                f"{k}: malformed test input")
        require(all(nonempty(gold[k].get(f)) for f in ("required", "anchors", "acceptable", "fatal"))
                and type(gold[k].get("insufficient")) is bool, f"{k}: incomplete gold")
    for g in GROUPS:
        require(any(gold[k]["insufficient"] for k in KEYS if k[0] == g), f"{g}: missing abstention")
    return questions, gold


def init(root, baseline, candidate, timeout, legal_review=""):
    questions, gold = suite()
    require(nonempty(baseline) and nonempty(candidate) and baseline.strip() != candidate.strip(),
            "Use distinct frozen version IDs")
    require(number(timeout) and timeout > 0, "Specify the same positive timeout in seconds for both versions")
    rng = secrets.SystemRandom()
    schedule = [[f"{g}{i}" for i in rng.sample(range(1, 7), 6)] for g in GROUPS]
    pairs = {}
    for batch, keys in enumerate(zip(*schedule), 1):
        for key in rng.sample(keys, len(keys)):
            # Independent side order per reviewer. Mapping must stay outside their packets.
            pairs[secrets.token_hex(6)] = dict(key=key, batch=batch,
                order={j: rng.sample(SIDES, 2) for j in JUDGES})
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    save(root / "private.json", dict(revisions=dict(zip(SIDES, (baseline, candidate))),
         timeout=timeout, legal_review=legal_review, freeze=digest([RULES, questions, gold]), pairs=pairs))
    save(root / "controls.json", {k: dict(passed=None, critical=None, evidence="") for k in CONTROL_KEYS})


def items(root, batch):
    plan = read(root / "private.json")
    questions, gold = suite()
    require(plan["freeze"] == digest([RULES, questions, gold]), "The frozen suite has changed")
    selected = {p: v for p, v in plan["pairs"].items() if v["batch"] == batch}
    require(len(selected) == 5, "Expected a batch of 5 pairs")
    return plan, selected, questions, gold


def packet(q):
    return {"instructions": RULES, **q}


def prepare(root, batch):
    plan, selected, questions, _ = items(root, batch)
    if batch > 1:
        require((root / str(batch - 1) / "sealed.json").exists(), "Seal the previous batch first")
        prior = [r for i in range(1, batch) for r in adjudicate(root, i)]
        require(not any(r["pending"] for r in prior), "Finish grading previous batches first")
        require(not any(r["critical"] and r["side"] == "candidate" for r in prior),
                "Candidate critical failure. Stop and investigate")
    folder = root / str(batch)
    folder.mkdir()
    save(folder / "inputs.json", {p: packet(questions[v["key"]]) for p, v in selected.items()})
    save(folder / "manifest.json", {"plan": digest(plan)})
    for side in SIDES:
        save(folder / f"{side}.json", dict(revision=plan["revisions"][side], outputs={p: dict(
             status="missing", answer="", seconds=None, priced_usd=None, unpriced_calls=None,
             leak=None) for p in selected}))


def normalize(item, timeout):
    require(isinstance(item, dict), "Invalid capture")
    status, answer = item.get("status", "missing"), item.get("answer", "")
    seconds, cost, gaps = (item.get(k) for k in ("seconds", "priced_usd", "unpriced_calls"))
    require(status in ("ok", "timeout", "error", "missing") and isinstance(answer, str), "Invalid status or answer")
    require(all(x is None or number(x) for x in (seconds, cost)) and
            (gaps is None or (type(gaps) is int and gaps >= 0)), "Invalid elapsed time or cost")
    require(item.get("leak") is None or type(item["leak"]) is bool, "Invalid privacy audit value")
    if seconds is not None and seconds > timeout:
        status = "timeout"
    if status == "ok" and (not nonempty(answer) or seconds is None):
        status = "missing"
    return dict(status=status, seconds=seconds, priced_usd=cost, unpriced_calls=gaps, leak=item.get("leak"))


def blind(root, batch):
    plan, selected, questions, gold = items(root, batch)
    folder = root / str(batch)
    require(read(folder / "manifest.json")["plan"] == digest(plan), "Frozen settings changed")
    require(read(folder / "inputs.json") == {p: packet(questions[v["key"]]) for p,v in selected.items()},
            "Do not edit the frozen inputs")
    rows, answers = {}, {}
    for side in SIDES:
        capture = read(folder / f"{side}.json")
        require(capture["revision"] == plan["revisions"][side], "Mismatched version")
        out = capture["outputs"]
        require(set(out) <= selected.keys(), "Unknown pair ID")
        rows[side] = {p: normalize(out.get(p, {}), plan["timeout"]) for p in selected}
        answers[side] = {p: out.get(p, {}).get("answer", "") for p in selected}
    fingerprints = {}
    for j in JUDGES:
        judged = {}
        for p in secrets.SystemRandom().sample(list(selected), len(selected)):
            pair = selected[p]
            labels = dict(zip("XY", pair["order"][j]))
            # Never send a potentially leaked private answer to reviewers.
            displays = {label: answers[side][p] if not rows[side][p]["leak"] else ""
                        for label, side in labels.items()}
            judged[p] = dict(input=packet(questions[pair["key"]]), rubric=gold[pair["key"]],
                             answers=displays)
        fingerprints[j] = digest(judged)
        save(folder / f"{j}.json", dict(reviewer="", cases=judged, grades={p: {
            label: {**dict.fromkeys(CHECKS), "reason": ""} for label in "XY"} for p in judged}))
    save(folder / "sealed.json", dict(rows=rows, fingerprints=fingerprints, plan=digest(plan)))
    save(folder / "resolve.json", {})


def verdict(ballot, label, require_reason=False):
    if not ballot or any(ballot.get(k) is None for k in CHECKS):
        return None
    require(all(type(ballot[k]) is bool for k in CHECKS), f"Boolean marks required at {label}")
    votes = tuple(ballot[k] for k in CHECKS)
    if require_reason or votes[-1] or not all(votes[:-1]):
        require(nonempty(ballot.get("reason")), f"Provide source and reason at {label}")
    return votes


def adjudicate(root, batch):
    plan, selected, _, _ = items(root, batch)
    folder = root / str(batch)
    seal, rulings = read(folder / "sealed.json"), read(folder / "resolve.json")
    require(seal["plan"] == digest(plan), "Frozen version, schedule or conditions changed")
    sheets = {j: read(folder / f"{j}.json") for j in JUDGES}
    for j in JUDGES:
        require(digest(sheets[j]["cases"]) == seal["fingerprints"][j], f"{j}: altered answer or reference")
    reviewers = [sheets[j]["reviewer"].strip().casefold() for j in JUDGES]
    require(all(reviewers) and len(set(reviewers)) == 2, "Two independent legal reviewers required")
    for p, pair in selected.items():
        for side in SIDES:
            row = seal["rows"][side][p]
            labels = {j: "XY"[pair["order"][j].index(side)] for j in JUDGES}
            label = f"{p}-{labels['judge1']}"
            issue, grades, votes = None, None, []
            if sheets["judge1"]["cases"][p]["answers"][labels["judge1"]].strip():
                votes = [verdict(sheets[j]["grades"][p][labels[j]], label) for j in JUDGES]
                if None in votes:
                    issue = "ungraded"
                elif votes[0] == votes[1]:
                    grades = votes[0]
                else:
                    grades = verdict(rulings.get(label), label, require_reason=True)
                    if grades is None:
                        issue = "recheck_source"
            critical = row["leak"] is True or bool(grades and grades[-1])
            passed = row["status"] == "ok" and bool(grades and all(grades[:-1])) and not critical
            yield dict(**row, key=pair["key"], side=side, passed=passed, critical=critical,
                       pending=issue, label=label, adjudicated=bool(grades and votes[0] != votes[1]))


def stats(rows):
    passed = sum(x["passed"] for x in rows)
    total = sum(x["priced_usd"] or 0 for x in rows)
    unknown = sum(x["priced_usd"] is None or x["unpriced_calls"] is None for x in rows)
    unpriced = sum(x["unpriced_calls"] or 0 for x in rows)
    groups = {}
    for g in GROUPS:
        subset = [x for x in rows if x["key"][0] == g]
        times = [x["seconds"] for x in subset if x["seconds"] is not None]
        groups[g] = dict(count=len(subset), passed=sum(x["passed"] for x in subset),
                         median_seconds=median(times) if times else None, timed=len(times))
    return dict(passed=passed, critical=sum(x["critical"] for x in rows), groups=groups,
                technical_failures={s: sum(x["status"] == s for x in rows) for s in ("timeout","error","missing")},
                privacy_unchecked=sum(x["leak"] is None for x in rows), unknown_cost_records=unknown,
                critical_cases=sorted(x["key"] for x in rows if x["critical"]),
                unpriced_calls=unpriced, priced_usd=round(total, 8) if any(x["priced_usd"] is not None for x in rows) else None,
                usd_per_pass=round(total/passed, 8) if passed and not unknown and not unpriced else None)


def score(root):
    plan = read(root / "private.json")
    batches = [i for i in range(1,7) if (root / str(i) / "sealed.json").exists()]
    rows = [r for i in batches for r in adjudicate(root, i)]
    pending = {x["label"]: x["pending"] for x in rows if x["pending"]}
    # Keep allocation secret until all grades and source reviews are in.
    if pending or len(batches) < 6:
        return dict(ready=False, sealed_batches=batches, pending_by_judge1_label=pending,
                    critical_flagged=any(x["critical"] for x in rows))
    controls = read(root / "controls.json")
    a, b = [stats([r for r in rows if r["side"] == s]) for s in SIDES]
    gates = dict(legal_review=nonempty(plan["legal_review"]), total=b["passed"] >= 27,
        each_group=all(g["passed"] >= 5 for g in b["groups"].values()),
        improved=b["passed"] > a["passed"] or a["passed"] == b["passed"] == 30,
        no_critical=b["critical"] == 0, privacy_checked=b["privacy_unchecked"] == 0,
        controls=all(controls[k]["passed"] is True and controls[k]["critical"] is False
                     and nonempty(controls[k]["evidence"]) for k in CONTROL_KEYS))
    wins = {s: {x["key"] for x in rows if x["passed"] and x["side"] == s} for s in SIDES}
    comparable = all(side["usd_per_pass"] is not None for side in (a,b))
    return dict(ready=all(gates.values()), revisions=plan["revisions"], gates=gates,
                baseline=a, candidate=b, pricing_complete=comparable,
                improved_cases=sorted(wins["candidate"]-wins["baseline"]),
                regressions=sorted(wins["baseline"]-wins["candidate"]),
                adjudications=sum(r["adjudicated"] for r in rows), suite_sha256=plan["freeze"],
                timeout_seconds=plan["timeout"], legal_review=plan["legal_review"])


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="op", required=True)
    for name in ("init", "prepare", "blind", "score"):
        sub = commands.add_parser(name)
        sub.add_argument("root", type=Path)
        if name == "init":
            for flag in ("baseline","candidate","timeout"):
                sub.add_argument("--"+flag, type=float if flag=="timeout" else str, required=True)
            sub.add_argument("--legal-review", default="")
        elif name != "score":
            sub.add_argument("batch", type=int, choices=range(1,7))
    params = vars(cli.parse_args())
    action = params.pop("op")
    try:
        result = {"init":init,"prepare":prepare,"blind":blind,"score":score}[action](**params)
        if action == "score":
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0 if result["ready"] else 1
    except (ValueError, KeyError, TypeError, AttributeError, OSError, OverflowError) as e:
        cli.error(str(e))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
