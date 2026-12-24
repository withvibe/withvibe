import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // 37 pre-existing violations (tracked debt): effects that set state
      // synchronously on mount/prop-change. Each needs a case-by-case rework
      // (derive-during-render / event handlers / useSyncExternalStore), not a
      // mechanical sweep. Kept visible as warnings; new code should not add
      // any. Flip back to "error" once the count reaches zero.
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
