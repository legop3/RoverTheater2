"""Reporting checks without starting production services."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest
from unittest.mock import patch
from acceptance import Acceptance, run_lab


class ReportTests(unittest.TestCase):
    def test_nested_household_evidence_is_linked_on_failure(self):
        with TemporaryDirectory() as directory:
            suite=object.__new__(Acceptance)
            suite.directory=Path(directory)
            evidence=suite.directory/"households-20"/"example"
            evidence.mkdir(parents=True)
            for filename in ("summary.md","report.json","docker.log"):
                (evidence/filename).touch()
            source={"revision":"abc","worktree_sha256":"unchanged"}
            suite.report={"source":source,"seed":1,"stages":[
                {"name":"households-20","result":"failed","log":"households-20.log","error":"missing catalog"}]}
            with patch("acceptance.source_identity",return_value=source):
                self.assertFalse(suite.finish())
            report=(suite.directory/"summary.md").read_text()
            self.assertIn("missing catalog",report)
            self.assertIn("households-20/example/report.json",report)

    def test_interrupt_waits_for_household_cleanup(self):
        with patch("acceptance.subprocess.Popen") as start:
            child = start.return_value.__enter__.return_value
            child.wait.side_effect = [KeyboardInterrupt, 1]
            child.poll.return_value = None
            with self.assertRaises(KeyboardInterrupt):
                run_lab(["python3","lab/integrated/operational.py"],None)
            self.assertTrue(start.call_args.kwargs["start_new_session"])
            child.terminate.assert_called_once()
            self.assertEqual(child.wait.call_count,2)

    def test_report_links_and_source_drift(self):
        with TemporaryDirectory() as directory:
            suite = object.__new__(Acceptance)
            suite.directory = Path(directory)
            source = {"revision":"abc", "worktree_sha256":"before"}
            suite.report = {"source":source,"seed":1,"stages":[
                {"name":"integrated","result":"passed","log":"integrated.log","seconds":2}]}
            (suite.directory/"integrated.json").write_text("{}")
            with patch("acceptance.source_identity", return_value=source):
                self.assertTrue(suite.finish())
            self.assertIn("[integrated.json](integrated.json)",(suite.directory/"summary.md").read_text())
            with patch("acceptance.source_identity",return_value={**source,"worktree_sha256":"after"}):
                self.assertFalse(suite.finish())
                result = json.loads((suite.directory/"summary.json").read_text())
                self.assertEqual(result["result"],"source-changed")
                self.assertEqual(result["source_at_finish"]["worktree_sha256"],"after")
                suite.report["stages"][0]["result"]="failed"
                self.assertFalse(suite.finish())
                self.assertEqual(suite.report["result"],"failed")


if __name__ == "__main__":
    unittest.main()
