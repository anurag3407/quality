// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

export class MetricsRegistry {
  private readonly counters = new Map<string, { help: string; type: "counter" | "gauge"; values: Map<string, number> }>();

  inc(name: string, help: string, labels: Record<string, string | number> = {}, delta = 1): void {
    let entry = this.counters.get(name);
    if (!entry) {
      entry = { help, type: "counter", values: new Map() };
      this.counters.set(name, entry);
    }
    const labelKey = formatLabels(labels);
    entry.values.set(labelKey, (entry.values.get(labelKey) || 0) + delta);
  }

  setGauge(name: string, help: string, labels: Record<string, string | number>, value: number): void {
    let entry = this.counters.get(name);
    if (!entry) {
      entry = { help, type: "gauge", values: new Map() };
      this.counters.set(name, entry);
    }
    entry.values.set(formatLabels(labels), value);
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, entry] of this.counters.entries()) {
      lines.push(`# HELP ${name} ${entry.help}`);
      lines.push(`# TYPE ${name} ${entry.type}`);
      for (const [labels, value] of entry.values.entries()) {
        lines.push(`${name}${labels} ${value}`);
      }
    }
    return lines.join("\n") + (lines.length > 0 ? "\n" : "");
  }
}

function formatLabels(labels: Record<string, string | number>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  const parts = keys.map((k) => `${k}="${String(labels[k]).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  return `{${parts.join(",")}}`;
}

export const defaultMetrics = new MetricsRegistry();
