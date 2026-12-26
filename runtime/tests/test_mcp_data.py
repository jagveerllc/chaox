"""chaox mcp's data files (C16): put_data_file, get_data_file, delete_data_file, get_simulation's data_files, files
per version in .chaox/simulations/<id>/, and checks, runs and sweeps that get a saved simulation's files."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
import textwrap
from pathlib import Path

import pytest

pytest.importorskip("mcp")

from test_mcp import call, connect

pytestmark = pytest.mark.anyio

TABLE = "x,y\n1,2\n3,4\n"
READER = textwrap.dedent(
    """
    import numpy as np

    import chaox as cx

    TABLE = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)
    params = cx.params(k=cx.number(1.0, min=0, max=10))
    cx.settings(steps=3)

    def setup(sim):
        sim.total = 0.0

    def step(sim, dt):
        sim.total += float(TABLE[:, 1].sum()) * sim.params.k
        cx.metric("total", sim.total)

    def summary(sim):
        return {"total": sim.total, "files": cx.data_files()}
    """
).lstrip()


@pytest.fixture
def anyio_backend():
    return "asyncio"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


async def saved(client, code: str = READER, name: str = "Reader") -> str:
    result, text, error = await call(client, "save_simulation", {"code": code, "name": name})
    assert not error, text
    return result["simulation_id"]


async def ok(client, name: str, arguments: dict):
    result, text, error = await call(client, name, arguments)
    assert not error, text
    return result, text


async def test_put_get_and_delete(tmp_path):
    root = tmp_path / "p"
    async with connect(root) as client:
        sid = await saved(client)
        empty, _ = await ok(client, "get_simulation", {"simulation_id": sid})
        assert empty["data_files"] == []
        put, text = await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        assert put["simulation_id"] == sid and put["version"] == 1
        assert {k: put["file"][k] for k in ("name", "size", "sha256")} == {
            "name": "table.csv",
            "size": len(TABLE),
            "sha256": sha(TABLE.encode()),
        }
        assert put["file"]["uploaded_at"].endswith("Z") and put["data_files"] == [put["file"]]
        assert "cx.data('table.csv')" in text
        blob = bytes(range(256))
        await ok(
            client,
            "put_data_file",
            {"simulation_id": sid, "name": "blob.bin", "base64": base64.b64encode(blob).decode()},
        )
        got, got_text = await ok(client, "get_simulation", {"simulation_id": sid})
        head, head_text = await ok(client, "get_data_file", {"simulation_id": sid, "name": "table.csv"})
        binary, binary_text = await ok(client, "get_data_file", {"simulation_id": sid, "name": "blob.bin"})
        left, _ = await ok(client, "delete_data_file", {"simulation_id": sid, "name": "blob.bin"})
        gone, gone_text, gone_error = await call(client, "delete_data_file", {"simulation_id": sid, "name": "blob.bin"})
    files = {f["name"]: f for f in got["data_files"]}
    assert list(files) == ["blob.bin", "table.csv"]
    assert files["table.csv"]["preview"] == TABLE and "preview" not in files["blob.bin"]
    assert files["blob.bin"]["sha256"] == sha(blob) and files["blob.bin"]["size"] == 256
    assert "table.csv (12 bytes)" in got_text and "x,y" in got_text
    data = root / "simulations" / sid / "data"
    assert head == {
        "name": "table.csv",
        "size": 12,
        "sha256": sha(TABLE.encode()),
        "truncated": False,
        "text": TABLE,
        "path": str((data / "table.csv").resolve()),
    }
    assert head_text.endswith(TABLE)
    assert "text" not in binary and binary["truncated"] is False and "isn't UTF-8 text" in binary_text
    assert [f["name"] for f in left["data_files"]] == ["table.csv"]
    assert gone_error and gone["error"]["code"] == "not-found" and "data files: table.csv" in gone_text
    assert sorted(p.name for p in data.iterdir()) == ["table.csv"]
    # Written read-only: a run reads them, it doesn't change them.
    assert stat.S_IMODE((data / "table.csv").stat().st_mode) == 0o444


async def test_replacing_a_file_and_previews(tmp_path):
    lines = "".join(f"row {i}\n" for i in range(1, 41))
    wide = "é" * 1500  # 3000 bytes: the preview stops at 2 KB without cutting a character
    async with connect(tmp_path / "p") as client:
        sid = await saved(client)
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": "old\n"})
        again, _ = await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "lines.txt", "text": lines})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "wide.txt", "text": wide})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "empty.txt", "text": ""})
        nul = base64.b64encode(b"a\x00b\n").decode()
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "nul.txt", "base64": nul})
        got, _ = await ok(client, "get_simulation", {"simulation_id": sid})
        cut, _ = await ok(client, "get_data_file", {"simulation_id": sid, "name": "wide.txt", "max_bytes": 5})
        small, _ = await ok(client, "get_data_file", {"simulation_id": sid, "name": "lines.txt", "max_bytes": 12})
    assert again["file"]["sha256"] == sha(TABLE.encode()) and len(again["data_files"]) == 1
    previews = {f["name"]: f.get("preview") for f in got["data_files"]}
    assert previews["lines.txt"] == "".join(f"row {i}\n" for i in range(1, 21))
    assert previews["wide.txt"] == "é" * 1024 and previews["empty.txt"] == "" and previews["nul.txt"] is None
    assert cut["text"] == "éé" and cut["truncated"] is True and cut["size"] == 3000
    assert small["text"] == "row 1\nrow 2\n" and small["truncated"] is True


@pytest.mark.parametrize(
    ("arguments", "code", "message"),
    [
        ({"name": "a.csv"}, "invalid-input", "one of them"),
        ({"name": "a.csv", "text": "a", "base64": "YQ=="}, "invalid-input", "one of them"),
        ({"name": "a.csv", "base64": "not base64!"}, "invalid-input", "isn't valid base64"),
        ({"name": "a.csv", "base64": "YQ"}, "invalid-input", "isn't valid base64"),
        ({"name": "a.csv", "text": "\ud800"}, "invalid-input", "isn't valid Unicode"),
        ({"name": "a.csv\n", "text": "a"}, "invalid-input", "isn't a data file name"),
        ({"name": "../a.csv", "text": "a"}, "invalid-input", "name"),
        ({"name": "a.", "text": "a"}, "invalid-input", "name"),
        ({"name": "a.csv", "base64": base64.b64encode(bytes(5 * 1024 * 1024 + 1)).decode()}, "too-large", "5 MB"),
    ],
)
async def test_put_refuses(tmp_path, arguments, code, message):
    async with connect(tmp_path / "p") as client:
        sid = await saved(client)
        result, text, error = await call(client, "put_data_file", {"simulation_id": sid, **arguments})
        got, _ = await ok(client, "get_simulation", {"simulation_id": sid})
    assert error and result["error"]["code"] == code and message in text
    assert got["data_files"] == []


async def test_not_found(tmp_path):
    async with connect(tmp_path / "p") as client:
        sid = await saved(client)
        missing_sim, _, e1 = await call(
            client, "put_data_file", {"simulation_id": "no-such-0000", "name": "a.csv", "text": "a"}
        )
        missing_file, text, e2 = await call(client, "get_data_file", {"simulation_id": sid, "name": "a.csv"})
        missing_version, _, e3 = await call(
            client, "get_data_file", {"simulation_id": sid, "name": "a.csv", "version": 9}
        )
        missing_delete, _, e4 = await call(client, "delete_data_file", {"simulation_id": "no-such-0000", "name": "a"})
    assert all((e1, e2, e3, e4))
    for result in (missing_sim, missing_file, missing_version, missing_delete):
        assert result["error"]["code"] == "not-found"
    assert "it has no data files" in text


async def test_limits(tmp_path):
    async with connect(tmp_path / "p", max_data_files=2, max_data_bytes=10) as client:
        sid = await saved(client)
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "a", "text": "12345"})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "b", "text": "1234"})
        third, _, e1 = await call(client, "put_data_file", {"simulation_id": sid, "name": "c", "text": "1"})
        bigger, _, e2 = await call(client, "put_data_file", {"simulation_id": sid, "name": "b", "text": "123456"})
        replaced, _ = await ok(client, "put_data_file", {"simulation_id": sid, "name": "b", "text": "12345"})
    assert e1 and third["error"]["code"] == "limit-reached"
    assert third["error"]["detail"] == {"limit": "max_data_files", "max": 2}
    assert e2 and bigger["error"]["code"] == "limit-reached"
    assert bigger["error"]["detail"] == {"limit": "max_data_bytes", "max": 10}
    assert [f["size"] for f in replaced["data_files"]] == [5, 5]


async def test_versions_keep_their_files(tmp_path):
    root = tmp_path / "p"
    async with connect(root) as client:
        sid = await saved(client)
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        v2, _ = await ok(
            client, "save_simulation", {"code": READER, "name": "Reader", "simulation_id": sid, "new_version": True}
        )
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": "x,y\n1,100\n"})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "v2.txt", "text": "new\n"})
        v1_files, _ = await ok(client, "get_simulation", {"simulation_id": sid, "version": 1})
        v2_files, _ = await ok(client, "get_simulation", {"simulation_id": sid})
        old_run, _ = await ok(client, "run_simulation", {"simulation_id": sid, "version": 1, "seed": 1})
        new_run, _ = await ok(client, "run_simulation", {"simulation_id": sid, "seed": 1})
        draft, _ = await ok(client, "run_simulation", {"simulation_id": sid, "version": 1, "code": READER, "seed": 1})
        v1_only, _, error = await call(client, "get_data_file", {"simulation_id": sid, "name": "v2.txt", "version": 1})
    assert v2["version"] == 2
    assert [f["name"] for f in v1_files["data_files"]] == ["table.csv"]
    assert v1_files["data_files"][0]["sha256"] == sha(TABLE.encode())
    assert [f["name"] for f in v2_files["data_files"]] == ["table.csv", "v2.txt"]
    assert old_run["summary"] == {"total": 18.0, "files": ["table.csv"]}
    assert new_run["summary"] == {"total": 300.0, "files": ["table.csv", "v2.txt"]}
    assert draft["summary"] == old_run["summary"]
    assert error and v1_only["error"]["code"] == "not-found"
    locked = root / "simulations" / sid / "versions" / "1" / "data" / "table.csv"
    assert locked.read_text() == TABLE and stat.S_IMODE(locked.stat().st_mode) == 0o444


async def test_checks_runs_and_sweeps_get_the_files(tmp_path):
    root = tmp_path / "p"
    async with connect(root) as client:
        sid = await saved(client)
        alone, alone_text, _ = await call(client, "check_simulation", {"code": READER})
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        with_files, _ = await ok(client, "check_simulation", {"code": READER, "simulation_id": sid})
        unknown, _, unknown_error = await call(
            client, "check_simulation", {"code": READER, "simulation_id": "no-such-0000"}
        )
        run, _ = await ok(client, "run_simulation", {"simulation_id": sid, "seed": 2})
        scratch, scratch_text = await ok(client, "run_simulation", {"code": READER, "seed": 2})
        sweep, _ = await ok(
            client, "sweep", {"simulation_id": sid, "axes": {"k": [1, 2]}, "metrics": ["total"], "wait_seconds": 25}
        )
    assert alone["ok"] is False
    problems = alone["problems"]
    assert problems[0]["severity"] == "warning" and problems[0]["data_file"] == "table.csv"
    assert problems[1]["severity"] == "error" and problems[1]["data_file"] == "table.csv"
    assert "reads data file 'table.csv'" in alone_text
    assert with_files["ok"] is True and with_files["problems"] == []
    assert unknown_error and unknown["error"]["code"] == "not-found"
    assert run["status"] == "completed" and run["summary"]["total"] == 18.0
    manifest = json.loads(base64.b64decode(run["recording"]["inline"]["run.json"]))
    assert manifest["data"] == {"files": [{"name": "table.csv", "size": 12, "sha256": sha(TABLE.encode())}]}
    assert scratch["status"] == "failed" and scratch["error"]["data_file"] == "table.csv"
    # Code alone runs without data files (PROD A2): the error says how to give it one.
    assert scratch["error"]["message"].endswith(
        "; this simulation has no data files. Code alone runs without data files: save it with save_simulation, "
        "put_data_file 'table.csv' (and any other file it reads), then run it with simulation_id."
    )
    assert scratch["error"]["message"] in scratch_text
    assert sweep["status"] == "completed", sweep
    assert [p["metrics"]["summary.total"]["mean"] for p in sweep["points"]] == [18.0, 36.0]


async def test_save_says_which_files_the_code_lacks(tmp_path):
    async with connect(tmp_path / "p") as client:
        result, text, error = await call(client, "save_simulation", {"code": READER, "name": "Reader"})
        sid = result["simulation_id"]
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        _, again, _ = await call(client, "save_simulation", {"code": READER, "name": "Reader", "simulation_id": sid})
    # Saving only reads the code, so code that reads a file not put yet is saved (a server's check doesn't refuse it).
    assert not error and "reads data files it doesn't have yet: 'table.csv'" in text
    assert "doesn't have yet" not in again


def _link(path: Path, target: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(target)


async def test_data_files_are_never_read_or_written_through_links(tmp_path):
    secret = tmp_path / "secret.csv"
    secret.write_text("password\n")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    root = tmp_path / "p"
    async with connect(root) as client:
        sid = await saved(client)
        data = root / "simulations" / sid / "data"
        await ok(client, "put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
        _link(data / "linked.csv", secret)
        got, got_text = await ok(client, "get_simulation", {"simulation_id": sid})
        read, _, read_error = await call(client, "get_data_file", {"simulation_id": sid, "name": "linked.csv"})
        put, _, put_error = await call(
            client, "put_data_file", {"simulation_id": sid, "name": "linked.csv", "text": "overwritten\n"}
        )
        deleted, _, delete_error = await call(client, "delete_data_file", {"simulation_id": sid, "name": "linked.csv"})
        # The data directory itself as a link: refused.
        for entry in data.iterdir():
            entry.unlink()
        data.rmdir()
        _link(data, elsewhere)
        linked_put, linked_text, linked_error = await call(
            client, "put_data_file", {"simulation_id": sid, "name": "a.csv", "text": "a\n"}
        )
        linked_get, _, linked_get_error = await call(client, "get_simulation", {"simulation_id": sid})
        linked_run, _, linked_run_error = await call(client, "run_simulation", {"simulation_id": sid})
    assert [f["name"] for f in got["data_files"]] == ["table.csv"] and "password" not in got_text
    assert read_error and read["error"]["code"] == "not-found"
    assert put_error and put["error"]["code"] == "unavailable" and secret.read_text() == "password\n"
    assert delete_error and deleted["error"]["code"] == "not-found" and secret.exists()
    assert linked_error and linked_put["error"]["code"] == "unavailable" and "symbolic link" in linked_text
    assert linked_get_error and linked_get["error"]["code"] == "unavailable"
    assert linked_run_error and linked_run["error"]["code"] == "unavailable"
    assert list(elsewhere.iterdir()) == []


async def test_files_put_outside_the_server_are_listed_by_the_same_rule(tmp_path):
    root = tmp_path / "p"
    async with connect(root) as client:
        sid = await saved(client)
        data = root / "simulations" / sid / "data"
        data.mkdir()
        (data / "table.csv").write_text(TABLE)
        (data / "bad name.csv").write_text("a\n")
        (data / "sub").mkdir()
        os.chmod(data / "table.csv", 0o644)
        got, _ = await ok(client, "get_simulation", {"simulation_id": sid})
        run, _ = await ok(client, "run_simulation", {"simulation_id": sid, "seed": 1})
    assert [f["name"] for f in got["data_files"]] == ["table.csv"]
    assert run["summary"]["files"] == ["table.csv"]
