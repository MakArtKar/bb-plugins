// Top-to-bottom layered layout for a small DAG (Sugiyama style):
// 1. layer = longest path from a root, so a step sits as high as it can start;
// 2. edges that skip layers get virtual points, one per skipped layer;
// 3. barycenter sweeps order each layer to cut edge crossings;
// 4. x coordinates pull every item toward its neighbours while keeping the
//    order and the minimum gaps (isotonic regression per layer).
// Pure and dependency-free: the frontend calls it on every resize.

export interface LayoutInput {
  id: string;
  deps: readonly string[];
}

export interface LayoutOptions {
  nodeWidth: number;
  /** Horizontal gap between two step boxes. */
  gap: number;
  /** Horizontal gap next to a virtual edge point. */
  edgeGap?: number;
}

export interface PlacedNode {
  id: string;
  layer: number;
  /** Center x. */
  x: number;
}

export interface PlacedEdge {
  from: string;
  to: string;
  /** Center x of the virtual points, one per skipped layer, top to bottom. */
  via: { layer: number; x: number }[];
}

export interface Layout {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  layers: number;
  width: number;
}

interface Item {
  key: string;
  real: boolean;
  layer: number;
  up: string[];
  down: string[];
  x: number;
}

const SWEEPS = 12;

export function layoutDag(input: readonly LayoutInput[], options: LayoutOptions): Layout {
  if (input.length === 0) return { nodes: [], edges: [], layers: 0, width: 0 };
  const known = new Set(input.map((node) => node.id));
  const deps = new Map(input.map((node) => [node.id, node.deps.filter((dep) => known.has(dep) && dep !== node.id)]));

  // 1. Layers by longest path from a root.
  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const layerFor = (id: string): number => {
    const cached = layerOf.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard; validated graphs have none
    visiting.add(id);
    let layer = 0;
    for (const dep of deps.get(id) ?? []) layer = Math.max(layer, layerFor(dep) + 1);
    visiting.delete(id);
    layerOf.set(id, layer);
    return layer;
  };
  for (const node of input) layerFor(node.id);
  const layerCount = Math.max(...layerOf.values()) + 1;

  // 2. Items: real steps plus one virtual point per skipped layer.
  const items = new Map<string, Item>();
  for (const node of input) {
    items.set(node.id, { key: node.id, real: true, layer: layerOf.get(node.id)!, up: [], down: [], x: 0 });
  }
  const edges: { from: string; to: string; chain: string[] }[] = [];
  for (const node of input) {
    for (const dep of deps.get(node.id)!) {
      const chain: string[] = [];
      let previous = dep;
      for (let layer = layerOf.get(dep)! + 1; layer < layerOf.get(node.id)!; layer++) {
        const key = `${dep}->${node.id}@${layer}`;
        items.set(key, { key, real: false, layer, up: [previous], down: [], x: 0 });
        items.get(previous)!.down.push(key);
        chain.push(key);
        previous = key;
      }
      items.get(previous)!.down.push(node.id);
      items.get(node.id)!.up.push(previous);
      edges.push({ from: dep, to: node.id, chain });
    }
  }

  // 3. Initial order: depth-first from roots in input order, so a branch
  // stays together; then barycenter sweeps, keeping the best order seen.
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  const placed = new Set<string>();
  const place = (key: string) => {
    if (placed.has(key)) return;
    placed.add(key);
    layers[items.get(key)!.layer]!.push(key);
    for (const next of items.get(key)!.down) place(next);
  };
  for (const node of input) if (items.get(node.id)!.up.length === 0) place(node.id);
  for (const key of items.keys()) place(key);

  const position = new Map<string, number>();
  const index = () => layers.forEach((layer) => layer.forEach((key, i) => position.set(key, i)));
  index();
  let best = layers.map((layer) => [...layer]);
  let bestCrossings = crossings(layers, items, position);
  for (let sweep = 0; sweep < SWEEPS && bestCrossings > 0; sweep++) {
    const downward = sweep % 2 === 0;
    const order = downward ? [...layers.keys()].slice(1) : [...layers.keys()].reverse().slice(1);
    for (const layerIndex of order) {
      const layer = layers[layerIndex]!;
      const score = new Map<string, number>();
      for (const key of layer) {
        const neighbours = downward ? items.get(key)!.up : items.get(key)!.down;
        score.set(
          key,
          neighbours.length === 0
            ? position.get(key)!
            : neighbours.reduce((sum, other) => sum + position.get(other)!, 0) / neighbours.length,
        );
      }
      layer.sort((a, b) => score.get(a)! - score.get(b)! || position.get(a)! - position.get(b)!);
      layer.forEach((key, i) => position.set(key, i));
    }
    const count = crossings(layers, items, position);
    if (count < bestCrossings) {
      bestCrossings = count;
      best = layers.map((layer) => [...layer]);
    }
  }
  best.forEach((layer, i) => (layers[i] = layer));
  index();

  // 4. Coordinates.
  const edgeGap = options.edgeGap ?? options.gap / 2;
  const half = (key: string) => (items.get(key)!.real ? options.nodeWidth / 2 : 0);
  const separation = (a: string, b: string) =>
    half(a) + half(b) + (items.get(a)!.real && items.get(b)!.real ? options.gap : edgeGap);
  for (const layer of layers) {
    let x = 0;
    layer.forEach((key, i) => {
      x = i === 0 ? half(key) : x + separation(layer[i - 1]!, key);
      items.get(key)!.x = x;
    });
  }
  // Center every layer on the widest one before relaxing.
  const right = (layer: string[]) => (layer.length ? items.get(layer.at(-1)!)!.x + half(layer.at(-1)!) : 0);
  const widest = Math.max(...layers.map(right));
  for (const layer of layers) {
    const shift = (widest - right(layer)) / 2;
    for (const key of layer) items.get(key)!.x += shift;
  }
  for (let pass = 0; pass < 8; pass++) {
    const downward = pass % 2 === 0;
    const order = downward ? [...layers.keys()] : [...layers.keys()].reverse();
    for (const layerIndex of order) {
      const layer = layers[layerIndex]!;
      const desired = layer.map((key) => {
        const item = items.get(key)!;
        const neighbours = [...item.up, ...item.down];
        // Virtual points follow their edge closely; steps balance both sides.
        if (neighbours.length === 0) return item.x;
        const weighted = neighbours.map((other) => items.get(other)!.x);
        return (item.x + weighted.reduce((sum, value) => sum + value, 0)) / (weighted.length + 1);
      });
      const fitted = fitOrdered(desired, layer.map((key, i) => (i === 0 ? 0 : separation(layer[i - 1]!, key))));
      layer.forEach((key, i) => (items.get(key)!.x = fitted[i]!));
    }
  }
  let minX = Infinity;
  let maxX = -Infinity;
  for (const item of items.values()) {
    minX = Math.min(minX, item.x - half(item.key));
    maxX = Math.max(maxX, item.x + half(item.key));
  }
  for (const item of items.values()) item.x -= minX;

  return {
    nodes: input.map((node) => ({ id: node.id, layer: items.get(node.id)!.layer, x: items.get(node.id)!.x })),
    edges: edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      via: edge.chain.map((key) => ({ layer: items.get(key)!.layer, x: items.get(key)!.x })),
    })),
    layers: layerCount,
    width: maxX - minX,
  };
}

/** Edge crossings between adjacent layers. */
function crossings(layers: string[][], items: Map<string, Item>, position: Map<string, number>): number {
  let total = 0;
  for (let i = 0; i + 1 < layers.length; i++) {
    const segments: [number, number][] = [];
    for (const key of layers[i]!) {
      for (const next of items.get(key)!.down) segments.push([position.get(key)!, position.get(next)!]);
    }
    for (let a = 0; a < segments.length; a++) {
      for (let b = a + 1; b < segments.length; b++) {
        const [a1, a2] = segments[a]!;
        const [b1, b2] = segments[b]!;
        if ((a1 - b1) * (a2 - b2) < 0) total++;
      }
    }
  }
  return total;
}

/**
 * Least-squares positions closest to `desired` that keep the order and the
 * minimum gaps (`gaps[i]` = distance from item i-1 to item i). Shifting by the
 * cumulative gap turns it into isotonic regression, solved by pooling
 * adjacent violators.
 */
export function fitOrdered(desired: readonly number[], gaps: readonly number[]): number[] {
  const offsets: number[] = [];
  let sum = 0;
  for (let i = 0; i < desired.length; i++) {
    sum += i === 0 ? 0 : gaps[i]!;
    offsets.push(sum);
  }
  const blocks: { mean: number; count: number }[] = [];
  for (let i = 0; i < desired.length; i++) {
    blocks.push({ mean: desired[i]! - offsets[i]!, count: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.mean > blocks.at(-1)!.mean) {
      const last = blocks.pop()!;
      const previous = blocks.pop()!;
      const count = previous.count + last.count;
      blocks.push({ mean: (previous.mean * previous.count + last.mean * last.count) / count, count });
    }
  }
  const out: number[] = [];
  for (const block of blocks) for (let k = 0; k < block.count; k++) out.push(block.mean + offsets[out.length]!);
  return out;
}

/** Most steps in one layer; sizes the step boxes before the full layout. */
export function widestLayer(input: readonly LayoutInput[]): number {
  if (input.length === 0) return 0;
  const counts = new Map<number, number>();
  for (const node of layoutDag(input, { nodeWidth: 1, gap: 1 }).nodes) {
    counts.set(node.layer, (counts.get(node.layer) ?? 0) + 1);
  }
  return Math.max(...counts.values());
}
