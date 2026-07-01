#!/usr/bin/env python3
"""Deterministic loop-exit consistency repair for generated Python DSA code.

Reads source on stdin, writes JSON on stdout:
    {"detected": bool, "code": <source to use>, "reason": <str>}
`code` is ALWAYS the source to use downstream. When nothing is detected -- or on
parse failure, or any ambiguity -- `code` is the input byte-for-byte and
`detected` is false. This never raises to the caller for a code-shape reason: it
fails SAFE (leave the code untouched), which is the correct failure mode here.

Target: the K-Means loop-exit desync (confirmed 0/6 fixable by prompt wording on
gpt-oss-120b). The real, reproduced shape across 6/6 fresh runs:

    labels = <init>
    for _ in range(max_iters):
        dists = <expr over centroids>
        new_labels = argmin(dists)
        if converged: break
        labels = new_labels          # labels = assignment to the OLD centroids
        for i in range(k):
            centroids[i] = ...        # centroids move AFTER labels is fixed
    return labels, centroids          # labels stale vs centroids on exhaustion

Detection (generalized, not hard-coded to labels/centroids):
  1. A function body contains a for/while loop with a `break`.
  2. A trailing `return (A, B, ...)` of 2+ bare names follows that loop.
  3. For a returned name R and another returned name M:
       a. R's last bare-name assignment is a direct statement of the loop at
          index i_R.
       b. M is written (Name or M[...] subscript, incl. inside nested blocks) at a
          direct loop statement with index > i_R -- M keeps moving after R.
       c. R's backward dependency slice within the loop references M...
       d. ...and does NOT reference R itself (R is a PURE re-derivation of M, not
          a self-referential accumulator -- this is what separates the K-Means
          desync from a correct gradient-descent co-update `w = w - lr*grad_w`).
       e. The slice references neither the loop's own target variable nor is R/M
          rewritten between the loop and the return.
     Exactly one R must qualify; 0 -> not detected, >1 -> ambiguous -> bail.

Repair: replay R's backward slice (the loop's own statements that recompute R
from the final M) verbatim, re-indented, immediately before the return. We
invent no logic; we replay what the loop already does, against the final state.
"""

import ast
import json
import sys


# ---- small AST helpers ------------------------------------------------------

def _is_name_tuple(node, min_len=2):
    return (isinstance(node, ast.Tuple)
            and len(node.elts) >= min_len
            and all(isinstance(e, ast.Name) for e in node.elts))


def _has_break(loop):
    # A break belonging to THIS loop (not a nested inner loop). Walk but stop at
    # nested For/While bodies.
    stack = list(loop.body) + list(getattr(loop, 'orelse', []))
    while stack:
        n = stack.pop()
        if isinstance(n, ast.Break):
            return True
        if isinstance(n, (ast.For, ast.While, ast.FunctionDef, ast.AsyncFunctionDef)):
            continue  # its break binds to that inner construct
        for child in ast.iter_child_nodes(n):
            stack.append(child)
    return False


def _simple_name_target(stmt):
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
        return stmt.targets[0].id
    return None


def _names_used(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}


def _collect_target(t, out):
    if isinstance(t, ast.Name):
        out.add(t.id)
    elif isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name):
        out.add(t.value.id)
    elif isinstance(t, (ast.Tuple, ast.List)):
        for e in t.elts:
            _collect_target(e, out)


def _names_written(node):
    """Every name a statement (sub)tree writes: bare, subscript, tuple, for-target."""
    out = set()
    for n in ast.walk(node):
        if isinstance(n, ast.Assign):
            for t in n.targets:
                _collect_target(t, out)
        elif isinstance(n, (ast.AugAssign, ast.AnnAssign)):
            _collect_target(n.target, out)
        elif isinstance(n, ast.For):
            _collect_target(n.target, out)
    return out


def _loop_target_names(loop):
    out = set()
    if isinstance(loop, ast.For):
        _collect_target(loop.target, out)
    return out


def _param_names(func):
    a = func.args
    names = set()
    for grp in (getattr(a, 'posonlyargs', []), a.args, a.kwonlyargs):
        for arg in grp:
            names.add(arg.arg)
    if a.vararg:
        names.add(a.vararg.arg)
    if a.kwarg:
        names.add(a.kwarg.arg)
    return names


def _logical_assignments(stmt):
    """(name, rhs_node) pairs this statement binds as a bare NAME, expanding a
    tuple-unpack `a, b = x, y` into [(a, x), (b, y)] -- i.e. treat co-assignment
    as two separate logical assignments. Only fresh-value name bindings qualify:
    subscript targets (`c[i] = ...`) and AugAssign (`w -= ...`) are excluded
    because they aren't a standalone recomputation of the name we can replay."""
    out = []
    if not isinstance(stmt, ast.Assign):
        return out
    for tgt in stmt.targets:
        if isinstance(tgt, ast.Name):
            out.append((tgt.id, stmt.value))
        elif (isinstance(tgt, (ast.Tuple, ast.List))
              and isinstance(stmt.value, (ast.Tuple, ast.List))
              and len(tgt.elts) == len(stmt.value.elts)):
            for t_el, v_el in zip(tgt.elts, stmt.value.elts):
                if isinstance(t_el, ast.Name):
                    out.append((t_el.id, v_el))
    return out


# ---- detection --------------------------------------------------------------

def _find_loop_and_return(func):
    loop = loop_idx = None
    for i, s in enumerate(func.body):
        if isinstance(s, (ast.For, ast.While)) and _has_break(s):
            loop, loop_idx = s, i
    ret = ret_idx = None
    for i, s in enumerate(func.body):
        if isinstance(s, ast.Return) and _is_name_tuple(s.value):
            ret, ret_idx = s, i
    if loop is None or ret is None or ret_idx <= loop_idx:
        return None
    return loop, loop_idx, ret, ret_idx


def _backward_slice(body, i_R, R):
    """Replay units (forward order) that recompute R's value at index i_R, plus
    the names those units read. A unit is a 4-tuple (idx, kind, name, rhs):
      kind 'stmt'  -> replay body[idx] verbatim (a single-name `name = expr`)
      kind 'synth' -> synthesize `name = <src(rhs)>` (tuple-unpack component:
                      there is no standalone statement to replay).
    Tracing follows tuple-unpack edges, so a value copied in via `a, b = x, y`
    is sliced back through its specific RHS element (e.g. b <- y)."""
    needed = {R}
    units = []
    referenced = set()
    for idx in range(i_R, -1, -1):
        stmt = body[idx]
        for name, rhs in _logical_assignments(stmt):
            if name in needed:
                single = (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1
                          and isinstance(stmt.targets[0], ast.Name))
                units.append((idx, 'stmt' if single else 'synth', name, rhs))
                needed.discard(name)
                used = _names_used(rhs)
                needed |= used
                referenced |= used
    units.sort(key=lambda u: u[0])
    return units, referenced


def _detect(func):
    found = _find_loop_and_return(func)
    if found is None:
        return None
    loop, loop_idx, ret, ret_idx = found
    returned = [e.id for e in ret.value.elts]
    body = loop.body

    # last direct-child logical-assignment index per returned name (a tuple
    # co-assignment counts as a logical assignment of each of its names).
    last_assign_idx = {}
    for idx, stmt in enumerate(body):
        for name, _rhs in _logical_assignments(stmt):
            if name in returned:
                last_assign_idx[name] = idx

    loop_targets = _loop_target_names(loop)
    params = _param_names(func)
    qualifying = []

    for R in returned:
        if R not in last_assign_idx:
            continue
        i_R = last_assign_idx[R]

        units, referenced = _backward_slice(body, i_R, R)
        # Every (body_index, name) R's derivation reads, tagged by where it reads.
        reads = [(idx, nm) for (idx, _k, _n, rhs) in units for nm in _names_used(rhs)]

        # (b) DATA-FLOW staleness (replaces the old statement-order check):
        # another returned name M is READ by R's dependency chain at a point
        # strictly BEFORE M's LAST write in the loop -- so R's value was computed
        # from a non-final M. This catches Shape A/B (R's assignment is physically
        # late, but the READ of M in its chain was early) and subsumes Shape C.
        moved = []
        for M in returned:
            if M == R:
                continue
            m_writes = [j for j in range(len(body)) if M in _names_written(body[j])]
            if not m_writes:
                continue
            m_last = max(m_writes)
            if any(nm == M and ridx < m_last for (ridx, nm) in reads):
                moved.append(M)
        if not moved:
            continue

        # (d) R must be a pure re-derivation: its slice must NOT reference R.
        # UNCHANGED from the Shape-C version, and now load-bearing -- it is the
        # sole guard against self-referential accumulators like gradient descent
        # `w = w - lr*grad_w` now that positional ordering no longer gates (b).
        if R in referenced:
            continue
        # (c) slice must reference at least one moved M
        M_hits = [M for M in moved if M in referenced]
        if not M_hits:
            continue
        # (f) R must derive from external INPUT (a parameter), not be a pure
        # function of the returned state alone. Blocks the legitimate
        # snapshot/lag pattern `prev = curr; curr = step(curr); return prev, curr`
        # and mutual recurrences, where R intentionally captures a pre-update
        # value and must NOT be refreshed. K-Means labels always read the input
        # dataset parameter; a snapshot/recurrence reads no fresh input.
        if not (referenced & params):
            continue
        # (e) no loop-target leakage into the replayed slice
        if referenced & loop_targets:
            continue
        # (e) R/M not rewritten between the loop and the return
        rewritten_after = set()
        for k in range(loop_idx + 1, ret_idx):
            rewritten_after |= _names_written(func.body[k])
        if R in rewritten_after or any(M in rewritten_after for M in M_hits):
            continue

        qualifying.append((R, units))

    if len(qualifying) != 1:
        return None  # 0 -> not detected; >1 -> ambiguous -> fail safe
    return ret, qualifying[0][1], body


# ---- repair (source-level, indentation-preserving) --------------------------

def _indent_of(line):
    return line[: len(line) - len(line.lstrip())]


def _reindent_segment(lines, node, new_indent):
    """Extract node's physical source lines and re-indent to new_indent."""
    seg = lines[node.lineno - 1: node.end_lineno]
    if not seg:
        return None
    base = _indent_of(seg[0])
    out = []
    for i, ln in enumerate(seg):
        stripped = ln[len(base):] if ln.startswith(base) else ln.lstrip()
        out.append(new_indent + stripped.rstrip('\n'))
    return '\n'.join(out)


def repair(source):
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return False, source, "parse_error"

    lines = source.splitlines(keepends=True)

    for func in [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)]:
        res = _detect(func)
        if res is None:
            continue
        ret, units, body = res

        ret_line_idx = ret.lineno - 1
        if ret_line_idx < 0 or ret_line_idx >= len(lines):
            return False, source, "return_line_oob"
        indent = _indent_of(lines[ret_line_idx])

        replay_blocks = []
        for idx, kind, name, rhs in units:
            if kind == 'stmt':
                block = _reindent_segment(lines, body[idx], indent)
            else:  # 'synth': tuple-unpack component -> `name = <src(rhs)>`
                rhs_src = ast.get_source_segment(source, rhs)
                block = None if not rhs_src else indent + name + " = " + rhs_src.strip()
            if block is None:
                return False, source, "segment_extract_failed"
            replay_blocks.append(block)
        if not replay_blocks:
            return False, source, "empty_slice"

        injection = ''.join(b + '\n' for b in replay_blocks)
        new_lines = lines[:ret_line_idx] + [injection] + lines[ret_line_idx:]
        repaired = ''.join(new_lines)

        # Safety net: the repaired source must still parse. If not, don't touch it.
        try:
            ast.parse(repaired)
        except SyntaxError:
            return False, source, "repair_broke_parse"
        return True, repaired, "repaired"

    return False, source, "not_detected"


def main():
    source = sys.stdin.read()
    detected, code, reason = repair(source)
    sys.stdout.write(json.dumps({"detected": detected, "code": code, "reason": reason}))


if __name__ == "__main__":
    main()
