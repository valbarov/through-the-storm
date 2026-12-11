// ESM re-export so esbuild picks three's "import" build (the CJS build calls process.emitWarning,
// which does not exist in the sandboxed renderer).
export * from 'three';
