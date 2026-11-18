# Rich syntax fixture

import Chart from './chart.jsx'

export const meta = { ok: true };

<Component value={42} />

<!-- an html comment -->
<div>block html</div>

Inline <b>bold html</b> and raw <img src="x.png" alt="x">.

Inline math $E = mc^2$ in a sentence.

$$
\int_0^1 x^2 dx
$$

```math
a^2 + b^2 = c^2
```

```mermaid
graph TD; A-->B;
```

```mdx
import Widget from './widget'

<Widget />
```

```jsx
const Greet = () => <span>hi</span>;
```

```tsx
type P = { name: string };
```

```text
::: note
directive example inside a fence
:::

{{template.syntax}}

if (a < b && c > d) { keep(); }
```

::: note
Unknown directive syntax outside a fence.
:::

{{unknown_template_syntax}}
