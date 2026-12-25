#!/usr/bin/env python3
"""timemachine: explain why a function/line range looks the way it does.

Usage: timemachine.py why path/to/file.py:symbol_or_START,END [--repo DIR] [--no-gh]
"""
import argparse
import json
import re
import subprocess
import sys

REC = "\x1e"
FIELD = "\x1f"
FIX_RE = re.compile(r"\b(fix|bug|regress|hotfix|revert|crash|patch)\w*", re.I)
FEAT_RE = re.compile(r"\b(add|introduce|implement|support|feat)\w*", re.I)
REFACTOR_RE = re.compile(r"\b(refactor|cleanup|clean up|rename|simplify|move)\w*", re.I)
PR_RE = re.compile(r"#(\d+)")


def run(args, cwd):
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(r.stderr.strip() or f"command failed: {' '.join(args)}")
    return r.stdout


def history(repo, path, target):
    fmt = REC + FIELD.join(["%h", "%an", "%ad", "%s", "%b"]) + REC
    spec = f"{target}:{path}" if "," in target else f":{target}:{path}"
    out = run(["git", "log", "--date=short", f"--format={fmt}", "-L", spec], repo)
    commits = []
    for m in re.finditer(REC + "(.*?)" + REC, out, re.S):
        sha, author, date, subject, body = m.group(1).split(FIELD)
        commits.append(dict(sha=sha, author=author, date=date,
                            subject=subject, body=body.strip()))
    return commits


def classify(c):
    text = c["subject"] + " " + c["body"]
    if FIX_RE.search(text):
        return "fix"
    if REFACTOR_RE.search(text):
        return "refactor"
    if FEAT_RE.search(text):
        return "feature"
    return "change"


def pr_context(repo, num):
    r = subprocess.run(["gh", "pr", "view", num, "--json", "title,body"],
                       cwd=repo, capture_output=True, text=True)
    if r.returncode != 0:
        return None
    d = json.loads(r.stdout)
    return d["title"], (d.get("body") or "").strip().splitlines()[:3]


def main():
    ap = argparse.ArgumentParser(prog="timemachine")
    sub = ap.add_subparsers(dest="cmd", required=True)
    w = sub.add_parser("why")
    w.add_argument("target", help="file:symbol or file:START,END")
    w.add_argument("--repo", default=".")
    w.add_argument("--no-gh", action="store_true")
    a = ap.parse_args()

    path, _, target = a.target.rpartition(":")
    if not path:
        sys.exit("target must look like file:symbol or file:START,END")
    commits = history(a.repo, path, target)
    if not commits:
        sys.exit("no history found")

    kinds = [classify(c) for c in commits]
    fixes = kinds.count("fix")
    print(f"\n{a.target}: {len(commits)} commits, {len({c['author'] for c in commits})} authors, "
          f"{commits[-1]['date']} -> {commits[0]['date']}")
    print(f"Origin: {commits[-1]['subject']} ({commits[-1]['author']})")
    risk = "HIGH" if fixes >= 3 or fixes / len(commits) > .5 else "MEDIUM" if fixes else "LOW"
    print(f"Risk: {risk} ({fixes} of {len(commits)} changes were fixes)\n")

    for c, k in zip(reversed(commits), reversed(kinds)):
        print(f"{c['date']}  [{k:<8}] {c['sha']}  {c['subject']}  - {c['author']}")
        if not a.no_gh:
            for n in dict.fromkeys(PR_RE.findall(c["subject"] + " " + c["body"])):
                ctx = pr_context(a.repo, n)
                if ctx:
                    print(f"    PR #{n}: {ctx[0]}")
                    for line in ctx[1]:
                        print(f"      {line}")
    print()


if __name__ == "__main__":
    main()
