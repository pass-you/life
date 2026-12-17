# -*- coding: utf-8 -*-
"""临时构建包装：notes 经 UTF-8 文件传入，避免命令行中文参数丢失。"""
import subprocess
import sys
from pathlib import Path

notes = Path(".tmp-release-notes.txt").read_text(encoding="utf-8").strip()
r = subprocess.run([sys.executable, "-X", "utf8", "build.py",
                    "--bump", "patch", "--notes", notes])
sys.exit(r.returncode)
