#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人生日历 · 一键构建桌面端 + 安卓端

用法：
  python build.py                # 按当前版本构建
  python build.py --bump patch   # 自动递增补丁版本后构建
  python build.py --bump minor
  python build.py --no-cache     # 强制重跑 PyInstaller（升级依赖库后用）
  python build.py --bump major
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import zipfile
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TOOLS = ROOT / ".tools"
JDK = TOOLS / "jdk-17.0.21.1+2"
GRADLE = TOOLS / "gradle-8.7" / "bin" / "gradle.bat"
RELEASE = ROOT / "release"
VERSION_FILE = ROOT / "desktop" / "version.json"

KEYSTORE = ROOT / "android" / "keystore" / "life.jks"
KEYSTORE_PASSWORD = "lifecalendar"
KEY_ALIAS = "life"


def current_version() -> str:
    try:
        return json.loads(VERSION_FILE.read_text(encoding="utf-8"))["version"]
    except Exception:
        return "0.0.0"


def write_version(version: str) -> None:
    VERSION_FILE.write_text(json.dumps({"version": version}, ensure_ascii=False, indent=2), encoding="utf-8")
    # 同步到安卓 build.gradle
    gradle = ROOT / "android" / "app" / "build.gradle"
    text = gradle.read_text(encoding="utf-8")
    text = text.replace('versionName "1.0.0"', 'versionName "%s"' % version)
    text = text.replace("versionName \"1.0.0\"", 'versionName "%s"' % version)
    # 用正则替换更可靠
    import re
    text = re.sub(r'versionName\s+"[^"]*"', 'versionName "%s"' % version, text)
    text = re.sub(r'versionCode\s+\d+', 'versionCode %d' % version_code(version), text)
    gradle.write_text(text, encoding="utf-8")


def version_code(version: str) -> int:
    parts = [int(x) for x in version.split(".")]
    while len(parts) < 3:
        parts.append(0)
    # 每段占 3 位十进制（旧公式每段 2 位，patch≥100 会与 minor 进位碰撞）；
    # 段值超界直接报错，防止再次出现 1.2.100 == 1.3.0 这类升级链断裂。
    if any(p < 0 or p >= 1000 for p in parts[:3]):
        raise SystemExit("版本号 %s 的段值超出 0-999，versionCode 会碰撞" % version)
    return parts[0] * 1000000 + parts[1] * 1000 + parts[2]


def bump(version: str, level: str) -> str:
    parts = [int(x) for x in version.split(".")]
    while len(parts) < 3:
        parts.append(0)
    if level == "major":
        parts[0] += 1
        parts[1] = 0
        parts[2] = 0
    elif level == "minor":
        parts[1] += 1
        parts[2] = 0
    else:
        parts[2] += 1
    return ".".join(str(x) for x in parts)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(cmd: list[str], cwd: Path | None = None, env_extra: dict | None = None) -> None:
    import os
    env = os.environ.copy()
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(cmd, cwd=cwd, env=env)
    if proc.returncode != 0:
        raise SystemExit("命令失败（exit %d）：%s" % (proc.returncode, " ".join(str(c) for c in cmd)))


def exe_cache_key() -> str:
    """exe 构建缓存键：main.py / spec / 图标 / Python / PyInstaller 变了才重打包。

    依赖库升级不在键内；升级运行时库后用 --no-cache 强制重建。
    """
    h = hashlib.sha256()
    h.update(sys.version.encode("utf-8"))
    try:
        import importlib.metadata as im
        h.update(im.version("pyinstaller").encode("utf-8"))
    except Exception:
        pass
    for p in (ROOT / "desktop" / "main.py", ROOT / "desktop" / "life.spec",
              ROOT / "assets" / "favicon.ico"):
        if p.is_file():
            h.update(p.read_bytes())
    return h.hexdigest()


def refresh_datas(app_folder: Path) -> None:
    """缓存命中时只同步 datas（网页资源 / 版本号 / 投屏枢纽），exe 与运行时原样复用。"""
    internal = app_folder / "_internal"
    shutil.copy2(ROOT / "index.html", internal / "index.html")
    shutil.copy2(VERSION_FILE, internal / "version.json")
    shutil.copy2(ROOT / "cast_hub.py", internal / "cast_hub.py")
    if (internal / "assets").exists():
        shutil.rmtree(internal / "assets")
    shutil.copytree(ROOT / "assets", internal / "assets")


def zip_entries(zip_path: Path) -> dict:
    """{包内路径（去掉包装层）: sha256}，用于新旧更新包的增量对比。"""
    out = {}
    prefix = "人生日历/"
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename
            if name.startswith(prefix):
                name = name[len(prefix):]
            digest = hashlib.sha256()
            with zf.open(info) as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b""):
                    digest.update(chunk)
            out[name] = digest.hexdigest()
    return out


def build_desktop(version: str, use_cache: bool = True):
    """构建桌面端：手动包 + 更新包 + 相对上一版的单级增量包（有基底时）。"""
    RELEASE.mkdir(parents=True, exist_ok=True)

    # 清理旧产物前先读上一版更新包：delta 以它为基底
    prev_version, prev_entries = None, {}
    old_update = RELEASE / "人生日历-update.zip"
    old_manifest = RELEASE / "version.json"
    if old_update.is_file() and old_manifest.is_file():
        try:
            prev_version = json.loads(old_manifest.read_text(encoding="utf-8")).get("version")
            prev_entries = zip_entries(old_update)
        except Exception:
            prev_version, prev_entries = None, {}

    dist_dir = ROOT / "desktop" / "dist"
    app_folder = dist_dir / "人生日历"
    cache_file = ROOT / "desktop" / "build" / "exe-cache.json"
    key = exe_cache_key()
    cached = False
    if use_cache and cache_file.is_file() and (app_folder / "人生日历.exe").is_file():
        try:
            cached = json.loads(cache_file.read_text(encoding="utf-8")).get("key") == key
        except Exception:
            cached = False
    if cached:
        refresh_datas(app_folder)
        print("PyInstaller 缓存命中：main.py/spec 未变，复用 exe 与运行时")
    else:
        if dist_dir.exists():
            shutil.rmtree(dist_dir)
        run([sys.executable, "-m", "PyInstaller", "--clean", "--noconfirm", "life.spec"], cwd=ROOT / "desktop")
        if not app_folder.exists():
            raise SystemExit("桌面端构建失败：找不到 " + str(app_folder))
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_file.write_text(json.dumps({"key": key}), encoding="utf-8")

    # 打包两个 zip。文件名不带版本号：资源管理器用 zip 名命名解压出来的文件夹，
    # 这样主文件夹名固定为「人生日历」，不会随版本过时；版本号由 version.json / Release 标题承担。
    # 1) 手动安装包：根级直铺，解压向导建一层文件夹里直接是项目文件，不再套娃；
    # 2) -update.zip：保留「人生日历/」包装层，旧版（1.1.x / 1.2.x）一键更新器只认这个结构，
    #    version.json 的 windows.url 指向它，存量用户自动更新不断链。
    target = RELEASE / "人生日历.zip"
    update_zip = RELEASE / "人生日历-update.zip"
    delta_zip = RELEASE / "人生日历-delta.zip"
    for z in (target, update_zip, delta_zip):
        if z.exists():
            z.unlink()

    def pack(zip_path: Path, prefix: str) -> None:
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for root_path, dirs, files in os.walk(app_folder):
                for file in files:
                    file_path = Path(root_path) / file
                    arcname = prefix + str(file_path.relative_to(app_folder)).replace("\\", "/")
                    zf.write(file_path, arcname)

    pack(target, "")
    pack(update_zip, "人生日历/")

    if not target.exists() or not update_zip.exists():
        raise SystemExit("安装包生成失败：" + str(target))

    # 单级 delta：只含变更/新增文件 + 删除清单 + 基底全量哈希表。
    # 客户端本地版本 == base 且基底哈希全部吻合才走 delta，否则回退全量。
    delta_info = None
    if prev_version and prev_version != version and prev_entries:
        new_entries = zip_entries(update_zip)
        changed = {n: h for n, h in new_entries.items() if prev_entries.get(n) != h}
        deleted = sorted(set(prev_entries) - set(new_entries))
        meta = {"base": prev_version, "version": version,
                "files": changed, "deleted": deleted, "baseFiles": prev_entries}
        with zipfile.ZipFile(delta_zip, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("delta.json", json.dumps(meta, ensure_ascii=False))
            for name in sorted(changed):
                zf.write(app_folder / name, "人生日历/" + name)
        if delta_zip.stat().st_size >= update_zip.stat().st_size:
            delta_zip.unlink()  # delta 不比全量小：没有发布价值
        else:
            delta_info = {"base": prev_version, "file": delta_zip.name,
                          "url": "release/" + delta_zip.name,
                          "size": delta_zip.stat().st_size, "sha256": sha256(delta_zip)}
    return target, update_zip, delta_info


def ensure_keystore() -> None:
    KEYSTORE.parent.mkdir(parents=True, exist_ok=True)
    if KEYSTORE.exists():
        return
    keytool = JDK / "bin" / "keytool.exe"
    run([str(keytool), "-genkeypair", "-v",
         "-keystore", str(KEYSTORE),
         "-storepass", KEYSTORE_PASSWORD,
         "-keypass", KEYSTORE_PASSWORD,
         "-alias", KEY_ALIAS,
         "-keyalg", "RSA", "-keysize", "2048", "-validity", "36500",
         "-dname", "CN=LifeCalendar,O=Personal,C=CN"])


def build_android(version: str) -> Path:
    ensure_keystore()
    gradle_props = ROOT / "android" / "app" / "build.gradle"
    text = gradle_props.read_text(encoding="utf-8")
    if "signingConfigs" not in text:
        text = text.replace(
            "    buildTypes {",
            """    signingConfigs {
        release {
            storeFile file('../keystore/life.jks')
            storePassword 'lifecalendar'
            keyAlias 'life'
            keyPassword 'lifecalendar'
        }
    }
    buildTypes {""")
        text = text.replace(
            "        release {\n            minifyEnabled false",
            "        release {\n            signingConfig signingConfigs.release\n            minifyEnabled false")
        gradle_props.write_text(text, encoding="utf-8")

    import os
    env = {"JAVA_HOME": str(JDK), "PATH": str(JDK / "bin") + os.pathsep + os.environ.get("PATH", "")}
    run([str(GRADLE), "--no-daemon", "assembleRelease"], cwd=ROOT / "android", env_extra=env)

    apk = ROOT / "android" / "app" / "build" / "outputs" / "apk" / "release" / "app-release.apk"
    if not apk.exists():
        raise SystemExit("安卓构建失败：找不到 " + str(apk))
    target = RELEASE / "人生日历.apk"
    shutil.copy2(apk, target)
    return target


def refresh_release(version: str, notes: str, win_zip: Path, update_zip: Path, apk: Path,
                    delta_info: dict | None = None) -> None:
    RELEASE.mkdir(exist_ok=True)
    # 清理旧版本文件（只保留本次产物 + version.json）
    keep = {win_zip.name, update_zip.name, apk.name, "version.json"}
    if delta_info:
        keep.add(delta_info["file"])
    for item in RELEASE.iterdir():
        if item.is_file() and item.name not in keep:
            item.unlink()
    windows = {
        # 更新器下载 -update.zip（顶层「人生日历/」包装）：1.1.x/1.2.x 旧版更新器只认这个结构；
        # 手动下载用 win_zip（根级直铺），解压一层文件夹直接项目文件。
        "file": update_zip.name,
        "url": "release/" + update_zip.name,
        "size": update_zip.stat().st_size,
        "sha256": sha256(update_zip),
    }
    if delta_info:
        # 新版更新器在本地版本 == base 时改下 delta；旧客户端只读上面的 url/sha256，不受影响。
        windows["delta"] = delta_info
    manifest = {
        "version": version,
        "notes": notes,
        "windows": windows,
        "android": {
            "file": apk.name,
            "url": "release/" + apk.name,
            "size": apk.stat().st_size,
            "sha256": sha256(apk),
        },
    }
    (RELEASE / "version.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")


def sync_android_assets() -> None:
    """网页资源同步进安卓 assets/（构建前调用，保证两端一致）。"""
    src = ROOT
    dst = ROOT / "android" / "app" / "src" / "main" / "assets"
    dst.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src / "index.html", dst / "index.html")
    if (dst / "assets").exists():
        shutil.rmtree(dst / "assets")
    shutil.copytree(src / "assets", dst / "assets")


def main() -> int:
    args = sys.argv[1:]
    level = None
    notes = ""
    if "--bump" in args:
        i = args.index("--bump")
        level = args[i + 1] if i + 1 < len(args) else "patch"
    if "--notes" in args:
        i = args.index("--notes")
        notes = args[i + 1] if i + 1 < len(args) else ""
    use_cache = "--no-cache" not in args

    version = current_version()
    if level:
        version = bump(version, level)
        write_version(version)
        print("版本：%s" % version)

    sync_android_assets()
    win_zip, update_zip, delta_info = build_desktop(version, use_cache=use_cache)
    print("桌面端：%s（手动包）+ %s（更新包）" % (win_zip.name, update_zip.name))
    if delta_info:
        print("增量包：%s（基底 %s，%.1f MB）" % (
            delta_info["file"], delta_info["base"], delta_info["size"] / 1048576))
    apk = build_android(version)
    print("安卓端：%s" % apk.name)

    refresh_release(version, notes or ("v" + version), win_zip, update_zip, apk, delta_info)
    print("release/version.json 已刷新，旧版本文件已清理")
    print("推送即可发布：git add release/ && git commit -m 'v%s' && git push origin github" % version)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
