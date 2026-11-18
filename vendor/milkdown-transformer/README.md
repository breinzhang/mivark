# Mivark Milkdown transformer patch

MIT-derived from `@milkdown/transformer` 7.23.0 (Mirone; see `license`).
Source: https://github.com/Milkdown/milkdown/tree/main/packages/transformer

The root dependency and npm override make this reproducible in clean installs.
The runtime and type declarations are copied from the published package.

The child-merging runtime change is in `SerializerState.#maybeMergeChildren`: append a
child to the local accumulator instead of copying every preceding child with
`concat`. When adjacent marks merge, replace the accumulator's last entry
instead of copying its prefix. The accumulator is created inside that reduce;
its identity is not observable outside the merger. Node order, mark comparisons,
recursive mark merging, grammar and serializer output stay unchanged.

This avoids quadratic work for tens of thousands of top-level blocks. Fixture
round trips and edited document regressions continue to run with this override.
Remove it once an upstream version provides the same bounded merge.

Parser/serializer candidates are also collected once from the immutable
ProseMirror schema, preserving match order and per-node match predicates.
This avoids allocating and spreading the same schema registry for every node.
