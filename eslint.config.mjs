import js from "@eslint/js"
import globals from "globals"
import tseslint from "typescript-eslint"
import pluginReact from "eslint-plugin-react"
import pluginReactNative from "eslint-plugin-react-native"
import pluginReactotron from "eslint-plugin-reactotron"
import pluginPrettier from "eslint-plugin-prettier"
import prettierConfig from "eslint-config-prettier"
import expoConfig from "eslint-config-expo/flat.js"
import {defineConfig} from "eslint/config"

/** What the engine may import of the glasses' Wi-Fi link; see the layer rules below. */
function glassesLinkBoundary({holds, phoneWifi, otaLinks = false}) {
  return {
    paths: [
      ...(otaLinks
        ? []
        : [
            {
              name: "@mentra/bluetooth-sdk/ota-transport",
              importNames: ["besBleOta", "otaServer"],
              message:
                "Send files to the glasses with glassesTransport() from @mentra/bluetooth-sdk/transport, which picks the link.",
            },
          ]),
      ...(holds
        ? []
        : [
            {
              name: "@mentra/bluetooth-sdk/glasses-wifi",
              importNames: ["holdGlassesWifi"],
              message: "Stream the glasses' camera through GlassesStream, which holds the glasses Wi-Fi link.",
            },
          ]),
      ...(phoneWifi
        ? []
        : [
            {
              name: "react-native-wifi-reborn",
              message: "The phone's Wi-Fi is the glasses Wi-Fi service's: hold the link and read its errors.",
            },
          ]),
    ],
    patterns: [
      {
        group: ["@mentra/bluetooth-sdk/*/native", "@mentra/bluetooth-sdk/_private/*", "**/bluetooth-sdk/src/**"],
        message: "Use the glasses Wi-Fi service's public interface, @mentra/bluetooth-sdk/glasses-wifi.",
      },
    ],
  }
}

export default defineConfig([
  // Recommended configs
  expoConfig,
  js.configs.recommended,
  ...tseslint.configs.recommended,
  pluginReact.configs.flat.recommended,
  pluginReact.configs.flat["jsx-runtime"],
  prettierConfig,

  // custom config:
  {
    files: ["**/*.{js,mjs,cjs,ts,jsx,tsx}"],
    ignores: ["eslint.config.mjs", "metro.config.js"],
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      "react": pluginReact,
      "react-native": pluginReactNative,
      "reactotron": pluginReactotron,
      "prettier": pluginPrettier,
    },
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        __DEV__: "readonly", // React Native global
      },
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      "react": {
        version: "detect", // Automatically detect the React version
      },
      "import/resolver": {
        typescript: {
          project: ["./mobile/tsconfig.json", "./mobile/e2e-tests/ui/tsconfig.json"],
        },
      },
    },
    rules: {
      // Prettier
      "prettier/prettier": "error",

      // TypeScript
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-empty-object-type": "warn",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-var-requires": "off",
      "@typescript-eslint/array-type": "off",

      // React
      "react/prop-types": "off",

      // React Native rules are scoped to RN files via an overrides block below

      // Reactotron
      "reactotron/no-tron-in-production": "error",

      // Core ESLint
      "prefer-const": "off",
      "no-use-before-define": "off",
      "comma-dangle": "off",
      "no-global-assign": "off",
      "quotes": "off",
      "space-before-function-paren": "off",
      "no-case-declarations": "warn",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              importNames: ["default"],
              message: "Import named exports from 'react' instead / don't import React.",
            },
            {
              name: "react-native",
              importNames: ["StyleSheet"],
              message: "Do not import StyleSheet from 'react-native'. Use ThemedStyles / the useTheme() hook instead.",
            },
            {
              name: "expo-router",
              importNames: ["useRouter"],
              message: "Do not use useRouter from expo-router. Use our useNavigationHistory hook instead.",
            },
            {
              name: "react-native",
              importNames: ["Text"],
              message: "Do not import Text from 'react-native'. Use the Ignite component with the tx prop instead.",
            },
          ],
          patterns: [
            {
              group: ["../*"],
              message: "Use @/ path aliases instead of relative imports",
            },
          ],
        },
      ],
      // Disabled: import/order causes mass file changes across PRs
      // "import/order": "off",
    },
  },

  // Jest setup files configuration
  {
    files: ["**/jest.setup.js", "**/jest.config.js", "**/*.test.{js,ts,jsx,tsx}", "**/*.spec.{js,ts,jsx,tsx}"],
    languageOptions: {
      globals: {
        ...globals.jest,
      },
      parserOptions: {
        projectService: false,
      },
    },
  },

  // React Native-only rules (scoped override)
  // NOTE: eslint-plugin-react-native rules were being applied to web code (e.g., the console),
  // triggering RN-only checks like react-native/no-raw-text in regular React. The plugin does not
  // auto-detect platform, so we explicitly scope these rules to RN files and paths.
  {
    files: ["mobile/**/*.{js,ts,jsx,tsx}", "**/*.native.{js,ts,jsx,tsx}"],
    rules: {
      "react-native/no-unused-styles": "error",
      "react-native/split-platform-components": "warn",
      "react-native/no-inline-styles": "warn",
      "react-native/no-color-literals": "off",
      "react-native/no-raw-text": "error",
    },
  },

  // Web-only dashboard app that lives under mobile/, but should not inherit RN-only lint rules
  {
    files: ["mobile/e2e-tests/ui/**/*.{js,ts,jsx,tsx}"],
    rules: {
      "no-restricted-imports": "off",
      "react-native/no-unused-styles": "off",
      "react-native/split-platform-components": "off",
      "react-native/no-inline-styles": "off",
      "react-native/no-color-literals": "off",
      "react-native/no-raw-text": "off",
    },
  },

  // Publishable npm packages under mobile/modules/ — these have their own
  // package.json and ship to npm as @mentra/engine, @mentra/miniapp, etc.
  // The @/ alias is mobile-app-only, so internal relative imports are correct.
  // bun:test is a Bun built-in that the import resolver doesn't know about.
  {
    files: [
      "mobile/modules/engine/**/*.{js,ts,jsx,tsx}",
      "mobile/modules/miniapp/**/*.{js,ts,jsx,tsx}",
      "mobile/modules/frame-preview/tools/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": "off",
      "import/no-unresolved": ["error", {ignore: ["^bun:"]}],
    },
  },

  // The layers of the glasses' Wi-Fi and video (design_docs/platform/streaming/glasses-phone-streaming-service):
  // the engine reaches the glasses Wi-Fi link only through the glasses Wi-Fi service's public
  // interface, and streams the glasses' camera only through GlassesStream, which holds the link.
  {
    files: ["mobile/modules/engine/src/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", glassesLinkBoundary({holds: false, phoneWifi: false})],
    },
  },
  {
    // Features that hold the link themselves, not to stream: hotspot OTA serves files to the
    // glasses, and gallery sync downloads from them. Both ask the person to turn the phone's
    // Wi-Fi on before they start.
    files: [
      "mobile/modules/engine/src/services/HotspotOtaTransport.ts",
      "mobile/modules/engine/src/services/asg/gallerySyncService.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", glassesLinkBoundary({holds: true, phoneWifi: true})],
    },
  },
  {
    // Mentra Live's OTA, which predates the glasses transport and keeps its own links: hotspot OTA
    // serves files from the phone's LocalOtaServer, and the BES update channel installs the BES.
    files: ["mobile/modules/engine/src/services/HotspotOtaTransport.ts"],
    rules: {
      "no-restricted-imports": ["error", glassesLinkBoundary({holds: true, phoneWifi: true, otaLinks: true})],
    },
  },
  {
    // The BES update over its channel, and the engine's public re-export of the OTA adapters.
    files: [
      "mobile/modules/engine/src/services/phoneBesBleOta.ts",
      "mobile/modules/engine/src/bluetooth-sdk/ota-transport.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", glassesLinkBoundary({holds: false, phoneWifi: false, otaLinks: true})],
    },
  },
  {
    // GlassesStream holds the link for a stream; MeetingLinkPrepare holds it for a call about to start.
    files: [
      "mobile/modules/engine/src/services/GlassesStream.ts",
      "mobile/modules/engine/src/services/MeetingLinkPrepare.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", glassesLinkBoundary({holds: true, phoneWifi: false})],
    },
  },

  // Ignore patterns
  {
    ignores: [
      // Global ignores
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/.vscode/**",
      "**/.eslintrc.js",
      "**/app.plugin.js",
      "**/babel.config.js",
      "**/metro.config.js",
      "**/*.log",

      // Mobile-specific ignores
      "mobile/ios/**",
      "mobile/android/**",
      "mobile/.expo/**",
      "mobile/.bundle/**",
      "mobile/ignite/ignite.json",
      "mobile/package.json",

      // You might also want to add these common RN ignores
      "mobile/**/*.gradle",
      "mobile/**/*.ipa",
      "mobile/**/*.apk",
      "mobile/**/*.aab",
    ],
  },
])
