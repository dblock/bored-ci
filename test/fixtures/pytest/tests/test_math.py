import pytest


def test_adds():
    assert 1 + 1 == 2


@pytest.mark.parametrize("value", [1, 2])
def test_is_positive(value):
    assert value > 0


class TestStrings:
    def test_upper(self):
        assert "a".upper() == "A"
