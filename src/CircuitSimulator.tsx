import React, { useState, useMemo, useEffect } from 'react';
import {
  Zap,
  RotateCw,
  Trash2,
  Play,
  Square,
  Plus,
  Info,
  AlertTriangle,
  Cpu,
  Battery,
  Lightbulb,
  ToggleLeft,
  Activity,
  FolderOpen,
} from 'lucide-react';

// ==========================================
// 1. 厳密な型定義 (Types & Interfaces)
// ==========================================

export type ComponentType = 'battery' | 'resistor' | 'led' | 'switch' | 'ground';

export type RotationAngle = 0 | 90 | 180 | 270;

export interface Point {
  x: number;
  y: number;
}

export interface Pin {
  id: string; // e.g., "comp1_0"
  componentId: string;
  pinIndex: 0 | 1;
  label: string;
  offset: Point; // コンポーネント中心からの相対座標 (回転前)
}

export interface CircuitComponent {
  id: string;
  type: ComponentType;
  label: string;
  x: number;
  y: number;
  rotation: RotationAngle;
  // パラメータ
  voltage?: number;     // battery (V)
  resistance?: number;  // resistor (Ohm)
  forwardVoltage?: number; // led Vf (V)
  color?: string;       // led color
  isClosed?: boolean;   // switch state
}

export interface Wire {
  id: string;
  fromPinId: string;
  toPinId: string;
}

export interface ComponentSimulationResult {
  voltageDrop: number; // V_pin0 - V_pin1 (V)
  current: number;     // pin0 -> pin1 への電流 (A)
  power: number;       // 消費/供給電力 (W)
  isOvercurrent?: boolean;
  brightness?: number; // LED輝度 (0 ~ 1)
}

export interface SimulationResult {
  nodeVoltages: Record<string, number>; // pinId -> 電圧 (V)
  componentResults: Record<string, ComponentSimulationResult>;
  wireCurrents: Record<string, number>; // wireId -> fromPinからtoPinへの電流 (A)
  hasGround: boolean;
  converged: boolean;
}

// ==========================================
// 2. 定数・ユーティリティ
// ==========================================

const GRID_SIZE = 20;

const snapToGrid = (val: number): number => Math.round(val / GRID_SIZE) * GRID_SIZE;

const COMPONENT_DEFS: Record<
  ComponentType,
  {
    name: string;
    pins: { label: string; offset: Point }[];
    defaultProps: Partial<CircuitComponent>;
  }
> = {
  battery: {
    name: '直流電源',
    pins: [
      { label: '+', offset: { x: 40, y: 0 } },
      { label: '-', offset: { x: -40, y: 0 } },
    ],
    defaultProps: { voltage: 9 },
  },
  resistor: {
    name: '抵抗器',
    pins: [
      { label: '1', offset: { x: -40, y: 0 } },
      { label: '2', offset: { x: 40, y: 0 } },
    ],
    defaultProps: { resistance: 330 },
  },
  led: {
    name: 'LED',
    pins: [
      { label: 'A(+)', offset: { x: -40, y: 0 } },
      { label: 'K(-)', offset: { x: 40, y: 0 } },
    ],
    defaultProps: { forwardVoltage: 2.0, color: '#ef4444' },
  },
  switch: {
    name: 'スイッチ',
    pins: [
      { label: '1', offset: { x: -40, y: 0 } },
      { label: '2', offset: { x: 40, y: 0 } },
    ],
    defaultProps: { isClosed: true },
  },
  ground: {
    name: 'GND (0V)',
    pins: [{ label: 'GND', offset: { x: 0, y: -20 } }],
    defaultProps: {},
  },
};

function getPinWorldPosition(comp: CircuitComponent, pinIndex: 0 | 1): Point {
  const def = COMPONENT_DEFS[comp.type];
  const pinDef = def.pins[pinIndex];
  if (!pinDef) return { x: comp.x, y: comp.y };

  const rad = (comp.rotation * Math.PI) / 180;
  const rx = Math.round(pinDef.offset.x * Math.cos(rad) - pinDef.offset.y * Math.sin(rad));
  const ry = Math.round(pinDef.offset.x * Math.sin(rad) + pinDef.offset.y * Math.cos(rad));

  return {
    x: comp.x + rx,
    y: comp.y + ry,
  };
}

// ==========================================
// 3. 修正節点解析法 (MNA) 回路ソルバー
// ==========================================

function solveGaussianElimination(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0) return [];
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let maxRow = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(M[row][col]) > Math.abs(M[maxRow][col])) {
        maxRow = row;
      }
    }
    if (Math.abs(M[maxRow][col]) < 1e-12) {
      return null; // 特異行列
    }
    [M[col], M[maxRow]] = [M[maxRow], M[col]];

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row !== col) {
        const factor = M[row][col];
        for (let j = col; j <= n; j++) {
          M[row][j] -= factor * M[col][j];
        }
      }
    }
  }

  return M.map((row) => row[n]);
}

function solveCircuitMNA(components: CircuitComponent[], wires: Wire[]): SimulationResult {
  const allPins: string[] = [];
  components.forEach((c) => {
    const pinCount = COMPONENT_DEFS[c.type].pins.length;
    for (let i = 0; i < pinCount; i++) {
      allPins.push(`${c.id}_${i}`);
    }
  });

  // Union-Find で導線で結ばれた端子を同一電気ノードに統合
  const parent: Record<string, string> = {};
  allPins.forEach((p) => (parent[p] = p));
  const find = (x: string): string => {
    if (parent[x] !== x) parent[x] = find(parent[x]);
    return parent[x];
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  wires.forEach((w) => {
    if (parent[w.fromPinId] !== undefined && parent[w.toPinId] !== undefined) {
      union(w.fromPinId, w.toPinId);
    }
  });

  // GNDノードの特定 (なければ電源のマイナス極を基準にする)
  const groundComps = components.filter((c) => c.type === 'ground');
  const hasGround = groundComps.length > 0;
  let groundRoot: string | null = null;

  if (hasGround) {
    groundRoot = find(`${groundComps[0].id}_0`);
    groundComps.forEach((g) => union(`${g.id}_0`, `${groundComps[0].id}_0`));
  } else {
    const firstBattery = components.find((c) => c.type === 'battery');
    if (firstBattery) {
      groundRoot = find(`${firstBattery.id}_1`);
    }
  }

  // 非GNDノードにインデックス割り当て
  const uniqueRoots = Array.from(new Set(allPins.map(find))).filter((r) => r !== groundRoot);
  const nodeIndex: Record<string, number> = {};
  uniqueRoots.forEach((r, idx) => (nodeIndex[r] = idx));

  const numNodes = uniqueRoots.length;
  const voltageSources = components.filter((c) => c.type === 'battery');
  const numVS = voltageSources.length;
  const dim = numNodes + numVS;

  const getNodeIdx = (pinId: string): number => {
    const root = find(pinId);
    if (root === groundRoot) return -1;
    return nodeIndex[root] ?? -1;
  };

  // LED非線形特性のための反復ソルバー (Newton-Raphson / ピースワイズ線形近似)
  const ledStates: Record<string, boolean> = {};
  components.filter((c) => c.type === 'led').forEach((led) => (ledStates[led.id] = true));

  let solution: number[] | null = null;
  let converged = false;

  for (let iter = 0; iter < 15; iter++) {
    const G: number[][] = Array.from({ length: dim }, () => Array(dim).fill(0));
    const I: number[] = Array(dim).fill(0);

    // 数値安定性のための微小リークコンダクタンス (フローティングノード防止)
    const G_MIN = 1e-9;
    for (let i = 0; i < numNodes; i++) {
      G[i][i] += G_MIN;
    }

    const stampConductance = (n1: number, n2: number, g: number) => {
      if (n1 >= 0) G[n1][n1] += g;
      if (n2 >= 0) G[n2][n2] += g;
      if (n1 >= 0 && n2 >= 0) {
        G[n1][n2] -= g;
        G[n2][n1] -= g;
      }
    };

    const stampCurrentSource = (n1: number, n2: number, currentVal: number) => {
      // n1 -> n2 へ currentVal 流れる等価電流源
      if (n1 >= 0) I[n1] -= currentVal;
      if (n2 >= 0) I[n2] += currentVal;
    };

    components.forEach((comp) => {
      if (comp.type === 'resistor') {
        const n1 = getNodeIdx(`${comp.id}_0`);
        const n2 = getNodeIdx(`${comp.id}_1`);
        const r = Math.max(0.01, comp.resistance ?? 100);
        stampConductance(n1, n2, 1 / r);
      } else if (comp.type === 'switch') {
        const n1 = getNodeIdx(`${comp.id}_0`);
        const n2 = getNodeIdx(`${comp.id}_1`);
        const r = comp.isClosed ? 1e-4 : 1e9;
        stampConductance(n1, n2, 1 / r);
      } else if (comp.type === 'led') {
        const n1 = getNodeIdx(`${comp.id}_0`); // Anode
        const n2 = getNodeIdx(`${comp.id}_1`); // Cathode
        const vf = comp.forwardVoltage ?? 2.0;
        if (ledStates[comp.id]) {
          // 順方向ONモデル: Vf + 内部抵抗 Ron (10Ω)
          const rOn = 10;
          const gOn = 1 / rOn;
          stampConductance(n1, n2, gOn);
          stampCurrentSource(n1, n2, -vf * gOn);
        } else {
          // 逆方向/遮断OFFモデル
          stampConductance(n1, n2, 1e-8);
        }
      }
    });

    // 独立電圧源スタンプ
    voltageSources.forEach((vs, vsIdx) => {
      const nPos = getNodeIdx(`${vs.id}_0`);
      const nNeg = getNodeIdx(`${vs.id}_1`);
      const row = numNodes + vsIdx;
      const v = vs.voltage ?? 9;

      if (nPos >= 0) {
        G[nPos][row] += 1;
        G[row][nPos] += 1;
      }
      if (nNeg >= 0) {
        G[nNeg][row] -= 1;
        G[row][nNeg] -= 1;
      }
      I[row] = v;
    });

    solution = solveGaussianElimination(G, I);
    if (!solution) break;

    // LEDの導通状態チェックと更新
    let stateChanged = false;
    components
      .filter((c) => c.type === 'led')
      .forEach((led) => {
        const n1 = getNodeIdx(`${led.id}_0`);
        const n2 = getNodeIdx(`${led.id}_1`);
        const v1 = n1 >= 0 ? solution![n1] : 0;
        const v2 = n2 >= 0 ? solution![n2] : 0;
        const vd = v1 - v2;
        const vf = led.forwardVoltage ?? 2.0;
        const shouldBeOn = vd >= vf - 1e-4;
        if (ledStates[led.id] !== shouldBeOn) {
          ledStates[led.id] = shouldBeOn;
          stateChanged = true;
        }
      });

    if (!stateChanged) {
      converged = true;
      break;
    }
  }

  const nodeVoltages: Record<string, number> = {};
  allPins.forEach((p) => {
    const idx = getNodeIdx(p);
    nodeVoltages[p] = idx >= 0 && solution ? solution[idx] : 0;
  });

  const componentResults: Record<string, ComponentSimulationResult> = {};
  const pinNetCurrents: Record<string, number> = {}; // 素子から端子へ流れ出る電流

  components.forEach((comp) => {
    if (comp.type === 'ground') {
      componentResults[comp.id] = { voltageDrop: 0, current: 0, power: 0 };
      return;
    }

    const v0 = nodeVoltages[`${comp.id}_0`] ?? 0;
    const v1 = nodeVoltages[`${comp.id}_1`] ?? 0;
    const vDrop = v0 - v1;
    let current = 0;

    if (comp.type === 'battery') {
      const vsIdx = voltageSources.findIndex((vs) => vs.id === comp.id);
      // MNAでの電圧源電流は +端子へ流入する向きなので反転して供給電流とする
      current = solution && vsIdx >= 0 ? -solution[numNodes + vsIdx] : 0;
      pinNetCurrents[`${comp.id}_0`] = current;
      pinNetCurrents[`${comp.id}_1`] = -current;
    } else if (comp.type === 'resistor') {
      const r = Math.max(0.01, comp.resistance ?? 100);
      current = vDrop / r;
      pinNetCurrents[`${comp.id}_0`] = -current;
      pinNetCurrents[`${comp.id}_1`] = current;
    } else if (comp.type === 'switch') {
      const r = comp.isClosed ? 1e-4 : 1e9;
      current = vDrop / r;
      pinNetCurrents[`${comp.id}_0`] = -current;
      pinNetCurrents[`${comp.id}_1`] = current;
    } else if (comp.type === 'led') {
      const vf = comp.forwardVoltage ?? 2.0;
      current = ledStates[comp.id] ? Math.max(0, (vDrop - vf) / 10) : 0;
      pinNetCurrents[`${comp.id}_0`] = -current;
      pinNetCurrents[`${comp.id}_1`] = current;
    }

    const power = Math.abs(vDrop * current);
    const isOvercurrent = comp.type === 'led' && current > 0.035; // 35mA超で過電流警告
    const brightness = comp.type === 'led' ? Math.min(1, Math.max(0, current / 0.02)) : undefined;

    componentResults[comp.id] = {
      voltageDrop: vDrop,
      current,
      power,
      isOvercurrent,
      brightness,
    };
  });

  // 導線ごとの電流計算 (スパニングツリー上のKCLバランスによる算出)
  const wireCurrents: Record<string, number> = {};
  const adj: Record<string, { wireId: string; to: string; dir: 1 | -1 }[]> = {};
  allPins.forEach((p) => (adj[p] = []));
  wires.forEach((w) => {
    if (adj[w.fromPinId] && adj[w.toPinId]) {
      adj[w.fromPinId].push({ wireId: w.id, to: w.toPinId, dir: 1 });
      adj[w.toPinId].push({ wireId: w.id, to: w.fromPinId, dir: -1 });
    }
    wireCurrents[w.id] = 0;
  });

  const visited = new Set<string>();
  const dfsCurrent = (u: string): number => {
    visited.add(u);
    let netOut = pinNetCurrents[u] ?? 0;
    for (const edge of adj[u] || []) {
      if (!visited.has(edge.to)) {
        const subFlow = dfsCurrent(edge.to);
        wireCurrents[edge.wireId] = edge.dir === 1 ? -subFlow : subFlow;
        netOut += subFlow;
      }
    }
    return netOut;
  };

  allPins.forEach((p) => {
    if (!visited.has(p)) {
      dfsCurrent(p);
    }
  });

  return {
    nodeVoltages,
    componentResults,
    wireCurrents,
    hasGround,
    converged,
  };
}

// ==========================================
// 4. プリセット回路データ
// ==========================================

const PRESETS: Record<
  string,
  { name: string; description: string; components: CircuitComponent[]; wires: Wire[] }
> = {
  ledBasic: {
    name: 'LED点灯基本回路',
    description: '9V電源・スイッチ・330Ω制限抵抗・赤色LEDの基本直列回路',
    components: [
      { id: 'bat1', type: 'battery', label: 'V1', x: 160, y: 240, rotation: 270, voltage: 9 },
      { id: 'sw1', type: 'switch', label: 'SW1', x: 280, y: 120, rotation: 0, isClosed: true },
      { id: 'res1', type: 'resistor', label: 'R1', x: 440, y: 120, rotation: 0, resistance: 330 },
      { id: 'led1', type: 'led', label: 'D1', x: 540, y: 240, rotation: 90, forwardVoltage: 2.0, color: '#ef4444' },
      { id: 'gnd1', type: 'ground', label: 'GND', x: 160, y: 360, rotation: 0 },
    ],
    wires: [
      { id: 'w1', fromPinId: 'bat1_0', toPinId: 'sw1_0' },
      { id: 'w2', fromPinId: 'sw1_1', toPinId: 'res1_0' },
      { id: 'w3', fromPinId: 'res1_1', toPinId: 'led1_0' },
      { id: 'w4', fromPinId: 'led1_1', toPinId: 'bat1_1' },
      { id: 'w5', fromPinId: 'bat1_1', toPinId: 'gnd1_0' },
    ],
  },
  voltageDivider: {
    name: '分圧回路 (10V → 5V)',
    description: '同一抵抗値(1kΩ)の直列接続により電源電圧の半分の電位を取り出す回路',
    components: [
      { id: 'bat1', type: 'battery', label: 'V1', x: 180, y: 240, rotation: 270, voltage: 10 },
      { id: 'res1', type: 'resistor', label: 'R1', x: 380, y: 160, rotation: 90, resistance: 1000 },
      { id: 'res2', type: 'resistor', label: 'R2', x: 380, y: 300, rotation: 90, resistance: 1000 },
      { id: 'gnd1', type: 'ground', label: 'GND', x: 180, y: 380, rotation: 0 },
    ],
    wires: [
      { id: 'w1', fromPinId: 'bat1_0', toPinId: 'res1_0' },
      { id: 'w2', fromPinId: 'res1_1', toPinId: 'res2_0' },
      { id: 'w3', fromPinId: 'res2_1', toPinId: 'bat1_1' },
      { id: 'w4', fromPinId: 'bat1_1', toPinId: 'gnd1_0' },
    ],
  },
  parallelLeds: {
    name: '並列LED駆動回路',
    description: '異なる抵抗値(220Ω / 1kΩ)で2色のLEDを並列駆動し電流分流と輝度差を比較',
    components: [
      { id: 'bat1', type: 'battery', label: 'V1', x: 140, y: 260, rotation: 270, voltage: 9 },
      { id: 'res1', type: 'resistor', label: 'R1', x: 320, y: 160, rotation: 0, resistance: 220 },
      { id: 'led1', type: 'led', label: 'D1', x: 480, y: 160, rotation: 0, forwardVoltage: 2.0, color: '#ef4444' },
      { id: 'res2', type: 'resistor', label: 'R2', x: 320, y: 320, rotation: 0, resistance: 1000 },
      { id: 'led2', type: 'led', label: 'D2', x: 480, y: 320, rotation: 0, forwardVoltage: 2.2, color: '#10b981' },
      { id: 'gnd1', type: 'ground', label: 'GND', x: 140, y: 400, rotation: 0 },
    ],
    wires: [
      { id: 'w1', fromPinId: 'bat1_0', toPinId: 'res1_0' },
      { id: 'w2', fromPinId: 'bat1_0', toPinId: 'res2_0' },
      { id: 'w3', fromPinId: 'res1_1', toPinId: 'led1_0' },
      { id: 'w4', fromPinId: 'res2_1', toPinId: 'led2_0' },
      { id: 'w5', fromPinId: 'led1_1', toPinId: 'bat1_1' },
      { id: 'w6', fromPinId: 'led2_1', toPinId: 'bat1_1' },
      { id: 'w7', fromPinId: 'bat1_1', toPinId: 'gnd1_0' },
    ],
  },
};

// ==========================================
// 5. メインコンポーネント
// ==========================================

export default function CircuitSimulator() {
  const [components, setComponents] = useState<CircuitComponent[]>(PRESETS.ledBasic.components);
  const [wires, setWires] = useState<Wire[]>(PRESETS.ledBasic.wires);
  const [isSimulating, setIsSimulating] = useState<boolean>(true);
  const [selectedCompId, setSelectedCompId] = useState<string | null>('led1');
  const [selectedWireId, setSelectedWireId] = useState<string | null>(null);
  const [wiringFromPinId, setWiringFromPinId] = useState<string | null>(null);
  const [mousePos, setMousePos] = useState<Point>({ x: 0, y: 0 });
  const [draggingCompId, setDraggingCompId] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState<Point>({ x: 0, y: 0 });

  // リアルタイム回路解析
  const simResult = useMemo(() => {
    if (!isSimulating) return null;
    return solveCircuitMNA(components, wires);
  }, [components, wires, isSimulating]);

  const selectedComp = useMemo(
    () => components.find((c) => c.id === selectedCompId) ?? null,
    [components, selectedCompId]
  );

  // キーボードショートカット (R: 回転, Delete/Backspace: 削除, Escape: 配線キャンセル)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'r' || e.key === 'R') {
        if (selectedCompId) rotateComponent(selectedCompId);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedCompId) deleteComponent(selectedCompId);
        if (selectedWireId) deleteWire(selectedWireId);
      } else if (e.key === 'Escape') {
        setWiringFromPinId(null);
        setSelectedCompId(null);
        setSelectedWireId(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedCompId, selectedWireId]);

  // 部品追加
  const addComponent = (type: ComponentType, x = 360, y = 240) => {
    const count = components.filter((c) => c.type === type).length + 1;
    const prefixMap: Record<ComponentType, string> = {
      battery: 'V',
      resistor: 'R',
      led: 'D',
      switch: 'SW',
      ground: 'GND',
    };
    const newComp: CircuitComponent = {
      id: `${type}_${Date.now()}`,
      type,
      label: `${prefixMap[type]}${count}`,
      x: snapToGrid(x),
      y: snapToGrid(y),
      rotation: 0,
      ...COMPONENT_DEFS[type].defaultProps,
    };
    setComponents((prev) => [...prev, newComp]);
    setSelectedCompId(newComp.id);
    setSelectedWireId(null);
  };

  // 部品回転
  const rotateComponent = (id: string) => {
    setComponents((prev) =>
      prev.map((c) =>
        c.id === id ? { ...c, rotation: ((c.rotation + 90) % 360) as RotationAngle } : c
      )
    );
  };

  // 部品削除
  const deleteComponent = (id: string) => {
    setComponents((prev) => prev.filter((c) => c.id !== id));
    setWires((prev) =>
      prev.filter((w) => !w.fromPinId.startsWith(`${id}_`) && !w.toPinId.startsWith(`${id}_`))
    );
    if (selectedCompId === id) setSelectedCompId(null);
  };

  // 導線削除
  const deleteWire = (id: string) => {
    setWires((prev) => prev.filter((w) => w.id !== id));
    if (selectedWireId === id) setSelectedWireId(null);
  };

  // ピンクリックで配線
  const handlePinClick = (e: React.MouseEvent, pinId: string) => {
    e.stopPropagation();
    if (!wiringFromPinId) {
      setWiringFromPinId(pinId);
      setSelectedCompId(null);
      setSelectedWireId(null);
    } else if (wiringFromPinId === pinId) {
      setWiringFromPinId(null);
    } else {
      const exists = wires.some(
        (w) =>
          (w.fromPinId === wiringFromPinId && w.toPinId === pinId) ||
          (w.fromPinId === pinId && w.toPinId === wiringFromPinId)
      );
      if (!exists) {
        setWires((prev) => [
          ...prev,
          { id: `wire_${Date.now()}`, fromPinId: wiringFromPinId, toPinId: pinId },
        ]);
      }
      setWiringFromPinId(null);
    }
  };

  // プリセット読み込み
  const loadPreset = (key: string) => {
    const preset = PRESETS[key];
    if (!preset) return;
    setComponents(preset.components.map((c) => ({ ...c })));
    setWires(preset.wires.map((w) => ({ ...w })));
    setSelectedCompId(preset.components[0]?.id ?? null);
    setSelectedWireId(null);
    setWiringFromPinId(null);
  };

  // 全ピン座標マップ
  const pinPositions = useMemo(() => {
    const map: Record<string, Point> = {};
    components.forEach((c) => {
      const def = COMPONENT_DEFS[c.type];
      def.pins.forEach((_, idx) => {
        map[`${c.id}_${idx}`] = getPinWorldPosition(c, idx as 0 | 1);
      });
    });
    return map;
  }, [components]);

  return (
    <div className="flex flex-col h-screen bg-slate-950 text-slate-100 select-none overflow-hidden">
      {/* トップツールバー */}
      <header className="flex items-center justify-between px-4 py-2.5 bg-slate-900 border-b border-slate-800">
        <div className="flex items-center gap-3">
          <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30">
            <Zap className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-wide text-slate-100">
              TS Circuit Lab <span className="text-xs font-normal text-slate-400 ml-1">MNA DC Simulator</span>
            </h1>
          </div>
        </div>

        {/* プリセット選択 */}
        <div className="flex items-center gap-2">
          <FolderOpen className="w-4 h-4 text-slate-400" />
          <span className="text-xs text-slate-400">プリセット:</span>
          {Object.entries(PRESETS).map(([key, preset]) => (
            <button
              key={key}
              onClick={() => loadPreset(key)}
              className="px-2.5 py-1 text-xs rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition"
            >
              {preset.name}
            </button>
          ))}
        </div>

        {/* シミュレーション制御 */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setIsSimulating((v) => !v)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${
              isSimulating
                ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 hover:bg-emerald-500/30'
                : 'bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700'
            }`}
          >
            {isSimulating ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {isSimulating ? '解析実行中 (LIVE)' : '停止中'}
          </button>
          <button
            onClick={() => {
              setComponents([]);
              setWires([]);
              setSelectedCompId(null);
              setWiringFromPinId(null);
            }}
            className="px-2.5 py-1.5 rounded-md text-xs bg-slate-800 hover:bg-rose-950/60 text-slate-300 hover:text-rose-400 border border-slate-700 transition"
          >
            全消去
          </button>
        </div>
      </header>

      {/* メインエリア */}
      <div className="flex flex-1 overflow-hidden">
        {/* 左サイドバー: 部品パレット */}
        <aside className="w-56 bg-slate-900/90 border-r border-slate-800 p-3 flex flex-col gap-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            電子部品パレット
          </div>
          <div className="grid grid-cols-1 gap-2">
            {(
              [
                { type: 'battery', icon: Battery, desc: '直流電圧源 (DC)' },
                { type: 'resistor', icon: Activity, desc: '固定抵抗器 (Ω)' },
                { type: 'led', icon: Lightbulb, desc: '発光ダイオード' },
                { type: 'switch', icon: ToggleLeft, desc: 'トグルスイッチ' },
                { type: 'ground', icon: Cpu, desc: '基準電位 (0V)' },
              ] as const
            ).map(({ type, icon: Icon, desc }) => (
              <button
                key={type}
                onClick={() => addComponent(type)}
                className="flex items-center gap-3 p-2.5 rounded-lg bg-slate-800/70 hover:bg-slate-800 border border-slate-700/80 hover:border-amber-500/50 text-left transition group"
              >
                <div className="p-2 rounded bg-slate-900 text-amber-400 group-hover:scale-105 transition">
                  <Icon className="w-4 h-4" />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-200 flex items-center gap-1">
                    {COMPONENT_DEFS[type].name}
                    <Plus className="w-3 h-3 text-slate-500 group-hover:text-amber-400" />
                  </div>
                  <div className="text-[11px] text-slate-400">{desc}</div>
                </div>
              </button>
            ))}
          </div>

          <div className="mt-auto p-3 rounded-lg bg-slate-950/80 border border-slate-800 text-[11px] text-slate-400 space-y-1.5">
            <div className="font-semibold text-slate-300 flex items-center gap-1">
              <Info className="w-3.5 h-3.5 text-sky-400" /> 操作ガイド
            </div>
            <p>• 部品をドラッグして配置移動</p>
            <p>• 端子(○)をクリックして結線</p>
            <p>• スイッチはクリックで開閉切替</p>
            <p>• [R]キーで90°回転 / [Del]で削除</p>
          </div>
        </aside>

        {/* 中央: SVG 回路キャンバス */}
        <main className="flex-1 relative bg-slate-950 overflow-hidden">
          {simResult && !simResult.hasGround && components.length > 0 && (
            <div className="absolute top-3 left-3 z-10 flex items-center gap-2 px-3 py-1.5 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-300 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              GND(0V)が未配置のため、電源マイナス極を基準電位として計算しています
            </div>
          )}

          {wiringFromPinId && (
            <div className="absolute top-3 right-3 z-10 px-3 py-1.5 rounded-md bg-sky-500/20 border border-sky-400/50 text-sky-300 text-xs">
              接続先の端子をクリックしてください (Escでキャンセル)
            </div>
          )}

          <svg
            className="w-full h-full cursor-crosshair"
            onMouseMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const x = e.clientX - rect.left;
              const y = e.clientY - rect.top;
              setMousePos({ x, y });

              if (draggingCompId) {
                setComponents((prev) =>
                  prev.map((c) =>
                    c.id === draggingCompId
                      ? {
                          ...c,
                          x: snapToGrid(x - dragOffset.x),
                          y: snapToGrid(y - dragOffset.y),
                        }
                      : c
                  )
                );
              }
            }}
            onMouseUp={() => setDraggingCompId(null)}
            onClick={() => {
              setSelectedCompId(null);
              setSelectedWireId(null);
              setWiringFromPinId(null);
            }}
          >
            <defs>
              <pattern id="grid" width={GRID_SIZE} height={GRID_SIZE} patternUnits="userSpaceOnUse">
                <path
                  d={`M ${GRID_SIZE} 0 L 0 0 0 ${GRID_SIZE}`}
                  fill="none"
                  stroke="rgba(148, 163, 184, 0.08)"
                  strokeWidth="1"
                />
              </pattern>
            </defs>

            {/* グリッド背景 */}
            <rect width="100%" height="100%" fill="url(#grid)" />

            {/* 導線 (Wires) */}
            {wires.map((wire) => {
              const p1 = pinPositions[wire.fromPinId];
              const p2 = pinPositions[wire.toPinId];
              if (!p1 || !p2) return null;

              const current = simResult?.wireCurrents[wire.id] ?? 0;
              const absCurrent = Math.abs(current);
              const isSelected = selectedWireId === wire.id;
              const midX = (p1.x + p2.x) / 2;
              const pathD = `M ${p1.x} ${p1.y} L ${midX} ${p1.y} L ${midX} ${p2.y} L ${p2.x} ${p2.y}`;
              const reversePathD = `M ${p2.x} ${p2.y} L ${midX} ${p2.y} L ${midX} ${p1.y} L ${p1.x} ${p1.y}`;

              return (
                <g
                  key={wire.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedWireId(wire.id);
                    setSelectedCompId(null);
                  }}
                  className="cursor-pointer"
                >
                  {/* クリック判定用太線 */}
                  <path d={pathD} fill="none" stroke="transparent" strokeWidth="14" />
                  {/* 実線 */}
                  <path
                    d={pathD}
                    fill="none"
                    stroke={isSelected ? '#38bdf8' : absCurrent > 1e-5 ? '#22c55e' : '#64748b'}
                    strokeWidth={isSelected ? 3.5 : 2.5}
                    strokeLinejoin="round"
                  />
                  {/* 電荷アニメーション */}
                  {isSimulating && absCurrent > 1e-5 && (
                    <path
                      d={current >= 0 ? pathD : reversePathD}
                      fill="none"
                      stroke="#fef08a"
                      strokeWidth="2.5"
                      strokeDasharray="4 20"
                      strokeLinejoin="round"
                      className="electron-flow"
                      style={{
                        animationDuration: `${Math.max(0.25, Math.min(2.5, 0.03 / absCurrent))}s`,
                      }}
                    />
                  )}
                </g>
              );
            })}

            {/* 配線中の仮線 */}
            {wiringFromPinId && pinPositions[wiringFromPinId] && (
              <line
                x1={pinPositions[wiringFromPinId].x}
                y1={pinPositions[wiringFromPinId].y}
                x2={mousePos.x}
                y2={mousePos.y}
                stroke="#38bdf8"
                strokeWidth="2"
                strokeDasharray="5 5"
              />
            )}

            {/* 電子部品 (Components) */}
            {components.map((comp) => {
              const isSelected = selectedCompId === comp.id;
              const res = simResult?.componentResults[comp.id];

              return (
                <g
                  key={comp.id}
                  transform={`translate(${comp.x}, ${comp.y})`}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    const svgRect = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
                    setDraggingCompId(comp.id);
                    setDragOffset({
                      x: e.clientX - svgRect.left - comp.x,
                      y: e.clientY - svgRect.top - comp.y,
                    });
                    setSelectedCompId(comp.id);
                    setSelectedWireId(null);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (comp.type === 'switch') {
                      setComponents((prev) =>
                        prev.map((c) => (c.id === comp.id ? { ...c, isClosed: !c.isClosed } : c))
                      );
                    }
                  }}
                  className="cursor-grab active:cursor-grabbing"
                >
                  {/* 選択ハイライト枠 */}
                  {isSelected && (
                    <rect
                      x="-48"
                      y="-32"
                      width="96"
                      height="64"
                      rx="8"
                      fill="rgba(56, 189, 248, 0.08)"
                      stroke="#38bdf8"
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                    />
                  )}

                  {/* 部品シンボル描画 (回転適用) */}
                  <g transform={`rotate(${comp.rotation})`}>
                    {comp.type === 'battery' && (
                      <g>
                        <line x1="-40" y1="0" x2="-8" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <line x1="8" y1="0" x2="40" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <line x1="-8" y1="-10" x2="-8" y2="10" stroke="#f8fafc" strokeWidth="3.5" />
                        <line x1="8" y1="-18" x2="8" y2="18" stroke="#f59e0b" strokeWidth="3.5" />
                        <text x="16" y="-8" fill="#f59e0b" fontSize="11" fontWeight="bold">
                          +
                        </text>
                      </g>
                    )}

                    {comp.type === 'resistor' && (
                      <g>
                        <line x1="-40" y1="0" x2="-24" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <polyline
                          points="-24,0 -20,-9 -12,9 -4,-9 4,9 12,-9 20,9 24,0"
                          fill="none"
                          stroke="#38bdf8"
                          strokeWidth="2.5"
                          strokeLinejoin="round"
                        />
                        <line x1="24" y1="0" x2="40" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                      </g>
                    )}

                    {comp.type === 'led' && (
                      <g>
                        {/* 発光グロー効果 */}
                        {isSimulating && (res?.brightness ?? 0) > 0.02 && (
                          <circle
                            cx="0"
                            cy="0"
                            r={16 + (res?.brightness ?? 0) * 14}
                            fill={comp.color ?? '#ef4444'}
                            opacity={0.15 + (res?.brightness ?? 0) * 0.45}
                          />
                        )}
                        <line x1="-40" y1="0" x2="-12" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <polygon
                          points="-12,-12 -12,12 12,0"
                          fill={
                            isSimulating && (res?.brightness ?? 0) > 0.02
                              ? comp.color ?? '#ef4444'
                              : '#1e293b'
                          }
                          stroke={comp.color ?? '#ef4444'}
                          strokeWidth="2.5"
                        />
                        <line
                          x1="12"
                          y1="-12"
                          x2="12"
                          y2="12"
                          stroke={comp.color ?? '#ef4444'}
                          strokeWidth="2.5"
                        />
                        <line x1="12" y1="0" x2="40" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                      </g>
                    )}

                    {comp.type === 'switch' && (
                      <g
                        onClick={(e) => {
                          e.stopPropagation();
                          setComponents((prev) =>
                            prev.map((c) => (c.id === comp.id ? { ...c, isClosed: !c.isClosed } : c))
                          );
                        }}
                        className="cursor-pointer"
                      >
                        <line x1="-40" y1="0" x2="-16" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <line x1="16" y1="0" x2="40" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <circle cx="-16" cy="0" r="3.5" fill="#f8fafc" />
                        <circle cx="16" cy="0" r="3.5" fill="#f8fafc" />
                        <line
                          x1="-16"
                          y1="0"
                          x2={comp.isClosed ? '16' : '12'}
                          y2={comp.isClosed ? '0' : '-16'}
                          stroke={comp.isClosed ? '#22c55e' : '#f43f5e'}
                          strokeWidth="3"
                          strokeLinecap="round"
                        />
                      </g>
                    )}

                    {comp.type === 'ground' && (
                      <g>
                        <line x1="0" y1="-20" x2="0" y2="0" stroke="#94a3b8" strokeWidth="2.5" />
                        <line x1="-14" y1="0" x2="14" y2="0" stroke="#22c55e" strokeWidth="2.5" />
                        <line x1="-9" y1="6" x2="9" y2="6" stroke="#22c55e" strokeWidth="2.5" />
                        <line x1="-4" y1="12" x2="4" y2="12" stroke="#22c55e" strokeWidth="2.5" />
                      </g>
                    )}
                  </g>

                  {/* 部品ラベル・値 */}
                  <text
                    x="0"
                    y="-22"
                    textAnchor="middle"
                    fill="#cbd5e1"
                    fontSize="11"
                    fontWeight="600"
                  >
                    {comp.label}
                    {comp.type === 'battery' && ` (${comp.voltage}V)`}
                    {comp.type === 'resistor' && ` (${comp.resistance}Ω)`}
                    {comp.type === 'switch' && (comp.isClosed ? ' [ON]' : ' [OFF]')}
                  </text>

                  {/* 過電流警告アイコン */}
                  {isSimulating && res?.isOvercurrent && (
                    <g transform="translate(24, -24)">
                      <circle r="9" fill="#ef4444" />
                      <text y="4" textAnchor="middle" fill="#fff" fontSize="12" fontWeight="bold">
                        !
                      </text>
                    </g>
                  )}

                  {/* 端子ピン */}
                  {COMPONENT_DEFS[comp.type].pins.map((pinDef, idx) => {
                    const pinId = `${comp.id}_${idx}`;
                    const worldPos = pinPositions[pinId] ?? { x: comp.x, y: comp.y };
                    const relX = worldPos.x - comp.x;
                    const relY = worldPos.y - comp.y;
                    const isWiringSource = wiringFromPinId === pinId;

                    return (
                      <g
                        key={pinId}
                        transform={`translate(${relX}, ${relY})`}
                        onClick={(e) => handlePinClick(e, pinId)}
                        className="cursor-pointer group"
                      >
                        <circle
                          r="6"
                          fill={isWiringSource ? '#38bdf8' : '#0f172a'}
                          stroke={isWiringSource ? '#fff' : '#f59e0b'}
                          strokeWidth="2"
                        />
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </main>

        {/* 右サイドバー: プロパティ & リアルタイム計測メーター */}
        <aside className="w-72 bg-slate-900/90 border-l border-slate-800 p-4 flex flex-col gap-4 overflow-y-auto">
          {selectedComp ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <div>
                  <span className="text-xs text-amber-400 font-semibold">
                    {COMPONENT_DEFS[selectedComp.type].name}
                  </span>
                  <h2 className="text-base font-bold text-slate-100">{selectedComp.label}</h2>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => rotateComponent(selectedComp.id)}
                    title="90度回転 (R)"
                    className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
                  >
                    <RotateCw className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => deleteComponent(selectedComp.id)}
                    title="削除 (Delete)"
                    className="p-1.5 rounded bg-slate-800 hover:bg-rose-950 text-rose-400"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* パラメータ編集フォーム */}
              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">部品ラベル</label>
                  <input
                    type="text"
                    value={selectedComp.label}
                    onChange={(e) =>
                      setComponents((prev) =>
                        prev.map((c) => (c.id === selectedComp.id ? { ...c, label: e.target.value } : c))
                      )
                    }
                    className="w-full px-2.5 py-1.5 text-xs rounded bg-slate-950 border border-slate-700 text-slate-100"
                  />
                </div>

                {selectedComp.type === 'battery' && (
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      電源電圧 (V): <span className="text-amber-400 font-mono">{selectedComp.voltage} V</span>
                    </label>
                    <input
                      type="range"
                      min="1"
                      max="24"
                      step="0.5"
                      value={selectedComp.voltage ?? 9}
                      onChange={(e) =>
                        setComponents((prev) =>
                          prev.map((c) =>
                            c.id === selectedComp.id ? { ...c, voltage: Number(e.target.value) } : c
                          )
                        )
                      }
                      className="w-full accent-amber-500"
                    />
                  </div>
                )}

                {selectedComp.type === 'resistor' && (
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">抵抗値 (Ω)</label>
                    <input
                      type="number"
                      min="1"
                      max="1000000"
                      value={selectedComp.resistance ?? 330}
                      onChange={(e) =>
                        setComponents((prev) =>
                          prev.map((c) =>
                            c.id === selectedComp.id
                              ? { ...c, resistance: Math.max(1, Number(e.target.value)) }
                              : c
                          )
                        )
                      }
                      className="w-full px-2.5 py-1.5 text-xs rounded bg-slate-950 border border-slate-700 text-slate-100 font-mono"
                    />
                  </div>
                )}

                {selectedComp.type === 'led' && (
                  <>
                    <div>
                      <label className="block text-xs text-slate-400 mb-1">順方向降下電圧 Vf (V)</label>
                      <input
                        type="number"
                        step="0.1"
                        min="1.2"
                        max="4.0"
                        value={selectedComp.forwardVoltage ?? 2.0}
                        onChange={(e) =>
                          setComponents((prev) =>
                            prev.map((c) =>
                              c.id === selectedComp.id
                                ? { ...c, forwardVoltage: Number(e.target.value) }
                                : c
                            )
                          )
                        }
                        className="w-full px-2.5 py-1.5 text-xs rounded bg-slate-950 border border-slate-700 text-slate-100 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-400 mb-1">発光色</label>
                      <div className="flex gap-2">
                        {['#ef4444', '#10b981', '#3b82f6', '#eab308', '#f8fafc'].map((col) => (
                          <button
                            key={col}
                            onClick={() =>
                              setComponents((prev) =>
                                prev.map((c) => (c.id === selectedComp.id ? { ...c, color: col } : c))
                              )
                            }
                            className={`w-6 h-6 rounded-full border-2 ${
                              selectedComp.color === col ? 'border-white scale-110' : 'border-transparent'
                            }`}
                            style={{ backgroundColor: col }}
                          />
                        ))}
                      </div>
                    </div>
                  </>
                )}

                {selectedComp.type === 'switch' && (
                  <button
                    onClick={() =>
                      setComponents((prev) =>
                        prev.map((c) =>
                          c.id === selectedComp.id ? { ...c, isClosed: !c.isClosed } : c
                        )
                      )
                    }
                    className={`w-full py-2 rounded text-xs font-bold transition ${
                      selectedComp.isClosed
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                        : 'bg-rose-500/20 text-rose-400 border border-rose-500/40'
                    }`}
                  >
                    状態: {selectedComp.isClosed ? 'CLOSED (通電中)' : 'OPEN (遮断)'}
                  </button>
                )}
              </div>

              {/* リアルタイム計測値 */}
              {isSimulating && simResult && simResult.componentResults[selectedComp.id] && (
                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 space-y-2">
                  <div className="text-xs font-semibold text-slate-400">リアルタイム測定値</div>
                  {(() => {
                    const m = simResult.componentResults[selectedComp.id];
                    return (
                      <div className="space-y-1.5 font-mono text-xs">
                        <div className="flex justify-between">
                          <span className="text-slate-400">電位差 (ΔV):</span>
                          <span className="text-sky-400">{m.voltageDrop.toFixed(3)} V</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">電流 (I):</span>
                          <span className={m.isOvercurrent ? 'text-rose-400 font-bold' : 'text-emerald-400'}>
                            {(m.current * 1000).toFixed(2)} mA
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">電力 (P):</span>
                          <span className="text-amber-400">{(m.power * 1000).toFixed(2)} mW</span>
                        </div>
                        {m.isOvercurrent && (
                          <div className="mt-2 p-2 rounded bg-rose-950/70 border border-rose-500/40 text-rose-300 font-sans text-[11px]">
                            ⚠ 過電流警告: LEDの定格電流(35mA)を超過しています。直列抵抗値を上げてください。
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-slate-400 text-center py-8 border border-dashed border-slate-800 rounded-lg">
              キャンバス上の部品をクリックすると
              <br />
              パラメータ編集と計測値が表示されます
            </div>
          )}

          {/* 全端子ノード電位一覧 */}
          {isSimulating && simResult && components.length > 0 && (
            <div className="mt-auto border-t border-slate-800 pt-3">
              <div className="text-xs font-semibold text-slate-400 mb-2">ノード電位モニター</div>
              <div className="max-h-40 overflow-y-auto space-y-1 pr-1 font-mono text-[11px]">
                {components.map((comp) =>
                  COMPONENT_DEFS[comp.type].pins.map((pin, idx) => {
                    const v = simResult.nodeVoltages[`${comp.id}_${idx}`] ?? 0;
                    return (
                      <div
                        key={`${comp.id}_${idx}`}
                        className="flex justify-between px-2 py-1 rounded bg-slate-950/70"
                      >
                        <span className="text-slate-400">
                          {comp.label}.{pin.label}
                        </span>
                        <span className="text-slate-200">{v.toFixed(2)} V</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
