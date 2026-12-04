"""
Calculated check points: a value the system works out from others on the same stage, never typed.

A formula is written by whoever sets up the stage, over the short names they give the check points:

    gross - tare                net weight of one drum
    SUM(net)                    the total over every row of the drum table
    AVG(w1:w20)                 the mean of twenty tablet weights on one row
    after / before * 100        a percentage yield
    ROUND(loss / before * 100, 2)

Numbers, + - * / (also × and ÷), brackets, and SUM, AVG (or AVERAGE, MEAN), MIN, MAX, COUNT, ROUND
and ABS. `w1:w20` stands for w1, w2, … w20. Names are matched without regard to case.

Where a formula sits decides what a name means. On a row of a table, a name of that table's columns
is that row's value. Anywhere else, a column of a table is read only through SUM, AVG, MIN, MAX or
COUNT, over all its rows. A name of a step written once is that one value, anywhere.

Nothing is evaluated with Python's eval: the text is read by the small parser here and worked out
with Decimal. A value that cannot be worked out yet (a value missing, a division by zero) is None.
"""
import re
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation, localcontext

AGGREGATES = {"SUM", "AVG", "AVERAGE", "MEAN", "MIN", "MAX", "COUNT"}
FUNCTIONS = AGGREGATES | {"ROUND", "ABS"}
CODE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,29}$")
MAX_LENGTH = 500
MAX_RANGE = 100

_TOKEN = re.compile(r"\s*(?:(?P<num>\d+(?:\.\d+)?|\.\d+)|(?P<name>[A-Za-z_][A-Za-z0-9_]*)|(?P<op>[-+*/(),:×÷]))")


class FormulaError(Exception):
    """A formula that cannot be read or does not fit its stage. The message is for whoever wrote it."""


def check_code(code: str, what: str) -> str:
    """A short name for formulas, checked: a letter, then letters, digits or _, at most 30, not a function."""
    code = (code or "").strip()
    if not code:
        return ""
    if not CODE.match(code):
        raise FormulaError(f"The short name of {what} must start with a letter and use only letters, digits "
                           "and _ (at most 30), such as gross or w1.")
    if code.upper() in FUNCTIONS:
        raise FormulaError(f"{code} is the name of a function; give {what} another short name.")
    return code


def _tokens(text: str) -> list[tuple[str, str]]:
    out, at = [], 0
    text = text.rstrip()
    while at < len(text):
        m = _TOKEN.match(text, at)
        if not m or m.end() == at:
            raise FormulaError(f"“{text[at:at + 10].strip()}” is not something a formula can use.")
        kind = m.lastgroup
        value = m.group(kind)
        if kind == "op":
            value = {"×": "*", "÷": "/"}.get(value, value)
        out.append((kind, value))
        at = m.end()
    return out


def _expand_range(first: str, last: str) -> list[str]:
    """w1:w20 → w1 … w20: the same letters, numbered from the first to the last."""
    a = re.match(r"^([A-Za-z_][A-Za-z_]*?)(\d+)$", first)
    b = re.match(r"^([A-Za-z_][A-Za-z_]*?)(\d+)$", last)
    if not a or not b or a.group(1).lower() != b.group(1).lower():
        raise FormulaError(f"{first}:{last} must run between two numbered names, such as w1:w20.")
    lo, hi = int(a.group(2)), int(b.group(2))
    if hi < lo or hi - lo + 1 > MAX_RANGE:
        raise FormulaError(f"{first}:{last} must count up, and cover at most {MAX_RANGE} names.")
    return [f"{a.group(1)}{n}" for n in range(lo, hi + 1)]


class _Parser:
    def __init__(self, tokens):
        self.tokens, self.at = tokens, 0

    def peek(self):
        return self.tokens[self.at] if self.at < len(self.tokens) else (None, None)

    def take(self, value=None):
        kind, v = self.peek()
        if kind is None or (value is not None and v != value):
            wanted = f"“{value}”" if value else "more"
            raise FormulaError(f"The formula ends early: {wanted} was expected." if kind is None
                               else f"“{v}” is in the wrong place: {wanted} was expected.")
        self.at += 1
        return kind, v

    def expression(self):
        node = self.term()
        while self.peek()[1] in ("+", "-"):
            _, op = self.take()
            node = ("bin", op, node, self.term())
        return node

    def term(self):
        node = self.factor()
        while self.peek()[1] in ("*", "/"):
            _, op = self.take()
            node = ("bin", op, node, self.factor())
        return node

    def factor(self):
        kind, value = self.peek()
        if value == "-":
            self.take()
            return ("neg", self.factor())
        if value == "+":
            self.take()
            return self.factor()
        if value == "(":
            self.take()
            node = self.expression()
            self.take(")")
            return node
        if kind == "num":
            self.take()
            return ("num", Decimal(value))
        if kind == "name":
            self.take()
            if self.peek()[1] == "(":
                fn = value.upper()
                if fn not in FUNCTIONS:
                    raise FormulaError(f"{value} is not a function a formula can use. "
                                       "Use SUM, AVG, MIN, MAX, COUNT, ROUND or ABS.")
                self.take("(")
                args = self.arguments()
                self.take(")")
                return ("call", fn, args)
            return ("name", value.lower())
        if kind is None:
            raise FormulaError("The formula ends early.")
        raise FormulaError(f"“{value}” is in the wrong place.")

    def arguments(self):
        args = []
        while True:
            kind, value = self.peek()
            nxt = self.tokens[self.at + 1][1] if self.at + 1 < len(self.tokens) else None
            if kind == "name" and nxt == ":":
                self.take()
                self.take(":")
                _, last = self.take()
                args += [("name", n.lower()) for n in _expand_range(value, last)]
            else:
                args.append(self.expression())
            if self.peek()[1] != ",":
                return args
            self.take(",")


def parse(text: str):
    """The formula as a tree. Raises FormulaError, in words, when it cannot be read."""
    text = (text or "").strip()
    if not text:
        raise FormulaError("Write the formula, such as gross - tare.")
    if len(text) > MAX_LENGTH:
        raise FormulaError(f"Keep a formula to {MAX_LENGTH} characters.")
    parser = _Parser(_tokens(text))
    node = parser.expression()
    if parser.at < len(parser.tokens):
        raise FormulaError(f"“{parser.tokens[parser.at][1]}” is in the wrong place.")
    _check_calls(node)
    return node


def _check_calls(node):
    kind = node[0]
    if kind == "call":
        fn, args = node[1], node[2]
        if not args:
            raise FormulaError(f"{fn} needs something to work on.")
        if fn == "ROUND" and len(args) not in (1, 2):
            raise FormulaError("ROUND takes a value and, if wanted, the number of decimals: ROUND(x, 2).")
        if fn == "ABS" and len(args) != 1:
            raise FormulaError("ABS takes one value.")
        for a in args:
            _check_calls(a)
    elif kind == "bin":
        _check_calls(node[2])
        _check_calls(node[3])
    elif kind == "neg":
        _check_calls(node[1])


def names(node) -> list[tuple[str, bool]]:
    """Every name the formula reads, with whether it stands directly inside SUM, AVG, MIN, MAX or COUNT."""
    out = []

    def walk(n, direct_in_aggregate=False):
        kind = n[0]
        if kind == "name":
            out.append((n[1], direct_in_aggregate))
        elif kind == "neg":
            walk(n[1])
        elif kind == "bin":
            walk(n[2])
            walk(n[3])
        elif kind == "call":
            for a in n[2]:
                walk(a, n[1] in AGGREGATES)

    walk(node)
    return out


def evaluate(node, scalar, column):
    """
    The formula worked out, or None when it cannot be yet. `scalar(name)` is a value here (or None);
    `column(name)` is the list of a table column's values when the name is read over all its rows
    from here, else None.
    """
    with localcontext() as ctx:
        ctx.prec = 28
        try:
            return _eval(node, scalar, column)
        except (InvalidOperation, ZeroDivisionError, ArithmeticError):
            return None


def _eval(n, scalar, column):
    kind = n[0]
    if kind == "num":
        return n[1]
    if kind == "name":
        return scalar(n[1])
    if kind == "neg":
        v = _eval(n[1], scalar, column)
        return None if v is None else -v
    if kind == "bin":
        a, b = _eval(n[2], scalar, column), _eval(n[3], scalar, column)
        if a is None or b is None:
            return None
        op = n[1]
        if op == "+":
            return a + b
        if op == "-":
            return a - b
        if op == "*":
            return a * b
        if b == 0:
            return None
        return a / b
    fn, args = n[1], n[2]
    if fn in AGGREGATES:
        values: list[Decimal] = []
        for a in args:
            listed = column(a[1]) if a[0] == "name" else None
            if listed is not None:
                values += [v for v in listed if v is not None]
                continue
            v = _eval(a, scalar, column)
            if v is None:
                return None  # one value of the list is missing: the result is not known yet
            values.append(v)
        if fn == "COUNT":
            return Decimal(len(values))
        if not values:
            return None
        if fn == "SUM":
            return sum(values, Decimal(0))
        if fn in ("AVG", "AVERAGE", "MEAN"):
            return sum(values, Decimal(0)) / len(values)
        return min(values) if fn == "MIN" else max(values)
    v = _eval(args[0], scalar, column)
    if v is None:
        return None
    if fn == "ABS":
        return abs(v)
    places = 0
    if len(args) == 2:
        p = _eval(args[1], scalar, column)
        if p is None:
            return None
        places = max(0, min(int(p), 6))
    return v.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
