# TypeScript 電気回路構築シミュレーター (TS Circuit Lab)

React + TypeScript (TSX) + Tailwind CSS で構築されたインタラクティブなDC電気回路構築シミュレーターです。

## フォルダ構成

```text
circuit-simulator-ts/
├── index.html
├── package.json
├── postcss.config.js
├── tailwind.config.js
├── tsconfig.json
├── vite.config.ts
├── README.md
└── src/
    ├── CircuitSimulator.tsx  # MNA回路ソルバーとUIを含むメインコンポーネント
    ├── index.css             # Tailwind CSS と電子アニメーション定義
    └── main.tsx              # エントリーポイント
```

## セットアップと起動方法

```bash
npm install
npm run dev
```
