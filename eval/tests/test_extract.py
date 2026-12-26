from chaox_eval.extract import code_blocks, fence


def test_python_py_and_untagged_blocks_count() -> None:
    reply = (
        "Intro\n```python\na = 1\n```\ntext\n```py\nb = 2\n```\n```\nc = 3\n```\n"
        "```bash\nchaox run sim.py\n```\n```json\n{}\n```\n"
    )
    assert code_blocks(reply) == ["a = 1", "b = 2", "c = 3"]


def test_language_tags_are_case_insensitive_and_trimmed() -> None:
    assert code_blocks("```Python  \nx = 1\n```") == ["x = 1"]
    assert code_blocks("```python3\nx = 1\n```") == []


def test_an_unclosed_block_at_the_end_counts_whatever_its_tag() -> None:
    assert code_blocks("```python\ndef setup(sim):\n    pass\n") == ["def setup(sim):\n    pass"]
    assert code_blocks("```text\nx = 1") == ["x = 1"]


def test_no_code() -> None:
    assert code_blocks("I can't help with that.") == []
    assert code_blocks("```python") == []
    assert code_blocks("```python\n\n```") == []


def test_fence() -> None:
    assert fence("x = 1") == "```python\nx = 1\n```"
    assert code_blocks(fence("x = 1")) == ["x = 1"]
