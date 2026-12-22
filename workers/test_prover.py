"""python -m pytest workers/test_prover.py

to_json: what the orchestrator's JSON.parse would get wrong comes back as a repr string.
"""
import json

from workers.prover import to_json


def test_huge_int_is_its_repr():
    huge = 10**309  # past float max: JSON.parse would make it Infinity, written back as null
    assert to_json(huge) == repr(huge)
    assert to_json(-huge) == repr(-huge)
    assert to_json({"value": huge, "items": [huge]}) == {"value": repr(huge), "items": [repr(huge)]}
    assert json.loads(json.dumps(to_json({"value": huge}))) == {"value": str(huge)}


def test_ints_up_to_2_53_stay_ints():
    for n in (0, 7, -7, 2**53, -(2**53)):
        assert to_json(n) == n and type(to_json(n)) is int
    assert to_json(2**53 + 1) == str(2**53 + 1)
    assert to_json(True) is True and to_json(False) is False


def test_other_values_unchanged():
    assert to_json(None) is None
    assert to_json("x") == "x"
    assert to_json(1.5) == 1.5
    assert to_json(float("inf")) == "inf"
    assert to_json((1, [2])) == [1, [2]]
    assert to_json({1: 2}) == "{1: 2}"
