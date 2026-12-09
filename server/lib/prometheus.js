// Prometheus text-exposition parser. Extracted from server.js; body byte-identical.
// Returns [{ labels, value }] for every sample line of the given metric name.

export function parsePromValues(text, metric) {
  const results = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue;
    if (!line.startsWith(metric + '{') && !line.startsWith(metric + ' ')) continue;
    const labelStr = line.match(/\{([^}]*)\}/)?.[1] || '';
    const value = parseFloat(line.split(' ').slice(-1)[0]);
    const labels = {};
    for (const m of (labelStr.match(/(\w+)="([^"]*)"/g) || [])) {
      const eq = m.indexOf('='); labels[m.slice(0, eq)] = m.slice(eq + 2, -1);
    }
    results.push({ labels, value });
  }
  return results;
}
