"""B2 part 2: CrossHair contract for chunk_text (plain Python string code). Run from the repo root:

python -m workers.sandbox --target targets/quant-assistant.yaml --work .np-work --job b2-crosshair
crosshair check workers.experiments.crosshair_targets.chunks_keep_text --report_all --per_condition_timeout 120 --unblock=os.mkdir

--unblock=os.mkdir is needed because the target's config.py creates folders (in the worktree) on import.

"Confirmed over all paths" is the only result that counts as proven. The first command prepares
the sandbox worktree; CrossHair forbids subprocesses (git), so this module only puts it on sys.path.
The pandas target is in crosshair_pandas.py, so importing pandas cannot affect this check.
"""
from pathlib import Path

from workers.sandbox import activate

WORK = Path(".np-work").resolve()
activate(WORK / "worktrees" / "b2-crosshair", WORK / "stubs")

from rag.ingest import chunk_text  # noqa: E402


def chunks_keep_text(text: str, size: int, overlap: int) -> list[str]:
    """Joining the chunks never loses a non-whitespace character.

    overlap < size because chunk_text never returns otherwise.

    pre: 1 <= size <= 200
    pre: 0 <= overlap < size
    post: all(c in ''.join(__return__) for c in text if not c.isspace())
    """
    return chunk_text(text, size=size, overlap=overlap)
