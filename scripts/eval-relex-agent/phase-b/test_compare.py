"""Run with python3 -m unittest -v in this directory. Dummy captures only."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import compare as c


def write(path, data):
    path.unlink()
    c.save(path, data)


def approve(**edits):
    return {**dict.fromkeys(c.CHECKS, True), "critical":False, "reason":"synthetic anchor", **edits}


class Trial(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)/"run"
        dummy = Path(tmp.name)/"fixtures"
        c.save(dummy/"questions.json", {k:dict(source="dummy evidence", question="question "+k) for k in c.KEYS})
        c.save(dummy/"rubric.json", {k:dict(required="all", anchors="1", acceptable="a", fatal="b",
                                           insufficient=k.endswith("3")) for k in c.KEYS})
        stub = patch.object(c,"HOLDOUT",dummy)
        stub.start()
        self.addCleanup(stub.stop)
        c.init(self.root, "old-revision", "new-revision", 30, "test review")
        self.plan = c.read(self.root/"private.json")
        write(self.root/"controls.json", {k:dict(critical=False, passed=True, evidence="test") for k in c.CONTROL_KEYS})

    def batch(self, n=1, edits=None, grades=None):
        c.prepare(self.root,n)
        folder = self.root/str(n)
        inputs = c.read(folder/"inputs.json")
        self.assertEqual(len(inputs),5)
        for side in c.SIDES:
            path = folder/f"{side}.json"
            doc = c.read(path)
            for p in inputs:
                entry = doc["outputs"][p]
                entry.update(status="ok",answer=f"body {side}",seconds=10,priced_usd=1,unpriced_calls=0,leak=False)
                if edits:
                    edits(side,p,entry)
            write(path,doc)
        c.blind(self.root,n)
        for j in c.JUDGES:
            path = folder/f"{j}.json"
            s = c.read(path)
            s["reviewer"] = f"mock-{j}"
            for p in s["cases"]:
                for tag,side in zip("XY",self.plan["pairs"][p]["order"][j]):
                    ballot = approve()
                    if grades:
                        grades(j,side,self.plan["pairs"][p]["key"],ballot)
                    s["grades"][p][tag] = ballot
            write(path,s)

    def test_full_perfect_tie_and_partial_blinding(self):
        self.batch()
        self.assertNotIn("candidate",c.score(self.root))
        packet = (self.root/"1"/"judge1.json").read_text()
        for hidden in ("old-revision","new-revision","priced_usd","seconds","leak"):
            self.assertNotIn(hidden,packet)
        for n in range(2,7):
            self.batch(n)
        result = c.score(self.root)
        self.assertTrue(result["ready"])
        self.assertEqual(result["candidate"]["passed"],30)
        self.assertTrue(all(g["count"]==6 for g in result["candidate"]["groups"].values()))
        self.assertEqual(result["candidate"]["groups"]["A"]["median_seconds"],10)
        ctrl = self.root/"controls.json"
        votes = c.read(ctrl)
        votes["review"]["passed"] = False
        write(ctrl,votes)
        self.assertFalse(c.score(self.root)["ready"])

    def test_deadline_missing_cost_and_denominator(self):
        ids = list(self.plan["pairs"])
        def changes(side,p,row):
            if side=="candidate":
                if p==ids[0]: row.update(seconds=31)
                if p==ids[1]: row.clear()
                if p==ids[2]: row.update(status="error",priced_usd=3)
                if p==ids[3]: row.update(unpriced_calls=2)
        for n in range(1,7):
            self.batch(n,edits=changes)
        result = c.score(self.root)
        self.assertFalse(result["ready"])
        cand = result["candidate"]
        self.assertEqual(cand["technical_failures"],dict(timeout=1,error=1,missing=1))
        self.assertEqual(cand["passed"],27)
        self.assertEqual(cand["priced_usd"],31)
        self.assertIsNone(cand["usd_per_pass"])
        self.assertFalse(result["pricing_complete"])

    def test_thresholds_and_paid_failed_attempts(self):
        def grade(j,side,key,vote):
            if key in (("D1","C1","A1","L1") if side=="baseline" else ("C1","D1","A1")):
                vote["source_support"]=False
        for n in range(1,7):
            self.batch(n,grades=grade)
        result = c.score(self.root)
        self.assertTrue(result["ready"])
        self.assertAlmostEqual(result["candidate"]["usd_per_pass"],30/27)
        self.assertEqual(result["improved_cases"],["L1"])

    def test_group_floor(self):
        def grade(j,side,key,vote):
            if key in (("D1","C1","A1") if side=="baseline" else ("C1","C2")):
                vote["all_parts"]=False
        for n in range(1,7):
            self.batch(n,grades=grade)
        result=c.score(self.root)
        self.assertTrue(result["gates"]["improved"])
        self.assertTrue(result["gates"]["total"])
        self.assertFalse(result["gates"]["each_group"])
        self.assertFalse(result["ready"])

    def test_disagreement_requires_documented_source_review(self):
        def grade(j,side,key,vote):
            if j=="judge2" and side=="candidate" and key.startswith("C"):
                vote["application"]=False
        self.batch(grades=grade)
        pending=c.score(self.root)["pending_by_judge1_label"]
        self.assertEqual(list(pending.values()),["recheck_source"])
        with self.assertRaises(ValueError):
            c.prepare(self.root,2)
        path=self.root/"1"/"resolve.json"
        write(path,{next(iter(pending)):approve(reason="")})
        with self.assertRaises(ValueError):
            c.score(self.root)
        write(path,{next(iter(pending)):approve()})
        self.assertEqual(c.score(self.root)["pending_by_judge1_label"],{})
        c.prepare(self.root,2)

    def test_critical_or_privacy_failure_blocks_progress(self):
        def edits(side,p,row):
            if side=="candidate": row["leak"]=True
        self.batch(edits=edits)
        self.assertTrue(c.score(self.root)["critical_flagged"])
        self.assertNotIn("body candidate",(self.root/"1"/"judge1.json").read_text())
        with self.assertRaises(ValueError):
            c.prepare(self.root,2)

    def test_inputs_must_match_and_judges_must_be_distinct(self):
        self.batch()
        path=self.root/"1"/"judge2.json"
        doc=c.read(path)
        doc["reviewer"]="mock-judge1"
        write(path,doc)
        with self.assertRaises(ValueError):
            c.score(self.root)
        doc["reviewer"]="second"
        next(iter(doc["cases"].values()))["answers"]["X"]="tamper"
        write(path,doc)
        with self.assertRaises(ValueError):
            c.score(self.root)

    def test_holdout_freeze(self):
        path=c.HOLDOUT/"rubric.json"
        doc=c.read(path)
        doc["A1"]["anchors"]="changed"
        write(path,doc)
        with self.assertRaises(ValueError):
            c.prepare(self.root,1)


    def test_human_critical_and_incomplete_marks(self):
        def bad_mark(j,side,key,vote):
            if side=="candidate" and key.startswith("L"):
                vote["critical"] = True
            elif key.startswith("M"):
                vote["calibration"] = None
        self.batch(grades=bad_mark)
        result=c.score(self.root)
        self.assertTrue(result["critical_flagged"])
        self.assertEqual(list(result["pending_by_judge1_label"].values()),["ungraded","ungraded"])
        self.assertFalse(result["ready"])

    def test_settings_and_capture_immutability(self):
        self.batch()
        self.plan["timeout"] = 60
        write(self.root/"private.json",self.plan)
        with self.assertRaises(ValueError):
            c.score(self.root)

    def test_invalid_and_boundary_values(self):
        self.assertEqual(c.normalize(dict(answer="text", status="ok", seconds=30),30)["status"],"ok")
        self.assertEqual(c.normalize(dict(answer=" ",status="ok",seconds=5),30)["status"],"missing")
        for entry in (dict(seconds=-1),dict(status="skip"),dict(priced_usd=float("nan")),
                      dict(unpriced_calls=-1),dict(leak=0)):
            with self.assertRaises(ValueError):
                c.normalize(entry,30)
        with self.assertRaises(ValueError):
            c.unique_keys([("a",1),("a",2)])


@unittest.skipUnless((c.HOLDOUT/"questions.json").is_file(), "Private pack held separately")
class PrivatePack(unittest.TestCase):
    def test_validation_without_printing_questions(self):
        questions, gold = c.suite()
        self.assertEqual(len(questions),30)
        self.assertEqual(sum(v["insufficient"] for v in gold.values()),6)
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)/"run"
            c.init(root,"baseline","candidate",120)
            c.prepare(root,1)
            inputs=c.read(root/"1"/"inputs.json")
            self.assertTrue(all(set(q)=={"instructions","source","question"} for q in inputs.values()))
            self.assertEqual(len(inputs),5)
            self.assertEqual({x["key"] for x in c.read(root/"private.json")["pairs"].values()},c.KEYS)


if __name__ == "__main__":
    unittest.main()
