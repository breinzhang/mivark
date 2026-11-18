# Mivark local micromark edit map

MIT-derived from `micromark-util-edit-map` 1.0.0 (Titus Wormer; see `license`).
Source: https://github.com/micromark/micromark/tree/main/packages/micromark-util-edit-map

The root npm dependency and `$micromark-util-edit-map` override route **all**
micromark consumers (Milkdown, reader and fidelity guard) to this local package.
No install script modifies `node_modules`.

Changes: index edits by position; assemble unchanged spans and insertions in
one forward pass. Repeatedly shrinking a large V8 array made upstream `consume`
quadratic in dense documents. Event identity/order, same-position insertion
order and removal semantics are unchanged. No Markdown grammar is changed.

Regression coverage compares against the reverse slice/truncate algorithm,
including randomized overlapping edits, same-position prepends, map reuse,
large batches and complete Markdown fixture ASTs.

Remove this override when upstream provides equivalent bounded merging and
the same correctness/performance regressions pass against it.
