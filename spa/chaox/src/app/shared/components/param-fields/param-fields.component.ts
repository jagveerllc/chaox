import { Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { ParamJSON, ParamValue, ParamValues } from '@/api/types';

/** Each parameter's default, by name. */
export function defaultParams(schema: readonly ParamJSON[]): ParamValues {
  return Object.fromEntries(schema.map((param) => [param.name, param.default]));
}

/**
 * A simulation's parameters (its C1 schema) as form fields, for the server run form. Two-way bound to
 * `values`; Reset restores the defaults.
 */
@Component({
  selector: 'app-param-fields',
  imports: [FormsModule],
  template: `
    @if (fields().length > 0) {
      <section class="mt-6 border-t border-line pt-5">
        <div class="mb-3 flex items-center justify-between gap-3">
          <h3 class="eyebrow">Parameters</h3>
          <button type="button" (click)="reset()" class="btn btn-ghost btn-sm -mr-2">
            Reset to defaults
          </button>
        </div>
        <div class="space-y-3">
          @for (field of fields(); track field.param.name) {
            <div class="grid grid-cols-[minmax(0,9rem)_1fr] items-center gap-3">
              <label
                class="mono truncate text-[13px] text-fg-2"
                [title]="field.param.name"
                [attr.for]="idPrefix() + field.param.name"
              >
                {{ field.param.name }}
              </label>
              <div class="flex min-w-0 items-center gap-2">
                @switch (field.param.kind) {
                  @case ('boolean') {
                    <input
                      [id]="idPrefix() + field.param.name"
                      [name]="idPrefix() + field.param.name"
                      type="checkbox"
                      class="checkbox"
                      [ngModel]="value(field.param)"
                      [ngModelOptions]="{ standalone: true }"
                      (ngModelChange)="set(field.param.name, $event)"
                    />
                  }
                  @case ('choice') {
                    <select
                      [id]="idPrefix() + field.param.name"
                      [name]="idPrefix() + field.param.name"
                      class="select"
                      [ngModel]="optionIndex(field.param)"
                      [ngModelOptions]="{ standalone: true }"
                      (ngModelChange)="setOption(field.param, $event)"
                    >
                      @for (option of field.param.options ?? []; track $index) {
                        <option [ngValue]="$index">{{ option }}</option>
                      }
                    </select>
                  }
                  @default {
                    <input
                      [id]="idPrefix() + field.param.name"
                      [name]="idPrefix() + field.param.name"
                      type="number"
                      class="input mono"
                      [ngModel]="value(field.param)"
                      [ngModelOptions]="{ standalone: true }"
                      (ngModelChange)="setNumber(field.param, $event)"
                      [attr.min]="field.param.min"
                      [attr.max]="field.param.max"
                      [step]="field.param.step ?? (field.param.kind === 'integer' ? 1 : 'any')"
                    />
                  }
                }
                @if (field.range) {
                  <span class="mono shrink-0 text-xs text-fg-3">{{ field.range }}</span>
                }
              </div>
              @if (field.param.help) {
                <p class="hint col-start-2 -mt-2">{{ field.param.help }}</p>
              }
            </div>
          }
        </div>
      </section>
    }
  `,
})
export class ParamFieldsComponent {
  readonly schema = input<readonly ParamJSON[]>([]);
  /** Keeps ids unique when two dialogs could render fields. */
  readonly idPrefix = input('param-');
  readonly values = model<ParamValues>({});

  readonly fields = computed(() =>
    this.schema().map((param) => {
      const unit = param.unit ? ` ${param.unit}` : '';
      const range =
        param.min !== undefined && param.max !== undefined
          ? `${param.min}–${param.max}${unit}`
          : param.min !== undefined
            ? `≥ ${param.min}${unit}`
            : param.max !== undefined
              ? `≤ ${param.max}${unit}`
              : unit.trim();
      return { param, range };
    })
  );

  value(param: ParamJSON): ParamValue {
    return this.values()[param.name] ?? param.default;
  }

  set(name: string, value: ParamValue): void {
    this.values.update((values) => ({ ...values, [name]: value }));
  }

  /** Numbers stay numbers; an emptied field goes back to the default. */
  setNumber(param: ParamJSON, value: unknown): void {
    const number = typeof value === 'number' ? value : Number(value);
    if (value === null || value === '' || !Number.isFinite(number)) {
      this.set(param.name, param.default);
    } else {
      this.set(param.name, param.kind === 'integer' ? Math.round(number) : number);
    }
  }

  /** Choices may be text, numbers or booleans, so the select works on their index. */
  optionIndex(param: ParamJSON): number {
    return Math.max(0, (param.options ?? []).indexOf(this.value(param)));
  }

  setOption(param: ParamJSON, index: number): void {
    const option = param.options?.[index];
    if (option !== undefined) this.set(param.name, option);
  }

  reset(): void {
    this.values.set(defaultParams(this.schema()));
  }
}
