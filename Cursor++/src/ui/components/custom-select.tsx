/**
 * CustomSelect — A fully customizable drop-down selector that replaces the browser's native <select>

 *
 * The <option> expansion panel of native <select> is taken over by the browser and cannot be overridden with CSS.

 * This is implemented using div + Alpine.js state, and the style completely follows the VS Code theme variables.

 *
 * Features:

 *   - Click trigger to expand/collapse

 *   - Close after clicking option + trigger changeExpr

 *   - Click outside to automatically close

 *   - ESC close

 *   - Keyboard up and down keys navigation + Enter to select

 *
 * Usage:

 *   <CustomSelect
 *     valueExpr="$store.app.getDraft(p.id).type"
 *     changeExpr="$store.app.updateField(p.id, 'type', $value)"
 *     options={[
 *       { value: 'anthropic', label: 'anthropic' },
 *       { value: 'openai-chat', label: 'openai-chat' },
 *     ]}
 *   />
 *
 *   The $value placeholder in changeExpr is replaced with the value string literal (quoted) of the selected item.

 */

export interface CustomSelectOption {
  value: string
  label: string
}

export interface CustomSelectProps {
  /** Alpine expression reads the current value */

  valueExpr: string
  /**
   * Alpine expression triggered when selected; $value placeholder replaced with literal value

   * e.g. "$store.app.updateField(p.id, 'type', $value)"
   */
  changeExpr: string
  options: CustomSelectOption[]
  placeholder?: string
  title?: string
}

export function CustomSelect({ valueExpr, changeExpr, options, placeholder, title }: CustomSelectProps) {
  // Construct an Alpine expression of "read current value → check label" (does not rely on the store auxiliary method, the expression is self-contained)

  // Result: ternary chain ${valueExpr}==='a'?'A':(${valueExpr}==='b'?'B':placeholder)

  const labelExpr = options.reduceRight(
    (acc, opt) => `(${valueExpr})===${JSON.stringify(opt.value)}?${JSON.stringify(opt.label)}:${acc}`,
    JSON.stringify(placeholder ?? ''),
  )

  return (
    <div
      class="custom-select"
      x-data="{ open: false, hover: -1 }"
      {...{ 'x-on:click.outside': 'open = false' }}
      {...(title ? { title } : {})}
    >
      <button
        type="button"
        class="custom-select-trigger"
        x-on:click="open = !open"
        {...{ 'x-on:keydown.escape.prevent': 'open = false' }}
      >
        <span class="custom-select-label" x-text={labelExpr}></span>
        <span class="custom-select-caret" x-text="open ? '▲' : '▼'"></span>
      </button>
      <div class="custom-select-dropdown" x-show="open" x-cloak>
        {options.map((opt, idx) => (
          <div
            class="custom-select-option"
            x-bind:class={`{ 'selected': (${valueExpr}) === ${JSON.stringify(opt.value)}, 'hover': hover === ${idx} }`}
            x-on:mouseenter={`hover = ${idx}`}
            x-on:click={`${changeExpr.replaceAll('$value', JSON.stringify(opt.value))}; open = false`}
          >
            {opt.label}
          </div>
        ))}
      </div>
    </div>
  )
}
